'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { matchTotals, sumBilled } = require('../src/pipeline/match');
const { candidatesFor } = require('../src/pipeline/resolvePo');
const { detectMime, isSupported, estimatePageCount } = require('../src/util/mime');
const { parseAmount } = require('../src/util/money');
const { normaliseExtraction, parsePrintedDate } = require('../src/claude/schema');
const { createRateLimiter, mapWithConcurrency } = require('../src/util/limiter');
const { buildBillPayload, billAdjustment, paymentTermsFromPo } = require('../src/pipeline/bill');
const { loadConfig, assertRuntimeConfig } = require('../src/config');
const { createSmtpMailer, createMailer } = require('../src/report/mailers');
const { createBooksClient } = require('../src/books/client');
const { createLogger, describeError, errorMessage } = require('../src/logger');
const { createExtractor, renderPrompt, loadPrompt } = require('../src/claude/extractor');
const { JsonFileStore, CatalystStore, wrapStoreError, isTransientStoreError } = require('../src/state/store');
const { buildDailyReport, dayRange, digestPeriod } = require('../src/report/daily');
const { retryCutoff } = require('../src/pipeline/run');
const { sendDailyReportIfDue } = require('../src/report/dailyTrigger');

test('matchTotals: within tolerance on PO total', () => {
  const m = matchTotals({ invoiceGross: 120.01, poTotal: 120.0, tolerance: 0.02 });
  assert.equal(m.ok, true); assert.equal(m.basis, 'po_total'); assert.equal(m.difference, 0.01);
});
test('matchTotals: outside tolerance', () => {
  const m = matchTotals({ invoiceGross: 121.0, poTotal: 120.0, tolerance: 0.02 });
  assert.equal(m.ok, false); assert.equal(m.difference, 1);
});
test('matchTotals: closing invoice of a partially billed PO matches on remaining', () => {
  const m = matchTotals({ invoiceGross: 40.0, poTotal: 100.0, billedTotal: 60.0, tolerance: 0.02 });
  assert.equal(m.ok, true); assert.equal(m.basis, 'remaining'); assert.equal(m.remaining, 40);
});
test('matchTotals: remaining basis disabled by config', () => {
  const m = matchTotals({ invoiceGross: 40.0, poTotal: 100.0, billedTotal: 60.0, tolerance: 0.02, compareAgainstRemaining: false });
  assert.equal(m.ok, false);
});
test('matchTotals: non-numeric input is a mismatch, not a crash', () => {
  const m = matchTotals({ invoiceGross: null, poTotal: 10 });
  assert.equal(m.ok, false);
});
test('sumBilled', () => { assert.equal(sumBilled([{ total: 10.5 }, { total: '20.25' }, {}]), 30.75); });

test('candidatesFor: legacy IPO/ reference', () => {
  const c = candidatesFor('IPO/316037');
  assert.deepEqual(c.slice(0, 3), ['IPO/316037', 'IPO 316037', 'IPO-316037']);
  assert.ok(c.includes('PO-316037'));
  assert.ok(c.includes('316037'));
});
test('candidatesFor: embedded text with suffix yields the legacy token first', () => {
  const c = candidatesFor('Order No. IPO 317792-Harlow', { legacyPrefixes: ['IPO/', 'IPO ', 'IPO-'] });
  assert.deepEqual(c.slice(0, 4), ['Order No. IPO 317792-Harlow', 'IPO/317792', 'IPO 317792', 'IPO-317792']);
  assert.ok(c.includes('PO-317792'));
  assert.ok(c.includes('317792'));
  assert.ok(candidatesFor('Your order: PO 12').includes('PO-00012'));
});
test('candidatesFor: Zoho format and short numbers', () => {
  assert.ok(candidatesFor('PO-00235').includes('PO-00235'));
  assert.ok(candidatesFor('PO-00235').includes('00235'));
  assert.ok(candidatesFor('235').includes('PO-00235'));
  assert.deepEqual(candidatesFor(''), []);
});

test('detectMime: magic bytes beat extension', () => {
  assert.equal(detectMime(Buffer.from('%PDF-1.4 ...'), 'scan.jpg'), 'application/pdf');
  assert.equal(detectMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'x.pdf'), 'image/jpeg');
  assert.equal(detectMime(Buffer.from([0x89, 0x50, 0x4e, 0x47]), ''), 'image/png');
  assert.equal(detectMime(Buffer.from('hello'), 'notes.txt'), 'application/octet-stream');
  assert.equal(isSupported('application/pdf'), true); assert.equal(isSupported('application/octet-stream'), false);
});
test('estimatePageCount counts /Type /Page objects', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type /Page >>');
  assert.equal(estimatePageCount(pdf, 'application/pdf'), 2);
  assert.equal(estimatePageCount(Buffer.from('x'), 'image/jpeg'), 1);
});

test('parseAmount', () => {
  assert.equal(parseAmount('£1,200.00'), 1200); assert.equal(parseAmount('GBP 75.19'), 75.19);
  assert.equal(parseAmount('1,259.63'), 1259.63); assert.equal(parseAmount(''), null); assert.equal(parseAmount('abc'), null);
});

test('normaliseExtraction is defensive', () => {
  const e = normaliseExtraction({ invoice_number: ' INV1 ', invoice_date: '13/01/2026', totals: { gross: '12' }, line_items: [{ mpn: 'A', description: 'x', quantity: 2, unit_price: 1.005, line_total: 2.01 }], confidence: 1.7 });
  assert.equal(e.invoice_number, 'INV1'); assert.equal(e.invoice_date, null); assert.equal(e.totals.gross, null);
  assert.equal(e.line_items[0].unit_price, 1.01); assert.equal(e.confidence, 1); assert.equal(e.document_type, 'invoice');
  assert.deepEqual(normaliseExtraction(null).line_items, []);
});

