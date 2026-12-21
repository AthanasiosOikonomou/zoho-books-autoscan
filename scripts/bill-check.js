#!/usr/bin/env node
'use strict';

/**
 * READ-ONLY check of bills in an organization — the bills a live run created, or named bills.
 *
 *   node scripts/bill-check.js --org <organization_id> --since <ISO time>       bills created at or after the time
 *   node scripts/bill-check.js --org <organization_id> --bills 83509,CD2026...  named bills (e.g. posted duplicates)
 *
 * Per bill: vendor, number, bill date, due date (and whether it is the last day of the month after the bill date,
 * i.e. "Due end of next month"), total, adjustment, linked PO, attachment. GET requests only, enforced at the
 * transport. Prints a table and writes nothing anywhere.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const fn = (p) => require(path.join(__dirname, '..', 'functions', 'autoscan-run', 'src', p));
const { loadConfig } = fn('config');
const { createLogger } = fn('logger');
const { createTokenProvider } = fn('books/oauth');
const { createBooksClient } = fn('books/client');

function readOnlyFetch(url, init = {}) {
  const method = String(init.method || 'GET').toUpperCase();
  if (method !== 'GET') throw new Error(`read-only: refused ${method} ${new URL(url).pathname}`);
  return fetch(url, init);
}
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const orgId = opt('--org');
const since = opt('--since');
const named = (opt('--bills') || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!orgId || (!since && !named.length)) {
  console.error('usage: node scripts/bill-check.js --org <organization_id> (--since <ISO time> | --bills <n1,n2,...>)');
  process.exit(2);
}

/** Last day of the month after YYYY-MM-DD, as YYYY-MM-DD. */
function endOfNextMonth(d) {
  const [y, m] = String(d).split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)); // month index m = next month (1-based m), day 0 = its last day
  return last.toISOString().slice(0, 10);
}
const t = (s) => Date.parse(String(s || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));

(async () => {
  const config = loadConfig(process.env);
  const books = createBooksClient({ config: { ...config.books, orgId: String(orgId) }, tokenProvider: createTokenProvider(config.books), logger: createLogger({ level: 'warn' }), fetchImpl: readOnlyFetch });
  const org = (await books.listOrganizations()).find((o) => String(o.organization_id) === String(orgId));
  if (!org) { console.error(`Organization ${orgId} is not visible to this token.`); process.exit(2); }
  console.log(`Organization ${orgId} ${org.name} (read-only)\n`);

  let ids = [];
  if (since) {
    const from = Date.parse(since);
    for (let page = 1; page <= 10; page++) {
      const json = await books.request('/bills', { query: { sort_column: 'created_time', sort_order: 'D', per_page: 200, page } });
      const rows = json.bills || [];
      const fresh = rows.filter((b) => t(b.created_time) >= from);
      ids.push(...fresh.map((b) => b.bill_id));
      if (fresh.length < rows.length || !(json.page_context || {}).has_more_page) break;
    }
  }
  for (const n of named) {
    const hits = (await books.searchBills({ bill_number: n })).filter((b) => String(b.bill_number) === n);
    if (!hits.length) console.log(`bill ${n}: not found`);
    ids.push(...hits.map((b) => b.bill_id));
  }
  ids = [...new Set(ids)];

  const issues = [];
  console.log(['vendor', 'bill', 'date', 'due', 'due ok', 'total', 'adj', 'PO', 'PDF'].join(' | '));
  for (const id of ids) {
    const b = await books.getBill(id);
    const po = [...new Set([...(b.purchaseorders || []).map((p) => p.purchaseorder_number), ...(b.purchaseorder_ids || [])])].join(',')
      || ((b.line_items || []).some((l) => l.purchaseorder_item_id) ? 'linked' : '');
    const pdf = (b.documents || []).length;
    const expectedDue = endOfNextMonth(b.date);
    const dueOk = b.due_date === expectedDue;
    console.log([b.vendor_name, b.bill_number, b.date, b.due_date, dueOk ? 'yes' : `NO (expected ${expectedDue}, terms "${b.payment_terms_label}")`, b.total, b.adjustment || 0, po || 'NONE', pdf ? `${pdf} file(s)` : 'NONE'].join(' | '));
    if (!dueOk) issues.push(`${b.bill_number}: due ${b.due_date}, expected ${expectedDue} (${b.payment_terms_label})`);
    if (!po) issues.push(`${b.bill_number}: no PO link`);
    if (!pdf) issues.push(`${b.bill_number}: no attachment`);
    if (Math.abs(Number(b.adjustment || 0)) > 1) issues.push(`${b.bill_number}: adjustment ${b.adjustment} above £1`);
  }
  console.log(`\n${ids.length} bill(s) checked. ${issues.length ? `${issues.length} issue(s):\n  - ${issues.join('\n  - ')}` : 'No issues.'}`);
  console.log('Nothing was written to Books.');
})();
