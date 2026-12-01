// The fix ledger of 2026-10-22 (A01–A14, B01–B18, C01–C02): physical receipt entitlement apart from matching, supplier
// returns derived from the source line, one correction balance per source, collection identity, customer refunds from
// a chosen account, roll reconciliation, roll-count receipts, and the screens and reports the ledger asks for.
// advance allocation, and the shipment reconciliation still readable after close.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_ledger_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-ledger-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx, adminPool } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const M = await import('../src/trader/masters.ts');
const P = await import('../src/trader/products.ts');
const U = await import('../src/trader/units.ts');
const SUP = await import('../src/trader/suppliers.ts');
const VAT = await import('../src/trader/vat.ts');
const PUR = await import('../src/trader/purchasing.ts');
const PO = await import('../src/trader/orders.ts');
const SAL = await import('../src/trader/sales.ts');
const SREP = await import('../src/trader/stock-reports.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = '2026-10-20';
const READY = { vat_status: 'registered' as const, address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } };

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

const FABRICS: [string, string, string][] = [['F101', 'أوكسفورد سماوي', '13.00'], ['F102', 'كتان بيج', '18.00']];

async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  await T(c, (t) => VAT.seedTaxes(t, c));
  const branch = (await T(c, (t) => t.query('select id, cash_account_id from branches where company_id = $1 order by id limit 1', [c.companyId]))).rows[0];
  const warehouse = (await T(c, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branch.id]))).rows[0].id as number;
  const vatS = (await T(c, (t) => t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]))).rows[0].id as number;
  const yard = (((await T(c, (t) => U.listUnits(t, c))) as any).rows as any[]).find((u) => u.key === 'yard');
  const sup: any = (await T(c, (t) => SUP.createSupplier(t, c, { reference: `${code}-SUP`, name: `مورد ${code}`, legal_name: `مؤسسة ${code}`, tax_number: '300000000000003', ...READY }))).card;
  const svc: any = (await T(c, (t) => SUP.createSupplier(t, c, { reference: `${code}-SVC`, name: `خدمات ${code}`, legal_name: `خدمات ${code}`, tax_number: '300000000000013', ...READY }))).card;
  const items: any[] = [];
  for (const [sku, name] of FABRICS) items.push(((await T(c, (t) => P.saveProduct(t, c, { sku: `${code}-${sku}`, name_ar: name, purchase_tax_id: vatS }))) as any).card);
  const moved = async (account: string) => (await T(c, (t) => t.query(
    `select coalesce(sum(l.debit - l.credit), 0)::numeric(20,2)::text as n from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where l.company_id = $1 and d.code = $2`, [c.companyId, account]))).rows[0].n as string;
  const tax = { definition_id: vatS, deductible_percent: '100', deductible_confirmed: true };
  return { c, branch: branch.id as number, warehouse, cash: branch.cash_account_id as number, vatS, yard, sup, svc, items, moved, tax };
}
type Books = Awaited<ReturnType<typeof books>>;

// an approved order of 100 yd of each fabric, billed whole on one invoice, on one shipment
async function billed(x: Books, ref: string) {
  const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: ref, date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
    lines: FABRICS.map(([, , price], i) => ({ kind: 'fabric', item_id: x.items[i].id, unit_id: x.yard.id, quantity: '100', price, discount: '0', tax_definition_id: x.vatS })) }));
  const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
  const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: `${ref} شحنة`, branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
  await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
  const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: order.order.id, external_ref: `${ref}-INV`, tax: x.tax,
    lines: FABRICS.map(([, , price], i) => ({ kind: 'goods', item_id: x.items[i].id, unit_id: x.yard.id, quantity: '100', amount: (100 * Number(price)).toFixed(2), order_line_id: order.lines[i].id })) } as any));
  return { ship, inv };
}