test('rate limiter never exceeds capacity per window', async () => {
  let t = 0; const sleeps = [];
  const lim = createRateLimiter({ perMinute: 60, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
  for (let i = 0; i < 61; i++) await lim.take();
  assert.ok(sleeps.length >= 1, 'the 61st call must wait'); assert.ok(sleeps[0] >= 900 && sleeps[0] <= 1100);
});

test('mapWithConcurrency: captures errors, honours stop', async () => {
  const items = [1, 2, 3, 4, 5]; let calls = 0;
  const r = await mapWithConcurrency(items, 2, async (x) => { calls++; if (x === 3) throw new Error('boom'); return x * 2; }, { shouldStop: () => calls >= 4 });
  assert.equal(r.results[0].value, 2); assert.equal(r.results[2].ok, false); assert.ok(r.stopped);
});

test('buildBillPayload: whitelist, invoice number, partial quantities', () => {
  const template = { vendor_id: 'v1', date: '2026-11-03', reference_number: 'ref', purchaseorder_ids: ['po1'], currency_id: 'c',
    line_items: [{ purchaseorder_item_id: 'a', item_id: 'i1', name: 'A', account_id: 'acc', quantity: 10, rate: 2, tax_id: 't' }, { purchaseorder_item_id: 'b', item_id: 'i2', name: 'B', account_id: 'acc', quantity: 5, rate: 3 }] };
  const full = buildBillPayload({ template, invoiceNumber: 'X'.repeat(60), invoiceDate: '2026-01-05', paymentTermsDays: 30, paymentTermsLabel: 'Net 30' });
  assert.equal(full.bill_number.length, 50); assert.equal(full.date, '2026-01-05'); assert.equal(full.payment_terms, 30);
  assert.equal(full.line_items.length, 2); assert.equal(full.line_items[0].tax_id, 't'); assert.equal(full.line_items[1].tax_id, undefined);
  const partial = buildBillPayload({ template, invoiceNumber: 'P1', quantities: { a: 6, b: 0 } });
  assert.equal(partial.line_items.length, 1); assert.equal(partial.line_items[0].quantity, 6);
  assert.equal(partial.date, '2026-11-03');
});

test('paymentTermsFromPo matches by number of days, not label', () => {
  const terms = [{ payment_terms: 30, payment_terms_label: 'Net 30' }, { payment_terms: 30, payment_terms_label: 'Due end of next month' }];
  assert.deepEqual(paymentTermsFromPo({ payment_terms: 30, payment_terms_label: 'Due end of next month' }, terms), { days: 30, label: 'Due end of next month' });
  assert.equal(paymentTermsFromPo({}, terms), null);
});
test('paymentTermsFromPo: a special term returned as 0 days + its label is billed with the term the label names', () => {
  const terms = [{ payment_terms: 0, payment_terms_label: 'Due on Receipt' }, { payment_terms: -3, payment_terms_label: 'Due end of next month' }, { payment_terms: 30, payment_terms_label: 'Net 30' }];
  assert.deepEqual(paymentTermsFromPo({ payment_terms: 0, payment_terms_label: 'Due end of next month' }, terms), { days: -3, label: 'Due end of next month' });
  assert.deepEqual(paymentTermsFromPo({ payment_terms: 0, payment_terms_label: 'Due on Receipt' }, terms), { days: 0, label: 'Due on Receipt' });
  assert.deepEqual(paymentTermsFromPo({ payment_terms: -3, payment_terms_label: 'Due end of next month' }, terms), { days: -3, label: 'Due end of next month' });
  assert.deepEqual(paymentTermsFromPo({ payment_terms: 45, payment_terms_label: 'Custom 45' }, terms), { days: 45, label: 'Custom 45' });
});
test('extraction: the date is converted from the printed text, the carriage is the sum of the listed charges', () => {
  assert.equal(parsePrintedDate('01.10.2026'), '2026-10-01'); assert.equal(parsePrintedDate('27/10/26'), '2026-10-27'); assert.equal(parsePrintedDate('12 Nov 2026'), '2026-11-12');
  assert.equal(parsePrintedDate('12-Nov-26'), '2026-11-12'); assert.equal(parsePrintedDate('November 12, 2026'), '2026-11-12'); assert.equal(parsePrintedDate('2026-01-14'), '2026-01-14');
  assert.equal(parsePrintedDate('11/25/2026'), '2026-11-25'); assert.equal(parsePrintedDate('31/02/2026'), null); assert.equal(parsePrintedDate('soon'), null); assert.equal(parsePrintedDate(null), null);
  const base = { invoice_number: '1', totals: { net: 28.88, vat: 8.77, carriage: 16.52, gross: 52.6 }, line_items: [], confidence: 0.9 };
  const e = normaliseExtraction({ ...base, invoice_date: '2026-01-10', invoice_date_raw: '01.10.2026', charges: [{ description: 'Carriage Net', amount: 14.95 }, { description: 'SUR02 Surcharge', amount: 1.38 }, { description: 'S1', amount: 0 }] });
  assert.equal(e.invoice_date, '2026-10-01'); assert.equal(e.totals.carriage, 16.33); assert.equal(e.charges.length, 2);
  assert.match(e.notes, /model wrote 2026-01-10/); assert.match(e.notes, /16\.33 = 14\.95 \+ 1\.38 \(the model wrote 16\.52\)/);
  const old = normaliseExtraction({ ...base, invoice_date: '2026-11-11' }); // no charges / raw date (older prompt): the model's values stand
  assert.equal(old.invoice_date, '2026-11-11'); assert.equal(old.totals.carriage, 16.52); assert.deepEqual(old.charges, []); assert.equal(old.notes, null);
  assert.equal(normaliseExtraction({ ...base, invoice_date: '2026-11-11', invoice_date_raw: 'see above', charges: [] }).invoice_date, '2026-11-11');
});

test('config defaults are safe (dry-run on)', () => {
  const c = loadConfig({});
  assert.equal(c.run.dryRun, true); assert.equal(c.matching.totalTolerance, 1); assert.equal(c.books.ratePerMin, 80);
  assert.equal(loadConfig({ DRY_RUN: 'false' }).run.dryRun, false);
});

test('smtp mailer: sends through the injected transport with from/to/cc/subject/html/text', async () => {
  const calls = [];
  const transport = { async sendMail(m) { calls.push(m); return { messageId: '<x@y>' }; } };
  const logs = [];
  const logger = { info: (e, d) => logs.push([e, d]), warn: (e) => logs.push([e]) };
  const m = createSmtpMailer({ smtp: { user: 'bot@example.test' }, logger, transport });
  await m.send({ to: ['fin@example.test'], cc: ['dev@example.test'], subject: 'S', html: '<b>h</b>', text: 't', from: '' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].from, 'bot@example.test');
  assert.deepEqual(calls[0].to, ['fin@example.test']);
  assert.deepEqual(calls[0].cc, ['dev@example.test']);
  assert.equal(calls[0].html, '<b>h</b>');
  assert.equal(logs[0][0], 'mail.sent');
});
test('smtp mailer: no recipients → nothing sent', async () => {
  const transport = { async sendMail() { throw new Error('must not be called'); } };
  const m = createSmtpMailer({ smtp: {}, logger: { warn() {}, info() {} }, transport });
  await m.send({ to: [], subject: 'S', html: '' });
});
test('config: MAIL_TRANSPORT=smtp requires SMTP_USER/SMTP_PASS and defaults REPORT_FROM to SMTP_USER', () => {
  const base = { BOOKS_ORG_ID: '1', BOOKS_CLIENT_ID: 'c', BOOKS_CLIENT_SECRET: 's', BOOKS_REFRESH_TOKEN: 'r', ANTHROPIC_API_KEY: 'k' };
  assert.throws(() => assertRuntimeConfig(loadConfig({ ...base, MAIL_TRANSPORT: 'smtp' })), /SMTP_USER, SMTP_PASS/);
  const cfg = assertRuntimeConfig(loadConfig({ ...base, MAIL_TRANSPORT: 'smtp', SMTP_USER: 'bot@example.test', SMTP_PASS: 'p' }));
  assert.equal(cfg.report.from, 'bot@example.test');
  assert.throws(() => assertRuntimeConfig(loadConfig({ ...base, SCAN_SINCE: '17/11/2026' })), /SCAN_SINCE must be an ISO date/);
  assert.equal(assertRuntimeConfig(loadConfig({ ...base, SCAN_SINCE: '2026-11-17' })).run.scanSince, '2026-11-17');
  assert.equal(assertRuntimeConfig(loadConfig({ ...base, SCAN_SINCE: '' })).run.scanSince, null);
  assert.equal(cfg.report.smtp.host, 'smtp.zoho.eu'); assert.equal(cfg.report.smtp.port, 465); assert.equal(cfg.report.smtp.secure, true);
  assert.throws(() => assertRuntimeConfig(loadConfig({ ...base, MAIL_TRANSPORT: 'pigeon' })), /MAIL_TRANSPORT/);
  assert.equal(loadConfig(base).report.transport, 'log');
  assert.doesNotThrow(() => assertRuntimeConfig(loadConfig(base)));
});
test('createMailer: picks smtp vs catalyst by config', () => {
  const logger = { info() {}, warn() {} };
  const smtpCfg = loadConfig({ MAIL_TRANSPORT: 'smtp', SMTP_USER: 'u', SMTP_PASS: 'p' });
  assert.equal(typeof createMailer({ config: smtpCfg, app: null, logger }).send, 'function');
  assert.equal(typeof createMailer({ config: loadConfig({ MAIL_TRANSPORT: 'catalyst' }), app: { email() { return {}; } }, logger }).send, 'function');
});
test('log mailer: sends nothing, writes the text report to stdout', async () => {
  const logs = []; const out = [];
  const orig = console.log; console.log = (s) => out.push(String(s));
  try {
    await createMailer({ config: loadConfig({}), app: null, logger: { info: (e, d) => logs.push([e, d]), warn() {} } })
      .send({ subject: 'AutoScan run', to: ['a@b.c'], html: '<b>x</b>', text: 'TEXT REPORT' });
  } finally { console.log = orig; }
  assert.equal(logs[0][0], 'mail.skipped');
  assert.ok(out.join('\n').includes('TEXT REPORT'));
});

test('logger: every level goes to stdout as one JSON line; errors of any shape are described', () => {
  const out = []; const sink = { log: (l) => out.push(l), warn: () => { throw new Error('stderr must not be used'); }, error: () => { throw new Error('stderr must not be used'); } };
  const log = createLogger({ sink, level: 'info' });
  const e = new Error('boom'); e.code = 'E1'; e.status = 429;
  log.error('x', { error: e }); log.warn('y', { error: { status: 400, data: { message: 'bad column' }, api_key: 'k' } }); log.info('z', { error: 'plain' });
  const [a, b, c] = out.map((l) => JSON.parse(l));
  assert.equal(a.lvl, 'error'); assert.equal(a.error.message, 'boom'); assert.equal(a.error.code, 'E1'); assert.equal(a.error.status, 429);
  assert.equal(b.lvl, 'warn'); assert.equal(b.error.status, 400); assert.ok(b.error.detail.includes('bad column')); assert.ok(!b.error.detail.includes('"k"'));
  assert.equal(c.error.message, 'plain');
  assert.equal(errorMessage(undefined), 'undefined'); assert.equal(errorMessage(new Error('m')), 'm');
  assert.ok(errorMessage({ status: 500, data: { x: 1 } }).includes('"x":1'));
  assert.deepEqual(Object.keys(describeError('s')), ['message']);
});
test('retry window: transient reasons (AI/Books/attach) are retried on the next run, others after RETRY_AFTER_HOURS', async () => {
  const store = new JsonFileStore();
  const t0 = new Date('2026-11-04T10:00:00Z');
  const row = (id, reason_code, status = 'EXCEPTION') => ({ document_id: id, file_name: id, status, reason_code, attempts: 1, last_attempt: t0.toISOString(), first_seen: t0.toISOString() });
  await store.upsert(row('ai', 'AI_ERROR')); await store.upsert(row('books', 'BOOKS_ERROR')); await store.upsert(row('att', 'ATTACH_FAILED', 'BILLED_NO_ATTACH'));
  await store.upsert(row('po', 'PO_NOT_FOUND')); await store.upsert(row('wb', null, 'WOULD_BILL')); await store.upsert(row('dup', 'DUPLICATE', 'DUPLICATE'));
  const at = (min) => new Date(t0.getTime() + min * 60000);
  const ids = (rows) => rows.map((r) => r.document_id).sort();
  // 30 min later: only the transient ones
  assert.deepEqual(ids(await store.listRetryCandidates({ olderThan: at(30 - 12 * 60), transientOlderThan: at(30), maxAttempts: 5, limit: 50 })), ['ai', 'att', 'books']);
  // 13 h later: everything retryable
  assert.deepEqual(ids(await store.listRetryCandidates({ olderThan: at(13 * 60 - 12 * 60), transientOlderThan: at(13 * 60), maxAttempts: 5, limit: 50 })), ['ai', 'att', 'books', 'po', 'wb']);
  // attempts cap still applies to transient ones
  assert.deepEqual(ids(await store.listRetryCandidates({ olderThan: at(30 - 12 * 60), transientOlderThan: at(30), maxAttempts: 1, limit: 50 })), []);
});

test('deploy re-check: held documents that used up their attempts are re-checked once after a deploy; the stamp is usable only when not after the run start', async () => {
  const { recheckStamp } = require('../src/pipeline/run');
  const store = new JsonFileStore();
  const t0 = new Date('2026-12-06T13:00:00Z');
  await store.upsert({ document_id: 'spent', file_name: 's.pdf', status: 'EXCEPTION', reason_code: 'LINE_UNMATCHED', attempts: 28, last_attempt: t0.toISOString(), first_seen: t0.toISOString() });
  await store.upsert({ document_id: 'dup', file_name: 'd.pdf', status: 'DUPLICATE', reason_code: 'DUPLICATE', attempts: 28, last_attempt: t0.toISOString(), first_seen: t0.toISOString() });
  const now = new Date('2026-12-14T09:00:00Z');
  const base = { olderThan: new Date(now - 6 * 3600000), transientOlderThan: now, maxAttempts: 28, limit: 50 };
  assert.deepEqual((await store.listRetryCandidates(base)).map((r) => r.document_id), [], 'attempts used up: no normal retry');
  const deploy = new Date('2026-12-14T08:30:00Z');
  assert.deepEqual((await store.listRetryCandidates({ ...base, recheckBefore: deploy })).map((r) => r.document_id), ['spent'], 'deploy re-check takes it once; a duplicate only when asked');
  assert.deepEqual((await store.listRetryCandidates({ ...base, recheckBefore: deploy, includeDuplicates: true })).map((r) => r.document_id).sort(), ['dup', 'spent'], 'with posted-duplicate removal on, duplicates left in the inbox are re-checked once too');
  await store.upsert({ document_id: 'spent', attempts: 29, last_attempt: new Date('2026-12-14T09:00:05Z').toISOString() });
  assert.deepEqual((await store.listRetryCandidates({ ...base, olderThan: new Date('2026-12-14T09:30:00Z'), recheckBefore: deploy })).map((r) => r.document_id), [], 'checked after the stamp: not again');
  assert.equal(recheckStamp(now, { recheckHeldBefore: deploy.toISOString() }).getTime(), deploy.getTime());
  assert.equal(recheckStamp(now, { recheckHeldBefore: '2026-12-15T00:00:00Z' }), null, 'future stamp ignored');
  assert.equal(recheckStamp(now, { recheckHeldBefore: 'soon' }), null); assert.equal(recheckStamp(now, { recheckHeldBefore: null }), null);
  // Catalyst: the re-check clause sits outside the attempts cap
  let sql = '';
  const cs = new CatalystStore({ app: { datastore: () => ({}), zcql: () => ({}) }, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  cs._query = async (q) => { sql = q; return []; };
  await cs.listRetryCandidates({ ...base, recheckBefore: deploy });
  assert.match(sql, /WHERE \(attempts < 28 AND .*\) OR \(\(status = 'EXCEPTION'.*\) AND last_attempt <= '2026-12-14 \d\d:30:00'\) ORDER BY/);
  await cs.listRetryCandidates({ ...base, recheckBefore: deploy, includeDuplicates: true });
  assert.match(sql, /OR \(status = 'DUPLICATE' AND reason_code = 'DUPLICATE'\)\) AND last_attempt <= /);
  await cs.listRetryCandidates(base);
  assert.doesNotMatch(sql, /\) OR \(\(status = 'EXCEPTION'.*ORDER BY/, 'no stamp, no re-check clause');
});

test('retry window: a PROCESSING claim older than the lock window (dead run) is retried; a fresh one is not', async () => {
  const store = new JsonFileStore();
  const t0 = new Date('2026-11-04T10:00:00Z');
  await store.upsert({ document_id: 'old', file_name: 'old.pdf', status: 'PROCESSING', attempts: 1, last_attempt: t0.toISOString(), first_seen: t0.toISOString() });
  await store.upsert({ document_id: 'fresh', file_name: 'fresh.pdf', status: 'PROCESSING', attempts: 1, last_attempt: new Date(t0.getTime() + 20 * 60000).toISOString(), first_seen: t0.toISOString() });
  const now = new Date(t0.getTime() + 25 * 60000);
  const args = { olderThan: new Date(now - 12 * 3600000), transientOlderThan: now, staleOlderThan: new Date(now - 15 * 60000), maxAttempts: 5, limit: 50 };
  assert.deepEqual((await store.listRetryCandidates(args)).map((r) => r.document_id), ['old']);
  assert.deepEqual((await store.listRetryCandidates({ ...args, staleOlderThan: undefined })).map((r) => r.document_id), [], 'without a stale window PROCESSING rows are never retried');
});

test('retry cutoff: the slack lets a document checked at 13:30:03 into the 19:30:01 run; never later than the run start', async () => {
  const silent = { warn() {} };
  const run = loadConfig({}).run;
  assert.equal(run.retrySlackMinutes, 5); assert.equal(run.recheckHeldBefore, null);
  const started = new Date('2026-11-26T19:30:01Z');
  const checked = new Date('2026-11-26T13:30:03Z');
  assert.ok(checked <= retryCutoff(started, run, silent), '6 h slot later, despite starting 2 s early');
  assert.ok(checked > retryCutoff(started, { ...run, retrySlackMinutes: 0 }, silent), 'without slack it waits for a later slot');
  assert.equal(retryCutoff(started, { ...run, retryAfterHours: 0 }, silent).getTime(), started.getTime(), 'slack never reaches past the run start');
  // the same through the store: the 19:30 run picks it up, the 19:00 run does not
  const store = new JsonFileStore();
  await store.upsert({ document_id: 'k', file_name: 'k.pdf', status: 'EXCEPTION', reason_code: 'LINE_UNMATCHED', attempts: 3, first_seen: checked.toISOString(), last_attempt: checked.toISOString() });
  const at = (iso) => store.listRetryCandidates({ olderThan: retryCutoff(new Date(iso), run, silent), maxAttempts: 28, limit: 20 });
  assert.equal((await at('2026-11-26T19:00:02Z')).length, 0);
  assert.equal((await at('2026-11-26T19:30:01Z')).length, 1);
});
test('retry cutoff: RECHECK_HELD_BEFORE re-checks everything held before the deploy, once; a future or invalid stamp is ignored', () => {
  const warned = []; const logger = { warn: (e, m) => warned.push(m.reason) };
  const run = loadConfig({ RECHECK_HELD_BEFORE: '2026-11-26T14:40:00Z' }).run;
  assert.equal(run.recheckHeldBefore, '2026-11-26T14:40:00Z');
  const cut = retryCutoff(new Date('2026-11-26T15:00:01Z'), run, logger);
  assert.equal(cut.toISOString(), '2026-11-26T14:40:00.000Z', 'the deploy time wins over the 6 h window');
  assert.ok(new Date('2026-11-26T13:30:03Z') <= cut, 'checked before the deploy → re-checked now');
  assert.ok(new Date('2026-11-26T15:00:03Z') > retryCutoff(new Date('2026-11-26T15:30:01Z'), run, logger), 're-checked after the deploy → back to the normal window');
  assert.equal(retryCutoff(new Date('2026-11-27T02:00:01Z'), run, logger).toISOString(), '2026-11-26T20:05:01.000Z', 'normal window once it is later than the stamp');
  assert.equal(retryCutoff(new Date('2026-11-26T14:00:00Z'), run, logger).toISOString(), '2026-11-26T08:05:00.000Z', 'a stamp in the future is ignored');
  assert.equal(retryCutoff(new Date('2026-11-26T15:00:00Z'), { ...run, recheckHeldBefore: 'yesterday' }, logger).toISOString(), '2026-11-26T09:05:00.000Z', 'not a date → ignored');
  assert.deepEqual(warned, ['in the future', 'not a date']);
  assert.equal(loadConfig({ RECHECK_HELD_BEFORE: 'off' }).run.recheckHeldBefore, null);
});

test('bill adjustment: the bill carries the invoice total — difference to the PO-priced template goes into `adjustment`', () => {
  const template = { vendor_id: 'v', date: '2026-11-03', purchaseorder_ids: ['p'], total: 248.4, line_items: [{ purchaseorder_item_id: 'a', item_id: 'i', name: 'n', account_id: 'acc', quantity: 4, rate: 51.75 }] };
  const p = buildBillPayload({ template, invoiceNumber: 'INV-1', invoiceDate: '2026-11-03', invoiceGross: 248.95, adjustToInvoice: true });
  assert.equal(p.adjustment, 0.55); assert.match(p.adjustment_description, /INV-1/);
  assert.equal(buildBillPayload({ template, invoiceNumber: 'INV-1', invoiceGross: 248.4, adjustToInvoice: true }).adjustment, undefined, 'exact match → no adjustment');
  assert.equal(buildBillPayload({ template, invoiceNumber: 'INV-1', invoiceGross: 248.404, adjustToInvoice: true }).adjustment, undefined, 'below a penny → none');
  assert.equal(buildBillPayload({ template, invoiceNumber: 'INV-1', invoiceGross: 247.9, adjustToInvoice: true }).adjustment, -0.5, 'negative adjustment allowed');
  assert.equal(buildBillPayload({ template, invoiceNumber: 'INV-1', invoiceGross: 248.95, adjustToInvoice: false }).adjustment, undefined, 'disabled');
  assert.equal(billAdjustment({ template, invoiceGross: 248.95, adjustToInvoice: true, quantities: { a: 2 } }), 0, 'partial bills: not adjusted here');
  assert.equal(billAdjustment({ template: {}, invoiceGross: 10, adjustToInvoice: true }), 0, 'no template total → none');
});
test('config defaults: £1 tolerance, 6 h retry window, 28 attempts, adjustment on', () => {
  const c = loadConfig({});
  assert.equal(c.matching.totalTolerance, 1); assert.equal(c.matching.billAdjustToInvoice, true);
  assert.equal(c.run.retryAfterHours, 6); assert.equal(c.run.maxAttempts, 28);
});

test('prompt: the Books PO format is rendered from config and changes the prompt version', () => {
  assert.equal(renderPrompt('x {{PO_EXAMPLE}} y {{UNKNOWN}}', { PO_EXAMPLE: 'PR-00123' }), 'x PR-00123 y {{UNKNOWN}}');
  assert.ok(loadPrompt().includes('{{PO_EXAMPLE}}'), 'template keeps the placeholder');
  const mk = (ex) => createExtractor({ client: {}, config: loadConfig({ PO_PREFIX: 'PR-', PO_PAD_WIDTH: '5' }).claude, logger: {}, poExample: ex });
  assert.notEqual(mk('PR-00123').promptVersion, mk('PO-00235').promptVersion);
  assert.equal(loadConfig({ PO_PREFIX: 'PR-', PO_PAD_WIDTH: '5' }).matching.poExample, 'PR-00235');
  assert.equal(loadConfig({ PO_EXAMPLE: 'PR-00123' }).matching.poExample, 'PR-00123');
});

test('dayRange: London day boundaries across BST and GMT', () => {
  const bst = dayRange(new Date('2026-07-15T23:30:00Z'), 'Europe/London'); // 00:30 on 16 Jul in London
  assert.equal(bst.ymd, '2026-07-16'); assert.equal(bst.since.toISOString(), '2026-07-15T23:00:00.000Z'); assert.equal(bst.until.toISOString(), '2026-07-16T23:00:00.000Z'); assert.equal(bst.hour, 0);
  const gmt = dayRange(new Date('2026-11-04T17:05:00Z'), 'Europe/London');
  assert.equal(gmt.ymd, '2026-11-04'); assert.equal(gmt.since.toISOString(), '2026-11-04T00:00:00.000Z'); assert.equal(gmt.hour, 17); assert.match(gmt.label, /4 Nov 2026/);
});
function dailyFixture() {
  const day = dayRange(new Date('2026-11-04T17:05:00Z'));
  const docs = [
    { document_id: '1', file_name: 'a.pdf', status: 'BILLED', vendor_name: 'Acme', invoice_number: 'INV-1', invoice_date: '2026-11-03', po_id: 'p1', po_number: 'PR-00123', bill_id: 'b1', bill_number: 'INV-1', invoice_gross: 120.5, first_seen: '2026-11-04T09:00:00.000Z', last_attempt: '2026-11-04T09:00:00.000Z' },
    { document_id: '2', file_name: 'cn.pdf', status: 'CREDITED', vendor_name: 'Acme', invoice_number: 'CN-9', invoice_date: '2026-11-04', po_id: 'p1', po_number: 'PR-00123', credit_id: 'vc1', credit_number: 'CN-9', invoice_gross: 36, first_seen: '2026-11-04T10:00:00.000Z', last_attempt: '2026-11-04T10:00:00.000Z' },
    { document_id: '3', file_name: 'dup.pdf', status: 'DUPLICATE', vendor_name: 'Acme', invoice_number: 'INV-1', bill_id: 'b1', bill_number: 'INV-1', first_seen: '2026-11-04T11:00:00.000Z', last_attempt: '2026-11-04T11:00:00.000Z' },
    { document_id: '4', file_name: 'mm.pdf', status: 'EXCEPTION', reason_code: 'TOTAL_MISMATCH', reason_text: 'invoice 259.20 vs PO 253.80, diff 5.40', vendor_name: 'Bolt', invoice_number: 'INV-4', po_id: 'p4', po_number: 'PR-00150', invoice_gross: 259.2, first_seen: '2026-11-01T09:00:00.000Z', last_attempt: '2026-11-04T12:00:00.000Z' },
  ];
  const open = [docs[3], { document_id: '5', file_name: 'old.pdf', status: 'EXCEPTION', reason_code: 'PO_NOT_FOUND', reason_text: 'ref "123" not found', vendor_name: 'Cog', invoice_number: 'INV-5', invoice_gross: 10, first_seen: '2026-10-30T09:00:00.000Z', last_attempt: '2026-11-03T12:00:00.000Z' }];
  const runs = [{ run_id: 'r1', started: '2026-11-04T09:00:00.000Z', books_calls: 40, claude_calls: 3, est_cost_usd: 0.003 }, { run_id: 'r2', started: '2026-11-04T12:00:00.000Z', books_calls: 10, claude_calls: 1, est_cost_usd: 0.001 }];
  return { day, docs, open, runs };
}
test('daily report: KPIs, sections, links and the unlinked-credit warning', () => {
  const { day, docs, open, runs } = dailyFixture();
  const config = loadConfig({ BOOKS_ORG_ID: 'org', DRY_RUN: 'false', REPORT_TO: 'fin@example.test' });
  const r = buildDailyReport({ day, docs, open, runs, config });
  assert.match(r.subject, /^AutoScan daily — .*4 Nov 2026: 1 bills, 1 credit, 2 need attention$/);
  assert.deepEqual(r.counts, { billed: 1, credited: 1, attention: 2, duplicates: 1, new: 3 });
  assert.ok(r.html.includes('#/bills/b1') && r.html.includes('#/purchaseorders/p1') && r.html.includes('#/vendorcredits/vc1'));
  assert.ok(r.html.includes('not linked to any bill'), 'credit without a bill is flagged');
  assert.ok(r.html.indexOf('Total mismatch') < r.html.indexOf('PO not found'), 'mismatches before missing POs');
  assert.ok(r.html.includes('3 days') && r.html.includes('5 days'), 'waiting time per open item');
  assert.ok(r.html.includes('50 Zoho Books API calls') && r.html.includes('4 AI reads') && r.html.includes('$0.004'));
  assert.ok(!r.html.includes('DRY-RUN'));
  assert.ok(r.text.includes('BILLS CREATED') && r.text.includes('NOT linked to any bill'));
  assert.deepEqual(r.to, ['fin@example.test']);
  const dry = buildDailyReport({ day, docs: docs.map((d) => (d.status === 'BILLED' ? { ...d, status: 'WOULD_BILL' } : d)), open, runs, config: loadConfig({ BOOKS_ORG_ID: 'org' }) });
  assert.match(dry.subject, /DRY-RUN/); assert.ok(dry.html.includes('Would be billed today'));
});
test('daily report: a billed document shows the note stored with it (matched by value → the code to add)', () => {
  const { day, docs, open, runs } = dailyFixture();
  docs[0] = { ...docs[0], reason_code: null, reason_text: 'SN1200WH: no Supplier Reference / MPN on PO line "Stair Nosing" — matched by value (22 × 5.80); add Supplier Reference SN1200WH to the item' };
  const r = buildDailyReport({ day, docs, open, runs, config: loadConfig({ BOOKS_ORG_ID: 'org', DRY_RUN: 'false' }) });
  assert.ok(r.html.includes('Note: SN1200WH: no Supplier Reference / MPN on PO line &quot;Stair Nosing&quot; — matched by value'), 'note under the bill row');
  assert.ok(r.text.includes('| note: SN1200WH: no Supplier Reference'));
  assert.equal(r.counts.attention, 2, 'a note is not an exception');
});
test('daily trigger: not before the hour, once per day, marker in run_log, force/explicit override', async () => {
  const store = new JsonFileStore();
  const { docs, open } = dailyFixture();
  for (const d of [...docs, ...open]) await store.upsert(d);
  await store.recordRun({ run_id: 'r1', started: '2026-11-04T09:00:00.000Z', finished: '2026-11-04T09:00:10.000Z', status: 'DONE', books_calls: 40, claude_calls: 3, est_cost_usd: 0.003 });
  const sent = []; const mailer = { async send(r) { sent.push(r); } };
  const logger = { info() {}, warn() {}, error() {} };
  const config = loadConfig({ BOOKS_ORG_ID: 'org', DRY_RUN: 'false', DAILY_REPORT_HOUR: '17' });
  assert.equal((await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-04T16:59:00Z') })).reason, 'too_early');
  const first = await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-04T17:05:00Z') });
  assert.equal(first.sent, true); assert.equal(sent.length, 1); assert.equal(first.counts.billed, 1);
  assert.ok(await store.getRunById('daily_2026-11-04'), 'marker written');
  assert.equal((await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-04T18:05:00Z') })).reason, 'already_sent');
  assert.equal((await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-04T18:05:00Z'), explicit: true, force: true })).sent, true);
  assert.equal(sent.length, 2);
  // explicit ignores the hour; disabled config never sends implicitly
  assert.equal((await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-05T08:00:00Z'), explicit: true })).sent, true);
  assert.equal((await sendDailyReportIfDue({ config: loadConfig({ BOOKS_ORG_ID: 'org', DAILY_REPORT_HOUR: 'off' }), store, mailer, logger, now: new Date('2026-11-06T20:00:00Z') })).reason, 'disabled');
  // the marker row is never RUNNING, so it cannot block the run lock
  assert.equal((await store.getActiveRun({ staleMinutes: 15, now: new Date('2026-11-04T17:06:00Z').getTime() })), null);
});

test('daily digest window: from the previous digest to now — a bill created after yesterday\'s digest is in today\'s', async () => {
  const store = new JsonFileStore();
  const sent = []; const mailer = { async send(r) { sent.push(r); } };
  const logger = { info() {}, warn() {}, error() {} };
  const config = loadConfig({ BOOKS_ORG_ID: 'org', DRY_RUN: 'false', DAILY_REPORT_HOUR: '17' });
  const bill = (id, at) => ({ document_id: id, file_name: `${id}.pdf`, status: 'BILLED', vendor_name: 'Acme', invoice_number: `INV-${id}`, bill_id: `b-${id}`, invoice_gross: 10, first_seen: at, last_attempt: at });
  await store.upsert(bill('morning', '2026-11-26T07:00:03.000Z'));
  const d1 = await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-26T17:00:03Z') });
  assert.equal(d1.counts.billed, 1);
  assert.ok(sent[0].html.includes('Bills created today'), 'first digest ever: from midnight');
  await store.upsert(bill('evening', '2026-11-26T19:30:02.000Z')); // a run after the digest, same day
  await store.upsert(bill('next', '2026-11-27T07:00:03.000Z'));
  const d2 = await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-27T17:00:02Z') });
  assert.equal(d2.counts.billed, 2, 'yesterday evening + this morning');
  assert.ok(d2.report.text.includes('INV-evening') && d2.report.text.includes('INV-next') && !d2.report.text.includes('INV-morning'));
  assert.ok(d2.report.html.includes('Bills created since Thu 26 Nov, 17:00'));
  // a forced re-send the same day covers the same window, never only "since this morning's re-send"
  const again = await sendDailyReportIfDue({ config, store, mailer, logger, now: new Date('2026-11-27T18:00:00Z'), explicit: true, force: true });
  assert.equal(again.counts.billed, 2);
});
test('digest period: no previous digest → today from midnight; a previous one → since it; an unusable one → midnight', () => {
  const now = new Date('2026-11-27T17:00:02Z');
  const first = digestPeriod({ now, timeZone: 'Europe/London' });
  assert.equal(first.since.toISOString(), '2026-11-27T00:00:00.000Z'); assert.equal(first.periodText, 'today'); assert.equal(first.until.toISOString(), now.toISOString());
  const next = digestPeriod({ now, timeZone: 'Europe/London', previousSentAt: '2026-11-26T17:00:03.000Z' });
  assert.equal(next.since.toISOString(), '2026-11-26T17:00:03.000Z'); assert.equal(next.periodText, 'since Thu 26 Nov, 17:00'); assert.equal(next.ymd, '2026-11-27');
  assert.equal(digestPeriod({ now, previousSentAt: '2026-11-28T00:00:00Z' }).periodText, 'today', 'a marker in the future is not used');
  assert.equal(digestPeriod({ now, previousSentAt: 'garbage' }).periodText, 'today');
});

test('store errors: SDK objects with getter-only code/message and plain-string rejections are wrapped, never mutated', () => {
  class SdkErr extends Error { constructor(info) { super(info.message); this.errorInfo = info; } get code() { return this.errorInfo.code; } get message() { return this.errorInfo.message; } }
  const sdk = new SdkErr({ code: 'request_failure', message: 'socket hang up' });
  const w = wrapStoreError(sdk);
  assert.equal(w.code, 'request_failure'); assert.equal(w.message, 'socket hang up'); assert.equal(w.cause, sdk); assert.equal(isTransientStoreError(w), true);
  const s = wrapStoreError('Request failed with status 500 and code : INTERNAL , message : boom');
  assert.equal(s.code, 'HTTP_500'); assert.equal(s.status, 500); assert.equal(isTransientStoreError(s), true);
  const v = wrapStoreError('Request failed with status 400 and code : INVALID_VALUE , message : bad column');
  assert.equal(isTransientStoreError(v), false); assert.match(v.message, /bad column/);
  const plain = wrapStoreError({ status: 'failure', data: { message: 'x' } });
  assert.match(plain.message, /"message":"x"/); assert.equal(plain.code, 'CATALYST_DS');
});
test('store writes: a transient failure is retried, a permanent one is not', async () => {
  const logs = [];
  const logger = { debug() {}, info() {}, warn: (m, d) => logs.push(['warn', m, d]), error: (m, d) => logs.push(['error', m, d]) };
  const store = new CatalystStore({ app: { datastore: () => ({}), zcql: () => ({}) }, logger });
  let n = 0;
  const res = await store._write('update', async () => { n++; if (n < 3) throw 'Request failed with status 503 and code : UNAVAILABLE , message : later'; return { ROWID: '1' }; }, { x: 1 }, { backoffMs: 1 });
  assert.equal(res.ROWID, '1'); assert.equal(n, 3); assert.equal(logs.filter((l) => l[1] === 'store.write_retry').length, 2);
  let m = 0;
  await assert.rejects(() => store._write('update', async () => { m++; throw 'Request failed with status 400 and code : INVALID , message : nope'; }, {}, { backoffMs: 1 }), /nope/);
  assert.equal(m, 1, 'no retry on a 400');
  let k = 0;
  await assert.rejects(() => store._write('update', async () => { k++; throw 'Request failed with status 500 and code : X , message : down'; }, {}, { attempts: 2, backoffMs: 1 }), /down/);
  assert.equal(k, 2, 'gives up after the configured attempts');
});

test('CatalystStore: a cleared reason is written as empty string so the update overwrites the old value', async () => {
  const { CatalystStore, DOCUMENT_FIELDS } = require('../src/state/store');
  const calls = [];
  const app = { zcql: () => ({}), datastore: () => ({ table: () => ({ updateRow: async (row) => { calls.push(row); return { ROWID: 123, MODIFIEDTIME: 'x' }; } }) }) };
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const store = new CatalystStore({ app, logger });
  store.rowIds.set('doc1', '123');
  await store.upsert({ document_id: 'doc1', status: 'BILLED', reason_code: null, reason_text: null, bill_id: 'b1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reason_code, '');
  assert.equal(calls[0].reason_text, '');
  assert.equal(calls[0].bill_id, 'b1');
  assert.ok(!('vendor_id' in calls[0]), 'undefined fields are still omitted from the update');
  assert.ok(DOCUMENT_FIELDS.includes('reason_code'));
  const back = store._fromRow({ document_id: 'doc1', status: 'BILLED', reason_code: '', reason_text: '', attempts: '2' }, []);
  assert.equal(back.reason_code, null);
  assert.equal(back.reason_text, null);
  assert.equal(back.attempts, 2);
});

test('profiles: Development uses the plain variables; Production uses PROD_ overrides, inherits shared keys, never inherits the sandbox-only ones', () => {
  const { profileOf } = require('../src/config');
  assert.equal(profileOf('Production'), 'production'); assert.equal(profileOf('production'), 'production');
  assert.equal(profileOf('Development'), 'sandbox'); assert.equal(profileOf(undefined), 'sandbox'); assert.equal(profileOf('staging'), 'sandbox');

  const env = {
    BOOKS_ORG_ID: '111', BOOKS_CLIENT_ID: 'c', BOOKS_CLIENT_SECRET: 's', BOOKS_REFRESH_TOKEN: 'r', ANTHROPIC_API_KEY: 'k',
    DRY_RUN: 'false', CARRIAGE_ITEM_ID: 'sandbox-item', CARRIAGE_ACCOUNT_ID: 'sandbox-account', BOOKS_APP_BASE: 'https://books.zoho.eu/app/111', PO_PAD_WIDTH: '5', TOTAL_TOLERANCE: '1', REPORT_TO: 'dev@example.test',
    PROD_BOOKS_ORG_ID: '999', PROD_SCAN_SINCE: '2026-11-17T14:00:00Z', PROD_PO_PAD_WIDTH: '6', PROD_REPORT_TO: 'finance@example.test', PROD_TOTAL_TOLERANCE: '',
  };
  const dev = assertRuntimeConfig(loadConfig(env, { environment: 'Development' }));
  assert.equal(dev.profile, 'sandbox'); assert.equal(dev.books.orgId, '111'); assert.equal(dev.run.dryRun, false);
  assert.equal(dev.run.scanSince, null); assert.equal(dev.matching.carriageItemId, 'sandbox-item'); assert.deepEqual(dev.report.to, ['dev@example.test']);
  assert.equal(assertRuntimeConfig(loadConfig(env)).profile, 'sandbox', 'no environment given (local scripts) → sandbox');

  const prod = assertRuntimeConfig(loadConfig(env, { environment: 'Production' }));
  assert.equal(prod.profile, 'production'); assert.equal(prod.books.orgId, '999');
  assert.equal(prod.run.dryRun, true, 'DRY_RUN=false of the sandbox is never inherited');
  assert.equal(prod.matching.carriageItemId, '', 'the sandbox carriage item does not exist in production'); assert.equal(prod.matching.carriageAccountId, '', 'nor does the sandbox account');
  assert.match(prod.report.booksAppBase, /\/app\/999$/, 'report links point at the production organisation');
  assert.equal(prod.run.scanSince, '2026-11-17T14:00:00Z'); assert.deepEqual(prod.report.to, ['finance@example.test']);
  assert.equal(prod.matching.totalTolerance, 1, 'an empty PROD_ value inherits the shared one');
  assert.equal(prod.books.clientId, 'c', 'shared credentials are inherited');

  const live = assertRuntimeConfig(loadConfig({ ...env, PROD_DRY_RUN: 'false', PROD_CARRIAGE_ACCOUNT_ID: 'prod-freight' }, { environment: 'Production' }));
  assert.equal(live.run.dryRun, false); assert.equal(live.matching.carriageAccountId, 'prod-freight'); assert.equal(live.matching.carriageItemId, '');

  const noProd = { ...env }; delete noProd.PROD_BOOKS_ORG_ID; delete noProd.PROD_SCAN_SINCE;
  assert.throws(() => assertRuntimeConfig(loadConfig(noProd, { environment: 'Production' })), /PROD_BOOKS_ORG_ID.*PROD_SCAN_SINCE/, 'production refuses to start on the sandbox set');
  assert.throws(() => assertRuntimeConfig(loadConfig({ ...env, PROD_BOOKS_ORG_ID: '111' }, { environment: 'Production' })), /sandbox organisation/);
  assert.throws(() => assertRuntimeConfig(loadConfig({ ...env, PROD_SCAN_SINCE: '17/11/2026' }, { environment: 'Production' })), /PROD_SCAN_SINCE must be an ISO date/);
});

test('credit note lines: the unit price comes from the line total when the printed price is per another measure', () => {
  const { buildCreditLines, creditLineRate } = require('../src/pipeline/creditNote');
  // printed per litre: 5 L tin at 12.88/L, line total 64.40 → 64.40 per tin
  assert.equal(creditLineRate({ quantity: 1, unit_price: 12.88, line_total: 64.40 }, 1), 64.40);
  // 20 L tins, 2 × (16.14/L × 20) = 645.60 → 322.80 per tin
  assert.equal(creditLineRate({ quantity: 2, unit_price: 16.14, line_total: 645.60 }, 2), 322.80);
  // a price that multiplies up is kept as printed (penny rounding tolerated)
  assert.equal(creditLineRate({ quantity: 3, unit_price: 10, line_total: 30 }, 3), 10);
  assert.equal(creditLineRate({ quantity: 3, unit_price: 3.333, line_total: 10 }, 3), 3.333);
  // no printed price → from the line total; no line total → the printed price; neither → no line
  assert.equal(creditLineRate({ quantity: 4, line_total: 20 }, 4), 5);
  assert.equal(creditLineRate({ quantity: 2, unit_price: 7.5 }, 2), 7.5);
  assert.equal(creditLineRate({ quantity: 1 }, 1), null);
  // negative amounts on a credit note are read as positive
  assert.equal(creditLineRate({ quantity: 1, unit_price: -12.88, line_total: -64.40 }, 1), 64.40);

  const po = { purchaseorder_number: 'PO-00123', line_items: [{ item_id: 'i1', sku: 'TIN-5L', name: 'Coating 5L', account_id: 'a1', tax_id: 't1' }] };
  const lines = buildCreditLines({ po, extraction: { line_items: [
    { mpn: 'TIN-5L', description: 'Coating 5 L', quantity: 1, unit_price: 12.88, line_total: 64.40 },
    { mpn: 'OTHER-20L', description: 'Other 20 L', quantity: 2, unit_price: 16.14, line_total: 645.60 },
  ], totals: {} } });
  assert.deepEqual(lines.map((l) => [l.quantity, l.rate]), [[1, 64.40], [2, 322.80]]);
  assert.equal(lines.reduce((s, l) => s + l.quantity * l.rate, 0), 710.00, 'the credit adds up to the printed net');
});

/** A Books client whose Documents endpoint answers from `pages` (an object by page number, or a function of it). */
function pagedClient(pages, inboxPageSize = 2) {
  const fetchImpl = async (url) => {
    const body = typeof pages === 'function' ? pages(Number(new URL(url).searchParams.get('page'))) : pages[Number(new URL(url).searchParams.get('page'))];
    return { status: 200, ok: true, async json() { return body; }, async text() { return ''; } };
  };
  return createBooksClient({ config: { dc: 'eu', orgId: 'org', ratePerMin: 6000000, inboxPageSize, maxRetries: 0 }, tokenProvider: { async getAccessToken() { return 't'; }, invalidate() {} }, logger: {}, fetchImpl });
}
const doc = (n) => ({ document_id: String(n), file_name: `${n}.pdf` });

test('books client: the inbox scan returns every page', async () => {
  const client = pagedClient({ 1: { documents: [doc(1), doc(2)], page_context: { has_more_page: true } }, 2: { documents: [doc(3)], page_context: { has_more_page: false } } });
  assert.deepEqual((await client.listAllInboxDocuments()).map((d) => d.document_id), ['1', '2', '3']);
});

test('books client: a short page without page_context is the whole inbox', async () => {
  assert.equal((await pagedClient({ 1: { documents: [doc(1)] } }).listAllInboxDocuments()).length, 1);
});

test('books client: an inbox scan that cannot be shown to be complete throws instead of returning a partial list', async () => {
  const incomplete = { code: 'BOOKS_SCAN_INCOMPLETE' };
  await assert.rejects(pagedClient({ 1: { documents: [], page_context: { has_more_page: true } } }).listAllInboxDocuments(), incomplete, 'empty page while more are reported');
  await assert.rejects(pagedClient({ 1: { documents: [doc(1), doc(2)] } }).listAllInboxDocuments(), incomplete, 'full page and no page_context');
  await assert.rejects(pagedClient(() => ({ documents: [doc(1)], page_context: { has_more_page: true } })).listAllInboxDocuments(), incomplete, 'page cap reached');
});

test('Catalyst store: closing a row updates only its status and reason, by the exact ROWID', async () => {
  const ROWID = '34567890123456789'; const writes = [];
  const app = { zcql: () => ({ async executeZCQLQuery() { return [{ document_state: { ROWID, document_id: 'gone' } }]; } }), datastore: () => ({ table: () => ({ async updateRow(r) { writes.push(r); return { ROWID: Number(ROWID) }; }, async insertRow() { throw new Error('must not insert'); } }) }) };
  const cs = new CatalystStore({ app, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  await cs.upsert({ document_id: 'gone', status: 'CLOSED', reason_code: 'LEFT_INBOX', reason_text: 'x' });
  assert.deepEqual(writes, [{ ROWID, document_id: 'gone', status: 'CLOSED', reason_code: 'LEFT_INBOX', reason_text: 'x' }]);
});
