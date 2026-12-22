'use strict';

/**
 * Central configuration. Every tunable lives here and comes from environment
 * variables (Catalyst env vars in production, .env locally). No literals
 * elsewhere in the code base.
 */

function bool(v, def) {
  if (v === undefined || v === null || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}
function num(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function list(v, def = []) {
  if (!v) return def;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Environment profiles. The SAME variable set is deployed to both Catalyst environments; the function picks its profile
 * from the environment Catalyst reports at run time (never from a variable — that would be identical in both):
 *
 *   Development → the plain variables (the Books sandbox organisation)
 *   Production  → PROD_<NAME> when it is set, otherwise <NAME> — except PROD_ONLY below, which are never inherited
 *                 from the sandbox set: without a PROD_ value they are simply unset (DRY_RUN → true, i.e. safe).
 */
const PROD_PREFIX = 'PROD_';
const PROD_ONLY = ['BOOKS_ORG_ID', 'BOOKS_APP_BASE', 'DRY_RUN', 'SCAN_SINCE', 'CARRIAGE_ITEM_ID', 'CARRIAGE_ACCOUNT_ID']; // ids belong to one organisation

function profileOf(environment) {
  return String(environment || '').trim().toLowerCase() === 'production' ? 'production' : 'sandbox';
}
function resolveEnv(env, profile) {
  if (profile !== 'production') return env;
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith(PROD_PREFIX) && !PROD_ONLY.includes(k)) out[k] = v;
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith(PROD_PREFIX) && v !== undefined && v !== null && String(v) !== '') out[k.slice(PROD_PREFIX.length)] = v;
  }
  return out;
}

/**
 * @param {object} rawEnv                 process.env (or a plain object in tests)
 * @param {object} [opts]
 * @param {string} [opts.environment]     the Catalyst environment name ("Development" | "Production"); anything else = sandbox
 */