describe('A01 — a receipt during matching', () => {
  test('superseded by the final fix file §3: no unbilled receipt exists to match, so the shipment is received once at its actual cost', async () => {
    const x = await books('LA01');
    const { ship } = await billed(x, 'A01');
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, mode: 'grni',
      lines: [{ item_id: x.items[0].id, metres: '91.44', estimate: '13' }] } as any)), /قبل اكتمال التكاليف الفعلية/);
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '91.44' }] }] }));
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '1' }] }] })), /يتجاوز المتبقي/);
  });
});

describe('A02/A03/B06 — supplier returns and notes share one correction balance', () => {
  test('the claim and VAT of a return come from the invoice line; nothing is consumed twice', async () => {
    const x = await books('LA02');
    const { ship, inv } = await billed(x, 'A02');
    // A03: a price note while the shipment gathers its costs sees only what the invoice still carries (3100 / 465)
    const note = (amount: string, vat: string) => T(x.c, (t) => PUR.postSupplierNote(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, kind: 'credit', amount, vat, source_document_id: inv.id } as any));
    await assert.rejects(note('3100.01', '465.00'), /يتجاوز الباقي القابل للتصحيح/);
    await assert.rejects(note('3100.00', '465.01'), /يتجاوز الباقي القابل للتصحيح/);
    await note('200.00', '30.00');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    const item = x.items[0].id;
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: item, rolls: [{ metres: '50' }, { metres: '41.44' }] }] }));
    const basis: any = await T(x.c, (t) => PUR.returnBasis(t, x.c, { source_document_id: inv.id, item_id: item, metres: '10' }));
    assert.deepEqual([basis.line.origin.metres, basis.line.origin.net, basis.line.origin.tax], ['91.44', '1300.00', '195.00']);
    assert.equal(basis.suggested.claim, '142.17');
    const ret = (extra: any, req?: string) => T(x.c, (t) => PUR.postReturn(t, x.c, { date: day, party_id: x.sup.id, warehouse_id: x.warehouse, item_id: item, metres: '10',
      source_document_id: inv.id, supplier_ref: 'SR-01', supplier_doc_kind: 'credit_note', supplier_doc_date: day, reason: 'عيب نسيج', request_id: req, ...extra } as any));
    await assert.rejects(ret({ vat: '30.00' }), /ضريبة المرتجع تتبع سطر الفاتورة/);
    await assert.rejects(ret({ claim: '150.00' }), /سبب فرق/);
    const first: any = await ret({}, 'A02-R1');
    assert.equal(first.claim, basis.suggested.claim);
    assert.equal(first.vat, basis.suggested.vat);
    const again: any = await ret({}, 'A02-R1'); // a retry returns the same document
    assert.equal(again.id, first.id);
    await assert.rejects(ret({ supplier_ref: 'SR-01' }), /مسجل سابقًا/);
    // the rest of the line: the last metres take the exact remainder
    const rest: any = await T(x.c, (t) => PUR.postReturn(t, x.c, { date: day, party_id: x.sup.id, warehouse_id: x.warehouse, item_id: item, metres: '81.44', source_document_id: inv.id } as any));
    assert.equal(BigInt(Math.round(Number(rest.claim) * 100)) + BigInt(Math.round(Number(first.claim) * 100)), 130000n);
    assert.equal(BigInt(Math.round(Number(rest.vat) * 100)) + BigInt(Math.round(Number(first.vat) * 100)), 19500n);
    await assert.rejects(T(x.c, (t) => PUR.postReturn(t, x.c, { date: day, party_id: x.sup.id, warehouse_id: x.warehouse, item_id: item, metres: '0.01', source_document_id: inv.id } as any)), /يتجاوز القابل للرد/);
    // after the returns: 3100 − 200 (note) − 1300 (returns of the first fabric) = 1600; VAT 465 − 30 − 195 = 240
    const bal: any = await T(x.c, (t) => PUR.correctionBalance(t, x.c, inv.id));
    assert.deepEqual([bal.document.left.net, bal.document.left.tax], ['1600.00', '240.00']);
    assert.equal(bal.corrections.length, 3);
    assert.equal(bal.corrections[1].external_ref, 'SR-01');
    assert.equal(bal.corrections[1].reason, 'عيب نسيج');
    // the shipment's cost is locked by its receipt: a further price note is refused (final fix file §3.3)
    await assert.rejects(note('10.00', '1.50'), /مقفلة/);
  });

  test('a VAT the invoice could not deduct comes back off the stock cost, not to input VAT', async () => {
    const x = await books('LA02B');
    const tax40 = { ...x.tax, deductible_percent: '40' };
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'A02B', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
      lines: [{ kind: 'fabric', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', price: '13.00', discount: '0', tax_definition_id: x.vatS }] }));
    const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'A02B', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
    const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: order.order.id, external_ref: 'A02B-INV', tax: tax40,
      lines: [{ kind: 'goods', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', amount: '1300.00', order_line_id: order.lines[0].id }] } as any));
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '91.44' }] }] }));
    const inputBefore = await x.moved('11501');
    const r: any = await T(x.c, (t) => PUR.postReturn(t, x.c, { date: day, party_id: x.sup.id, warehouse_id: x.warehouse, item_id: x.items[0].id, metres: '91.44', source_document_id: inv.id } as any));
    assert.deepEqual([r.claim, r.vat, r.deductible_vat], ['1300.00', '195.00', '78.00']);
    assert.equal(Number(await x.moved('11501')), Number(inputBefore) - 78);
    assert.equal(await x.moved('11301'), '0.00'); // the whole capitalised cost (1300 + 117 non-deductible) left the stock
  });
});

