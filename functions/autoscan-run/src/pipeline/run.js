'use strict';

const { errorMessage } = require('../logger');
const { createLogMailer } = require('../report/mailers');
const { sendDailyReportIfDue } = require('../report/dailyTrigger');

const { STATUS } = require('../state/store');
const { processDocument } = require('./processDocument');
const { mapWithConcurrency } = require('../util/limiter');
const { newRunId } = require('../util/hash');
const { buildReport } = require('../report/email');

/** Rows read when looking for retries (the ZCQL maximum); MAX_RETRY_PER_RUN is applied after the inbox filter. */
const RETRY_SCAN_LIMIT = 300;

/**
 * One AutoScan run:
 *   lock → config → scan inbox → pass A (new) → pass B (retries) → report → close
 *
 * @param {object} deps { config, books, extractor, store, mailer, logger, now?, deadlineAt? }
 * @returns {object} run summary
 */
async function runAutoscan(deps) {
  const { config, books, extractor, store, mailer } = deps;
  const now = deps.now || (() => new Date());
  const runId = newRunId(now());
  const logger = deps.logger.child({ runId });
  const startedAt = now();
  const deadlineAt = deps.deadlineAt || (startedAt.getTime() + 10 * 60000);
  const shouldStop = () => now().getTime() >= deadlineAt;

  // 0. lock
  const active = await store.getActiveRun({ staleMinutes: config.run.lockStaleMinutes, now: startedAt.getTime() });
  if (active) {
    logger.warn('run.skipped_active_run', { active_run: active.run_id });
    return { run_id: runId, skipped: true, reason: 'active_run', active_run: active.run_id };
  }

  const run = await store.beginRun({ run_id: runId, started: startedAt.toISOString(), status: 'RUNNING', notes: config.run.dryRun ? 'dry-run' : '' });
  const results = [];
  let stoppedEarly = null;

  try {
    // 1. config: payment terms once per run
    const terms = await books.getPaymentTerms();

    // 2. scan inbox
    const scanned = await books.listAllInboxDocuments();
    const inbox = scanned.filter((d) => !(Array.isArray(d.transactions) && d.transactions.length > 0));
    const ids = inbox.map((d) => String(d.document_id));
    const known = await store.getByDocumentIds(ids);
    const byId = new Map(inbox.map((d) => [String(d.document_id), d]));

    // Documents older than SCAN_SINCE are the historical backlog: never read, never recorded, never reported.
    const sinceMs = config.run.scanSince ? Date.parse(config.run.scanSince) : null;
    if (sinceMs === null && !config.run.dryRun) logger.warn('scan.no_scan_since', { msg: 'SCAN_SINCE is not set: every document in the inbox is eligible, including any historical backlog' });
    const isOld = (d) => {
      if (sinceMs === null) return false;
      const t = parseBooksTime(d.created_time);
      if (t === null) { logger.warn('scan.unparsable_created_time', { document_id: d.document_id, file_name: d.file_name, created_time: d.created_time }); return true; }
      return t < sinceMs;
    };
    const unknown = inbox.filter((d) => !known.has(String(d.document_id)));
    const skippedOld = unknown.filter(isOld).length;
    const newDocs = unknown
      .filter((d) => !isOld(d))
      .sort((a, b) => String(a.created_time || '').localeCompare(String(b.created_time || '')))
      .slice(0, config.run.maxNewPerRun);

    // rows of documents that left the inbox are closed before the retry limit is applied (D-66)
    await closeLeftInbox({ store, byId, scannedCount: scanned.length, logger });

    // a closed row whose document is in the inbox again (moved back, its bill deleted, or missed by one scan) is re-checked now
    const reopened = ids.map((id) => known.get(id)).filter((r) => r && r.status === STATUS.CLOSED);
    if (reopened.length) logger.info('store.reopened_in_inbox', { count: reopened.length, document_ids: reopened.map((r) => r.document_id).slice(0, 20) });

    // the inbox filter comes before the retry limit: rows whose document is gone must never use up the limit
    const candidates = (await store.listRetryCandidates({
      olderThan: retryCutoff(startedAt, config.run, logger),
      transientOlderThan: new Date(startedAt.getTime() - (config.run.retryTransientAfterMinutes || 0) * 60000),
      staleOlderThan: new Date(startedAt.getTime() - config.run.lockStaleMinutes * 60000),
      maxAttempts: config.run.maxAttempts,
      limit: RETRY_SCAN_LIMIT,
      recheckBefore: recheckStamp(startedAt, config.run),
      includeDuplicates: !!config.matching.removePostedDuplicates,
    })).filter((r) => byId.has(String(r.document_id))); // must still be in the inbox
    const retryRecords = [...reopened, ...candidates].slice(0, config.run.maxRetryPerRun);

    logger.info('run.scan', { profile: config.profile || 'sandbox', inbox: inbox.length, known: known.size, new: newDocs.length, retry: retryRecords.length, skipped_old: skippedOld, scan_since: config.run.scanSince, recheck_held_before: config.run.recheckHeldBefore, dry_run: config.run.dryRun });

    const ctx = { config, books, extractor, store, logger, terms, runId, now, claims: new Map() };

    // 3. pass A — new documents first, always
    const passA = await mapWithConcurrency(newDocs, config.run.concurrency, (d) => processDocument(ctx, d, null), { shouldStop });
    collect(results, passA, newDocs, 'new');
    if (passA.stopped) stoppedEarly = 'time_budget';

    // 4. pass B — retries, only if there is budget left
    if (!stoppedEarly) {
      const passB = await mapWithConcurrency(retryRecords, config.run.concurrency, (r) => processDocument(ctx, byId.get(String(r.document_id)), r), { shouldStop });
      collect(results, passB, retryRecords, 'retry');
      if (passB.stopped) stoppedEarly = 'time_budget';
    }
  } catch (err) {
    if (err && err.code === 'BOOKS_DAILY_LIMIT') {
      stoppedEarly = 'books_daily_limit';
      logger.warn('run.stopped_daily_limit');
    } else {
      logger.error('run.failed', { error: err });
      run.status = 'FAILED';
      run.notes = `${run.notes || ''} ${err && err.message}`.trim();
    }
  }

  // 5. report
  const summary = summarise(results, books.stats);
  const finishedAt = now();
  Object.assign(run, {
    finished: finishedAt.toISOString(),
    status: run.status === 'FAILED' ? 'FAILED' : 'DONE',
    docs_seen: summary.docs_seen,
    new_count: summary.new_count,
    billed: summary.billed,
    would_bill: summary.would_bill,
    credited: summary.credited,
    would_credit: summary.would_credit,
    duplicates: summary.duplicates,
    exceptions: summary.exceptions,
    retried: summary.retried,
    errors: summary.errors,
    books_calls: books.stats ? books.stats.calls : 0,
    claude_calls: summary.claude_calls,
    tokens_in: summary.tokens_in,
    tokens_out: summary.tokens_out,
    est_cost_usd: Number(summary.est_cost_usd.toFixed(4)),
    report_sent: false,
    notes: [run.notes, stoppedEarly ? `stopped:${stoppedEarly}` : ''].filter(Boolean).join(' '),
  });

  if (results.length > 0 || run.status === 'FAILED') {
    const report = buildReport({ run, results, config, stoppedEarly });
    // The per-run report is emailed only when REPORT_PER_RUN=true; otherwise it goes to the log and the daily digest is the email.
    const perRunMailer = config.report.perRun ? mailer : createLogMailer({ logger });
    try {
      await perRunMailer.send(report);
      run.report_sent = !!config.report.perRun;
    } catch (err) {
      logger.error('report.send_failed', { error: err });
    }
  }

  await store.endRun(run);
  logger.info('run.done', { ...summary, status: run.status, stopped: stoppedEarly, ms: finishedAt - startedAt });

  // 6. end-of-day digest — once per local day, after DAILY_REPORT_HOUR; failures never fail the run
  try {
    const daily = await sendDailyReportIfDue({ config, store, mailer, logger, now: now() });
    if (daily.sent) run.daily_report = daily.counts;
  } catch (err) {
    logger.error('daily.failed', { error: err });
  }
  return { ...run, results };
}