function loadConfig(rawEnv = process.env, { environment } = {}) {
  const profile = profileOf(environment);
  const env = resolveEnv(rawEnv, profile);
  const cfg = {
    profile, // 'sandbox' | 'production'
    environment: environment || null,
    sandboxOrgId: rawEnv.BOOKS_ORG_ID || '',

    // --- Zoho Books ---------------------------------------------------------
    books: {
      dc: env.BOOKS_DC || 'eu', // eu | com | in | com.au ...
      orgId: env.BOOKS_ORG_ID || '',
      clientId: env.BOOKS_CLIENT_ID || '',
      clientSecret: env.BOOKS_CLIENT_SECRET || '',
      refreshToken: env.BOOKS_REFRESH_TOKEN || '',
      ratePerMin: num(env.BOOKS_RATE_PER_MIN, 80), // org cap is 100/min
      maxRetries: num(env.BOOKS_MAX_RETRIES, 3),
      inboxPageSize: num(env.BOOKS_INBOX_PAGE_SIZE, 200),
    },

    // --- Claude -------------------------------------------------------------
    claude: {
      apiKey: env.ANTHROPIC_API_KEY || '',
      // Set to the current Haiku id from https://platform.claude.com/docs/en/about-claude/models
      model: env.CLAUDE_MODEL || 'claude-haiku-5-5',
      fallbackModel: env.CLAUDE_FALLBACK_MODEL || '', // e.g. a Sonnet id; '' = disabled
      fallbackBelowConfidence: num(env.CLAUDE_FALLBACK_BELOW_CONFIDENCE, 0), // 0 = never
      maxOutputTokens: num(env.CLAUDE_MAX_OUTPUT_TOKENS, 6000), // a 16-line invoice needs ~1,500; only used tokens are billed
      timeoutMs: num(env.CLAUDE_TIMEOUT_MS, 60000),
      maxRetries: num(env.CLAUDE_MAX_RETRIES, 2),
      pageCap: num(env.CLAUDE_PAGE_CAP, 6),
      promptCache: bool(env.CLAUDE_PROMPT_CACHE, true),
    },

    // --- Matching -----------------------------------------------------------
    matching: {
      totalTolerance: num(env.TOTAL_TOLERANCE, 1.0), // GBP — business rule: £1 on the invoice total
      billAdjustToInvoice: bool(env.BILL_ADJUST_TO_INVOICE, true), // the bill carries the invoice total, not the PO's: difference goes into Books' `adjustment`
      confidenceThreshold: num(env.CONFIDENCE_THRESHOLD, 0.75),
      poPrefix: env.PO_PREFIX || 'PO-',
      poPadWidth: num(env.PO_PAD_WIDTH, 5), // PO-00235
      legacyPrefixes: list(env.PO_LEGACY_PREFIXES, ['IPO/', 'IPO ', 'IPO-']),
      poExample: env.PO_EXAMPLE || `${env.PO_PREFIX || 'PO-'}${'235'.padStart(num(env.PO_PAD_WIDTH, 5), '0')}`, // shown to the model as "the Books format", e.g. PR-00123
      compareAgainstRemaining: bool(env.MATCH_AGAINST_REMAINING, true),
      phase2Enabled: bool(env.PHASE2_ENABLED, false),
      // --- Phase 2: line-level matching
      // Price policy: a unit price BELOW the PO by up to 5% is billed at the invoice price; any price ABOVE the
      // PO goes to review. Both limits are per line, as % of the PO unit price; the GBP floor only absorbs penny rounding.
      linePriceTolerancePct: num(env.LINE_PRICE_TOLERANCE_PCT, 5), // allowed % below the PO unit price
      linePriceToleranceUpPct: num(env.LINE_PRICE_TOLERANCE_UP_PCT, 0), // allowed % above the PO unit price (0 = any increase → review)
      linePriceToleranceAbs: num(env.LINE_PRICE_TOLERANCE_ABS, 0.01), // GBP rounding guard, both directions
      supplierRefLabel: env.SUPPLIER_REF_LABEL || 'Supplier Reference', // item custom field printed on the PO
      // Carriage on a bill whose PO has no carriage line: the carriage item when the organisation has ONE for all
      // suppliers, otherwise the freight account (per-supplier carriage items all post there), otherwise the first line's account.
      carriageItemId: env.CARRIAGE_ITEM_ID || '',
      carriageAccountId: env.CARRIAGE_ACCOUNT_ID || '',
      carriageRuleLabel: env.CARRIAGE_RULE_LABEL || 'Carriage Rule', // vendor custom fields
      priceRuleLabel: env.PRICE_RULE_LABEL || 'Price Rule', // vendor dropdown: Standard / Accept Below PO Price / Accept Any Price Difference
      carriageToleranceLabel: env.CARRIAGE_TOLERANCE_LABEL || 'Carriage Tolerance',
      defaultCarriageRule: env.DEFAULT_CARRIAGE_RULE || 'Zero',
      // Carriage policy. Carriage invoiced at or below the PO's carriage is accepted under every vendor rule
      // and billed as invoiced (none invoiced → the PO's carriage line stays open for a separate carriage invoice); the
      // vendor rule decides only about carriage ABOVE the PO. false = the rule applies in both directions, as before.
      carriageBelowPoOk: bool(env.CARRIAGE_BELOW_PO_OK, true),
      // A product surcharge ("PRODUCT SURCHARGE 5%", "Order Surcharge") is part of the product price: spread over the
      // product lines before the price check. false = it counts as carriage, as before.
      surchargeInPrice: bool(env.SURCHARGE_IN_PRICE, true),
      // An invoice line with no code match may take the ONE open PO line without a supplier code that has the same
      // unit price and enough quantity (descriptions must share a word); anything ambiguous goes to review.
      lineValueFallback: bool(env.LINE_VALUE_FALLBACK, true),
      // Wider value matching: the price anywhere inside the line price rule (not only to the penny); an item that has a
      // supplier code may be taken when the invoice line carries no code or a different one (colour/variant codes); a
      // single product line on the invoice and on the PO needs no shared word. false = the narrow rule above.
      lineValueFallbackWide: bool(env.LINE_VALUE_FALLBACK_WIDE, true),
      // Pack ↔ each: the supplier's price per item may be rounded to the penny — allowed up to this much per item
      // (0.005 = half a penny: 25 × 4.69 = 117.25 is a pack of 25 at 117.29). 0 = the same money to the penny, as before.
      packRoundingPerItem: num(env.PACK_ROUNDING_PER_ITEM, 0.005),
      // A kit the PO orders as one line, invoiced as its separate parts: the invoice lines that match nothing else are
      // billed as the kit when together they make up the kit line still open on the PO (usual price rule, one candidate).
      kitRule: bool(env.KIT_RULE, true),
      // Extends the kit rule: separately priced components (base + hardener of a two-pack product) are billed as their
      // PO line when it is named as two pack / 2K / complete unit or shares a word with the components; several such
      // products per invoice. false = only PO lines named as a kit, one per invoice.
      componentRule: bool(env.COMPONENT_RULE, true),
      // A document whose supplier invoice number is already a bill for that vendor WITH THE SAME TOTAL (posted by hand,
      // or from another copy) leaves the inbox: attached to that bill first when it has no PDF. A different total stays.
      // false = every duplicate is left in place and flagged.
      removePostedDuplicates: bool(env.REMOVE_POSTED_DUPLICATES, true),
      // Several invoice lines (colours / variants of one product) may add up on one PO line, by code or by value.
      lineGroupVariants: bool(env.LINE_GROUP_VARIANTS, true),
      // Optional item custom field with extra supplier codes (one per colour), besides the Supplier Reference itself —
      // either may hold several codes separated by ; , or |.
      supplierAliasLabel: env.SUPPLIER_ALIAS_LABEL || 'Supplier Codes',
    },

    // --- Queue / run behaviour ---------------------------------------------
    run: {
      dryRun: bool(env.DRY_RUN, true), // SAFE DEFAULT: never writes to Books unless explicitly false
      maxNewPerRun: num(env.MAX_NEW_PER_RUN, 40),
      // Documents created in Books before this date are never read, recorded or reported (the historical
      // backlog stays untouched). ISO date or date-time; unset = every inbox document is eligible (sandbox).
      scanSince: env.SCAN_SINCE ? String(env.SCAN_SINCE).trim() : null,
      maxRetryPerRun: num(env.MAX_RETRY_PER_RUN, 20),
      concurrency: num(env.CONCURRENCY, 3),
      retryAfterHours: num(env.RETRY_AFTER_HOURS, 6), // human-fixable exceptions (PO missing, total mismatch…): re-checked every 6 h, no AI call
      retryTransientAfterMinutes: num(env.RETRY_TRANSIENT_AFTER_MINUTES, 0), // AI/Books/attach errors: 0 = next run
      // Runs start a few seconds after their cron slot, so a document checked at 13:30:03 is not "6 h old" at 19:30:01
      // and would wait for a later slot (or the next morning). These minutes are taken off RETRY_AFTER_HOURS.
      retrySlackMinutes: num(env.RETRY_SLACK_MINUTES, 5),
      // One-shot re-check: every held document last checked before this moment is re-checked on the next run, whatever
      // RETRY_AFTER_HOURS says, so a code or rule change applies at once. scripts/catalyst-config.js stamps it with the
      // deploy time. ISO date-time; unset or "off" = no one-shot re-check.
      recheckHeldBefore: env.RECHECK_HELD_BEFORE && String(env.RECHECK_HELD_BEFORE).trim().toLowerCase() !== 'off' ? String(env.RECHECK_HELD_BEFORE).trim() : null,
      maxAttempts: num(env.MAX_ATTEMPTS, 28), // 28 × 6 h = a week of automatic reconciliation after the PO is fixed
      timeBudgetRatio: num(env.TIME_BUDGET_RATIO, 0.7),
      lockStaleMinutes: num(env.LOCK_STALE_MINUTES, 15),
    },

    // --- Report -------------------------------------------------------------
    report: {
      to: list(env.REPORT_TO, []),
      devCopy: list(env.REPORT_DEV_COPY, []),
      from: env.REPORT_FROM || env.SMTP_USER || '',
      subjectPrefix: env.REPORT_SUBJECT_PREFIX || 'AutoScan',
      perRun: bool(env.REPORT_PER_RUN, false), // per-run report by email too (default: log only; the daily digest is the email)
      dailyHour: env.DAILY_REPORT_HOUR === '' || String(env.DAILY_REPORT_HOUR).toLowerCase() === 'off' ? null : num(env.DAILY_REPORT_HOUR, 17), // local hour after which the daily digest goes out; off = never
      timeZone: env.REPORT_TIMEZONE || 'Europe/London',
      // log = no email, the report text goes to the function log | smtp = any SMTP mailbox | catalyst = Catalyst Mail (domain verified)
      transport: String(env.MAIL_TRANSPORT || 'log').toLowerCase(),
      smtp: {
        host: env.SMTP_HOST || 'smtp.zoho.eu',
        port: num(env.SMTP_PORT, 465),
        secure: bool(env.SMTP_SECURE, true), // true = implicit TLS (465); false = STARTTLS (587)
        user: env.SMTP_USER || '',
        pass: env.SMTP_PASS || '',
      },
      booksAppBase: env.BOOKS_APP_BASE || `https://books.zoho.${env.BOOKS_DC || 'eu'}/app/${env.BOOKS_ORG_ID || ''}`,
    },

    // --- Local only ---------------------------------------------------------
    local: {
      stateFile: env.STATE_FILE || './.autoscan-state.json',
      outDir: env.OUT_DIR || './out',
    },
  };

  return cfg;
}