describe('A07 — a receipt on a shipment allocated by roll count', () => {
  test('the counts 2/3/1 split the shared cost; the receipt takes its share by the metres: 1500 / 3450 / 6450', async () => {
    const x = await books('LA07');
    const third: any = ((await T(x.c, (t) => P.saveProduct(t, x.c, { sku: 'LA07-F103', name_ar: 'حرير', purchase_tax_id: x.vatS }))) as any).card;
    const metre = (((await T(x.c, (t) => U.listUnits(t, x.c))) as any).rows as any[]).find((u) => u.key === 'metre');
    const items = [x.items[0].id, x.items[1].id, third.id];
    const spec = [['100', '12.00', '1200.00'], ['200', '15.00', '3000.00'], ['300', '21.00', '6300.00']];
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'A07', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
      lines: spec.map(([q, p], i) => ({ kind: 'fabric', item_id: items[i], unit_id: metre.id, quantity: q, price: p, discount: '0', tax_definition_id: x.vatS })) }));
    const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'A07', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: order.order.id, external_ref: 'A07-INV', tax: x.tax,
      lines: spec.map(([q, , a], i) => ({ kind: 'goods', item_id: items[i], unit_id: metre.id, quantity: q, amount: a, order_line_id: order.lines[i].id })) } as any));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'A07-SVC', tax: x.tax,
      lines: [{ kind: 'shared', amount: '900.00', description: 'نقل' }] } as any));
    const counts = { [items[0]]: 2, [items[1]]: 3, [items[2]]: 1 };
    const alloc: any = await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'rolls', roll_counts: counts }));
    assert.deepEqual(alloc.shares.map((s: any) => s.amount), ['300.00', '450.00', '150.00']);
    const rc = (item: number, rolls: string[]) => T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id,
      lines: [{ item_id: item, rolls: rolls.map((metres) => ({ metres })) }] }));
    await assert.rejects(rc(items[0], ['41', '60']), /يتجاوز المتبقي للاستلام/);
    const a: any = await rc(items[0], ['40', '60']);
    await assert.rejects(rc(items[0], ['1']), /يتجاوز المتبقي للاستلام/);
    const b: any = await rc(items[1], ['50', '70', '80']);
    const cc: any = await rc(items[2], ['300']);
    assert.deepEqual([a.lines[0].cost, b.lines[0].cost, cc.lines[0].cost], ['1500.00', '3450.00', '6450.00']);
    assert.equal(await x.moved('11701'), '0.00');
    assert.equal(await x.moved('11301'), '11400.00');
  });
});