/**
 * Held documents (exceptions, dry-run results, missing attachments) last checked at or before this moment are retried.
 *   - RETRY_AFTER_HOURS minus RETRY_SLACK_MINUTES: a run starts a few seconds after its cron slot, so without the slack
 *     a document checked at 13:30:03 misses the 19:30:01 run by two seconds. Never later than the run start.
 *   - RECHECK_HELD_BEFORE (the deploy time): everything checked before it is retried once, now — after a code or rule
 *     change nobody waits for the normal window. A retried document is checked after the stamp, so it does not repeat.
 *     A stamp in the future or not a date is ignored (it would re-check the same documents on every run).
 */
/** The deploy re-check stamp when it is usable (a date not after the run start), else null. */
function recheckStamp(startedAt, run) {
  if (!run.recheckHeldBefore) return null;
  const recheck = Date.parse(run.recheckHeldBefore);
  return Number.isNaN(recheck) || recheck > startedAt.getTime() ? null : new Date(recheck);
}

function retryCutoff(startedAt, run, logger) {
  const t = startedAt.getTime();
  let cutoff = Math.min(t, t - (run.retryAfterHours || 0) * 3600000 + (run.retrySlackMinutes || 0) * 60000);
  if (run.recheckHeldBefore) {
    const recheck = Date.parse(run.recheckHeldBefore);
    if (Number.isNaN(recheck)) logger.warn('run.recheck_ignored', { recheck_held_before: run.recheckHeldBefore, reason: 'not a date' });
    else if (recheck > t) logger.warn('run.recheck_ignored', { recheck_held_before: run.recheckHeldBefore, reason: 'in the future' });
    else if (recheck > cutoff) cutoff = recheck;
  }
  return new Date(cutoff);
}

