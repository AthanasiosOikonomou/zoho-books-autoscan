'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { matchLines, normCode, poLineKeys, remainingQty, packUnits, splitCharges, isProductSurcharge, shareWord } = require('../src/pipeline/lines');
const { vendorCarriageRule, vendorPriceRule } = require('../src/pipeline/vendorRules');
const { loadConfig } = require('../src/config');

const cfg = (over = {}) => loadConfig({ PHASE2_ENABLED: 'true', ...over }).matching;
const poLine = (id, ref, qty, rate, extra = {}) => ({ line_item_id: id, item_id: `it-${id}`, name: `Item ${id}`, quantity: qty, quantity_billed: 0, quantity_cancelled: 0, rate, tax_percentage: 20, tax_id: 't20', account_id: 'acc', item_custom_fields: ref ? [{ label: 'Supplier Reference', value: ref }] : [], ...extra });
const carriage = (rate) => ({ line_item_id: 'carr', item_id: 'it-carr', name: 'Carriage', quantity: 1, quantity_billed: 0, rate, tax_percentage: 20, tax_id: 't20', account_id: 'acc', item_custom_fields: [] });
const inv = (lines, carriageAmt = null) => {
  const net = lines.reduce((s, l) => s + l.quantity * l.unit_price, 0) + (carriageAmt || 0);
  return { line_items: lines.map((l) => ({ description: l.d || l.mpn, line_total: l.quantity * l.unit_price, ...l })), totals: { net: r2(net), vat: r2(net * 0.2), carriage: carriageAmt, gross: r2(net * 1.2) } };
};
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const ZERO = { rule: 'Zero', tolerance: 0 }; const FIXED5 = { rule: 'Fixed', tolerance: 5 }; const IGNORE = { rule: 'Ignore', tolerance: 0 };

test('normCode: case, dots, dashes, spaces and slashes are ignored', () => {
  assert.equal(normCode('ZK410-KIT'), normCode('zk410kit')); assert.equal(normCode('7.204.15P'), normCode('7204 15P')); assert.equal(normCode(' MB7260031E1 '), 'MB7260031E1'); assert.equal(normCode(null), '');
});
test('poLineKeys: Supplier Reference first, then item MPN / SKU, then line sku / item_code', () => {
  const k = poLineKeys(poLine('1', 'MB7260031E1', 1, 1, { sku: '512-730118', item_code: 'X1' }), { mpn: 'MB7260031E1', sku: '512-730118' });
  assert.deepEqual(k.map((x) => x.source), ['supplier_reference', 'sku', 'item_code']);
  assert.deepEqual(poLineKeys(poLine('2', null, 1, 1), { mpn: 'M-1', sku: 'S-1' }).map((x) => `${x.source}:${x.raw}`), ['mpn:M-1', 'sku:S-1']);
  assert.deepEqual(poLineKeys(poLine('3', null, 1, 1)), []);
});
test('remainingQty: ordered − billed − cancelled, never negative', () => {
  assert.equal(remainingQty({ quantity: 10, quantity_billed: 6 }), 4); assert.equal(remainingQty({ quantity: 3, quantity_billed: 3 }), 0); assert.equal(remainingQty({ quantity: 5, quantity_billed: 2, quantity_cancelled: 1 }), 2);
});
test('vendorCarriageRule: by label in sandbox and production shapes; default Zero', () => {
  assert.deepEqual(vendorCarriageRule({ custom_fields: [{ label: 'Carriage Rule', value: 'Fixed' }, { label: 'Carriage Tolerance', value: '5.00' }] }), { rule: 'Fixed', tolerance: 5, source: 'vendor' });
  assert.deepEqual(vendorCarriageRule({ cf__sb_20000000001_carriage_rule: 'ignore', cf__sb_20000000001_carriage_tolerance: 2 }), { rule: 'Ignore', tolerance: 2, source: 'vendor' });
  assert.deepEqual(vendorCarriageRule({ custom_fields: [] }), { rule: 'Zero', tolerance: 0, source: 'default' });
  assert.equal(vendorCarriageRule({ custom_fields: [{ label: 'Carriage Rule', value: 'Whatever' }] }).rule, 'Zero');
});