describe('T19 — a manual allocation without documentation', () => {
  test('450/300/150 of 900 approves without reason or evidence; the final costs 1650/3300/6450 total 11400', async () => {
    const x = await books('LT19');
    const third: any = ((await T(x.c, (t) => P.saveProduct(t, x.c, { sku: 'LA07-F103', name_ar: 'حرير', purchase_tax_id: x.vatS }))) as any).card;
    const metre = (((await T(x.c, (t) => U.listUnits(t, x.c))) as any).rows as any[]).find((u) => u.key === 'metre');
    const items = [x.items[0].id, x.items[1].id, third.id];
    const spec = [['100', '12.00', '1200.00'], ['200', '15.00', '3000.00'], ['300', '21.00', '6300.00']];
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'T19', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
      lines: spec.map(([q, p], i) => ({ kind: 'fabric', item_id: items[i], unit_id: metre.id, quantity: q, price: p, discount: '0', tax_definition_id: x.vatS })) }));
    const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'T19', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: order.order.id, external_ref: 'T19-INV', tax: x.tax,
      lines: spec.map(([q, , a], i) => ({ kind: 'goods', item_id: items[i], unit_id: metre.id, quantity: q, amount: a, order_line_id: order.lines[i].id })) } as any));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'T19-SVC', tax: x.tax,
      lines: [{ kind: 'shared', amount: '900.00', description: 'نقل' }] } as any));
    const ok: any = await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'manual', manual: { [items[0]]: '450.00', [items[1]]: '300.00', [items[2]]: '150.00' } }));
    assert.deepEqual(ok.shares.map((r: any) => r.landed), ['1650.00', '3300.00', '6450.00']);
    for (const [k, m] of [[0, '100'], [1, '200'], [2, '300']] as const) await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: items[k], rolls: [{ metres: m }] }] }));
    assert.deepEqual([await x.moved('11301'), await x.moved('11701')], ['11400.00', '0.00']);
  });
});

describe('A12 — the reason of a tax treatment on an order line', () => {
  for (const code of ['VAT-Z', 'VAT-E', 'VAT-O']) {
    test(`${code}: the reason is optional; when written it is kept and passes to the invoice, which bills 110 with no VAT`, async () => {
      const x = await books(`LA12${code.slice(-1)}`);
      const tax = (await T(x.c, (t) => t.query(`select id from tax_definitions where company_id = $1 and code = $2`, [x.c.companyId, code]))).rows[0].id as number;
      const metre = (((await T(x.c, (t) => U.listUnits(t, x.c))) as any).rows as any[]).find((u) => u.key === 'metre');
      const order = (reason?: string) => ({ reference: `A12-${code}`, date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
        lines: [{ kind: 'fabric', item_id: x.items[0].id, unit_id: metre.id, quantity: '10', price: '11.00', discount: '0', tax_definition_id: tax, tax_reason: reason }] });
      // the reason is optional (final fix file §10): an order without one approves and bills; one with a reason passes it on
      const bare: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { ...order(), reference: `A12-${code}-BARE` }));
      await T(x.c, (t) => PO.approveOrder(t, x.c, bare.order.id));
      const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, order()));
      const kept: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { ...order('تصدير خارج المملكة'), revision: draft.order.revision } as any, draft.order.id));
      const ok: any = await T(x.c, (t) => PO.approveOrder(t, x.c, kept.order.id));
      const read: any = await T(x.c, (t) => PO.readOrder(t, x.c, ok.order.id));
      assert.equal(read.lines[0].tax_reason, 'تصدير خارج المملكة');
      const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: `A12-${code}`, branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
      await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: ok.order.id, shipment_id: ship.id }));
      const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: ok.order.id, external_ref: `A12-${code}-INV`,
        lines: [{ kind: 'goods', item_id: x.items[0].id, unit_id: metre.id, quantity: '10', amount: '110.00', order_line_id: read.lines[0].id,
          tax: { definition_id: tax, deductible_percent: '0', deductible_confirmed: true } }] } as any));
      const snap = (await T(x.c, (t) => t.query('select tax_snapshot from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0].tax_snapshot;
      assert.equal(JSON.stringify(snap).includes('تصدير خارج المملكة'), true, 'the order line reason passed to the invoice line');
      assert.equal(await x.moved('11501'), '0.00');
      assert.equal(await x.moved('2110101'), '-110.00');
      const again: any = await T(x.c, (t) => PO.readOrder(t, x.c, ok.order.id));
      assert.equal(again.lines[0].tax_reason, 'تصدير خارج المملكة', 'the invoice does not change the order');
      void inv;
    });
  }
});

