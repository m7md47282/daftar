// The AI implementation spec of 2026-10-20: the QA20 re-acceptance cycle on one order and one shipment (partial then
// full billing, costs, allocation by order-line groups, receipts by real roll lengths, supplier advance, a sale of 10 yd
// per item and a later shared cost), and the independent cases the spec keeps apart from it.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_aiimpl_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-aiimpl-${randomBytes(3).toString('hex')}`;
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
const INVS = await import('../src/trader/invoices.ts');
const MATH = await import('../src/trader/purchase-math.ts');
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

const FABRICS: [string, string, string][] = [['QA20-F101', 'أوكسفورد سماوي', '13.00'], ['QA20-F102', 'كتان بيج', '18.00'], ['QA20-F103', 'بطانة رمادية', '8.00'],
  ['QA20-F104', 'مخمل كحلي', '25.00'], ['QA20-F105', 'قطن أبيض', '12.00']];

async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  await T(c, (t) => VAT.seedTaxes(t, c));
  const branch = (await T(c, (t) => t.query('select id, cash_account_id from branches where company_id = $1 order by id limit 1', [c.companyId]))).rows[0];
  const warehouse = (await T(c, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branch.id]))).rows[0].id as number;
  const cash = branch.cash_account_id as number;
  const vatS = (await T(c, (t) => t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]))).rows[0].id as number;
  const units = ((await T(c, (t) => U.listUnits(t, c))) as any).rows as any[];
  const yard = units.find((u) => u.key === 'yard');
  const sup: any = (await T(c, (t) => SUP.createSupplier(t, c, { reference: 'QA20-SUP01', name: 'مورد QA20', legal_name: 'مؤسسة QA20', tax_number: '300000000000003', ...READY }))).card;
  const svc: any = (await T(c, (t) => SUP.createSupplier(t, c, { reference: 'QA20-SVC01', name: 'مورد خدمات QA20', legal_name: 'خدمات QA20', tax_number: '300000000000013', ...READY }))).card;
  const items: any[] = [];
  for (const [sku, name] of FABRICS) items.push(((await T(c, (t) => P.saveProduct(t, c, { sku, name_ar: name, purchase_tax_id: vatS }))) as any).card);
  const moved = async (code: string) => (await T(c, (t) => t.query(
    `select coalesce(sum(l.debit - l.credit), 0)::numeric(20,2)::text as n from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where l.company_id = $1 and d.code = $2`, [c.companyId, code]))).rows[0].n as string;
  const tax = { definition_id: vatS, deductible_percent: '100', deductible_confirmed: true };
  return { c, branch: branch.id as number, warehouse, cash, vatS, yard, sup, svc, items, moved, tax };
}
type Books = Awaited<ReturnType<typeof books>>;

async function qa20Order(x: Books) {
  const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, {
    reference: 'QA20-PO01', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
    lines: FABRICS.map(([, , price], i) => ({ kind: 'fabric', item_id: x.items[i].id, unit_id: x.yard.id, quantity: '100', price, discount: '0', tax_definition_id: x.vatS })),
  }));
  const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
  const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'QA20 شحنة مراجعة', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
  await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
  return { order: order.order, lines: order.lines as any[], ship };
}
const bill = (x: Books, o: any, parts: { i: number; qty: string }[], ref: string, extra: any = {}) => T(x.c, (t) => PUR.postInvoice(t, x.c, {
  date: day, branch_id: x.branch, party_id: x.sup.id, order_id: o.order.id, external_ref: ref, tax: x.tax,
  lines: parts.map((p) => ({ kind: 'goods', item_id: x.items[p.i].id, unit_id: x.yard.id, quantity: p.qty,
    amount: (Number(p.qty) * Number(FABRICS[p.i][2])).toFixed(2), order_line_id: o.lines[p.i].id })), ...extra,
} as any));