function assertRuntimeConfig(cfg) {
  const missing = [];
  const prod = cfg.profile === 'production';
  const name = (k) => (prod && PROD_ONLY.includes(k) ? `${PROD_PREFIX}${k}` : k);
  if (!cfg.books.orgId) missing.push(name('BOOKS_ORG_ID'));
  if (!cfg.books.clientId) missing.push('BOOKS_CLIENT_ID');
  if (!cfg.books.clientSecret) missing.push('BOOKS_CLIENT_SECRET');
  if (!cfg.books.refreshToken) missing.push('BOOKS_REFRESH_TOKEN');
  if (!cfg.claude.apiKey) missing.push('ANTHROPIC_API_KEY');
  if (!['log', 'smtp', 'catalyst'].includes(cfg.report.transport)) {
    throw new Error(`MAIL_TRANSPORT must be "log", "smtp" or "catalyst" (got "${cfg.report.transport}")`);
  }
  if (cfg.report.transport === 'smtp') {
    if (!cfg.report.smtp.user) missing.push('SMTP_USER');
    if (!cfg.report.smtp.pass) missing.push('SMTP_PASS');
  }
  if (cfg.run.scanSince && Number.isNaN(Date.parse(cfg.run.scanSince))) {
    throw new Error(`${name('SCAN_SINCE')} must be an ISO date such as 2025-01-31 (got "${cfg.run.scanSince}")`);
  }
  if (prod) {
    // Production never starts without a go-live cutoff (the historical backlog must stay untouched, dry-run included)
    // and never against the sandbox organisation.
    if (!cfg.run.scanSince) missing.push(name('SCAN_SINCE'));
    if (cfg.books.orgId && cfg.sandboxOrgId && String(cfg.books.orgId) === String(cfg.sandboxOrgId)) {
      throw new Error('PROD_BOOKS_ORG_ID equals BOOKS_ORG_ID (the sandbox organisation) — the production profile will not run against it');
    }
  }
  if (missing.length) {
    throw new Error(`Missing required configuration: ${missing.join(', ')}`);
  }
  return cfg;
}

module.exports = { loadConfig, assertRuntimeConfig, profileOf, resolveEnv, PROD_ONLY, PROD_PREFIX };