describe('A14 — a clearance plan is saved and reopened as a management plan', () => {
  test('saving the plan posts nothing; reopening keeps its inputs and totals', async () => {
    const x = await books('LA14');
    const { ship } = await billed(x, 'A14');
    // no approved allocation yet: the plan reads the financial result as its preview
    const before = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [x.c.companyId]))).rows[0].n;
    const clearance = [{ item_id: x.items[0].id, rolls: '2', normal: '1', clear: '1', clear_price: '500.00' }, { item_id: x.items[1].id, rolls: '2', normal: '2', clear: '0' }];
    const saved: any = await T(x.c, (t) => PUR.draftAllocation(t, x.c, { shipment_id: ship.id, method: 'turnover', label: 'QA22X-P07-COVER01', clearance,
      prices: [{ item_id: x.items[0].id, price: '20.00', unit: 'yard' }, { item_id: x.items[1].id, price: '25.00', unit: 'yard' }] } as any));
    assert.equal(saved.planning_only, true);
    assert.equal(saved.clearance.cost_source, 'preview:financial');
    assert.equal(saved.clearance.ok, true);
    const cmp: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id, method: 'financial' } as any));
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    const plan = card.allocations.find((a: any) => a.id === saved.id);
    assert.ok(plan, 'the plan is listed with the shipment versions');
    assert.equal(plan.planning_only, true);
    assert.equal(plan.label, 'QA22X-P07-COVER01');
    const after = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [x.c.companyId]))).rows[0].n;
    assert.equal(after, before, 'a plan posts nothing');
    void cmp;
  });
});

describe('B02 — a manual allocation keeps its reason, evidence and approver', () => {
  test('450/300/150 of 900 typed by hand: optional documentation is kept on the approved version', async () => {
    const x = await books('LB02');
    const { ship } = await billed(x, 'B02');
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'B02-SVC', tax: x.tax,
      lines: [{ kind: 'shared', amount: '900.00', description: 'نقل' }] } as any));
    const manual = { [x.items[0].id]: '600.00', [x.items[1].id]: '300.00' };
    const approve = (extra: any) => T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'manual', manual, ...extra }));
    // documentation is optional now (final fix file §11): a correct sum approves without it, and it is kept when given
    const ok: any = await approve({ manual_reason: 'اتفاق الناقل على الوزن الفعلي', manual_evidence: 'كشف الناقل 2026/77' });
    assert.deepEqual(ok.shares.map((r: any) => r.amount), ['600.00', '300.00']);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    const v = card.allocations.find((a: any) => a.id === ok.id);
    assert.deepEqual([v.plan.manual.reason, v.plan.manual.evidence, v.plan.manual.approved_by], ['اتفاق الناقل على الوزن الفعلي', 'كشف الناقل 2026/77', 'مدير']);
  });
});

