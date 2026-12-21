#!/usr/bin/env node
'use strict';

/**
 * READ-ONLY spot check of individual inbox documents against their purchase orders, before posting is switched on.
 *
 *   node scripts/spot-check.js --org <organization_id> --dir <folder> <document_id>=<po_number> [...]
 *
 * For each pair: downloads the inbox document (the supplier's PDF) and writes the PO as Books holds it — lines with
 * quantity ordered / billed, rate, and each line's item codes (SKU, MPN, Supplier Reference) — to <dir>/<document_id>/.
 * GET requests only, enforced at the transport. <dir> must be git-ignored (golden/ is): it holds real business data.
 */
const fs = require('fs');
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
const dir = opt('--dir');
const pairs = argv.filter((a) => /^\d+=.+$/.test(a)).map((a) => { const i = a.indexOf('='); return { documentId: a.slice(0, i), poNumber: a.slice(i + 1) }; });
if (!orgId || !dir || !pairs.length) {
  console.error('usage: node scripts/spot-check.js --org <organization_id> --dir <git-ignored folder> <document_id>=<po_number> [...]');
  process.exit(2);
}

const extOf = (mime, name) => (/pdf/i.test(mime) ? '.pdf' : /png/i.test(mime) ? '.png' : /jpe?g/i.test(mime) ? '.jpg' : path.extname(name || '') || '.bin');
const cf = (list, label) => ((list || []).find((f) => String(f.label || '').toLowerCase() === label.toLowerCase()) || {}).value || '';

(async () => {
  const config = loadConfig(process.env);
  const books = createBooksClient({ config: { ...config.books, orgId: String(orgId) }, tokenProvider: createTokenProvider(config.books), logger: createLogger({ level: 'warn' }), fetchImpl: readOnlyFetch });
  const org = (await books.listOrganizations()).find((o) => String(o.organization_id) === String(orgId));
  if (!org) { console.error(`Organization ${orgId} is not visible to this token.`); process.exit(2); }
  console.log(`Organization ${orgId} ${org.name} (read-only)\n`);
  fs.mkdirSync(dir, { recursive: true });

  for (const { documentId, poNumber } of pairs) {
    const out = path.join(dir, documentId);
    fs.mkdirSync(out, { recursive: true });
    try {
      const doc = await books.downloadDocument(documentId);
      const file = `document${extOf(doc.contentType, doc.fileName)}`;
      fs.writeFileSync(path.join(out, file), doc.buffer);

      const hits = (await books.searchPurchaseOrders({ purchaseorder_number: poNumber })).filter((p) => String(p.purchaseorder_number) === String(poNumber));
      if (hits.length !== 1) { console.log(`${documentId}: PO ${poNumber} — ${hits.length} exact matches`); continue; }
      const po = await books.getPurchaseOrder(hits[0].purchaseorder_id);
      const lines = [];
      for (const l of po.line_items || []) {
        const item = l.item_id ? await books.getItem(l.item_id) : null;
        lines.push({
          name: l.name, description: l.description, unit: l.unit,
          quantity: l.quantity, quantity_billed: l.quantity_billed, quantity_cancelled: l.quantity_cancelled,
          rate: l.rate, item_total: l.item_total, account: l.account_name,
          sku: item && item.sku, mpn: item && item.part_number,
          supplier_reference: item ? cf(item.custom_fields, 'Supplier Reference') : '',
        });
      }
      const snap = {
        document_id: documentId, document_file: doc.fileName, saved_as: file,
        purchaseorder_number: po.purchaseorder_number, vendor_name: po.vendor_name, date: po.date, status: po.status,
        billed_status: po.billed_status, reference_number: po.reference_number,
        sub_total: po.sub_total, tax_total: po.tax_total, total: po.total, payment_terms_label: po.payment_terms_label,
        bills: (po.bills || []).map((b) => ({ bill_number: b.bill_number, total: b.total, status: b.status })),
        lines,
      };
      fs.writeFileSync(path.join(out, 'po.json'), JSON.stringify(snap, null, 2));
      console.log(`${documentId}: ${po.vendor_name} PO ${po.purchaseorder_number} £${po.total} (${po.billed_status || po.status}), ${lines.length} lines, file ${doc.fileName} → ${path.join(out, file)}`);
    } catch (e) {
      console.log(`${documentId}: ERROR ${e.message}`);
    }
  }
  console.log(`\nBooks calls: ${books.stats ? books.stats.calls : 'n/a'}. Nothing was written to Books.`);
})();
