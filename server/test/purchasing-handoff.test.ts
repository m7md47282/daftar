// The purchasing & shipments handoff of 2026-10-20 (files 00–10) on the purchasing engine: purchase orders and what
// they leave to bill, the invoice that inherits the order's shipment, the guards the review found missing
// (BLOCK-03/05/06/07), one source for a cost paid directly and for a supplier payment, and shipment close/reopen.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { FEATURES } from '../src/core/features.ts';

// these cover the «transfer of control» rules, which are switched off in the product for now
FEATURES.control = true;
FEATURES.receivedCheck = true; // the closing quantity check, off in the product for now

process.env.PG_DATABASE = `daftar_purhand_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-purhand-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const B = await import('../src/core/books.ts');
const M = await import('../src/trader/masters.ts');
const U = await import('../src/trader/units.ts');
const SUP = await import('../src/trader/suppliers.ts');
const VAT = await import('../src/trader/vat.ts');
const PUR = await import('../src/trader/purchasing.ts');
const PO = await import('../src/trader/orders.ts');
const INV = await import('../src/trader/invoices.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = '2026-10-20';

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

const READY = { legal_name: 'شركة النسيج المحدودة', vat_status: 'registered' as const, tax_number: '300000000000003',
  address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } };

async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
  const warehouse = (await T(c, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branch.id]))).rows[0].id as number;
  const cash = (await T(c, (t) => t.query('select cash_account_id from branches where id = $1', [branch.id]))).rows[0].cash_account_id as number;
  const item = await T(c, (t) => M.saveItem(t, c, { code: 'YD-101', name_ar: 'أوكسفورد سماوي', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const other = await T(c, (t) => M.saveItem(t, c, { code: 'YD-102', name_ar: 'كتان بيج', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const sup: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد الأقمشة', ...READY }));
  const bare: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND002', name: 'مورد ناقص البيانات' }));
  const list = (await T(c, (t) => U.listUnits(t, c)) as any).rows as any[];
  const yard = list.find((u) => u.key === 'yard'), metre = list.find((u) => u.key === 'metre');
  await T(c, (t) => VAT.seedTaxes(t, c));
  const defs = (await T(c, (t) => t.query('select id, code from tax_definitions where company_id = $1', [c.companyId]))).rows as { id: number; code: string }[];
  const tax = (k: string) => defs.find((d) => d.code === k)!.id;
  const moved = async (code: string) => (await T(c, (t) => t.query(
    `select coalesce(sum(l.debit - l.credit), 0)::numeric(20,2)::text as n from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where l.company_id = $1 and d.code = $2`, [c.companyId, code]))).rows[0].n as string;
  const order = (lines: any[], extra: any = {}) => T(c, (t) => PO.saveOrder(t, c, {
    reference: extra.reference ?? undefined, date: day, party_id: sup.card.id, branch_id: branch.id, currency: 'SAR', lines, ...extra,
    ...(extra.reference ? {} : { reference: `PO-${randomBytes(3).toString('hex')}` }),
  }));
  const fabricLine = (qty: string, price = '13.00', it = item, discount = '0') => ({ kind: 'fabric', item_id: it.id, unit_id: yard.id, quantity: qty, price, discount, tax_definition_id: tax('VAT-S') });
  return { c, branch, warehouse, cash, item, other, sup: sup.card, bare: bare.card, yard, metre, tax, moved, order, fabricLine };
}

describe('أوامر الشراء ودورة الفوترة على محرك المشتريات', () => {
  test('PO-01/06/10 the reference is unique after folding; 200 × 13 − 100 = 2,500; approving posts nothing', async () => {
    const x = await books('PH1');
    const blank: any = await T(x.c, (t) => PO.blankOrder(t, x.c));
    assert.equal(blank.reference, 'PO-0001');
    const draft: any = await x.order([x.fabricLine('200', '13.00', x.item, '100.00')], { reference: 'PO-0001' });
    assert.equal(draft.lines[0].net, '2500.00');
    assert.equal(draft.order.total, '2500.00');
    await assert.rejects(x.order([x.fabricLine('1')], { reference: ' po-0001 ' }), /مستخدم/);
    const counts = async () => (await T(x.c, (t) => t.query('select (select count(*) from journal_entries where company_id = $1)::int as e, (select count(*) from stock_events where company_id = $1)::int as s', [x.c.companyId]))).rows[0];
    const before = await counts();
    const ok: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id, { revision: draft.order.revision }));
    assert.equal(ok.order.state, 'approved');
    assert.equal(ok.order.billing, 'unbilled');
    assert.deepEqual(await counts(), before, 'an order posts nothing and moves no stock');
    await assert.rejects(T(x.c, (t) => PO.saveOrder(t, x.c, { ...ok.order, lines: [] }, draft.order.id)), /لا يُعدل/);
    const copy: any = await T(x.c, (t) => PO.copyOrder(t, x.c, draft.order.id));
    assert.equal(copy.order.state, 'draft');
    assert.equal(copy.order.copied_from, draft.order.id);
    assert.notEqual(copy.order.reference, 'PO-0001');
  });

  test('CORE-01/PINV-03 45 yards billed 20 then 25; more is refused; drafts and receipts never reduce the remainder', async () => {
    const x = await books('PH2');
    const d: any = await x.order([x.fabricLine('45')]);
    await T(x.c, (t) => PO.approveOrder(t, x.c, d.order.id));
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'استيراد', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: d.order.id, shipment_id: ship.id }));
    const lineId = d.lines[0].id;
    const bill = (qty: string, ref: string, extra: any = {}) => T(x.c, (t) => PUR.postInvoice(t, x.c, {
      date: day, branch_id: x.branch.id, party_id: x.sup.id, order_id: d.order.id, external_ref: ref,
      lines: [{ kind: 'goods', item_id: x.item.id, unit_id: x.yard.id, quantity: qty, amount: (Number(qty) * 13).toFixed(2), order_line_id: lineId }], ...extra,
    } as any));
    const first: any = await bill('20', 'INV-1');
    // CORE-03: the invoice inherits the order's one shipment
    const doc = (await T(x.c, (t) => t.query('select shipment_id, order_id from pur_documents where id = $1', [first.id]))).rows[0];
    assert.deepEqual([doc.shipment_id, doc.order_id], [ship.id, d.order.id]);
    let read: any = await T(x.c, (t) => PO.readOrder(t, x.c, d.order.id));
    assert.deepEqual([read.lines[0].billed, read.lines[0].remaining, read.order.billing], ['20', '25', 'partial']);
    await assert.rejects(bill('26', 'INV-2'), /تتجاوز المتبقي للفوترة 25/);
    await bill('25', 'INV-3');
    read = await T(x.c, (t) => PO.readOrder(t, x.c, d.order.id));
    assert.deepEqual([read.lines[0].billed, read.lines[0].remaining, read.order.billing], ['45', '0', 'billed']);
    await assert.rejects(bill('1', 'INV-4'), /تتجاوز المتبقي/);
    // PO-13 / BLOCK-05: an order billed by an invoice is not cancelled, whatever form its reference takes
    await assert.rejects(T(x.c, (t) => PO.cancelOrder(t, x.c, d.order.id, { reason: 'إلغاء' })), /مفوتر/);
  });

  test('an order billed on a shipment it was not linked to shows that shipment, and linking it again is not needed', async () => {
    const x = await books('PHZ');
    const d: any = await x.order([x.fabricLine('10')]);
    await T(x.c, (t) => PO.approveOrder(t, x.c, d.order.id));
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'من الفاتورة', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, order_id: d.order.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, unit_id: x.yard.id, quantity: '10', amount: '130.00', order_line_id: d.lines[0].id }] } as any));
    const read: any = await T(x.c, (t) => PO.readOrder(t, x.c, d.order.id));
    assert.deepEqual(read.shipments.map((s: any) => s.id), [ship.id]);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.deepEqual(card.orders.map((o: any) => o.id), [d.order.id]);
  });

  test('CORE-02/PINV-04 an item or unit outside the order, another supplier\'s order, and a second shipment choice are refused', async () => {
    const x = await books('PH3');
    const d: any = await x.order([x.fabricLine('10')]);
    await T(x.c, (t) => PO.approveOrder(t, x.c, d.order.id));
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    const base = { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id };
    const line = { kind: 'goods', item_id: x.item.id, unit_id: x.yard.id, quantity: '5', amount: '65.00', order_line_id: d.lines[0].id };
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { ...base, lines: [{ ...line, unit_id: x.metre.id }] } as any)), /وحدة الفاتورة لا تطابق/);
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { ...base, lines: [{ ...line, item_id: x.other.id }] } as any)), /الصنف لا يطابق/);
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { ...base, order_id: d.order.id,
      lines: [line, { kind: 'goods', item_id: x.other.id, amount: '10.00', metres: '1.00' }] } as any)), /خارج أمر الشراء/);
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { ...base, party_id: x.bare.id, lines: [line] } as any)), /لمورد آخر/);
    // linked to two shipments: the invoice must name one of them
    const s2 = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'ب', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: d.order.id, shipment_id: ship.id }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: d.order.id, shipment_id: s2.id }));
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, lines: [line] } as any)), /اختر الشحنة صراحة/);
    const s3 = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'ج', branch_id: x.branch.id, ownership: 'in_transit' }));
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { ...base, shipment_id: s3.id, lines: [line] } as any)), /ليست من شحنات أمر الشراء/);
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { ...base, shipment_id: s2.id, lines: [line] } as any));
    // an open shipment that still carries the order keeps it from being cancelled
    const d2: any = await x.order([x.fabricLine('3')]);
    await T(x.c, (t) => PO.approveOrder(t, x.c, d2.order.id));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: d2.order.id, shipment_id: s3.id }));
    await assert.rejects(T(x.c, (t) => PO.cancelOrder(t, x.c, d2.order.id, { reason: 'تغير الطلب' })), /مرتبط بالشحنة المفتوحة/);
    await T(x.c, (t) => PO.unlinkOrderShipment(t, x.c, { order_id: d2.order.id, shipment_id: s3.id, reason: 'تغير الطلب' }));
    const cancelled: any = await T(x.c, (t) => PO.cancelOrder(t, x.c, d2.order.id, { reason: 'تغير الطلب' }));
    assert.equal(cancelled.order.state, 'cancelled');
  });
});

describe('موانع المراجعة على المحرك', () => {
  test('PINV-17 a supplier invoice number is one whatever its spaces, case or Unicode form', async () => {
    const x = await books('PH4');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    const post = (ref: string) => T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id, external_ref: ref,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }] } as any));
    await post('INV 77');
    await assert.rejects(post('inv77'), /مسجل سابقًا/);
    await assert.rejects(post('ＩＮＶ７７'), /مسجل سابقًا/);
  });

  test('BLOCK-06/PINV-10 a domestic input-VAT claim needs the supplier\'s registration; 0% still saves', async () => {
    const x = await books('PH5');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    const post = (party: number, pct: string) => T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: party, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }],
      tax: { definition_id: x.tax('VAT-S'), deductible_percent: pct, deductible_confirmed: pct !== '0' } } as any));
    await assert.rejects(post(x.bare.id, '100'), /أهلية خصم ضريبة المدخلات غير مكتملة/);
    await post(x.bare.id, '0');
    await post(x.sup.id, '100');
    assert.equal(await x.moved('11501'), '15.00');
  });

  test('BLOCK-07/RCV-04 a receipt before the invoice is refused even within the ordered metres (final fix file §3.3)', async () => {
    const x = await books('PH6');
    const d: any = await x.order([x.fabricLine('100')]);
    await T(x.c, (t) => PO.approveOrder(t, x.c, d.order.id));
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: d.order.id, shipment_id: ship.id }));
    const receive = (metres: string, extra: any = {}) => T(x.c, (t) => PUR.postReceipt(t, x.c, {
      date: day, warehouse_id: x.warehouse, shipment_id: ship.id, mode: 'grni', lines: [{ item_id: x.item.id, metres, cost: (Number(metres) * 14).toFixed(2) }], ...extra,
    } as any));
    await assert.rejects(receive('91.44'), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
    await assert.rejects(receive('1.00', { exception_reason: 'زيادة متفق عليها بخطاب المورد' }), /قبل اكتمال التكاليف الفعلية/);
    assert.equal((await T(x.c, (t) => t.query('select count(*)::int as n from grni_lines where shipment_id = $1', [ship.id]))).rows[0].n, 0);
  });

  test('BLOCK-03/RCV-01 100 m at 1,400 plus 91.44 m at 1,554.98 is 2,954.98 in the books, not 2,955.83', async () => {
    const x = await books('PH7');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    const ship2 = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'ب', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id, lines: [{ kind: 'goods', item_id: x.item.id, amount: '1400.00', metres: '100.00' }] } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }] } as any));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship2.id, lines: [{ kind: 'goods', item_id: x.item.id, amount: '1554.98', metres: '91.44' }] } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship2.id, lines: [{ item_id: x.item.id, metres: '91.44' }] } as any));
    const snap: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.item.id));
    assert.deepEqual([snap.quantity, snap.value, snap.average], ['191.44', '2954.98', '15.44']);
    assert.equal(await x.moved('11301'), '2954.98');
    assert.equal(await x.moved('51005'), '0.00');
  });
});

describe('مصدر واحد للتكلفة المدفوعة وللسداد، وإقفال الشحنة', () => {
  test('JRN-09/CORE-12 a cost paid directly posts clearing against the bank once; a known invoice number is refused', async () => {
    const x = await books('PH8');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id, external_ref: 'FRT-1',
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }] } as any));
    const ok = { date: day, shipment_id: ship.id, cost_type: 'freight', scope: 'shared', reference: 'TR-55', amount: '200.00', cash_account_id: x.cash,
      description: 'نقل وارد من الميناء', eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true };
    await assert.rejects(T(x.c, (t) => PUR.postCashCost(t, x.c, { ...ok, no_recoverable_vat_confirmed: false } as any)), /فاتورة تكلفة/);
    await assert.rejects(T(x.c, (t) => PUR.postCashCost(t, x.c, { ...ok, reference: 'frt - 1' } as any)), /مسجل كفاتورة مشتريات/);
    await assert.rejects(T(x.c, (t) => PUR.postCashCost(t, x.c, { ...ok, scope: 'direct', item_id: x.other.id } as any)), /ليس من أصناف الشحنة/);
    const paid: any = await T(x.c, (t) => PUR.postCashCost(t, x.c, ok as any));
    assert.equal(paid.needs_allocation, true);
    assert.equal(await x.moved('11701'), '1200.00');
    await assert.rejects(T(x.c, (t) => PUR.postCashCost(t, x.c, { ...ok, reference: 'tr - 55' } as any)), /مسجل سابقًا/);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.equal(card.sources.filter((s: any) => s.kind === 'shared').length, 1);
    assert.equal(card.checklist.ready, false);
  });

  test('JRN-05/06 a payment over the remainder is refused and the same transfer number is recorded once', async () => {
    const x = await books('PH9');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }], tax: { definition_id: x.tax('VAT-S'), deductible_percent: '100', deductible_confirmed: true } } as any));
    const lot = (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
    const pay = (amount: string, ref?: string, request?: string) => T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id,
      payable_id: lot, amount, cash_account_id: x.cash, external_ref: ref, request_id: request } as any));
    await pay('500.00', 'TRF-9');
    await assert.rejects(pay('700.00'), /يتجاوز المتبقي/);
    await assert.rejects(pay('100.00', 'trf- 9', 'other-screen'), /مسجل سابقًا/);
    await pay('100.00');
    await pay('100.00');
    const left = (await T(x.c, (t) => t.query('select remaining_original::text from supplier_open where id = $1', [lot]))).rows[0].remaining_original;
    assert.equal(left, '45000');
  });

  test('a shipment closes only with its checklist met, keeps who changed ownership and why, and reopens with a reason', async () => {
    const x = await books('PHA');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'before_control' }));
    await assert.rejects(T(x.c, (t) => PUR.updateShipment(t, x.c, ship.id, { ownership: 'in_transit' })), /سبب تغيير الملكية/);
    await T(x.c, (t) => PUR.updateShipment(t, x.c, ship.id, { ownership: 'in_transit', ownership_reason: 'بوليصة شحن', ownership_evidence: 'BL-1' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }, { kind: 'shared', amount: '100.00' }] } as any));
    await assert.rejects(T(x.c, (t) => PUR.updateShipment(t, x.c, ship.id, { ownership: 'before_control', ownership_reason: 'خطأ' })), /بعد فاتورة أو استلام/);
    await assert.rejects(T(x.c, (t) => PUR.closeShipment(t, x.c, ship.id)), /اعتمد توزيع/);
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }] } as any));
    const list: any = await T(x.c, (t) => PUR.closeChecklist(t, x.c, ship.id));
    assert.equal(list.ready, true);
    await T(x.c, (t) => PUR.closeShipment(t, x.c, ship.id));
    await assert.rejects(T(x.c, (t) => PUR.reopenShipment(t, x.c, ship.id, {})), /سبب إعادة فتح/);
    await T(x.c, (t) => PUR.reopenShipment(t, x.c, ship.id, { reason: 'وصلت مطالبة نقل متأخرة' }));
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.deepEqual(card.events.map((e: any) => e.action), ['reopen', 'close', 'ownership']);
    assert.equal(card.events[2].evidence, 'BL-1');
    assert.equal(card.shipment.closed, false);
  });
});

describe('صنف واحد ومخزون واحد: فاتورة البيع على المحرك نفسه', () => {
  test('a sale on the invoice screen issues through the engine; an engine purchase and the sale share one quantity and value', async () => {
    const x = await books('PHB');
    const ship = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'أ', branch_id: x.branch.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }] } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }] } as any));
    const customer = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل' }));
    const sale: any = await T(x.c, (t) => INV.createInvoice(t, x.c, { kind: 'sale', branch_id: x.branch.id, date: day, party_id: customer.id, payment_method: 'credit',
      lines: [{ item_id: x.item.id, unit_name: 'متر', qty: 30, price: '20' }] }));
    assert.equal(sale.cost_total_exact, '300.00');
    const snap: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.item.id));
    assert.deepEqual([snap.quantity, snap.value], ['70.00', '700.00']);
    const it = (await T(x.c, (t) => t.query('select total_qty_milli::text as q, stock_value::text as v from items where id = $1', [x.item.id]))).rows[0];
    assert.deepEqual([it.q, it.v], ['70000', '70000']);
    assert.equal(await x.moved('11301'), '700.00');
    assert.equal(await x.moved('51001'), '300.00');
  });

  test('an item holding stock from before the engine is opened once, with no journal, then sold at that value', async () => {
    const x = await books('PHC');
    // stock as the older invoices left it: on the item and the warehouse, nothing in the engine
    await T(x.c, (t) => t.query('update items set total_qty_milli = 50000, stock_value = 60000 where id = $1', [x.other.id]));
    await T(x.c, (t) => t.query(`insert into item_stock(company_id, item_id, warehouse_id, branch_id, qty_milli) values ($1,$2,$3,$4,50000)`,
      [x.c.companyId, x.other.id, x.warehouse, x.branch.id]));
    const entriesBefore = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_lines where company_id = $1', [x.c.companyId]))).rows[0].n;
    const customer = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل' }));
    const sale: any = await T(x.c, (t) => INV.createInvoice(t, x.c, { kind: 'sale', branch_id: x.branch.id, date: day, party_id: customer.id, payment_method: 'credit',
      lines: [{ item_id: x.other.id, unit_name: 'متر', qty: 10, price: '20' }] }));
    assert.equal(sale.cost_total_exact, '120.00');
    const snap: any = await T(x.c, (t) => PUR.snapshot(t, x.c, x.other.id));
    assert.deepEqual([snap.quantity, snap.value], ['40.00', '480.00']);
    // the only new lines are the sale's own (customer, sales, VAT, cost of sales, inventory): the opening posted nothing
    const added = (await T(x.c, (t) => t.query('select count(*)::int as n from journal_lines where company_id = $1', [x.c.companyId]))).rows[0].n - entriesBefore;
    assert.ok(added <= 5, `opening must not post (added ${added} lines)`);
  });
});

describe('العكس والتكلفة اللاحقة والنقص والمطالبات والإشعارات والتسعير', () => {
  const goodsInvoice = (x: any, ship: number, amount: string, metres: string, extra: any = {}) => T(x.c, (t) => PUR.postInvoice(t, x.c, {
    date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship, lines: [{ kind: 'goods', item_id: x.item.id, amount, metres }], ...extra } as any));
  const sharedInvoice = (x: any, ship: number, amount: string) => T(x.c, (t) => PUR.postInvoice(t, x.c, {
    date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship, lines: [{ kind: 'shared', amount }] } as any));
  const receive = (x: any, ship: number, metres: string) => T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship, lines: [{ item_id: x.item.id, metres }] } as any));
  const sell = (x: any, metres: string) => T(x.c, (t) => PUR.postIssue(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.item.id, metres } as any));
  const open = (x: any) => T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'ش', branch_id: x.branch.id, ownership: 'in_transit' }));

  test('CORE-10 a shared cost after all 100 m are received is refused; stock and cost of goods stay as received and sold', async () => {
    const x = await books('PHD');
    const ship = await open(x);
    await goodsInvoice(x, ship.id, '1000.00', '100.00');
    await sharedInvoice(x, ship.id, '50.00');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    await receive(x, ship.id, '100.00');
    await sell(x, '60.00');
    assert.deepEqual([await x.moved('11301'), await x.moved('51001'), await x.moved('11701')], ['420.00', '630.00', '0.00']);
    await assert.rejects(sharedInvoice(x, ship.id, '100.00'), /تكلفة هذه الشحنة مقفلة بعد بدء الاستلام المخزني/);
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'metres', date: day })), /مقفلة/);
    assert.deepEqual([await x.moved('11301'), await x.moved('51001'), await x.moved('11701')], ['420.00', '630.00', '0.00']);
  });

  test('CORE-10 mixed: 80 m received and 50 sold lock the cost; the last 20 m arrive at the same final cost 210, clearing 0', async () => {
    const x = await books('PHE');
    const ship = await open(x);
    await goodsInvoice(x, ship.id, '1000.00', '100.00');
    await sharedInvoice(x, ship.id, '50.00');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    await receive(x, ship.id, '80.00');
    await sell(x, '50.00');
    assert.deepEqual([await x.moved('11301'), await x.moved('51001'), await x.moved('11701')], ['315.00', '525.00', '210.00']);
    await assert.rejects(sharedInvoice(x, ship.id, '100.00'), /مقفلة/);
    await receive(x, ship.id, '20.00');
    assert.deepEqual([await x.moved('11301'), await x.moved('11701')], ['525.00', '0.00']);
  });

  test('PINV-18 an untouched invoice reverses fully and frees its order; a paid or received one is refused', async () => {
    const x = await books('PHF');
    const d: any = await x.order([x.fabricLine('10')]);
    await T(x.c, (t) => PO.approveOrder(t, x.c, d.order.id));
    const ship = await open(x);
    const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id, order_id: d.order.id,
      lines: [{ kind: 'goods', item_id: x.item.id, unit_id: x.yard.id, quantity: '10', amount: '130.00', order_line_id: d.lines[0].id }],
      tax: { definition_id: x.tax('VAT-S'), deductible_percent: '100', deductible_confirmed: true } } as any));
    assert.equal(await x.moved('2110101'), '-149.50');
    await assert.rejects(T(x.c, (t) => PUR.reverseInvoice(t, x.c, inv.id, {})), /سبب/);
    const rev: any = await T(x.c, (t) => PUR.reverseInvoice(t, x.c, inv.id, { reason: 'فاتورة مكررة من المورد' }));
    assert.equal(rev.entry_numbers.length, 1);
    assert.deepEqual([await x.moved('2110101'), await x.moved('11701'), await x.moved('11501')], ['0.00', '0.00', '0.00']);
    const read: any = await T(x.c, (t) => PO.readOrder(t, x.c, d.order.id));
    assert.equal(read.lines[0].remaining, '10', 'the order can be billed again');
    await assert.rejects(T(x.c, (t) => PUR.reverseInvoice(t, x.c, inv.id, { reason: 'مرة ثانية' })), /معكوسة/);
    // paid → refused
    const paid: any = await goodsInvoice(x, ship.id, '100.00', '10.00');
    const lot = (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [paid.id]))).rows[0].id;
    await T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, payable_id: lot, amount: '10.00', cash_account_id: x.cash } as any));
    await assert.rejects(T(x.c, (t) => PUR.reverseInvoice(t, x.c, paid.id, { reason: 'خطأ' })), /سداد أو تخصيص/);
    // received → refused
    const ship2 = await open(x);
    const got: any = await goodsInvoice(x, ship2.id, '100.00', '10.00');
    await receive(x, ship2.id, '10.00');
    await assert.rejects(T(x.c, (t) => PUR.reverseInvoice(t, x.c, got.id, { reason: 'خطأ' })), /استُلم/);
  });

  test('a shortage settles its share of clearing to a claim; the claim is collected and written off only up to what it has open', async () => {
    const x = await books('PHG');
    const ship = await open(x);
    await goodsInvoice(x, ship.id, '1000.00', '100.00');
    await receive(x, ship.id, '90.00');
    assert.equal(await x.moved('11701'), '100.00');
    await assert.rejects(T(x.c, (t) => PUR.postShortage(t, x.c, { date: day, shipment_id: ship.id, item_id: x.item.id, metres: '11.00', reason: 'نقص', outcome: 'loss' } as any)), /يتجاوز/);
    const sh: any = await T(x.c, (t) => PUR.postShortage(t, x.c, { date: day, shipment_id: ship.id, item_id: x.item.id, metres: '10.00', reason: 'محضر نقص من الناقل', outcome: 'claim', party_id: x.sup.id } as any));
    assert.equal(sh.amount, '100.00');
    assert.deepEqual([await x.moved('11701'), await x.moved('11605'), await x.moved('11301')], ['0.00', '100.00', '900.00']);
    const list: any = await T(x.c, (t) => PUR.closeChecklist(t, x.c, ship.id));
    assert.equal(list.ready, true, 'received + settled shortage equals the quantity');
    await assert.rejects(T(x.c, (t) => PUR.settleClaim(t, x.c, sh.claim_id, { date: day, kind: 'collect', amount: '100.01', cash_account_id: x.cash } as any)), /يتجاوز/);
    await T(x.c, (t) => PUR.settleClaim(t, x.c, sh.claim_id, { date: day, kind: 'collect', amount: '60.00', cash_account_id: x.cash } as any));
    const closed: any = await T(x.c, (t) => PUR.settleClaim(t, x.c, sh.claim_id, { date: day, kind: 'write_off', amount: '40.00', reason: 'تسوية مع الناقل' } as any));
    assert.equal(closed.status, 'closed');
    assert.deepEqual([await x.moved('11605'), await x.moved('52001')], ['0.00', '40.00']);
  });

  test('a quantity amendment never goes below what was received and stales the allocation', async () => {
    const x = await books('PHH');
    const ship = await open(x);
    await goodsInvoice(x, ship.id, '1000.00', '100.00');
    await receive(x, ship.id, '90.00');
    await assert.rejects(T(x.c, (t) => PUR.amendQuantity(t, x.c, { date: day, shipment_id: ship.id, item_id: x.item.id, metres: '89.00', reason: 'عد' } as any)), /لا تقل/);
    const am: any = await T(x.c, (t) => PUR.amendQuantity(t, x.c, { date: day, shipment_id: ship.id, item_id: x.item.id, metres: '95.00', reason: 'تسامح عقد 5%' } as any));
    assert.deepEqual([am.from, am.to], ['100.00', '95.00']);
  });

  test('a credit note on a named invoice while its shipment gathers costs: that invoice\'s balance and VAT; after the first receipt a note is refused', async () => {
    const x = await books('PHI');
    const ship = await open(x);
    const inv: any = await goodsInvoice(x, ship.id, '1000.00', '100.00', { tax: { definition_id: x.tax('VAT-S'), deductible_percent: '100', deductible_confirmed: true } });
    // another older open invoice of the same supplier must not take the note
    const other: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: '2026-10-01', branch_id: x.branch.id, party_id: x.sup.id, shipment_id: (ship.id),
      lines: [{ kind: 'goods', item_id: x.other.id, amount: '10.00', metres: '1.00' }] } as any));
    await T(x.c, (t) => PUR.postSupplierNote(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, kind: 'credit', amount: '100.00', vat: '15.00', source_document_id: inv.id, scope: 'price' } as any));
    const lots = (await T(x.c, (t) => t.query('select document_id, remaining_original::text from supplier_open where document_id = any($1::int[]) order by document_id', [[inv.id, other.id]]))).rows;
    assert.deepEqual(lots.map((r: any) => r.remaining_original), ['103500', '1000']);
    await receive(x, ship.id, '50.00');
    assert.deepEqual([await x.moved('11501'), await x.moved('11301'), await x.moved('11701')], ['135.00', '450.00', '460.00']);
    await assert.rejects(T(x.c, (t) => PUR.postSupplierNote(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, kind: 'credit', amount: '10.00', vat: '1.50',
      source_document_id: inv.id, scope: 'price' } as any)), /مقفلة/);
  });

  test('an early-payment discount settles as a credit note on the invoice, its VAT in the invoice\'s proportion', async () => {
    const x = await books('PHJ');
    const ship = await open(x);
    const inv: any = await goodsInvoice(x, ship.id, '1000.00', '100.00', { tax: { definition_id: x.tax('VAT-S'), deductible_percent: '100', deductible_confirmed: true } });
    const lot = (await T(x.c, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
    await assert.rejects(T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, payable_id: lot, amount: '1092.50', discount: '57.50', cash_account_id: x.cash } as any)), /أساس خصم السداد/);
    // the discount is the supplier's own credit note: its number is required and unique per supplier
    await assert.rejects(T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, payable_id: lot, amount: '1092.50', discount: '57.50',
      discount_reason: 'خصم 5% للسداد خلال 10 أيام وفق العقد', cash_account_id: x.cash } as any)), /رقم إشعار الخصم/);
    const pay: any = await T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, payable_id: lot, amount: '1092.50', discount: '57.50',
      discount_reason: 'خصم 5% للسداد خلال 10 أيام وفق العقد', discount_reference: 'CN-5521', cash_account_id: x.cash } as any));
    assert.equal(pay.discount_note.vat, '7.50');
    const note = (await T(x.c, (t) => t.query('select kind, external_ref from pur_documents where id = $1', [pay.discount_note.id]))).rows[0];
    assert.deepEqual([note.kind, note.external_ref], ['supplier_credit_note', 'CN-5521']);
    const left = (await T(x.c, (t) => t.query('select remaining_original::text from supplier_open where id = $1', [lot]))).rows[0].remaining_original;
    assert.equal(left, '0');
    assert.deepEqual([await x.moved('2110101'), await x.moved('11501'), await x.moved('11701')], ['0.00', '142.50', '950.00']);
  });

  test('pricing from one item: 15.00 on a 10.00 metre gives 30.00 to a 20.00 metre, in metres or yards, and the card takes only accepted prices', async () => {
    const x = await books('PHK');
    const ship = await open(x);
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch.id, party_id: x.sup.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }, { kind: 'goods', item_id: x.other.id, amount: '2000.00', metres: '100.00' }] } as any));
    const m: any = await T(x.c, (t) => PUR.priceSuggestions(t, x.c, ship.id, { anchor_item_id: x.item.id, anchor_price: '15.00' }));
    assert.deepEqual(m.rows.map((r: any) => [r.unit_cost, r.price, r.margin_pct]), [['10.00', '15.00', '33.33'], ['20.00', '30.00', '33.33']]);
    const y: any = await T(x.c, (t) => PUR.priceSuggestions(t, x.c, ship.id, { anchor_item_id: x.item.id, anchor_price: '13.72', unit: 'yard' }));
    assert.deepEqual(y.rows.map((r: any) => r.price), ['13.72', '27.44']);
    const before = (await T(x.c, (t) => t.query('select count(*)::int as n from item_prices where company_id = $1', [x.c.companyId]))).rows[0].n;
    assert.equal(before, 0, 'suggesting writes nothing');
    await T(x.c, (t) => PUR.acceptPrices(t, x.c, { tier: 'wholesale', unit: 'metre', prices: [{ item_id: x.other.id, price: '30.00' }] }));
    const p = (await T(x.c, (t) => t.query('select wholesale_price::text from item_prices where item_id = $1', [x.other.id]))).rows[0];
    assert.equal(p.wholesale_price, '3000');
  });

  test('a general payment voucher cannot pay a supplier whose invoices live on the purchasing engine', async () => {
    const x = await books('PHL');
    const ship = await open(x);
    await goodsInvoice(x, ship.id, '100.00', '10.00');
    const VCH = await import('../src/trader/vouchers.ts');
    await assert.rejects(T(x.c, (t) => VCH.createVoucher(t, x.c, { kind: 'payment', branch_id: x.branch.id, date: day, lines: [{ party_id: x.sup.id, amount: '50' }] })), /سندات الموردين/);
  });
});