test('exact: every line matched by Supplier Reference, carriage equal under Zero → ok, full quantities, expected = invoice', () => {
  const po = { line_items: [poLine('a', 'RX-4471', 4, 22.5), poLine('b', 'RX-4402', 6, 11.2), carriage(10)] };
  const r = matchLines({ extraction: inv([{ mpn: 'RX-4471', quantity: 4, unit_price: 22.5 }, { mpn: 'RX-4402', quantity: 6, unit_price: 11.2 }], 10), po, vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { a: 4, b: 6 }); assert.equal(r.partial, false);
  assert.equal(r.carriage.ok, true); assert.equal(r.carriage.poLineId, 'carr'); assert.equal(r.expected.gross, r2((90 + 67.2 + 10) * 1.2)); assert.equal(r.expected.diff, 0);
});
test('partial delivery: 6 of 10 → ok and partial; the closing 4 after 6 billed → ok; 5 against 3 ordered → QTY_EXCEEDS', () => {
  const po = { line_items: [poLine('p', 'CP-PR5', 10, 34), poLine('e', 'CP-EM10M', 6, 48.75)] };
  const a = matchLines({ extraction: inv([{ mpn: 'CP-PR5', quantity: 6, unit_price: 34 }]), po, vendorRule: ZERO, config: cfg() });
  assert.equal(a.ok, true); assert.equal(a.partial, true); assert.deepEqual(a.quantities, { p: 6 });
  const po2 = { line_items: [poLine('p', 'CP-PR5', 10, 34, { quantity_billed: 6 }), poLine('e', 'CP-EM10M', 6, 48.75)] };
  const b = matchLines({ extraction: inv([{ mpn: 'CP-PR5', quantity: 4, unit_price: 34 }, { mpn: 'CP-EM10M', quantity: 6, unit_price: 48.75 }]), po: po2, vendorRule: ZERO, config: cfg() });
  assert.equal(b.ok, true); assert.equal(b.partial, false);
  const c = matchLines({ extraction: inv([{ mpn: 'CP-EM10M', quantity: 5, unit_price: 48.75 }]), po: { line_items: [poLine('e', 'CP-EM10M', 3, 48.75)] }, vendorRule: ZERO, config: cfg() });
  assert.equal(c.ok, false); assert.equal(c.reason.code, 'QTY_EXCEEDS'); assert.match(c.reason.text, /invoiced 5 but only 3 remaining/);
});
test('prices (price policy): up to 5% below the PO → billed at the invoice price with a note; further below → PRICE_MISMATCH; any increase → PRICE_MISMATCH; penny rounding ignored', () => {
  const po = { line_items: [poLine('a', 'MB7260031E1', 6, 29.16)] };
  const ok = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 28.31 }]), po, vendorRule: ZERO, config: cfg() }); // −2.9%
  assert.equal(ok.ok, true); assert.equal(ok.rates.a, 28.31); assert.match(ok.notes[0], /-2\.9%, billed at the invoice price/);
  const edge = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 27.71 }]), po, vendorRule: ZERO, config: cfg() }); // −4.97%
  assert.equal(edge.ok, true); assert.equal(edge.rates.a, 27.71);
  const low = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 27.5 }]), po, vendorRule: ZERO, config: cfg() }); // −5.7%
  assert.equal(low.ok, false); assert.equal(low.reason.code, 'PRICE_MISMATCH'); assert.match(low.reason.text, /-5\.7%; allowed down to -5%/);
  const up = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 29.5 }]), po, vendorRule: ZERO, config: cfg() }); // +1.2%
  assert.equal(up.ok, false); assert.equal(up.reason.code, 'PRICE_MISMATCH'); assert.match(up.reason.text, /\+1\.2%; price increases always go to review/);
  const penny = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 29.17 }]), po, vendorRule: ZERO, config: cfg() }); // +1p rounding
  assert.equal(penny.ok, true); assert.equal(penny.rates.a, 29.17); assert.equal(penny.notes.length, 0);
  const exact = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 29.16 }]), po, vendorRule: ZERO, config: cfg() });
  assert.equal(exact.ok, true); assert.equal(exact.notes.length, 0);
  const upAllowed = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 29.5 }]), po, vendorRule: ZERO, config: cfg({ LINE_PRICE_TOLERANCE_UP_PCT: '2' }) }); // +1.2% ≤ 2%
  assert.equal(upAllowed.ok, true); assert.equal(upAllowed.rates.a, 29.5); assert.match(upAllowed.notes[0], /\+1\.2%, billed at the invoice price/);
  const tight = matchLines({ extraction: inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 28.31 }]), po, vendorRule: ZERO, config: cfg({ LINE_PRICE_TOLERANCE_PCT: '1' }) }); // −2.9% > 1%
  assert.equal(tight.reason.code, 'PRICE_MISMATCH');
});
test('carriage per vendor rule: Zero rejects any variance, Fixed ±tolerance, Ignore never; carriage billed at the invoice amount', () => {
  const po = { line_items: [poLine('a', 'RX-4402', 12, 11.2), carriage(10)] };
  const lines = [{ mpn: 'RX-4402', quantity: 12, unit_price: 11.2 }];
  const z = matchLines({ extraction: inv(lines, 12.5), po, vendorRule: ZERO, config: cfg() });
  assert.equal(z.ok, false); assert.equal(z.reason.code, 'CARRIAGE_MISMATCH'); assert.match(z.reason.text, /12\.50 .* 10\.00/);
  const f = matchLines({ extraction: inv(lines, 12.5), po, vendorRule: FIXED5, config: cfg() });
  assert.equal(f.ok, true); assert.equal(f.carriage.diff, 2.5); assert.equal(f.expected.gross, r2((134.4 + 12.5) * 1.2));
  const f2 = matchLines({ extraction: inv(lines, 16), po, vendorRule: FIXED5, config: cfg() });
  assert.equal(f2.reason.code, 'CARRIAGE_MISMATCH');
  const i = matchLines({ extraction: inv(lines, 16), po, vendorRule: IGNORE, config: cfg() });
  assert.equal(i.ok, true);
  const noCarriageOnPo = matchLines({ extraction: inv(lines, 7.5), po: { line_items: [poLine('a', 'RX-4402', 12, 11.2)] }, vendorRule: IGNORE, config: cfg() });
  assert.equal(noCarriageOnPo.ok, true); assert.equal(noCarriageOnPo.carriage.poLineId, null); assert.equal(noCarriageOnPo.carriage.po, 0);
});
test('real shape: 15 of 16 lines at −3% plus an order surcharge on a PO without carriage → Zero rejects the surcharge, Ignore bills it partially at invoice prices', () => {
  const codes = ['MB7260031E1', '31408.2', 'CT0220015N1', 'CT0220015C1', '7.204.15P', '30.RD.1', '4471.0.75', '16.5', '2630', '30.XL.1', '512.TRM.15P', '640.5', '24.WHT.1K', 'PR6100442A1', 'ZK8101007A1', 'ZK410KIT'];
  const poRates = [31.40, 42.75, 152.60, 48.20, 91.15, 84.30, 12.48, 53.90, 9.76, 33.25, 78.40, 64.85, 4.12, 69.50, 41.30, 118.90];
  const qtys = [5, 4, 3, 8, 2, 1, 6, 2, 4, 10, 2, 3, 6, 2, 2, 1];
  const po = { line_items: codes.map((c, i) => poLine(`l${i}`, c, qtys[i], poRates[i])) };
  const invLines = codes.map((c, i) => ({ mpn: i === 15 ? 'ZK410-KIT' : c, quantity: qtys[i], unit_price: r2(poRates[i] * 0.97) })).filter((_, i) => i !== 10); // line 11 back-ordered
  const zero = matchLines({ extraction: inv(invLines, 71.25), po, vendorRule: ZERO, config: cfg() });
  assert.equal(zero.ok, false); assert.equal(zero.reason.code, 'CARRIAGE_MISMATCH');
  const ign = matchLines({ extraction: inv(invLines, 71.25), po, vendorRule: IGNORE, config: cfg() });
  assert.equal(ign.ok, true, JSON.stringify(ign.problems)); assert.equal(ign.partial, true); assert.equal(Object.keys(ign.quantities).length, 15); assert.equal(ign.quantities.l10, undefined);
  assert.equal(ign.matched.find((m) => m.code === 'ZK410-KIT').po_line, 'l15', 'ZK410-KIT matched ZK410KIT');
  assert.equal(ign.carriage.poLineId, null); assert.equal(ign.expected.diff, 0);
});
test('unmatched line, keyless PO lines, MPN via item fallback, fallback to totals when no PO line has a code', () => {
  const po = { line_items: [poLine('a', 'AB-1', 1, 10), poLine('b', null, 1, 20)] };
  const u = matchLines({ extraction: inv([{ mpn: 'AB-1', quantity: 1, unit_price: 10 }, { mpn: 'XX-9', quantity: 1, unit_price: 20 }]), po, vendorRule: IGNORE, config: cfg() });
  assert.equal(u.ok, false); assert.equal(u.reason.code, 'LINE_UNMATCHED'); assert.match(u.reason.text, /XX-9.*"Item b" fits by value but the descriptions share no word/);
  const u2 = matchLines({ extraction: inv([{ mpn: 'AB-1', quantity: 1, unit_price: 10 }, { mpn: 'XX-9', quantity: 1, unit_price: 21 }]), po, vendorRule: IGNORE, config: cfg() }); // nothing fits by value either
  assert.equal(u2.reason.code, 'LINE_UNMATCHED'); assert.match(u2.reason.text, /XX-9.*PO lines without a Supplier Reference\/MPN: Item b/);
  const viaItem = matchLines({ extraction: inv([{ mpn: 'AB-1', quantity: 1, unit_price: 10 }, { mpn: 'XX-9', quantity: 1, unit_price: 20 }]), po, items: new Map([['it-b', { mpn: 'XX-9' }]]), vendorRule: IGNORE, config: cfg() });
  assert.equal(viaItem.ok, true); assert.equal(viaItem.matched[1].via, 'mpn');
  const fb = matchLines({ extraction: inv([{ mpn: 'Q', quantity: 1, unit_price: 5 }]), po: { line_items: [poLine('x', null, 1, 5)] }, vendorRule: ZERO, config: cfg() });
  assert.equal(fb.fallback, 'totals'); assert.equal(fb.reason.code, 'NO_MPN');
});
test('totals guard: lines match but the invoice total does not add up (unread line) → TOTAL_MISMATCH', () => {
  const po = { line_items: [poLine('a', 'AB-1', 2, 10)] };
  const e = inv([{ mpn: 'AB-1', quantity: 2, unit_price: 10 }]); e.totals.gross = 60; // invoice says 60, lines say 24
  const r = matchLines({ extraction: e, po, vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, false); assert.equal(r.reason.code, 'TOTAL_MISMATCH'); assert.match(r.reason.text, /24\.00 .* 60\.00/);
});

// ---- findings from the second set of real documents (Nov 2026)
test('poLineKeys: the Books MPN field arrives as part_number; an object item_code is not a key', () => {
  assert.deepEqual(poLineKeys(poLine('1', null, 1, 1, { sku: 'S-1', item_code: {} }), { part_number: 'M-77', sku: 'S-1' }).map((x) => `${x.source}:${x.raw}`), ['mpn:M-77', 'sku:S-1']);
  const r = matchLines({ extraction: inv([{ mpn: 'M-77', quantity: 2, unit_price: 5 }]), po: { line_items: [poLine('a', null, 2, 5)] }, items: new Map([['it-a', { part_number: 'M-77' }]]), vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.equal(r.matched[0].via, 'mpn');
});
test('zero-value row (courier name at 0.00) is ignored and noted, not LINE_UNMATCHED', () => {
  const e = inv([{ mpn: 'AB-1', quantity: 6, unit_price: 5.5 }, { mpn: 'S1', d: 'COURIER PLEASE', quantity: 1, unit_price: 0 }]);
  const r = matchLines({ extraction: e, po: { line_items: [poLine('a', 'AB-1', 6, 5.5)] }, vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.match(r.notes.join(' '), /S1.*zero-value row ignored/);
});
test('unit price quoted per another measure, or missing: priced from the line total', () => {
  const po = { line_items: [poLine('a', 'QZ-20L', 1, 302.2)] };
  const perLitre = { line_items: [{ mpn: 'QZ-20L', description: '20 L pack', quantity: 1, unit_price: 15.11, line_total: 302.2 }], totals: { net: 302.2, vat: 60.44, carriage: null, gross: 362.64 } };
  const a = matchLines({ extraction: perLitre, po, vendorRule: ZERO, config: cfg() });
  assert.equal(a.ok, true, JSON.stringify(a.problems)); assert.equal(a.rates.a, 302.2); assert.match(a.notes.join(' '), /unit price taken from the line total/);
  const noPrice = { line_items: [{ mpn: 'QZ-20L', description: 'x', quantity: 1, unit_price: null, line_total: 302.2 }], totals: perLitre.totals };
  const b = matchLines({ extraction: noPrice, po, vendorRule: ZERO, config: cfg() });
  assert.equal(b.ok, true, JSON.stringify(b.problems)); assert.equal(b.rates.a, 302.2);
  // a line discount: 5 × 10.00 less 10% = 45.00 → the price paid is 9.00, 10% under the PO → review
  const disc = { line_items: [{ mpn: 'AB-1', description: 'x', quantity: 5, unit_price: 10, line_total: 45 }], totals: { net: 45, vat: 9, carriage: null, gross: 54 } };
  const c = matchLines({ extraction: disc, po: { line_items: [poLine('a', 'AB-1', 5, 10)] }, vendorRule: ZERO, config: cfg() });
  assert.equal(c.ok, false); assert.equal(c.reason.code, 'PRICE_MISMATCH'); assert.match(c.reason.text, /9\.00 vs PO 10\.00/);
});
test('pack ↔ each: same code, same money, whole pack size, units available → billed in PO units; otherwise the plain reading stands', () => {
  // 6 EACH × 184.71 against 1 "box of 6" × 1108.26
  const box = matchLines({ extraction: inv([{ mpn: '4481001', quantity: 6, unit_price: 184.71 }], 80), po: { line_items: [poLine('a', '4481001', 1, 1108.26), carriage(20)] }, vendorRule: IGNORE, config: cfg() });
  assert.equal(box.ok, true, JSON.stringify(box.problems)); assert.deepEqual(box.quantities, { a: 1 }); assert.equal(box.rates.a, 1108.26); assert.equal(box.partial, false);
  assert.equal(box.expected.gross, r2((1108.26 + 80) * 1.2)); assert.match(box.notes.join(' '), /billed as 1 PO unit/);
  // the reverse: 1 box × 120.00 against 12 × 10.00
  const each = matchLines({ extraction: inv([{ mpn: 'AB-1', quantity: 1, unit_price: 120 }]), po: { line_items: [poLine('a', 'AB-1', 12, 10)] }, vendorRule: ZERO, config: cfg() });
  assert.equal(each.ok, true, JSON.stringify(each.problems)); assert.deepEqual(each.quantities, { a: 12 }); assert.equal(each.rates.a, 10);
  // same money but the PO does not have the units (2 ordered, invoice 2 × double price) → a price increase, as before
  const dbl = matchLines({ extraction: inv([{ mpn: 'AB-1', quantity: 2, unit_price: 50 }]), po: { line_items: [poLine('a', 'AB-1', 2, 25)] }, vendorRule: ZERO, config: cfg() });
  assert.equal(dbl.ok, false); assert.equal(dbl.reason.code, 'PRICE_MISMATCH');
  // not a whole pack size / not the same money → no conversion
  assert.equal(packUnits({ qty: 5, lineTotal: 30, poRate: 10, available: 10 }), null); // 3 units from 5: factor 1.67
  assert.equal(packUnits({ qty: 6, lineTotal: 1100, poRate: 1108.26, available: 1 }), null); // 8.26 short of one pack
  assert.equal(packUnits({ qty: 6, lineTotal: 1108.26, poRate: 184.71, available: 6 }), null); // same units: nothing to convert
  assert.deepEqual(packUnits({ qty: 6, lineTotal: 1108.26, poRate: 1108.26, available: 1 }), { units: 1, rate: 1108.26, factor: 6, rounding: 0.01 });
});

// ---- carriage at or below the PO, product surcharges, items without a supplier code
const withCharges = (e, charges) => { const sum = r2(charges.reduce((t, c) => t + c.amount, 0)); const net = r2(e.line_items.reduce((t, l) => t + l.line_total, 0) + sum); return { ...e, charges, totals: { net, vat: r2(net * 0.2), carriage: sum, gross: r2(net * 1.2) } }; };

test('carriage at or below the PO passes under every rule and is billed as invoiced; above it the vendor rule decides; CARRIAGE_BELOW_PO_OK=false restores the two-way check', () => {
  const po = { line_items: [poLine('a', 'RX-4402', 12, 11.2), carriage(12)] };
  const lines = [{ mpn: 'RX-4402', quantity: 12, unit_price: 11.2 }];
  const lower = matchLines({ extraction: inv(lines, 4.99), po, vendorRule: ZERO, config: cfg() });
  assert.equal(lower.ok, true, JSON.stringify(lower.problems)); assert.deepEqual([lower.carriage.poLineId, lower.carriage.poLineQty, lower.carriage.poLineRate], ['carr', 1, 4.99]);
  assert.equal(lower.expected.gross, r2((134.4 + 4.99) * 1.2)); assert.match(lower.notes.join(' '), /carriage 4\.99 invoiced vs 12\.00 on the PO — billed as invoiced, the PO's carriage line is closed/);
  const none = matchLines({ extraction: inv(lines), po, vendorRule: ZERO, config: cfg() });
  assert.equal(none.ok, true, JSON.stringify(none.problems)); assert.equal(none.carriage.invoice, 0); assert.equal(none.expected.gross, r2(134.4 * 1.2));
  assert.match(none.notes.join(' '), /no carriage on the invoice — 12\.00 stays open on the PO for a separate carriage invoice/);
  const equal = matchLines({ extraction: inv(lines, 12), po, vendorRule: ZERO, config: cfg() });
  assert.equal(equal.ok, true); assert.equal(equal.notes.length, 0);
  assert.equal(matchLines({ extraction: inv(lines, 12.5), po, vendorRule: ZERO, config: cfg() }).reason.code, 'CARRIAGE_MISMATCH');
  assert.equal(matchLines({ extraction: inv(lines, 16), po, vendorRule: FIXED5, config: cfg() }).ok, true); // 4.00 above ≤ 5.00
  assert.equal(matchLines({ extraction: inv(lines, 18), po, vendorRule: FIXED5, config: cfg() }).reason.code, 'CARRIAGE_MISMATCH'); // 6.00 above
  assert.equal(matchLines({ extraction: inv(lines, 2), po, vendorRule: FIXED5, config: cfg() }).ok, true, 'Fixed: far below the PO is still below the PO');
  const strict = matchLines({ extraction: inv(lines, 4.99), po, vendorRule: ZERO, config: cfg({ CARRIAGE_BELOW_PO_OK: 'false' }) });
  assert.equal(strict.reason.code, 'CARRIAGE_MISMATCH');
  assert.equal(matchLines({ extraction: inv(lines, 2), po, vendorRule: FIXED5, config: cfg({ CARRIAGE_BELOW_PO_OK: 'false' }) }).reason.code, 'CARRIAGE_MISMATCH');
});
test('carriage-only invoice bills the open carriage line of the PO; a carriage line that is already billed leaves nothing open for a second shipment', () => {
  const po = { line_items: [poLine('a', 'RX-4402', 12, 11.2, { quantity_billed: 12 }), carriage(11.5)] };
  const only = matchLines({ extraction: inv([], 11.5), po, vendorRule: ZERO, config: cfg() });
  assert.equal(only.ok, true, JSON.stringify(only.problems)); assert.equal(only.carriageOnly, true); assert.deepEqual(only.quantities, {}); assert.equal(only.partial, false);
  assert.deepEqual([only.carriage.poLineId, only.carriage.poLineQty, only.carriage.poLineRate], ['carr', 1, 11.5]); assert.equal(only.expected.gross, 13.8); assert.equal(only.expected.diff, 0);
  const empty = matchLines({ extraction: inv([]), po, vendorRule: ZERO, config: cfg() }); // neither lines nor carriage: nothing was read
  assert.equal(empty.reason.code, 'LINE_UNMATCHED'); assert.match(empty.reason.text, /no product lines were read/);
  // second part-shipment that charges carriage again: the PO's carriage line went with the first
  const po2 = { line_items: [poLine('a', 'RX-4402', 10, 11.2, { quantity_billed: 6 }), { ...carriage(10), quantity_billed: 1 }] };
  const second = [{ mpn: 'RX-4402', quantity: 4, unit_price: 11.2 }];
  const again = matchLines({ extraction: inv(second, 10), po: po2, vendorRule: ZERO, config: cfg() });
  assert.equal(again.reason.code, 'CARRIAGE_MISMATCH'); assert.match(again.reason.text, /10\.00 on the invoice vs 0\.00 still open on the PO \(its carriage line is already billed\)/);
  const ign = matchLines({ extraction: inv(second, 10), po: po2, vendorRule: IGNORE, config: cfg() });
  assert.equal(ign.ok, true); assert.equal(ign.carriage.poLineId, null, 'no open PO carriage line → the bill gets its own carriage line');
  assert.equal(matchLines({ extraction: inv(second), po: po2, vendorRule: ZERO, config: cfg() }).ok, true, 'no carriage on the second invoice is fine');
});
test('charges: a surcharge that does not name the delivery is a product surcharge; everything else is carriage', () => {
  for (const d of ['SUR02 PRODUCT GROUP 5% SURCHARGE', 'SUR02 PRODUCT SURCHARGE 5%', 'Order Surcharge', 'Raw material levy']) assert.equal(isProductSurcharge(d), true, d);
  for (const d of ['Carriage Net', 'del - Custom Delivery', 'SERVFC FREIGHT CHARGE', 'CARRIAGE PRE 10AM DELIVERY', 'Fuel surcharge', 'Delivery surcharge', 'Pallet surcharge', 'P&P', 'Other charges', '']) assert.equal(isProductSurcharge(d), false, d);
  assert.deepEqual(splitCharges({ totals: { carriage: 16.6 }, charges: [{ description: 'SUR02 PRODUCT GROUP 5% SURCHARGE', amount: 1.65 }, { description: 'Carriage Net', amount: 14.95 }] }), { carriage: 14.95, surcharge: 1.65, surcharges: [{ description: 'SUR02 PRODUCT GROUP 5% SURCHARGE', amount: 1.65 }] });
  assert.deepEqual(splitCharges({ totals: { carriage: 69.89 } }), { carriage: 69.89, surcharge: 0, surcharges: [] }, 'one carriage figure without a list stays carriage');
  assert.equal(splitCharges({ totals: { carriage: 1.65 }, charges: [{ description: 'Order Surcharge', amount: 1.65 }] }, { surchargeInPrice: false }).carriage, 1.65);
});
test('product surcharge is part of the product price: one the PO price contains lands on the PO price; one it does not contain is a price increase', () => {
  // the PO price (19.80) contains the 5%: the supplier prints 18.86 and a 5% surcharge row
  const po = { line_items: [poLine('a', 'BS-MT48', 6, 19.8)] };
  const e = withCharges(inv([{ mpn: 'BS-MT48', quantity: 6, unit_price: 18.86 }]), [{ description: 'SUR02 PRODUCT SURCHARGE 5%', amount: 5.66 }]);
  const inPrice = matchLines({ extraction: e, po, vendorRule: ZERO, config: cfg() });
  assert.equal(inPrice.ok, true, JSON.stringify(inPrice.problems)); assert.equal(inPrice.rates.a, 19.8033); assert.equal(inPrice.carriage.invoice, 0); assert.equal(inPrice.surcharge.amount, 5.66);
  assert.equal(inPrice.expected.gross, e.totals.gross); assert.equal(inPrice.expected.diff, 0); assert.match(inPrice.notes.join(' '), /surcharge 5\.66 \(SUR02 PRODUCT SURCHARGE 5%\) is part of the product price: \+5\.0% on every line/);
  // the PO price does not contain it: 19.80 + 5% against 19.80 → review; the carriage (equal to the PO) is not the problem
  const po2 = { line_items: [poLine('a', 'BS-MT48', 6, 19.8), carriage(14.95)] };
  const e2 = withCharges(inv([{ mpn: 'BS-MT48', quantity: 6, unit_price: 19.8 }]), [{ description: 'Product Group 5% Surcharge', amount: 5.94 }, { description: 'Carriage Net', amount: 14.95 }]);
  const extra = matchLines({ extraction: e2, po: po2, vendorRule: ZERO, config: cfg() });
  assert.equal(extra.ok, false); assert.equal(extra.reason.code, 'PRICE_MISMATCH'); assert.equal(extra.problems.length, 1); assert.equal(extra.carriage.ok, true); assert.equal(extra.carriage.invoice, 14.95);
  assert.match(extra.reason.text, /unit price 20\.79 incl\. the 5\.0% surcharge vs PO 19\.80 \(\+5\.0%; price increases always go to review\)/);
  // spread by value over several lines; a delivery surcharge stays carriage
  const po3 = { line_items: [poLine('a', 'A-1', 2, 10.3), poLine('b', 'B-1', 1, 20.6)] };
  const e3 = withCharges(inv([{ mpn: 'A-1', quantity: 2, unit_price: 10 }, { mpn: 'B-1', quantity: 1, unit_price: 20 }]), [{ description: 'Order Surcharge', amount: 1.2 }]);
  const spread = matchLines({ extraction: e3, po: po3, vendorRule: ZERO, config: cfg() });
  assert.equal(spread.ok, true, JSON.stringify(spread.problems)); assert.deepEqual(spread.rates, { a: 10.3, b: 20.6 }); assert.equal(spread.expected.diff, 0);
  const fuel = matchLines({ extraction: withCharges(inv([{ mpn: 'BS-MT48', quantity: 6, unit_price: 19.8 }]), [{ description: 'Fuel surcharge', amount: 3 }]), po, vendorRule: ZERO, config: cfg() });
  assert.equal(fuel.reason.code, 'CARRIAGE_MISMATCH'); assert.equal(fuel.surcharge.amount, 0);
  // SURCHARGE_IN_PRICE=false: the surcharge counts as carriage again
  const old = matchLines({ extraction: e, po, vendorRule: IGNORE, config: cfg({ SURCHARGE_IN_PRICE: 'false' }) });
  assert.equal(old.ok, true); assert.equal(old.carriage.invoice, 5.66); assert.equal(old.rates.a, 18.86);
});
test('value fallback: an item without a supplier code is matched by value only when one open line fits, nothing else could take it and the descriptions share a word', () => {
  const plain = (id, name, qty, rate, extra = {}) => poLine(id, null, qty, rate, { name, sku: `INT-${id}`, ...extra }); // internal SKU only
  const po = { line_items: [poLine('a', 'AB-1', 2, 10), plain('n', 'Anti-Slip GRP Stair Nosing: White, Profile - 55mm x 55mm', 22, 5.8), carriage(15)] };
  const line = (over = {}) => ({ mpn: 'SN1200WH', d: 'Anti-Slip GRP Stair Nosing 55mm x 55mm x 1.2m White', quantity: 22, unit_price: 5.8, ...over });
  const r = matchLines({ extraction: inv([{ mpn: 'AB-1', quantity: 2, unit_price: 10 }, line()], 15), po, vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { a: 2, n: 22 }); assert.equal(r.matched[1].via, 'value'); assert.equal(r.partial, false);
  assert.deepEqual(r.valueMatches, [{ code: 'SN1200WH', po_line: 'n', item_id: 'it-n', name: 'Anti-Slip GRP Stair Nosing: White, Profile - 55mm x 55mm' }]);
  assert.match(r.notes.join(' '), /SN1200WH: no Supplier Reference \/ MPN on PO line "Anti-Slip GRP Stair Nosing.*" — matched by value \(22 × 5\.80\); add Supplier Reference SN1200WH to the item/);
  const un = (extraction, p = po, over = {}) => matchLines({ extraction, po: p, vendorRule: ZERO, config: cfg(over) });
  assert.match(un(inv([line({ unit_price: 5.5 })], 15)).reason.text, /SN1200WH.*is not on the PO/, 'a different price is not the same value');
  assert.match(un(inv([line({ quantity: 30 })], 15)).reason.text, /SN1200WH.*is not on the PO/, 'more than is open on the line');
  assert.match(un(inv([line({ d: 'Drain cover' })], 15)).reason.text, /fits by value but the descriptions share no word/);
  assert.equal(un(inv([line()], 15), po, { LINE_VALUE_FALLBACK: 'false' }).reason.code, 'LINE_UNMATCHED');
  // narrow rule (LINE_VALUE_FALLBACK_WIDE=false): a PO line whose item HAS a supplier code is matched by that code or not at all
  const NARROW = { LINE_VALUE_FALLBACK_WIDE: 'false' };
  const coded = { line_items: [poLine('n', 'OTHER-CODE', 22, 5.8, { name: 'Anti-Slip GRP Stair Nosing: White' })] };
  assert.equal(un(inv([line()]), coded, NARROW).reason.code, 'LINE_UNMATCHED');
  const viaMpn = matchLines({ extraction: inv([line()]), po: { line_items: [plain('n', 'Anti-Slip GRP Stair Nosing: White', 22, 5.8)] }, items: new Map([['it-n', { part_number: 'OTHER-CODE', sku: 'INT-n' }]]), vendorRule: ZERO, config: cfg(NARROW) });
  assert.equal(viaMpn.reason.code, 'LINE_UNMATCHED', 'an item MPN that differs also blocks the value match');
  // the same product in two colours at the same price: two lines fit → review
  const twins = { line_items: [plain('w', 'Stair Nosing White', 2, 31.4), plain('b', 'Stair Nosing Black', 2, 31.4)] };
  const amb = un(inv([{ mpn: 'SN-W', d: 'Stair Nosing White', quantity: 2, unit_price: 31.4 }, { mpn: 'SN-B', d: 'Stair Nosing Black', quantity: 2, unit_price: 31.4 }]), twins);
  assert.equal(amb.ok, false); assert.equal(amb.problems.length, 2); assert.match(amb.reason.text, /has no code on the PO and its value fits more than one line \(Stair Nosing White; Stair Nosing Black\)/);
  // two invoice lines that could both take the one open line: billed together when they fit its open quantity
  // (LINE_GROUP_VARIANTS); without grouping, or beyond the open quantity → neither
  const one = { line_items: [plain('w', 'Stair Nosing White', 4, 31.4)] };
  const two = inv([{ mpn: 'SN-W', d: 'Stair Nosing White', quantity: 2, unit_price: 31.4 }, { mpn: 'SN-X', d: 'Stair Nosing White', quantity: 2, unit_price: 31.4 }]);
  const contested = un(two, one, { LINE_GROUP_VARIANTS: 'false' });
  assert.equal(contested.problems.length, 2); assert.equal(contested.reason.code, 'LINE_UNMATCHED');
  const grouped = un(two, one);
  assert.equal(grouped.ok, true, JSON.stringify(grouped.problems)); assert.deepEqual(grouped.quantities, { w: 4 });
  assert.match(grouped.notes.join(' '), /one of 2 invoice lines \(colours \/ variants\) billed together on this PO line/);
  assert.equal(un(two, { line_items: [plain('w', 'Stair Nosing White', 3, 31.4)] }).reason.code, 'LINE_UNMATCHED', 'together more than is open');
  // pack ↔ each also applies to a value match
  const packed = un(inv([{ mpn: 'SN-W', d: 'Stair Nosing White', quantity: 6, unit_price: 5 }]), { line_items: [plain('w', 'Stair Nosing White (box of 6)', 1, 30)] });
  assert.equal(packed.ok, true, JSON.stringify(packed.problems)); assert.deepEqual(packed.quantities, { w: 1 });
  assert.equal(shareWord('GRP Nosing 55mm', 'Stair nosing, 55mm'), true); assert.equal(shareWord('55mm x 55mm 1200', 'Profile - 55mm x 55mm'), false, 'sizes alone do not confirm a match');
});

// ---- pack ↔ each with the price per item rounded to the penny; a kit invoiced as its separate parts
test('pack ↔ each allows the price per item rounded to the penny: up to half a penny per item, either way; a short delivery still goes to review', () => {
  // 25 cartridges × 4.69 = 117.25 against a pack of 25 at 117.29 (4p under, allowance 12.5p) + carriage 20 → bill 164.70
  const po = (rate) => ({ line_items: [poLine('a', 'CT-109', 1, rate, { name: 'Sealant Cartridge 295ml (Pack of 25), Grey' }), carriage(20)] });
  const cart = (qty, price) => inv([{ mpn: 'CT-109', d: 'Sealant Cartridge 295ml Grey', quantity: qty, unit_price: price }], 20);
  const r = matchLines({ extraction: cart(25, 4.69), po: po(117.29), vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { a: 1 }); assert.equal(r.rates.a, 117.25); assert.equal(r.partial, false);
  assert.equal(r.expected.gross, 164.7); assert.equal(r.expected.diff, 0);
  assert.match(r.notes.join(' '), /invoiced 25 × 4\.69 = 117\.25, the PO counts it 25 to a pack \(1 × 117\.29\) — billed as 1 PO unit/);
  assert.match(r.notes.join(' '), /invoiced at 117\.25 vs PO 117\.29 \(-0\.0%, billed at the invoice price\)/);
  assert.deepEqual(packUnits({ qty: 25, lineTotal: 117.25, poRate: 117.29, available: 1, roundingPerItem: 0.005 }), { units: 1, rate: 117.25, factor: 25, rounding: 0.125 });
  // rounded up within the allowance is rounding too, not a price increase
  const up = matchLines({ extraction: cart(25, 4.69), po: po(117.21), vendorRule: ZERO, config: cfg() });
  assert.equal(up.ok, true, JSON.stringify(up.problems)); assert.equal(up.rates.a, 117.25);
  // beyond half a penny per item (25 × 4.70 = 117.50, 21p over) → no conversion, the plain reading goes to review
  assert.equal(matchLines({ extraction: cart(25, 4.7), po: po(117.29), vendorRule: ZERO, config: cfg() }).reason.code, 'QTY_EXCEEDS');
  // a short delivery (24 cartridges) is not a pack → review
  assert.equal(matchLines({ extraction: cart(24, 4.69), po: po(117.29), vendorRule: ZERO, config: cfg() }).reason.code, 'QTY_EXCEEDS');
  // PACK_ROUNDING_PER_ITEM=0 restores "the same money to the penny"
  assert.equal(matchLines({ extraction: cart(25, 4.69), po: po(117.29), vendorRule: ZERO, config: cfg({ PACK_ROUNDING_PER_ITEM: '0' }) }).ok, false);
  // the same invoice against an item without a supplier code: matched by value, then converted
  const keyless = { line_items: [poLine('a', null, 1, 117.29, { name: 'Sealant Cartridge 295ml (Pack of 25), Grey', sku: 'INT-a' }), carriage(20)] };
  const v = matchLines({ extraction: cart(25, 4.69), po: keyless, vendorRule: ZERO, config: cfg() });
  assert.equal(v.ok, true, JSON.stringify(v.problems)); assert.equal(v.matched[0].via, 'value'); assert.deepEqual(v.quantities, { a: 1 }); assert.equal(v.expected.gross, 164.7);
});

test('kit: invoice lines that match nothing else and make up the open kit line are billed as the kit; price rule as usual; ambiguous or not a kit → review', () => {
  const KIT = 'Resin Bound Kit: 3.5m² pack, KIT - Aggregate + Binding Quartz + Binder';
  const kitLine = (extra = {}) => poLine('k', null, 2, 66.8, { name: KIT, sku: 'INT-k', ...extra });
  const parts = (q = 2, binder = 15.94) => [
    { mpn: 'AGG-01', d: 'Aggregate 1-3mm 25kg', quantity: q, unit_price: 41.2 },
    { mpn: 'BQ-01', d: 'Binding Quartz 12.5kg', quantity: q, unit_price: 6.5 },
    { mpn: 'BND-01', d: 'Moisture Tolerant Binder', quantity: q, unit_price: binder },
    { mpn: 'UV-01', d: 'UV Stabiliser', quantity: q, unit_price: 1.5 },
  ];
  // 4 parts × 2 = 130.28 = 2 kits at 65.14 (−2.5%) + carriage 102.74 under Ignore → gross 279.62
  const r = matchLines({ extraction: inv(parts(), 102.74), po: { line_items: [kitLine(), carriage(12)] }, vendorRule: IGNORE, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { k: 2 }); assert.equal(r.rates.k, 65.14); assert.equal(r.partial, false);
  assert.equal(r.matched.length, 1); assert.equal(r.matched[0].via, 'kit'); assert.deepEqual(r.matched[0].parts, ['AGG-01', 'BQ-01', 'BND-01', 'UV-01']);
  assert.equal(r.expected.gross, 279.62); assert.equal(r.expected.diff, 0);
  assert.match(r.notes.join(' '), /invoiced as 4 separate parts \(AGG-01, BQ-01, BND-01, UV-01\) totalling 130\.28 — billed as the kit, 2 × 65\.14/);
  assert.match(r.notes.join(' '), /invoiced at 65\.14 vs PO 66\.80 \(-2\.5%, billed at the invoice price\)/);
  const run = (extraction, po, over = {}) => matchLines({ extraction, po, vendorRule: IGNORE, config: cfg(over) });
  // the parts cost more than the kit → review, and the report says why
  const dear = run(inv(parts(2, 18.8)), { line_items: [kitLine()] }); // 136.00 = 2 × 68.00 (+1.8%)
  assert.equal(dear.ok, false); assert.equal(dear.reason.code, 'LINE_UNMATCHED');
  assert.match(dear.reason.text, /the 4 invoice lines not on the PO \(AGG-01, BQ-01, BND-01, UV-01\) add up to 136\.00 = 2 × 68\.00 vs the kit line "Resin Bound Kit.*" at 66\.80 \(\+1\.8%\) — not billed as the kit/);
  // more than 5% below → review as well
  assert.equal(run(inv(parts(2, 5)), { line_items: [kitLine()] }).ok, false);
  // KIT_RULE=false → the parts are simply not on the PO
  assert.equal(run(inv(parts()), { line_items: [kitLine()] }, { KIT_RULE: 'false' }).reason.code, 'LINE_UNMATCHED');
  // a PO line that is not named as a kit is never taken by parts
  assert.match(run(inv(parts()), { line_items: [kitLine({ name: 'Resin Bound Surfacing 3.5m² pack' })] }).reason.text, /AGG-01.*is not on the PO/);
  // two kit lines the parts would fit → review
  const twoKits = { line_items: [kitLine(), poLine('k2', null, 2, 66.8, { name: `${KIT} (second colour)`, sku: 'INT-k2' })] };
  assert.match(run(inv(parts()), twoKits).reason.text, /fits more than one kit line/);
  // one leftover line is not a kit
  assert.equal(run(inv(parts().slice(0, 1)), { line_items: [kitLine()] }).ok, false);
  // the rest of the invoice is matched as usual alongside the kit
  const mixed = run(inv([{ mpn: 'AB-1', quantity: 2, unit_price: 10 }, ...parts()]), { line_items: [poLine('a', 'AB-1', 2, 10), kitLine()] });
  assert.equal(mixed.ok, true, JSON.stringify(mixed.problems)); assert.deepEqual(mixed.quantities, { a: 2, k: 2 });
  // the kit item carries one part's code as its Supplier Reference: that part still counts as a part of the kit
  const refd = run(inv(parts()), { line_items: [poLine('k', 'AGG-01', 2, 66.8, { name: KIT })] });
  assert.equal(refd.ok, true, JSON.stringify(refd.problems)); assert.deepEqual(refd.quantities, { k: 2 }); assert.equal(refd.matched.length, 1);
  // the kit invoiced whole under its own code, plus a line that is not on the PO: the kit is not rebuilt from them
  const whole = run(inv([{ mpn: 'KIT-1', d: 'Resin Bound Kit', quantity: 2, unit_price: 64 }, { mpn: 'PAL', d: 'Pallet', quantity: 1, unit_price: 1 }]), { line_items: [poLine('k', 'KIT-1', 2, 66.8, { name: KIT })] });
  assert.equal(whole.ok, false); assert.equal(whole.reason.code, 'LINE_UNMATCHED'); assert.match(whole.reason.text, /^"PAL" \(qty 1\) is not on the PO/);
  // one of two kits already billed: the parts of one kit close the line
  const second = run(inv(parts(1)), { line_items: [kitLine({ quantity_billed: 1 })] });
  assert.equal(second.ok, true, JSON.stringify(second.problems)); assert.deepEqual(second.quantities, { k: 1 }); assert.equal(second.rates.k, 65.14);
});

// ---- wider value matching (LINE_VALUE_FALLBACK_WIDE): price inside the rule, colour/variant codes, a single line on both sides
test('wide value fallback: price inside the price rule, an item with a different or no supplier code, a single product line without a shared word; ambiguity still goes to review', () => {
  const NARROW = { LINE_VALUE_FALLBACK_WIDE: 'false' };
  const plain = (id, name, qty, rate, extra = {}) => poLine(id, null, qty, rate, { name, sku: `INT-${id}`, ...extra });
  const run = (extraction, po, over = {}, rule = ZERO) => matchLines({ extraction, po, vendorRule: rule, config: cfg(over) });

  // colour code on the invoice, no code on the item, a few pence below the PO price (per-litre price, priced from the line total)
  const po1 = { line_items: [plain('k', 'Alkyd Gloss Finish: 20L, Gloss, (COLOUR)', 4, 306.73), carriage(75)] };
  const x1 = { line_items: [{ mpn: 'GF255-RAL9010-20L', description: 'ALKYD GLOSS FINISH PURE WHITE RAL 9010 20 LITRES', quantity: 4, unit_price: 15.33, line_total: 1226.4 }], charges: [{ description: 'FREIGHT CHARGE', amount: 75 }], totals: { net: 1301.4, vat: 260.28, carriage: 75, gross: 1561.68 } };
  const a = run(x1, po1, {}, FIXED5);
  assert.equal(a.ok, true, JSON.stringify(a.problems)); assert.deepEqual(a.quantities, { k: 4 }); assert.equal(a.rates.k, 306.6); assert.equal(a.expected.gross, 1561.68);
  assert.match(a.notes.join(' '), /matched by value \(4 × 306\.60\)/); assert.match(a.notes.join(' '), /billed at the invoice price/);
  assert.equal(run(x1, po1, NARROW, FIXED5).reason.code, 'LINE_UNMATCHED', 'narrow: not the same price to the penny');

  // the item has a Supplier Reference, the invoice line prints none (price after a line discount)
  const po2 = { line_items: [poLine('h', 'HC-381-BLUE', 1, 53.65, { name: 'Hammered Finish: 5L, Blue, Hammered' }), carriage(10)] };
  const x2 = { line_items: [{ mpn: null, description: 'HAMMERED FINISH BLUE 5lt', quantity: 1, unit_price: 71.53, line_total: 53.65 }], charges: [{ description: 'Carriage', amount: 10 }], totals: { net: 63.65, vat: 12.73, carriage: 10, gross: 76.38 } };
  const b = run(x2, po2);
  assert.equal(b.ok, true, JSON.stringify(b.problems)); assert.deepEqual(b.quantities, { h: 1 });
  assert.match(b.notes.join(' '), /no supplier code on the invoice line \(item's Supplier Reference HC-381-BLUE\) — PO line "Hammered Finish: 5L, Blue, Hammered" matched by value/);
  assert.equal(b.valueMatches[0].item_code, 'HC-381-BLUE');
  assert.equal(run(x2, po2, NARROW).reason.code, 'LINE_UNMATCHED');

  // a colour/tint code that is not the item's Supplier Reference, no shared word, the only product line on both sides,
  // an order surcharge folded into the price, part of the quantity (4 of 5)
  const po3 = { line_items: [poLine('t', 'TC-2100-04', 5, 67.03, { name: 'Topcoat Custom Colour Aerosols: 400ml (Pack of 9)' }), { ...carriage(0.01), name: 'Shipping' }] };
  const x3 = { line_items: [{ mpn: 'TB2107TN', description: '**tint** RAL 5005', quantity: 4, unit_price: 65.06, line_total: 260.24 }, { mpn: 'TB2107.1', description: 'TINT BASE TRANSPARENT 1LTR', quantity: 4, unit_price: 0, line_total: 0 }], charges: [{ description: 'Order Surcharge', amount: 7.81 }], totals: { net: 268.05, vat: 53.61, carriage: 7.81, gross: 321.66 } };
  const c = run(x3, po3);
  assert.equal(c.ok, true, JSON.stringify(c.problems)); assert.deepEqual(c.quantities, { t: 4 }); assert.equal(c.partial, true); assert.equal(c.expected.gross, 321.66);
  assert.match(c.notes.join(' '), /supplier code TB2107TN is not the item's Supplier Reference TC-2100-04 — PO line ".*" matched by value \(4 × 67\.01\), the only product line on the invoice and on the PO/);
  // the same invoice line against a PO with a second open product line needs the shared word → review
  const po3b = { line_items: [...po3.line_items, plain('o', 'Primer Grey 1L', 2, 12)] };
  assert.match(run(x3, po3b).reason.text, /fits by value but the descriptions share no word/);

  // still outside the price rule (−13%) → not matched; two candidates inside the rule → review
  const po4 = { line_items: [plain('f', 'Flame Retardant Topcoat: 2.5L, Eggshell', 1, 47.15)] };
  assert.equal(run({ line_items: [{ mpn: 'EGG25', description: 'FLAME RETARDANT EGGSHELL 2.5LTR', quantity: 1, unit_price: 41, line_total: 41 }], totals: { gross: 49.2 } }, po4).reason.code, 'LINE_UNMATCHED');
  const twins = { line_items: [plain('w', 'Stair Nosing White', 2, 31.4), plain('b', 'Stair Nosing Black', 2, 30.9)] };
  assert.match(run(inv([{ mpn: 'SN-X', d: 'Stair Nosing', quantity: 2, unit_price: 30.5 }]), twins).reason.text, /fits more than one line/);
  // an exact fit wins over a line that only fits inside the band (46.00 is Thermocoat, not the 47.15 topcoat at −2.4%)
  const pair = { line_items: [plain('c', 'Thermocoat WI Ultimate: 2.5KG', 1, 46), plain('f', 'Flame Retardant Topcoat: 2.5L', 1, 47.15)] };
  const ex = run(inv([{ mpn: 'TW25', d: 'THERMOCOAT WI 2.5KG', quantity: 1, unit_price: 46 }, { mpn: 'FR25', d: 'FLAME RETARDANT TOPCOAT 2.5L', quantity: 1, unit_price: 46.5 }]), pair);
  assert.equal(ex.ok, true, JSON.stringify(ex.problems)); assert.deepEqual(ex.quantities, { c: 1, f: 1 });
});

test('rows without a price (components listed under a priced line) are ignored and noted; a priced line that was not read trips the totals guard', () => {
  const plain = (id, name, qty, rate) => poLine(id, null, qty, rate, { name, sku: `INT-${id}` });
  const po = { line_items: [plain('m', 'Epoxy MT 100: 25KG, Clear', 2, 246), plain('a', 'Add 250: 0.25kg', 6, 15), carriage(47)] };
  const lines = [
    { mpn: '0000093026', description: 'EPOXY MT 100 NEW', quantity: 2, unit_price: 246, line_total: 492 },
    { mpn: '0020093019', description: 'EPOXY MT 100 NEW KOMP A', quantity: 2, unit_price: null, line_total: null },
    { mpn: '0021093006', description: 'EPOXY MT 100 NEW KOMP B', quantity: 2, unit_price: null, line_total: null },
    { mpn: '0000627183', description: 'ADD 250 0,25 KG', quantity: 6, unit_price: 15, line_total: 90 },
  ];
  const r = matchLines({ extraction: { line_items: lines, charges: [{ description: 'Freight costs', amount: 47 }], totals: { net: 629, vat: 125.8, carriage: 47, gross: 754.8 } }, po, vendorRule: ZERO, config: cfg() });
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { m: 2, a: 6 });
  assert.match(r.notes.join(' '), /"0020093019": row without a price \(a component of a priced line\) ignored/);
  // the reader missed the price of a real line: the invoice total no longer adds up → review
  const missed = matchLines({ extraction: { line_items: lines, charges: [{ description: 'Freight costs', amount: 47 }], totals: { net: 729, vat: 145.8, carriage: 47, gross: 874.8 } }, po, vendorRule: ZERO, config: cfg() });
  assert.equal(missed.reason.code, 'TOTAL_MISMATCH');
});

// ---- colour lines against one PO line; separately priced components of two-pack products
test('colour lines: several codes in the Supplier Reference, a base code matches its colour variants, several lines add up on one PO line at the weighted price', () => {
  const run = (extraction, po, over = {}, items = new Map()) => matchLines({ extraction, po, items, vendorRule: ZERO, config: cfg(over) });
  // base code on the item: every colour code that starts with it matches; quantities add up, the bill carries the weighted price
  const po = { line_items: [poLine('g', 'PM255', 10, 30, { name: 'Gloss Finish: 5L, (COLOUR)' })] };
  const x = inv([
    { mpn: 'PM255-RAL9010-5L', d: 'GLOSS FINISH WHITE 5L', quantity: 4, unit_price: 30 },
    { mpn: 'PM255-RAL9005-5L', d: 'GLOSS FINISH BLACK 5L', quantity: 3, unit_price: 29 },
    { mpn: 'PM255-RAL7035-5L', d: 'GLOSS FINISH GREY 5L', quantity: 3, unit_price: 30 },
  ]);
  const r = run(x, po);
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { g: 10 }); assert.equal(r.rates.g, 29.7); assert.equal(r.partial, false);
  assert.match(r.notes.join(' '), /supplier code PM255-RAL9005-5L matched on the base code PM255/);
  // together beyond the open quantity → QTY_EXCEEDS
  assert.equal(run(inv([{ mpn: 'PM255-RAL9010-5L', quantity: 8, unit_price: 30 }, { mpn: 'PM255-RAL9005-5L', quantity: 3, unit_price: 30 }]), po).reason.code, 'QTY_EXCEEDS');
  // codes that share no base: listed in the Supplier Reference separated by ; (or in a "Supplier Codes" item field)
  const listed = { line_items: [poLine('t', 'TC-2100-04; TB2107TN, TB5005', 5, 67.03, { name: 'Topcoat Custom Colour' })] };
  const t = run(inv([{ mpn: 'TB2107TN', quantity: 2, unit_price: 67.03 }, { mpn: 'TB5005', quantity: 3, unit_price: 67.03 }]), listed);
  assert.equal(t.ok, true, JSON.stringify(t.problems)); assert.deepEqual(t.quantities, { t: 5 });
  const viaAlias = run(inv([{ mpn: 'XY-77', quantity: 1, unit_price: 67.03 }]), { line_items: [poLine('t', 'TC-2100-04', 5, 67.03, { name: 'Topcoat' })] }, {}, new Map([['it-t', { custom_fields: [{ label: 'Supplier Codes', value: 'XY-77 | XY-78' }] }]]));
  assert.equal(viaAlias.ok, true, JSON.stringify(viaAlias.problems));
  // a base code shared by two sizes: only the line inside the price rule takes it; neither → not matched by code
  const sizes = { line_items: [poLine('s5', 'PA7700', 3, 79.53, { name: 'Acrylic Urethane 5L' }), poLine('s20', 'PA7700', 2, 290, { name: 'Acrylic Urethane 20L' })] };
  const sz = run(inv([{ mpn: 'PA7700SG-BLACK-20L', d: 'ACRYLIC URETHANE 20L', quantity: 2, unit_price: 288 }]), sizes);
  assert.equal(sz.ok, true, JSON.stringify(sz.problems)); assert.deepEqual(sz.quantities, { s20: 2 });
  assert.equal(poLineKeys(poLine('m', 'A-1; B-2 ,C-3|D-4', 1, 1)).map((k) => k.raw).join(' '), 'A-1 B-2 C-3 D-4');
});

test('components: base + hardener priced separately are billed as the two-pack PO line; several products on one invoice; ambiguity and price still go to review', () => {
  const plain = (id, name, qty, rate) => poLine(id, null, qty, rate, { name, sku: `INT-${id}` });
  const run = (extraction, po, over = {}) => matchLines({ extraction, po, vendorRule: ZERO, config: cfg(over) });
  // one two-pack line (named "Two Pack"): base 5L + activator 1L
  const tp = { line_items: [plain('c', 'Polyurethane Topcoat Two Pack: 2K, 6L, Matt', 1, 98.4), carriage(0.01)] };
  const r = run(inv([{ mpn: 'PU-BASE-5L', d: 'PU TOPCOAT BASE 5L', quantity: 1, unit_price: 82 }, { mpn: 'PU-ACT-1L', d: 'ACTIVATOR 1L', quantity: 1, unit_price: 16 }]), tp);
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.deepEqual(r.quantities, { c: 1 }); assert.equal(r.rates.c, 98);
  assert.match(r.notes.join(' '), /invoiced as 2 separate parts \(PU-BASE-5L, PU-ACT-1L\) totalling 98\.00 — billed as this PO line, 1 × 98\.00/);
  // two products not named as kits, each invoiced as comp A + comp B; the parts go to the line they share a word with
  const two = { line_items: [plain('b', 'Zinc Primer: 9L, Grey, Matt', 1, 169.71), plain('p', 'Epoxy Express (Off White- 20L- Matt)', 1, 157), carriage(100)] };
  const parts = [
    { mpn: 'BAR-A', d: 'ZINC PRIMER 80 COMP A GREY', quantity: 1, unit_price: 140 },
    { mpn: 'BAR-B', d: 'ZINC PRIMER 80 COMP B', quantity: 1, unit_price: 29.71 },
    { mpn: 'PGE-A', d: 'EPOXY EXPRESS COMP A OFF WHITE', quantity: 1, unit_price: 125 },
    { mpn: 'PGE-B', d: 'EPOXY EXPRESS COMP B', quantity: 1, unit_price: 30 },
  ];
  const j = run(inv(parts, 100), two);
  assert.equal(j.ok, true, JSON.stringify(j.problems)); assert.deepEqual(j.quantities, { b: 1, p: 1 }); assert.equal(j.rates.p, 155);
  assert.match(j.notes.join(' '), /billed as this PO line/);
  assert.equal(run(inv(parts, 100), two, { COMPONENT_RULE: 'false' }).reason.code, 'LINE_UNMATCHED', 'without the component rule only kit-named lines take parts');
  // a component priced so that its product goes over the PO price → review with the reason
  const dear = run(inv([parts[0], { ...parts[1], unit_price: 40 }, parts[2], parts[3]], 100), two);
  assert.equal(dear.ok, false); assert.equal(dear.reason.code, 'LINE_UNMATCHED');
  // parts that share no word with any PO line and no kit-named line → not matched
  assert.equal(run(inv([{ mpn: 'X1', d: 'BASE', quantity: 1, unit_price: 80 }, { mpn: 'X2', d: 'HARDENER', quantity: 1, unit_price: 18 }]), { line_items: [plain('z', 'Floor Coating 6L', 1, 98.4)] }).reason.code, 'LINE_UNMATCHED');
  // a single unpriced-looking leftover is never a two-pack: one part is not enough
  assert.equal(run(inv([{ mpn: 'PU-BASE-5L', d: 'PU TOPCOAT BASE 5L', quantity: 1, unit_price: 98 }]), { line_items: [plain('c', 'Polyurethane Topcoat: 6L', 1, 120)] }).reason.code, 'LINE_UNMATCHED');
});

test('vendor Price Rule: the dropdown read by label; any lower price (Accept Below) or any difference (Accept Any) billed at the invoice price for lines matched on a code; value matches keep the global policy', () => {
  // reading the field (sandbox and production shapes, wording-tolerant, default standard)
  assert.equal(vendorPriceRule({ custom_fields: [{ label: 'Price Rule', value: 'Accept Below PO Price' }] }), 'below');
  assert.equal(vendorPriceRule({ custom_fields: [{ label: 'Price Rule', value: 'Accept Any Price Difference' }] }), 'any');
  assert.equal(vendorPriceRule({ custom_fields: [{ label: 'Price Rule', value: 'Standard (up to 5% below PO)' }] }), 'standard');
  assert.equal(vendorPriceRule({ cf__sb_20000000001_price_rule: 'accept below po price' }), 'below');
  assert.equal(vendorPriceRule({ custom_fields: [] }), 'standard');

  const po = { line_items: [poLine('a', 'MB7260031E1', 6, 29.16)] };
  const low = inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 20.00 }]); // −31.4%
  const high = inv([{ mpn: 'MB7260031E1', quantity: 6, unit_price: 31.50 }]); // +8.0%
  const run = (extraction, priceRule) => matchLines({ extraction, po, vendorRule: { ...ZERO, priceRule }, config: cfg() });

  // Standard (and no rule at all) = the global policy
  assert.equal(run(low, 'standard').reason.code, 'PRICE_MISMATCH');
  assert.equal(run(low, undefined).reason.code, 'PRICE_MISMATCH');
  assert.equal(run(high, 'standard').reason.code, 'PRICE_MISMATCH');
  // Accept Below: any lower price billed at the invoice price, with a note naming the rule; increases still to review
  const b = run(low, 'below');
  assert.equal(b.ok, true, JSON.stringify(b.problems)); assert.equal(b.rates.a, 20);
  assert.match(b.notes.join(' | '), /-31\.4%, billed at the invoice price — supplier Price Rule "Accept Below PO Price"/);
  const bh = run(high, 'below');
  assert.equal(bh.ok, false); assert.equal(bh.reason.code, 'PRICE_MISMATCH'); assert.match(bh.reason.text, /price increases always go to review/);
  // Accept Any: both directions billed at the invoice price
  const al = run(low, 'any'); assert.equal(al.ok, true); assert.equal(al.rates.a, 20);
  const ah = run(high, 'any'); assert.equal(ah.ok, true); assert.equal(ah.rates.a, 31.5);
  assert.match(ah.notes.join(' | '), /\+8\.0%, billed at the invoice price — supplier Price Rule "Accept Any Price Difference"/);
  // the expected bill total follows the invoice
  assert.equal(ah.expected.gross, r2(6 * 31.5 * 1.2));

  // a line matched by VALUE (no supplier code on the PO item) keeps the global policy, even under Accept Any
  const poNoCode = { line_items: [poLine('v', null, 1, 47.15, { name: 'Flame Retardant Topcoat 2.5L Eggshell' })] };
  const egg = inv([{ mpn: 'EGG 2.5 SP', d: 'FLAME RETARDANT EGGSHELL 2.5LTR', quantity: 1, unit_price: 41.00 }]); // −13%
  const v = matchLines({ extraction: egg, po: poNoCode, vendorRule: { ...ZERO, priceRule: 'any' }, config: cfg() });
  assert.equal(v.ok, false);
});