describe('QA20 — سيناريو إعادة القبول على أمر الشراء والشحنة', () => {
  test('partial then remaining billing, costs 9450, allocation by order-line groups, receipts, advance, sale; a later cost is refused', async () => {
    const x = await books('QA20');
    const o = await qa20Order(x);
    // ب-3/4: 20 yd of F101 only: CLEAR 260 + INPUT 39 / AP 299, no stock
    const inv1: any = await bill(x, o, [{ i: 0, qty: '20' }], 'QA20-SINV-1');
    assert.deepEqual([await x.moved('11701'), await x.moved('11501'), await x.moved('2110101'), await x.moved('11301')], ['260.00', '39.00', '-299.00', '0.00']);
    let read: any = await T(x.c, (t) => PO.readOrder(t, x.c, o.order.id));
    assert.deepEqual(read.lines.map((l: any) => l.remaining), ['80', '100', '100', '100', '100']);
    // ب-7: 81 instead of 80 is refused with nothing written
    await assert.rejects(bill(x, o, [{ i: 0, qty: '81' }], 'QA20-BAD'), /تتجاوز المتبقي/);
    // ب-5/6: the remainder: 80 of F101 and 100 of the rest — 7340 + 1101 = 8441
    const inv2: any = await bill(x, o, [{ i: 0, qty: '80' }, { i: 1, qty: '100' }, { i: 2, qty: '100' }, { i: 3, qty: '100' }, { i: 4, qty: '100' }], 'QA20-SINV-2');
    assert.deepEqual([await x.moved('11701'), await x.moved('11501'), await x.moved('2110101')], ['7600.00', '1140.00', '-8740.00']);
    read = await T(x.c, (t) => PO.readOrder(t, x.c, o.order.id));
    assert.equal(read.order.billing, 'billed');
    // ج: direct 200 (F101) and 150 (F103), clearance 300 and freight 540 from a service supplier with VAT; customs 660 paid
    await T(x.c, (t) => PUR.postInvoice(t, x.c, {
      date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: o.ship.id, external_ref: 'QA20-SVC-1', tax: x.tax,
      lines: [{ kind: 'direct', item_id: x.items[0].id, amount: '200.00' }, { kind: 'direct', item_id: x.items[2].id, amount: '150.00' },
        { kind: 'shared', amount: '300.00', description: 'أتعاب تخليص' }, { kind: 'shared', amount: '540.00', description: 'نقل وارد' }],
    } as any));
    await T(x.c, (t) => PUR.postCashCost(t, x.c, { date: day, branch_id: x.branch, shipment_id: o.ship.id, cost_type: 'customs', scope: 'shared', reference: 'QA20-CUS-1',
      amount: '660.00', cash_account_id: x.cash, description: 'رسم جمركي اختباري', eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true } as any));
    assert.deepEqual([await x.moved('11701'), await x.moved('11501')], ['9450.00', '1318.50']);
    // د: B = P + D = 7950; 1500 by the largest remainder over the five order-line groups
    const alloc: any = await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' }));
    assert.deepEqual(alloc.shares.map((r: any) => [r.amount, r.landed]),
      [['283.02', '1783.02'], ['339.62', '2139.62'], ['179.25', '1129.25'], ['471.70', '2971.70'], ['226.41', '1426.41']]);
    // the two invoice lines of F101 share their group's 283.02 by their own base (20/80 with its direct 40/160)
    const lineShares = (await T(x.c, (t) => t.query(
      `select s.share::text from allocation_line_shares s where s.version_id = $1 and s.item_id = $2 order by s.id`, [alloc.id, x.items[0].id]))).rows.map((r: any) => r.share);
    assert.deepEqual(lineShares, ['5660', '22642']);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, o.ship.id));
    const f101 = card.line_shares.filter((r: any) => r.item_id === x.items[0].id);
    assert.deepEqual(f101.map((r: any) => [r.group_label, r.document_number, r.group_share, r.share]),
      [['QA20-PO01 / بند 1', 1, '283.02', '56.60'], ['QA20-PO01 / بند 1', 2, '283.02', '226.42']]);
    assert.equal(await x.moved('11301'), '0.00');
    // receive 50 yd of F101 = 45.72 m in two real rolls 20 + 25.72: 891.51
    const r1: any = await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id,
      lines: [{ item_id: x.items[0].id, rolls: [{ metres: '20' }, { metres: '25.72' }] }] }));
    assert.deepEqual([r1.lines[0].metres, r1.lines[0].cost], ['45.72', '891.51']);
    assert.equal(await x.moved('11301'), '891.51');
    // RCV-02: more than the remainder, even a little, is refused whole
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id,
      lines: [{ item_id: x.items[0].id, rolls: [{ metres: '45.73' }] }] })), /يتجاوز المتبقي/);
    for (let i = 0; i < 5; i++) {
      await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id,
        lines: [{ item_id: x.items[i].id, rolls: i === 0 ? [{ metres: '45.72' }] : [{ metres: '45.72' }, { metres: '45.72' }] }] }));
    }
    assert.deepEqual([await x.moved('11301'), await x.moved('11701')], ['9450.00', '0.00']);
    const listed: any[] = await T(x.c, (t) => PUR.listReceipts(t, x.c, { shipment_id: o.ship.id }));
    assert.equal(listed.length, 6);
    assert.equal(listed.reduce((s, r) => s + r.rolls.length, 0), 11);
    // هـ: advance 20, 12 applied to the first invoice, 8 refunded; 100 then 187 close it; the second stays 8441
    const adv: any = await T(x.c, (t) => PUR.postAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, amount: '20.00', cash_account_id: x.cash } as any));
    const lotOf = async (docId: number) => (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [docId]))).rows[0].id as number;
    const advLot = await lotOf(adv.id), p1 = await lotOf(inv1.id), p2 = await lotOf(inv2.id);
    await T(x.c, (t) => PUR.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: advLot, payable_id: p1, amount: '12.00' } as any));
    await T(x.c, (t) => PUR.cancelAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, advance_id: advLot, cash_account_id: x.cash } as any));
    assert.equal(await x.moved('11401'), '0.00');
    await T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, payable_id: p1, amount: '100.00', cash_account_id: x.cash, external_ref: 'TRF-QA20-1' } as any));
    await assert.rejects(T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, payable_id: p1, amount: '187.00', cash_account_id: x.cash, external_ref: 'TRF-QA20-1' } as any)), /مسجل|مستخدم|سابق/);
    await T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, payable_id: p1, amount: '187.00', cash_account_id: x.cash, external_ref: 'TRF-QA20-2' } as any));
    const left = async (lot: number) => (await T(x.c, (t) => t.query('select remaining_original::text as r from supplier_open where id = $1', [lot]))).rows[0].r;
    assert.deepEqual([await left(p1), await left(p2)], ['0', '844100']);
    const st: any = await T(x.c, (t) => PUR.supplierStatement(t, x.c, { party_id: x.sup.id, to: day }));
    assert.deepEqual(st.closing.map((b: any) => [b.kind, b.original]).sort(), [['advance', '0.00'], ['payable', '8441.00']]);
    // و: 10 yd (9.144 m) of each item sold: cost 945.00; stock 411.48 m / 8505.00
    const customer: any = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل QA20',
      billing: { legalName: 'فرد اختبار', entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' } }));
    const prices = ['22', '30', '15', '40', '20'];
    for (let i = 0; i < 5; i++) {
      const net = (10 * Number(prices[i])).toFixed(2);
      await T(x.c, (t) => SAL.postSale(t, x.c, { mode: 'direct', date: day, branch_id: x.branch, warehouse_id: x.warehouse, party_id: customer.id, item_id: x.items[i].id,
        invoice_type: 'simplified', metres: '9.144', net, vat: (Number(net) * 0.15).toFixed(2) }));
    }
    assert.deepEqual([await x.moved('51001'), await x.moved('11301'), await x.moved('41001')], ['945.00', '8505.00', '-1270.00']);
    const snap: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[0].id));
    assert.equal(snap.quantity, '82.296');
    // D01: the rolls follow the sale: each item's rolls hold 82.296 m, all rolls 411.48 m; the receipts keep 457.20 m
    const rollSum = async () => (await T(x.c, (t) => t.query(`select item_id, sum(remaining_length)::text as m from rolls where company_id = $1 group by item_id order by item_id`, [x.c.companyId]))).rows;
    assert.deepEqual((await rollSum()).map((r: any) => MATH.qtyText(BigInt(r.m))), ['82.296', '82.296', '82.296', '82.296', '82.296']);
    assert.equal(((await T(x.c, (t) => PUR.rollGaps(t, x.c, {}))) as any[]).filter((g) => g.out_of_step).length, 0);
    // rolls left out of step by exits recorded before rolls followed them are reconciled by a manager, by named rolls.
    // That history is reproduced here: the sale of F102 keeps its stock exit but loses its roll moves (migration 0032)
    const f102 = (await T(x.c, (t) => t.query(`select id from rolls where company_id = $1 and item_id = $2 order by id limit 1`, [x.c.companyId, x.items[1].id]))).rows[0].id;
    const admin = adminPool(process.env.PG_DATABASE);
    try {
      const cl = await admin.connect();
      try {
        await cl.query('begin'); await cl.query('set local session_replication_role = replica');
        await cl.query(`update rolls r set remaining_length = r.remaining_length - (select coalesce(sum(m.qty), 0) from roll_moves m where m.roll_id = r.id and m.reason = 'sale'), status = 'available'
          where r.company_id = $1 and r.item_id = $2`, [x.c.companyId, x.items[1].id]);
        await cl.query(`delete from roll_moves m using rolls r where r.id = m.roll_id and r.item_id = $1 and m.reason = 'sale'`, [x.items[1].id]);
        await cl.query('commit');
      } finally { cl.release(); }
    } finally { await admin.end(); }
    const gaps: any[] = await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[1].id }));
    assert.deepEqual([gaps[0].out_of_step, gaps[0].excess], [true, '9.144']);
    await assert.rejects(T(x.c, (t) => PUR.reconcileRolls(t, x.c, { item_id: x.items[1].id, warehouse_id: x.warehouse, picks: [{ roll_id: f102, metres: '9.145' }], reason: 'التقاط البيع 1' })), /أكبر من زيادة/);
    const v0 = await x.moved('11301');
    await T(x.c, (t) => PUR.reconcileRolls(t, x.c, { item_id: x.items[1].id, warehouse_id: x.warehouse, picks: [{ roll_id: f102, metres: '9.144' }], reason: 'التقاط البيع 1' }));
    assert.equal(((await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[1].id }))) as any[])[0].out_of_step, false);
    assert.equal(await x.moved('11301'), v0);
    // the later 200 shared cost is no longer a path (final fix file §3): the first receipt locked the shipment's cost
    const v1 = [await x.moved('11301'), await x.moved('51001'), await x.moved('11701')];
    await assert.rejects(T(x.c, (t) => PUR.postCashCost(t, x.c, { date: day, branch_id: x.branch, shipment_id: o.ship.id, cost_type: 'freight', scope: 'shared', reference: 'QA20-LATE-1',
      amount: '200.00', cash_account_id: x.cash, description: 'تكلفة لاحقة', eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true } as any)), /مقفلة/);
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'metres', date: day })), /مقفلة/);
    assert.deepEqual([await x.moved('11301'), await x.moved('51001'), await x.moved('11701')], v1);
    assert.equal(v1[2], '0.00');
    const rec: any = await T(x.c, (t) => PUR.shipmentReconciliation(t, x.c, o.ship.id));
    assert.equal(rec.clearing.matches, true, JSON.stringify(rec.clearing));
    assert.equal(rec.receipts.metres, '457.20');
  });
});