describe('B03 — every source of a composite plan keeps its own line', () => {
  test('three shared lines (two of equal amount) read their own descriptions and methods; shares add up to 900', async () => {
    const x = await books('LB03');
    const { ship } = await billed(x, 'B03');
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'B03-SVC', tax: x.tax,
      lines: [{ kind: 'shared', amount: '400.00', description: 'وصف 1 — نقل' }, { kind: 'shared', amount: '250.00', description: 'وصف 2 — تخليص' },
        { kind: 'shared', amount: '250.00', description: 'وصف 3 — تأمين' }] } as any));
    const cmp: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id } as any));
    assert.deepEqual(cmp.sources.map((s: any) => [s.description, s.line_no]), [['وصف 1 — نقل', 1], ['وصف 2 — تخليص', 2], ['وصف 3 — تأمين', 3]]);
    const pools = cmp.sources.map((s: any, i: number) => ({ source_id: s.id, method: ['financial', 'metres', 'financial'][i] }));
    const ok: any = await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, pools }));
    const total = ok.shares.reduce((t: number, r: any) => t + Math.round(Number(r.amount) * 100), 0);
    assert.equal(total, 90000);
    assert.deepEqual(ok.plan.pools.map((p: any) => [p.method, p.amount]), [['financial', '400.00'], ['metres', '250.00'], ['financial', '250.00']]);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.deepEqual(card.sources.filter((s: any) => s.kind === 'shared').map((s: any) => s.description), ['وصف 1 — نقل', 'وصف 2 — تخليص', 'وصف 3 — تأمين']);
  });
});

describe('B12–B15, B18 — the roll register, roll balances, cost sources and stock valuation read the same books', () => {
  test('one shipment received in three rolls: the screens agree with the ledger and post nothing', async () => {
    const x = await books('LB12');
    const { ship } = await billed(x, 'B12');
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'B12-SVC', tax: x.tax,
      lines: [{ kind: 'shared', amount: '300.00', description: 'نقل' }] } as any));
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id,
      lines: [{ item_id: x.items[0].id, rolls: [{ metres: '50', barcode: 'B12-A1', supplier_roll_no: 'S-1' }, { metres: '41.44', barcode: 'B12-A2' }] }] }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[1].id, rolls: [{ metres: '91.44', barcode: 'B12-B1' }] }] }));
    const before = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [x.c.companyId]))).rows[0].n;
    const reg: any[] = await T(x.c, (t) => SREP.rollRegister(t, x.c, { q: 'S-1' }));
    assert.deepEqual(reg.map((r) => [r.barcode, r.original_length, r.available]), [['B12-A1', '50.00', '50.00']]);
    const card: any = await T(x.c, (t) => SREP.rollCard(t, x.c, reg[0].id));
    assert.equal(card.moves[0].reason, 'receipt');
    assert.equal(card.moves[0].pur_kind, 'receipt');
    const bal: any = await T(x.c, (t) => SREP.rollBalances(t, x.c, {}));
    assert.equal(bal.out_of_step, 0);
    assert.deepEqual(bal.rows.map((r: any) => [r.roll_count, r.rolls, r.stock]), [[2, '91.44', '91.44'], [1, '91.44', '91.44']]);
    const src: any = await T(x.c, (t) => SREP.costSources(t, x.c, { shipment_id: ship.id }));
    assert.equal(src.totals.sources, '3400.00');
    assert.deepEqual([src.totals.landed, src.totals.received, src.totals.unreceived, src.totals.standing], ['3400.00', '3400.00', '0.00', '3400.00']);
    const list: any[] = await T(x.c, (t) => PUR.listShipments(t, x.c, {}));
    const row = list.find((r) => r.id === ship.id);
    assert.deepEqual([row.cost_taken, row.cost_standing, row.cost_left], ['3400.00', '3400.00', '0.00']);
    const val: any = await T(x.c, (t) => SREP.stockValuation(t, x.c, {}));
    assert.equal(val.totals.value, '3400.00');
    assert.equal(val.ledger['11301'], '3400.00');
    assert.equal(val.ledger['11701'], '0.00');
    const after = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [x.c.companyId]))).rows[0].n;
    assert.equal(after, before);
  });
});