/** Closes the open rows of documents that are no longer in the inbox (billed by hand, deleted, processed elsewhere). D-66. */
async function closeLeftInbox({ store, byId, scannedCount, logger }) {
  const open = await store.listOpenExceptions();
  const gone = open.filter((r) => !byId.has(String(r.document_id)));
  if (gone.length === 0) return 0;
  if (scannedCount === 0) { logger.warn('store.close_skipped_empty_inbox', { open: open.length }); return 0; } // an empty answer is not proof of an empty inbox
  for (const r of gone) {
    try {
      await store.upsert({ document_id: r.document_id, status: STATUS.CLOSED, reason_code: 'LEFT_INBOX', reason_text: 'Left the Books inbox without AutoScan finishing it' });
      logger.info('store.closed_left_inbox', { document_id: r.document_id, was: r.status, reason: r.reason_code });
    } catch (err) {
      logger.warn('store.close_failed', { document_id: r.document_id, error: err }); // housekeeping never stops the billing; the next run tries again
    }
  }
  return gone.length;
}

function collect(results, pass, items, mode) {
  pass.results.forEach((r, i) => {
    if (!r) return;
    if (r.ok) results.push(r.value);
    else results.push({ document_id: String(items[i].document_id), file_name: items[i].file_name, mode, status: STATUS.EXCEPTION, reason_code: 'AI_ERROR', reason_text: errorMessage(r.error), links: {} });
  });
}

function summarise(results, stats) {
  const s = { docs_seen: results.length, new_count: 0, retried: 0, billed: 0, would_bill: 0, credited: 0, would_credit: 0, exceptions: 0, duplicates: 0, errors: 0, claude_calls: 0, tokens_in: 0, tokens_out: 0, est_cost_usd: 0 };
  for (const r of results) {
    if (r.mode === 'new') s.new_count++; else s.retried++;
    if (r.status === STATUS.BILLED) s.billed++;
    else if (r.status === STATUS.WOULD_BILL) s.would_bill++;
    else if (r.status === STATUS.CREDITED) s.credited++;
    else if (r.status === STATUS.WOULD_CREDIT) s.would_credit++;
    else if (r.status === STATUS.DUPLICATE) s.duplicates++;
    else s.exceptions++;
    if (r.reason_code === 'AI_ERROR' || r.reason_code === 'BOOKS_ERROR') s.errors++;
    if (r.ai) { s.claude_calls++; s.tokens_in += r.ai.tokens_in || 0; s.tokens_out += r.ai.tokens_out || 0; }
    s.est_cost_usd += r.cost_usd || 0;
  }
  s.books_calls = stats ? stats.calls : 0;
  return s;
}

/** Books prints document times as "2026-11-05T10:45:09+0000" (no colon in the offset) or as a plain date; both → epoch ms, else null. */
function parseBooksTime(v) {
  if (!v) return null;
  const t = Date.parse(String(v).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(t) ? null : t;
}

module.exports = { runAutoscan, summarise, retryCutoff, recheckStamp };