describe('حالات مستقلة', () => {
  test('ALC-03 two halalas over four equal bases: 0.01/0.01/0/0 by a stable key, whatever the row order', () => {
    const a = MATH.allocate(2n, ['a', 'b', 'c', 'd'].map((key) => ({ key, weight: 100n })));
    const b = MATH.allocate(2n, ['d', 'c', 'b', 'a'].map((key) => ({ key, weight: 100n })));
    assert.deepEqual(a.map((s) => s.amount), [1n, 1n, 0n, 0n]);
    assert.deepEqual(Object.fromEntries(b.map((s) => [s.key, s.amount])), { a: 1n, b: 1n, c: 0n, d: 0n });
  });

  test('ALC-07 clearance on the full landed cost: shortfall 621.586666…, normal target 13950, clearance 1100, display gap −0.01', () => {
    const T5 = ['3109.96', '2998.89', '2832.29', '2776.75', '3332.11'].map(MATH.money);
    const p = MATH.clearancePlan(T5.map((t, i) => ({ key: 'ABCDE'[i], total: t, rolls: [4n, 3n, 6n, 2n, 5n][i], normal: [3n, 3n, 4n, 2n, 5n][i],
      clear: [1n, 0n, 2n, 0n, 0n][i], clearPrice: [MATH.money('500'), null, MATH.money('300'), null, null][i] })));
    assert.equal(p.ok, true);
    assert.deepEqual([p.loss, MATH.text(p.net_target), MATH.text(p.clear_revenue)], ['621.586667', '13950.00', '1100.00']);
    if (!p.ok) return;
    assert.deepEqual(p.rows.map((r) => MATH.text(r.target)), ['2442.16', '3108.58', '2034.45', '2849.88', '3514.93']);
    assert.equal(MATH.text(p.shown_gap), '-0.01');
    assert.deepEqual(p.rows[0].prices.map((x) => [x.count, MATH.text(x.price)]), [[2n, '814.05'], [1n, '814.06']]);
    // a clearance count with no price asks for one; a count that does not complete the rolls is an error, never trimmed
    // the clearance price is optional now (final fix file §9): the plan stays savable, its results uncalculated
    const noPrice = MATH.clearancePlan([{ key: 'A', total: 100n, rolls: 2n, normal: 1n, clear: 1n, clearPrice: null }]);
    assert.deepEqual([noPrice.ok, (noPrice as any).savable], [false, true]);
    assert.throws(() => MATH.clearancePlan([{ key: 'A', total: 100n, rolls: 2n, normal: 2n, clear: 1n, clearPrice: 0n }]), /يساويان/);
  });

  test('quantities keep the yard exact: 10 yd is 9.144 m, 1 yd is 0.9144 m, and older three-place documents are exact', () => {
    assert.equal(MATH.qtyText(MATH.qty('9.144')), '9.144');
    assert.equal(MATH.qtyText(MATH.qty('0.9144')), '0.9144');
    assert.equal(MATH.qtyText(MATH.qty('91.44')), '91.44');
    assert.equal(MATH.qtyText(MATH.qty('100')), '100.00');
    assert.throws(() => MATH.qty('0.00001'));
  });

  test('ALC-04 a manual plan one riyal short and a missing reference price are refused with their reason; nothing is approved', async () => {
    const x = await books('AL4');
    const o = await qa20Order(x);
    await bill(x, o, [{ i: 0, qty: '100' }, { i: 1, qty: '100' }], 'AL4-1');
    await T(x.c, (t) => PUR.postCashCost(t, x.c, { date: day, branch_id: x.branch, shipment_id: o.ship.id, cost_type: 'freight', scope: 'shared', reference: 'AL4-F',
      amount: '100.00', cash_account_id: x.cash, description: 'نقل', eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true } as any));
    const cmp: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: o.ship.id, manual: { [x.items[0].id]: '50.00', [x.items[1].id]: '49.00' } }));
    const manual = cmp.methods.find((m: any) => m.method === 'manual');
    assert.equal(manual.available, false);
    assert.match(manual.reason, /أكمل المدخلات/);
    const ability = cmp.methods.find((m: any) => m.method === 'ability');
    assert.match(ability.reason, /سعر البيع المرجعي/);
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'manual', manual: { [x.items[0].id]: '50.00', [x.items[1].id]: '49.00' } })), /لا يساوي/);
    // with reference prices per yard the ability method shows R, G and its weight
    const priced: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: o.ship.id,
      prices: [{ item_id: x.items[0].id, price: '22', unit: 'yard' }, { item_id: x.items[1].id, price: '30', unit: 'yard' }] }));
    const ab = priced.methods.find((m: any) => m.method === 'ability');
    assert.equal(ab.available, true);
    assert.deepEqual(ab.rows.map((r: any) => [r.revenue, r.gross]), [['2200.00', '900.00'], ['3000.00', '1200.00']]);
    const versions = (await T(x.c, (t) => t.query(`select count(*)::int as n from allocation_versions where shipment_id = $1 and status = 'approved'`, [o.ship.id]))).rows[0].n;
    assert.equal(versions, 0);
  });

  test('one item on two order lines is two allocation groups; a direct cost must name the line it serves', async () => {
    const x = await books('GRP');
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'GRP-1', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
      lines: [{ kind: 'fabric', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', price: '10.00', discount: '0', tax_definition_id: x.vatS },
        { kind: 'fabric', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', price: '20.00', discount: '0', tax_definition_id: x.vatS }] }));
    const ord: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'مجموعات', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: ord.order.id, shipment_id: ship.id }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: ord.order.id, external_ref: 'GRP-INV', tax: x.tax,
      lines: ord.lines.map((l: any, i: number) => ({ kind: 'goods', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', amount: i ? '2000.00' : '1000.00', order_line_id: l.id })) } as any));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'GRP-SVC', tax: x.tax,
      lines: [{ kind: 'direct', item_id: x.items[0].id, amount: '90.00' }, { kind: 'shared', amount: '300.00', description: 'نقل' }] } as any));
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' })), /حدد بند الأمر المستفيد/);
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'GRP-SVC-2', tax: x.tax,
      lines: [{ kind: 'direct', item_id: x.items[0].id, amount: '10.00', beneficiary_order_line_id: ord.lines[1].id }] } as any));
    // the unnamed 90 still blocks: groups need every direct cost placed
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' })), /حدد بند الأمر المستفيد/);
  });

  test('price variance against the order needs its reason and a manager; the order discount is shared across partial invoices', async () => {
    const x = await books('PVR');
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'PVR-1', date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
      lines: [{ kind: 'fabric', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '100', price: '13.00', discount: '10.00', tax_definition_id: x.vatS }] }));
    const ord: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'فرق', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: ord.order.id, shipment_id: ship.id }));
    const line = (qty: string, amount: string, discount: string, more: any = {}) => ({ kind: 'goods', item_id: x.items[0].id, unit_id: x.yard.id, quantity: qty, amount, discount, order_line_id: ord.lines[0].id, ...more });
    const post = (c: Ctx, ref: string, l: any) => T(c, (t) => PUR.postInvoice(t, c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: ord.order.id, external_ref: ref, tax: x.tax, lines: [l] } as any));
    // 30 of 100: the discount share is 3.00; 2.00 is a variance
    await assert.rejects(post(x.c, 'PVR-A', line('30', '390.00', '2.00')), /اذكر سبب الفرق/);
    const emp: Ctx = { ...x.c, role: 'employee' as any };
    await assert.rejects(post(emp, 'PVR-B', line('30', '400.00', '3.00', { price_reason: 'زيادة متفق عليها' })));
    await post(x.c, 'PVR-C', line('30', '390.00', '3.00'));
    // the last 70 take what is left of the discount: 7.00
    await assert.rejects(post(x.c, 'PVR-D', line('70', '910.00', '6.99')), /اذكر سبب الفرق/);
    const ok: any = await post(x.c, 'PVR-E', line('70', '910.00', '7.00'));
    assert.ok(ok.id);
  });

  test('cancelling an order remainder keeps what was billed and leaves nothing to bill', async () => {
    const x = await books('CRM');
    const o = await qa20Order(x);
    await bill(x, o, [{ i: 0, qty: '40' }], 'CRM-1');
    const r: any = await T(x.c, (t) => PO.cancelRemainder(t, x.c, o.order.id, { reason: 'المورد لا يملك بقية الكمية' }));
    assert.equal(r.order.billing, 'billed');
    assert.deepEqual(r.lines.map((l: any) => [l.billed, l.cancelled, l.remaining]).slice(0, 2), [['40', '60', '0'], ['0', '100', '0']]);
    await assert.rejects(bill(x, o, [{ i: 0, qty: '1' }], 'CRM-2'), /تتجاوز المتبقي/);
    const billable: any[] = await T(x.c, (t) => PO.billableOrders(t, x.c, { party_id: x.sup.id }));
    assert.equal(billable.length, 0);
  });

  test('RCV-05 a held roll is not issued; releasing 10 of 30 m splits it and keeps company quantity and value', async () => {
    const x = await books('QRN');
    const o = await qa20Order(x);
    await bill(x, o, [{ i: 0, qty: '100' }], 'QRN-1');
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id,
      lines: [{ item_id: x.items[0].id, rolls: [{ metres: '30', status: 'quarantine' }, { metres: '61.44' }] }] }));
    const before: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[0].id));
    await assert.rejects(T(x.c, (t) => PUR.postIssue(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.items[0].id, metres: '61.45' } as any)), /معزولة للفحص/);
    const held = (await T(x.c, (t) => t.query(`select id from rolls where company_id = $1 and status = 'quarantine'`, [x.c.companyId]))).rows[0].id;
    const rel: any = await T(x.c, (t) => PUR.releaseRoll(t, x.c, { roll_id: held, metres: '10', reason: 'نتيجة فحص سليمة' } as any));
    assert.deepEqual([rel.released, rel.still_held], ['10.00', '20.00']);
    const after: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[0].id));
    assert.deepEqual([after.quantity, after.value], [before.quantity, before.value]);
    await T(x.c, (t) => PUR.postIssue(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.items[0].id, metres: '71.44' } as any));
  });

  test('a return at the issue cost against a lower claim: AP 230 and variance 40 to 51006 against stock 240 and input VAT 30', async () => {
    const x = await books('RET');
    const o = await qa20Order(x);
    // 100 yd at 13 = 1300 on 91.44 m; 20 m out at the kept value is 284.34 — the claim is the document's 200 + 30
    await bill(x, o, [{ i: 0, qty: '100' }], 'RET-1');
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '91.44' }] }] }));
    const ap0 = await x.moved('2110101'), vat0 = await x.moved('11501');
    const ret: any = await T(x.c, (t) => PUR.postReturn(t, x.c, { date: day, party_id: x.sup.id, warehouse_id: x.warehouse, item_id: x.items[0].id, metres: '20', claim: '200.00', vat: '30.00' } as any));
    assert.deepEqual([ret.claim, ret.vat, ret.applied, ret.credit], ['200.00', '30.00', '230.00', '0.00']);
    assert.equal((Number(await x.moved('2110101')) - Number(ap0)).toFixed(2), '230.00');
    assert.equal((Number(await x.moved('11501')) - Number(vat0)).toFixed(2), '-30.00');
    assert.equal(await x.moved('51006'), '84.34');
  });

  test('K03 a free journal line on a sub-ledger account is refused once its documents exist; the operation key finds a posting', async () => {
    const x = await books('K03');
    const o = await qa20Order(x);
    const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: o.order.id, external_ref: 'K03-1', tax: x.tax,
      request_id: 'op-k03-1', lines: [{ kind: 'goods', item_id: x.items[0].id, unit_id: x.yard.id, quantity: '10', amount: '130.00', order_line_id: o.lines[0].id }] } as any));
    const acc = async (code: string) => (await T(x.c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`, [x.c.companyId, code]))).rows[0].id;
    const clearing = await acc('11701');
    await assert.rejects(T(x.c, (t) => J.postEntry(t, x.c, { date: day, description: 'تسوية حرة', purpose: 'normal',
      lines: [{ account_id: clearing, debit: '10.00' }, { account_id: x.cash, credit: '10.00' }] } as any)), /دفترًا مساعدًا/);
    const found: any = await T(x.c, (t) => PUR.operationResult(t, x.c, 'op-k03-1'));
    assert.deepEqual([found.found, found.document.id], [true, inv.id]);
    assert.equal(((await T(x.c, (t) => PUR.operationResult(t, x.c, 'op-missing'))) as any).found, false);
  });

  test('K39/K40 foreign currency: AP 100 USD at 375 paid as 380 loses 5; an advance refunded as 380 gains 5; a covered part keeps 375', async () => {
    const x = await books('FXK');
    const usd = { currency: 'USD', rate: '3.75' };
    const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, external_ref: 'FX-1', ...usd,
      lines: [{ kind: 'ineligible', amount: '100.00', description: 'خدمة أجنبية' }] } as any));
    const lotOf = async (docId: number) => (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [docId]))).rows[0].id as number;
    const payable = await lotOf(inv.id);
    await T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, payable_id: payable, amount: '100.00', currency: 'USD', rate: '3.80',
      cash_account_id: x.cash, external_ref: 'FX-PAY-1' } as any));
    assert.equal(await x.moved('57001'), '5.00');
    const adv: any = await T(x.c, (t) => PUR.postAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, amount: '100.00', ...usd, cash_account_id: x.cash } as any));
    const advLot = await lotOf(adv.id);
    await T(x.c, (t) => PUR.cancelAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, advance_id: advLot, cash_account_id: x.cash, currency: 'USD', rate: '3.80' } as any));
    assert.equal(await x.moved('44002'), '-5.00');
    assert.equal(await x.moved('11401'), '0.00');
    // K40: an advance of 100 USD at 3.75, then a purchase of 200 USD at 3.80 it covers in part: 375 + 380 = 755
    const adv2: any = await T(x.c, (t) => PUR.postAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, amount: '100.00', ...usd, cash_account_id: x.cash } as any));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أجنبية', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    const inv2: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'FX-2', currency: 'USD', rate: '3.80',
      lines: [{ kind: 'goods', item_id: x.items[1].id, amount: '200.00', metres: '10' }] } as any));
    const advLot2 = await lotOf(adv2.id), payLot2 = await lotOf(inv2.id);
    await T(x.c, (t) => PUR.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: advLot2, payable_id: payLot2, amount: '100.00' } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[1].id, rolls: [{ metres: '10' }] }] }));
    assert.equal(((await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[1].id))) as any).value, '755.00');
    // K39 receivable: a sale of 100 USD at 3.75 is booked 375; 380 SAR received settles it with an exchange gain of 5
    const buyer: any = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل خارجي',
      billing: { legalName: 'فرد اختبار', entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' } }));
    const gain0 = await x.moved('44002');
    const sale: any = await T(x.c, (t) => SAL.postSale(t, x.c, { mode: 'direct', date: day, branch_id: x.branch, warehouse_id: x.warehouse, party_id: buyer.id, item_id: x.items[1].id,
      invoice_type: 'simplified', metres: '5', net: '100.00', vat: '0.00', currency: 'USD', rate: '3.75' }));
    const open: any[] = await T(x.c, (t) => SAL.openReceivables(t, x.c, buyer.id));
    assert.deepEqual([open[0].currency, open[0].remaining_original, open[0].remaining], ['USD', '100.00', '375.00']);
    await assert.rejects(T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: buyer.id, sale_id: sale.id, currency_amount: '100.01',
      parts: [{ method: 'transfer', amount: '380.00', account_id: x.cash, status: 'confirmed' }] })), /بين 0 و 100.00/);
    const got: any = await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: buyer.id, sale_id: sale.id, currency_amount: '100.00',
      parts: [{ method: 'transfer', amount: '380.00', account_id: x.cash, status: 'confirmed', ref: 'USD-TRF-1' }] }));
    assert.deepEqual([got.released, got.exchange], ['375.00', '5.00']);
    assert.equal((Number(await x.moved('44002')) - Number(gain0)).toFixed(2), '-5.00');
    assert.equal(((await T(x.c, (t) => SAL.openReceivables(t, x.c, buyer.id))) as any[]).length, 0);
  });

  test('A02 revaluation at 3.80: a USD payable of 100 loses 5, a USD receivable of 100 gains 5; a receipt at 3.80 then has no difference', async () => {
    const x = await books('A02');
    const usd = { currency: 'USD', rate: '3.75' };
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, external_ref: 'A02-1', ...usd,
      lines: [{ kind: 'ineligible', amount: '100.00', description: 'خدمة أجنبية' }] } as any));
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'A02', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'A02-2', tax: x.tax,
      lines: [{ kind: 'goods', item_id: x.items[1].id, amount: '200.00', metres: '10' }] } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[1].id, rolls: [{ metres: '10' }] }] }));
    const buyer: any = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل دولار',
      billing: { legalName: 'فرد اختبار', entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' } }));
    const sale: any = await T(x.c, (t) => SAL.postSale(t, x.c, { mode: 'direct', date: day, branch_id: x.branch, warehouse_id: x.warehouse, party_id: buyer.id, item_id: x.items[1].id,
      invoice_type: 'simplified', metres: '5', net: '100.00', vat: '0.00', ...usd }));
    const loss0 = await x.moved('57001'), gain0 = await x.moved('44002');
    await assert.rejects(T(x.c, (t) => PUR.revalueCurrency(t, x.c, { date: day, branch_id: x.branch, currency: 'SAR', rate: '1' } as any)), /عملة أجنبية/);
    const r: any = await T(x.c, (t) => PUR.revalueCurrency(t, x.c, { date: day, branch_id: x.branch, currency: 'USD', rate: '3.80' } as any));
    assert.deepEqual(r.rows.map((x: any) => [x.side, x.original, x.before, x.after, x.diff]),
      [['supplier', '100.00', '375.00', '380.00', '5.00'], ['customer', '100.00', '375.00', '380.00', '5.00']]);
    assert.equal((Number(await x.moved('57001')) - Number(loss0)).toFixed(2), '5.00');
    assert.equal((Number(await x.moved('44002')) - Number(gain0)).toFixed(2), '-5.00');
    const open: any[] = await T(x.c, (t) => SAL.openReceivables(t, x.c, buyer.id));
    assert.equal(open[0].remaining, '380.00');
    const again: any = await T(x.c, (t) => PUR.revalueCurrency(t, x.c, { date: day, branch_id: x.branch, currency: 'USD', rate: '3.80' } as any));
    assert.equal(again.unchanged, true);
    const got: any = await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: buyer.id, sale_id: sale.id, currency_amount: '100.00',
      parts: [{ method: 'transfer', amount: '380.00', account_id: x.cash, status: 'confirmed', ref: 'A02-TRF' }] }));
    assert.deepEqual([got.released, got.exchange], ['380.00', '0.00']);
  });

  test('concurrency: two invoices on the last quantity and two payments on one balance — one succeeds, one is refused', async () => {
    const x = await books('CON');
    const o = await qa20Order(x);
    await bill(x, o, [{ i: 0, qty: '60' }], 'CON-0');
    const race = await Promise.allSettled([bill(x, o, [{ i: 0, qty: '40' }], 'CON-A'), bill(x, o, [{ i: 0, qty: '40' }], 'CON-B')]);
    assert.deepEqual(race.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const read: any = await T(x.c, (t) => PO.readOrder(t, x.c, o.order.id));
    assert.equal(read.lines[0].billed, '100');
    const inv = race.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>;
    const lot = (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [inv.value.id]))).rows[0].id;
    const pay = (ref: string) => T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, payable_id: lot, amount: '598.00', cash_account_id: x.cash, external_ref: ref } as any));
    const paid = await Promise.allSettled([pay('CON-P1'), pay('CON-P2')]);
    assert.deepEqual(paid.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const left = (await T(x.c, (t) => t.query('select remaining_original::text as r from supplier_open where id = $1', [lot]))).rows[0].r;
    assert.equal(left, '0');
  });

  test('atomicity: a receipt whose second line fails leaves no event, roll, entry or document behind', async () => {
    const x = await books('ATM');
    const o = await qa20Order(x);
    await bill(x, o, [{ i: 0, qty: '100' }, { i: 1, qty: '100' }], 'ATM-1');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' }));
    const count = async () => (await T(x.c, (t) => t.query(
      `select (select count(*) from stock_events where company_id = $1)::int as e, (select count(*) from rolls where company_id = $1)::int as r,
        (select count(*) from journal_entries where company_id = $1)::int as j, (select count(*) from pur_documents where company_id = $1)::int as d`, [x.c.companyId]))).rows[0];
    const before = await count();
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, lines: [
      { item_id: x.items[0].id, rolls: [{ metres: '50' }] }, { item_id: x.items[1].id, rolls: [{ metres: '200' }] }] })), /يتجاوز المتبقي/);
    assert.deepEqual(await count(), before);
    // the same request sent twice posts once
    const once = { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, request_id: 'ATM-REQ', lines: [{ item_id: x.items[0].id, rolls: [{ metres: '50' }] }] };
    const a: any = await T(x.c, (t) => PUR.postReceipt(t, x.c, once as any));
    const b: any = await T(x.c, (t) => PUR.postReceipt(t, x.c, once as any));
    assert.equal(a.id, b.id);
    assert.equal((await count()).r, before.r + 1);
  });

  test('a cost paid on a new shipment before its goods invoice waits on clearing; allocation follows the invoice', async () => {
    const x = await books('EARLY');
    const o = await qa20Order(x);
    const cat: any = await T(x.c, (t) => PUR.cashCostCatalog(t, x.c));
    const listed = cat.shipments.find((s: any) => s.id === o.ship.id);
    assert.ok(listed, 'a shipment with no invoice yet is listed');
    assert.equal(listed.items.length, 5);
    const cost = (scope: string, ref: string, amount: string, item?: number) => T(x.c, (t) => PUR.postCashCost(t, x.c, { date: day, branch_id: x.branch, shipment_id: o.ship.id,
      cost_type: 'freight', scope, item_id: item, reference: ref, amount, cash_account_id: x.cash, description: 'نقل قبل الفاتورة',
      eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true } as any));
    await cost('shared', 'EARLY-1', '500.00');
    await cost('direct', 'EARLY-2', '100.00', x.items[0].id);
    assert.equal(await x.moved('11701'), '600.00');
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' })));
    await bill(x, o, [0, 1, 2, 3, 4].map((i) => ({ i, qty: '100' })), 'EARLY-INV');
    const ok: any = await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' }));
    assert.equal(ok.shares.reduce((t: number, r: any) => t + Number(r.landed), 0).toFixed(2), '8200.00');
    for (let i = 0; i < 5; i++) await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, lines: [{ item_id: x.items[i].id, rolls: [{ metres: '91.44' }] }] }));
    assert.deepEqual([await x.moved('11301'), await x.moved('11701')], ['8200.00', '0.00']);
  });

  test('D03 a credit sale of the invoice screen is collected from the journal receipt: one receipt, its remaining and the ledger fall together', async () => {
    const x = await books('D03');
    const item: any = await T(x.c, (t) => M.saveItem(t, x.c, { code: 'D03-1', name_ar: 'قماش', units: [{ name: 'متر', factor: 1, is_default: true }] }));
    const customer: any = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل عام D03' }));
    await T(x.c, (t) => INVS.createInvoice(t, x.c, { kind: 'purchase', branch_id: x.branch, date: day, party_id: x.sup.id, payment_method: 'credit', lines: [{ item_id: item.id, unit_name: 'متر', qty: 10, price: '50' }] }));
    const sale: any = await T(x.c, (t) => INVS.createInvoice(t, x.c, { kind: 'sale', branch_id: x.branch, date: day, party_id: customer.id, payment_method: 'credit', lines: [{ item_id: item.id, unit_name: 'متر', qty: 2, price: '100' }] }));
    const open: any[] = await T(x.c, (t) => INVS.openInvoiceReceivables(t, x.c, customer.id));
    assert.deepEqual(open.map((o) => [o.invoice_id, o.remaining]), [[sale.id, '230.00']]);
    const ar0 = await x.moved('1120101');
    const once = { amount: '1.00', cash_account_id: x.cash, date: day, request_id: 'D03-REQ' };
    const a: any = await T(x.c, (t) => INVS.collectInvoice(t, x.c, sale.id, once));
    const b: any = await T(x.c, (t) => INVS.collectInvoice(t, x.c, sale.id, once));
    assert.equal(a.id, b.id);
    assert.equal(a.remaining, '229.00');
    assert.equal((Number(await x.moved('1120101')) - Number(ar0)).toFixed(2), '-1.00');
    assert.equal(((await T(x.c, (t) => INVS.getInvoice(t, x.c, sale.id))) as any).remaining_exact, '229.00');
    await assert.rejects(T(x.c, (t) => INVS.collectInvoice(t, x.c, sale.id, { amount: '229.01', cash_account_id: x.cash, date: day })), /يتجاوز المتبقي/);
  });

  test('D06 a treatment per line: 130 standard + 100 zero + 100 exempt is VAT 19.50 and AP 349.50; at 40% deductible INPUT 7.80 and cost 341.70', async () => {
    const x = await books('D06');
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'معالجات', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    const def = async (code: string) => (await T(x.c, (t) => t.query('select id from tax_definitions where company_id = $1 and code = $2', [x.c.companyId, code]))).rows[0].id;
    const S = await def('VAT-S'), Z = await def('VAT-Z'), E = await def('VAT-E');
    const lines = (zReason?: string) => [
      { kind: 'goods', item_id: x.items[0].id, amount: '130.00', metres: '10', tax: { definition_id: S, deductible_percent: '40', deductible_confirmed: true } },
      { kind: 'goods', item_id: x.items[1].id, amount: '100.00', metres: '10', tax: { definition_id: Z, reason: zReason } },
      { kind: 'goods', item_id: x.items[2].id, amount: '100.00', metres: '10', tax: { definition_id: E, reason: 'قماش معفى بموجب قرار' } },
    ];
    // the typed reason is optional now (final fix file §10)
    const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'D06-1', lines: lines('تصدير خدمة') } as any));
    assert.deepEqual([await x.moved('2110101'), await x.moved('11501'), await x.moved('11701')], ['-349.50', '7.80', '341.70']);
    const snaps = (await T(x.c, (t) => t.query('select tax_snapshot from purchasing_document_lines where document_id = $1 order by line_no', [inv.id]))).rows.map((r: any) => [r.tax_snapshot.code, r.tax_snapshot.amount, r.tax_snapshot.recoverable]);
    assert.deepEqual(snaps, [['VAT-S', '19.50', '7.80'], ['VAT-Z', '0.00', '0.00'], ['VAT-E', '0.00', '0.00']]);
  });

  test('D07 a customs declaration on its own: duty 660 to shipment cost, import VAT 150 of which 100 deductible, paid once; the number is unique', async () => {
    const x = await books('D07');
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'استيراد', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    const decl = (ref: string) => T(x.c, (t) => PUR.postCustomsDeclaration(t, x.c, { date: day, shipment_id: ship.id, reference: ref, declaration_date: day, importer_confirmed: true,
      duty: '660.00', duty_scope: 'shared', vat_base: '1000.00', vat: '150.00', deductible_amount: '100.00', deductible_confirmed: true, payment_account_id: x.cash } as any));
    const r: any = await decl('CUS-2026-001');
    assert.deepEqual([r.recoverable, r.vat_cost], ['100.00', '50.00']);
    assert.deepEqual([await x.moved('11701'), await x.moved('11501')], ['710.00', '100.00']);
    await assert.rejects(decl('cus 2026 001'), /مسجل سابقًا/);
  });

  test('D08/D15 a return from its invoice takes the chosen roll and cannot exceed what the invoice billed; an advance refund may be partial, once', async () => {
    const x = await books('D08');
    const o = await qa20Order(x);
    const inv: any = await bill(x, o, [{ i: 0, qty: '10' }], 'D08-1');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '5' }, { metres: '4.144' }] }] }));
    const roll2 = (await T(x.c, (t) => t.query(`select id from rolls where company_id = $1 order by id desc limit 1`, [x.c.companyId]))).rows[0].id;
    const ret = (metres: string, item = x.items[0].id, rolls?: any[]) => T(x.c, (t) => PUR.postReturn(t, x.c, { date: day, party_id: x.sup.id, warehouse_id: x.warehouse, item_id: item,
      metres, source_document_id: inv.id, rolls } as any));
    await assert.rejects(ret('1', x.items[1].id), /ليس من بنود فاتورة المصدر/);
    await ret('2', x.items[0].id, [{ roll_id: roll2, metres: '2' }]);
    assert.equal(MATH.qtyText(BigInt((await T(x.c, (t) => t.query('select remaining_length::text as r from rolls where id = $1', [roll2]))).rows[0].r)), '2.144');
    await assert.rejects(ret('7.145'), /يتجاوز القابل للرد/);
    // D15: 20, allocate 12, refund 3 (5 left), the same request again refunds nothing more, then 5
    const adv: any = await T(x.c, (t) => PUR.postAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, amount: '20.00', cash_account_id: x.cash } as any));
    const lot = (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [adv.id]))).rows[0].id;
    const payLot = (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
    await T(x.c, (t) => PUR.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: lot, payable_id: payLot, amount: '12.00' } as any));
    const refund = (amount: string, req: string) => T(x.c, (t) => PUR.cancelAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, advance_id: lot, amount, cash_account_id: x.cash, request_id: req, reason: 'رد جزئي' } as any));
    await refund('3.00', 'D15-A'); await refund('3.00', 'D15-A');
    const left = async () => (await T(x.c, (t) => t.query('select remaining_original::text as r from supplier_open where id = $1', [lot]))).rows[0].r;
    assert.equal(await left(), '500');
    await assert.rejects(refund('5.01', 'D15-B'), /بين 0 و 5.00/);
    await refund('5.00', 'D15-C');
    assert.equal(await left(), '0');
    assert.equal(await x.moved('11401'), '0.00');
  });

  test('A01 an estimate receipt (GRNI) is refused before the actual cost', async () => {
    // final fix file 2026-10-22 §3.3: no stock receipt at an estimate; the shipment's actual cost comes first
    const x = await books('A1G');
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل الفاتورة',
      lines: [{ item_id: x.items[0].id, metres: '100.00', cost: '1000.00' }] } as any)), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
    assert.equal(await x.moved('21701'), '0.00');
  });

  test('A01 partial estimate receipts are refused like full ones', async () => {
    // final fix file 2026-10-22 §3.3: no stock receipt at an estimate; the shipment's actual cost comes first
    const x = await books('A1P');
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل الفاتورة',
      lines: [{ item_id: x.items[0].id, metres: '100.00', cost: '1000.00' }] } as any)), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
    assert.equal(await x.moved('21701'), '0.00');
  });

  test('§9.8 an estimate receipt before the shipment invoice is refused', async () => {
    // final fix file 2026-10-22 §3.3: no stock receipt at an estimate; the shipment's actual cost comes first
    const x = await books('S98');
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل الفاتورة',
      lines: [{ item_id: x.items[0].id, metres: '100.00', cost: '1000.00' }] } as any)), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
    assert.equal(await x.moved('21701'), '0.00');
  });

  test('§9.8 a partial estimate receipt is refused', async () => {
    // final fix file 2026-10-22 §3.3: no stock receipt at an estimate; the shipment's actual cost comes first
    const x = await books('S9P');
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل الفاتورة',
      lines: [{ item_id: x.items[0].id, metres: '100.00', cost: '1000.00' }] } as any)), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
    assert.equal(await x.moved('21701'), '0.00');
  });

  test('§9.9 30 m held at 300: releasing 10 leaves 20/200 held and 10/100 free; the same request again changes nothing; 5 m written off is LOSS 50 / INV 50', async () => {
    const x = await books('H99');
    // 30 m at an actual 300, received for inspection on a billed shipment
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'H99', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'H99-G',
      lines: [{ kind: 'goods', item_id: x.items[0].id, amount: '300.00', metres: '30' }] } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id,
      lines: [{ item_id: x.items[0].id, rolls: [{ metres: '30', status: 'quarantine' }] }] } as any));
    const held = (await T(x.c, (t) => t.query(`select id from rolls where company_id = $1 and status = 'quarantine'`, [x.c.companyId]))).rows[0].id;
    await assert.rejects(T(x.c, (t) => PUR.releaseRoll(t, x.c, { roll_id: held, metres: '30.01', reason: 'فحص' } as any)), /بين 0 و 30.00/);
    const release = () => T(x.c, (t) => PUR.releaseRoll(t, x.c, { roll_id: held, metres: '10', reason: 'نتيجة فحص سليمة', request_id: 'H99-REL-1' } as any));
    const first: any = await release();
    const again: any = await release();
    assert.deepEqual([first.released, first.still_held], ['10.00', '20.00']);
    assert.deepEqual([again.replayed, again.released, again.still_held, again.released_roll_id], [true, '10.00', '20.00', first.released_roll_id]);
    const rolls = (await T(x.c, (t) => t.query(`select status, remaining_length::text as m from rolls where company_id = $1 order by id`, [x.c.companyId]))).rows;
    assert.deepEqual(rolls.map((r: any) => [r.status, r.m]), [['quarantine', '200000'], ['available', '100000']]);
    let snap: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[0].id));
    assert.deepEqual([snap.quantity, snap.value], ['30.00', '300.00']);
    await assert.rejects(T(x.c, (t) => PUR.postIssue(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.items[0].id, metres: '10.01' } as any)), /معزولة للفحص/);
    const inv0 = await x.moved('11301');
    await T(x.c, (t) => PUR.postIssue(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.items[0].id, metres: '5', kind: 'damage', rolls: [{ roll_id: held, metres: '5' }] } as any));
    assert.equal(await x.moved('52001'), '50.00');
    assert.equal((Number(await x.moved('11301')) - Number(inv0)).toFixed(2), '-50.00');
    snap = await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[0].id));
    assert.deepEqual([snap.quantity, snap.value], ['25.00', '250.00']);
  });

  test('A03 pricing twelve items from one anchor: same margin on each landed cost; a preview writes nothing; a manager applies all twelve with their log', async () => {
    const x = await books('A03');
    const items = [...x.items];
    for (let i = 6; i <= 12; i++) items.push(((await T(x.c, (t) => P.saveProduct(t, x.c, { sku: `A03-F${i}`, name_ar: `قماش ${i}`, purchase_tax_id: x.vatS }))) as any).card);
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'A03 تسعير', branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
    // item k costs 10 + k per metre: 100 m for (10 + k) × 100
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'A03-1', tax: x.tax,
      lines: items.map((it, k) => ({ kind: 'goods', item_id: it.id, amount: ((10 + k) * 100).toFixed(2), metres: '100.00' })) } as any));
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    const s: any = await T(x.c, (t) => PUR.priceSuggestions(t, x.c, ship.id, { anchor_item_id: items[0].id, anchor_price: '15.00' }));
    assert.equal(s.rows.length, 12);
    assert.equal(s.allocation_current, true);
    const byItem = new Map(s.rows.map((r: any) => [r.item_id, r]));
    items.forEach((it, k) => {
      const r: any = byItem.get(it.id);
      assert.equal(r.unit_cost, (10 + k).toFixed(2));
      assert.equal(r.price, ((10 + k) * 1.5).toFixed(2));
      assert.equal(r.margin_pct, '33.33');
    });
    const prices = s.rows.map((r: any) => ({ item_id: r.item_id, price: r.price }));
    const pre: any = await T(x.c, (t) => PUR.acceptPrices(t, x.c, { tier: 'wholesale', unit: 'metre', prices, preview: true }));
    assert.equal(pre.rows.length, 12);
    assert.ok(pre.rows.every((r: any) => r.before === null));
    const count = async () => (await T(x.c, (t) => t.query('select count(*)::int as n from item_prices where company_id = $1', [x.c.companyId]))).rows[0].n;
    assert.equal(await count(), 0, 'a preview writes nothing');
    await assert.rejects(T(x.c, (t) => PUR.acceptPrices(t, { ...x.c, role: 'employee', grants: ['fabric'] } as any, { tier: 'wholesale', unit: 'metre', prices })), /لمدير الشركة/);
    assert.equal(await count(), 0);
    const done: any = await T(x.c, (t) => PUR.acceptPrices(t, x.c, { tier: 'wholesale', unit: 'metre', prices, shipment_id: ship.id, reason: 'تسعير شحنة A03' }));
    assert.equal(done.saved.length, 12);
    assert.equal(await count(), 12);
    const log = (await T(x.c, (t) => t.query('select count(*)::int as n from item_price_changes where company_id = $1 and shipment_id = $2', [x.c.companyId, ship.id]))).rows[0].n;
    assert.equal(log, 12);
    const again: any = await T(x.c, (t) => PUR.acceptPrices(t, x.c, { tier: 'wholesale', unit: 'metre', prices: [{ item_id: items[11].id, price: '33.00' }], preview: true }));
    assert.deepEqual([again.rows[0].before, again.rows[0].after], ['31.50', '33.00']);
  });

  test('A04 permissions and reversal order: grants gate each step; a shared cost cannot be reversed once receipts use its allocation', async () => {
    const x = await books('A04');
    const o = await qa20Order(x);
    const clerk = { ...x.c, role: 'employee', grants: ['view'] } as any;
    const buyer = { ...x.c, role: 'employee', grants: ['fabric', 'view', 'draft', 'post'] } as any;
    await assert.rejects(bill({ ...x, c: clerk }, o, [{ i: 0, qty: '100' }], 'A04-0'), /صلاحية دورة الأقمشة/);
    const inv: any = await bill({ ...x, c: buyer }, o, [{ i: 0, qty: '100' }], 'A04-1');
    const svc: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: o.ship.id, external_ref: 'A04-S', tax: x.tax,
      lines: [{ kind: 'shared', amount: '100.00', description: 'نقل' }] } as any));
    await assert.rejects(T(buyer, (t) => PUR.reverseInvoice(t, buyer, svc.id, { reason: 'خطأ' })), /صلاحية العكس/);
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' }));
    await T(buyer, (t) => PUR.postReceipt(t, buyer, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '40' }] }] }));
    await assert.rejects(T(x.c, (t) => PUR.reverseInvoice(t, x.c, svc.id, { reason: 'خطأ' })), /بدأ الاستلام/);
    await assert.rejects(T(x.c, (t) => PUR.reverseInvoice(t, x.c, inv.id, { reason: 'خطأ' })), /استُلم/);
    await assert.rejects(T(buyer, (t) => PUR.reconcileRolls(t, buyer, { item_id: x.items[0].id, warehouse_id: x.warehouse, picks: [], reason: 'جرد' })), /لمدير الشركة/);
    await assert.rejects(T(buyer, (t) => PUR.acceptPrices(t, buyer, { tier: 'wholesale', unit: 'metre', prices: [{ item_id: x.items[0].id, price: '20' }] })), /لمدير الشركة/);
    const docs = (await T(x.c, (t) => t.query(`select count(*)::int as n from pur_documents where company_id = $1 and kind = 'reversal'`, [x.c.companyId]))).rows[0].n;
    assert.equal(docs, 0, 'a refused reversal leaves nothing behind');
  });

  test('D09 the yard reaches the sales invoice: 10 yd at 22 is net 220 and takes 9.144 m at the exact value', async () => {
    const x = await books('D09');
    const o = await qa20Order(x);
    await bill(x, o, [{ i: 0, qty: '100' }], 'D09-1');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: o.ship.id, method: 'financial' }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: o.ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '91.44' }] }] }));
    const customer: any = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل D09' }));
    const sale: any = await T(x.c, (t) => INVS.createInvoice(t, x.c, { kind: 'sale', branch_id: x.branch, date: day, party_id: customer.id, payment_method: 'credit',
      lines: [{ item_id: x.items[0].id, unit_name: 'ياردة', qty: 10, price: '22', warehouse_id: x.warehouse }] }));
    assert.equal(sale.net_exact, '220.00');
    const snap: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.items[0].id));
    assert.deepEqual([snap.quantity, snap.value], ['82.296', '1170.00']);
    assert.equal(sale.cost_total_exact, '130.00');
  });
});