describe('T15/T16 — a clearance plan saves with or without its estimated price', () => {
  test('10 rolls at 100: blank price saves uncalculated; zero counts; 150 for the two rolls together gives a shortfall of 50 and 106.25 a roll', async () => {
    const x = await books('LT15');
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'T15', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'T15-G',
      lines: [{ kind: 'goods', item_id: x.items[0].id, amount: '1000.00', metres: '100' }] } as any));
    const before = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [x.c.companyId]))).rows[0].n;
    const plan = (price: string, unit?: string, normal = '8', clear = '2') => T(x.c, (t) => PUR.draftAllocation(t, x.c, { shipment_id: ship.id, method: 'turnover', label: 'T15',
      clearance: [{ item_id: x.items[0].id, rolls: '10', normal, clear, clear_price: price }], clear_price_unit: unit } as any)) as Promise<any>;
    const blank = await plan('');
    assert.equal(blank.clearance.ok, false);
    assert.match(blank.clearance.reason, /أدخل سعرًا تقديريًا/);
    const zero = await plan('0');
    assert.deepEqual([zero.clearance.ok, zero.clearance.clear_revenue, zero.clearance.net_target], [true, '0.00', '1000.00']);
    const total = await plan('150.00', 'total');
    assert.deepEqual([total.clearance.clear_revenue, total.clearance.net_target, total.clearance.loss, total.clearance.rows[0].average_price], ['150.00', '850.00', '50.000000', '106.25']);
    const perRoll = await plan('75.00');
    assert.equal(perRoll.clearance.rows[0].average_price, '106.25');
    const none = await plan('100.00', undefined, '0', '10');
    assert.equal(none.clearance.ok, false);
    await assert.rejects(plan('100.00', undefined, '7', '2'), /يساويان/);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.equal(card.allocations.filter((a: any) => a.planning_only).length, 5);
    assert.deepEqual(card.allocations.find((a: any) => a.id === blank.id).plan.inputs[0].clear_price, '');
    const after = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [x.c.companyId]))).rows[0].n;
    assert.equal(after, before, 'a plan posts nothing');
  });
});

describe('T23 — an order linked to its shipment, billed in parts', () => {
  test('invoices from the order land on its shipment; a reversed invoice is not billed; remaining to bill and to receive stay apart', async () => {
    const x = await books('LT23');
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'T23', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
      lines: [{ kind: 'fabric', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', price: '13.00', discount: '0', tax_definition_id: x.vatS }] }));
    const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'T23', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
    const bill = (q: string, ref: string) => T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: order.order.id, external_ref: ref, tax: x.tax,
      lines: [{ kind: 'goods', item_id: x.items[0].id, unit_id: x.yard.id, quantity: q, amount: (Number(q) * 13).toFixed(2), order_line_id: order.lines[0].id }] } as any)) as Promise<any>;
    const a = await bill('40', 'T23-1');
    const b = await bill('30', 'T23-2');
    await T(x.c, (t) => PUR.reverseInvoice(t, x.c, b.id, { reason: 'خطأ كمية' }));
    const read: any = await T(x.c, (t) => PO.readOrder(t, x.c, order.order.id));
    assert.equal(String(read.lines[0].remaining).replace(/\.0+$/, ''), '60');
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.ok(card.documents.some((d: any) => d.id === a.id), 'the order invoice is on the shipment without a second link');
    assert.deepEqual(card.orders.map((o: any) => o.id), [order.order.id]);
    const row = card.items.find((i: any) => i.item_id === x.items[0].id);
    assert.deepEqual([row.billed_metres, row.physical_metres], ['36.576', '0.00']);
    await assert.rejects(bill('60.01', 'T23-3'), /تتجاوز المتبقي/);
  });
});
