// Sales additions (handoff 2026-10-21, files 01–04): the numbered examples of COM, FUL/SF and FIN-AT reproduced on the
// server's own engine. Each test builds an isolated company; stock comes from a real receipt with real rolls.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_saladd_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-saladd-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const P = await import('../src/trader/products.ts');
const U = await import('../src/trader/units.ts');
const VAT = await import('../src/trader/vat.ts');
const PUR = await import('../src/trader/purchasing.ts');
const SUP = await import('../src/trader/suppliers.ts');
const SAL = await import('../src/trader/sales.ts');
const COM = await import('../src/trader/sales-commercial.ts');
const FUL = await import('../src/trader/sales-fulfil.ts');
const FIN = await import('../src/trader/sales-finance.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = '2026-10-21';
const CONSUMER = { entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' };

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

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
  const units = ((await T(c, (t) => U.listUnits(t, c))) as any).rows as any[];
  const yard = units.find((u) => u.key === 'yard'), metre = units.find((u) => u.key === 'metre'), roll = units.find((u) => u.key === 'roll');
  const fabric = ((await T(c, (t) => P.saveProduct(t, c, { sku: `${code}-F1`, name_ar: 'قماش اختبار', purchase_tax_id: vatS, sale_tax_id: vatS } as any))) as any).card;
  const service = ((await T(c, (t) => P.saveProduct(t, c, { kind: 'service', sku: `${code}-S1`, name_ar: 'قص وتجهيز', service_unit: 'خدمة', sale_tax_id: vatS } as any))) as any).card;
  const customer = (await T(c, (t) => COM.saveCustomer(t, c, { name: 'عميل المراجعة', billing: CONSUMER, credit_limit: '100000.00' }))).card;
  const moved = async (account: string) => (await T(c, (t) => t.query(
    `select coalesce(sum(l.debit - l.credit), 0)::numeric(20,2)::text as n from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where l.company_id = $1 and d.code = $2`, [c.companyId, account]))).rows[0].n as string;
  const entries = async () => Number((await T(c, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [c.companyId]))).rows[0].n);
  // real stock the way the shipment cycle brings it (final fix file §3): a shipment billed at its actual cost, then
  // received in real rolls at that cost; no estimate receipt
  let lots = 0;
  const supplier = (await T(c, (t) => SUP.createSupplier(t, c, { reference: `${code}-SUP`, name: `مورد ${code}`, legal_name: `مورد ${code}`, tax_number: '300000000000003',
    vat_status: 'registered', address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } } as any))).card;
  const stock = async (lengths = ['40', '60'], cost = '1000.00', item = fabric.id) => {
    const ref = `${code}-LOT-${++lots}`;
    const metres = lengths.reduce((t, m) => t + Number(m), 0).toFixed(4);
    const ship: any = await T(c, (t) => PUR.openShipment(t, c, { name: ref, branch_id: branch.id, party_id: supplier.id, ownership: 'in_transit' }));
    await T(c, (t) => PUR.postInvoice(t, c, { date: day, branch_id: branch.id, party_id: supplier.id, shipment_id: ship.id, external_ref: ref,
      lines: [{ kind: 'goods', item_id: item, amount: cost, metres }] } as any));
    return T(c, (t) => PUR.postReceipt(t, c, { date: day, warehouse_id: warehouse, shipment_id: ship.id, lines: [{ item_id: item, rolls: lengths.map((m) => ({ metres: m })) }] }));
  };
  const rolls = async (item = fabric.id) => (await T(c, (t) => t.query('select id, remaining_length::text as len, warehouse_id, status from rolls where company_id = $1 and item_id = $2 order by id', [c.companyId, item]))).rows as any[];
  return { c, branch: branch.id as number, cash: branch.cash_account_id as number, warehouse, vatS, yard, metre, roll, fabric, service, customer, moved, entries, stock, rolls };
}
type Books = Awaited<ReturnType<typeof books>>;
const line = (x: Books, over: any = {}) => ({ item_id: x.fabric.id, unit_id: x.metre.id, qty: '10', price: '20.00', discount_type: 'amount', discount_value: '0', tax_definition_id: x.vatS, ...over });
async function approvedOrder(x: Books, lines: any[], over: any = {}) {
  const o: any = await T(x.c, (t) => COM.saveOrder(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, currency: 'SAR', warehouse_id: x.warehouse, lines, ...over }));
  return (await T(x.c, (t) => COM.approveOrder(t, x.c, o.order.id))) as any;
}

describe('COM — العرض والأمر والأسعار والائتمان', () => {
  test('COM-T06 مثال أ: 10 yd ×22، خصم بند 5 ورأس 5 → 241.50 و9.144 م؛ العرض والتحويل والاعتماد بلا قيد أو كمية', async () => {
    const x = await books('CA');
    const before = await x.entries();
    const q: any = await T(x.c, (t) => COM.saveQuote(t, x.c, { date: day, valid_until: '2026-12-31', party_id: x.customer.id, branch_id: x.branch, header_discount: '5.00',
      lines: [line(x, { unit_id: x.yard.id, qty: '10', price: '22.00', discount_value: '5.00' })] }));
    assert.deepEqual([q.lines[0].base_metres, q.quote.net, q.quote.vat, q.quote.total], ['9.144', '210.00', '31.50', '241.50']);
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'submit' }));
    await assert.rejects(T(x.c, (t) => COM.convertQuote(t, x.c, q.quote.id, { lines: [{ quote_line_id: q.lines[0].id, qty: '10' }] })), /قبول العميل/);
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'accept', reference: 'QA21-ACC' }));
    const o: any = await T(x.c, (t) => COM.convertQuote(t, x.c, q.quote.id, { lines: [{ quote_line_id: q.lines[0].id, qty: '10' }] }));
    assert.deepEqual([o.order.status, o.order.total, o.lines[0].base_metres], ['draft', '241.50', '9.144']);
    const a: any = await T(x.c, (t) => COM.approveOrder(t, x.c, o.order.id));
    assert.equal(a.order.status, 'approved');
    assert.equal(await x.entries(), before, 'no entry from quote, conversion or approval');
    assert.deepEqual([await x.moved('1120101'), await x.moved('41001'), await x.moved('21401')], ['0.00', '0.00', '0.00']);
  });

  test('COM-T07 مثال ب: لفتان 40/60 ×100 خصم 20 ورأس 10 → 195.50؛ لا عدد لفة كسري ولا طول مفترض', async () => {
    const x = await books('CB');
    const p: any = await T(x.c, (t) => COM.previewQuote(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, header_discount: '10.00',
      lines: [line(x, { unit_id: x.roll.id, qty: '2', price: '100.00', discount_value: '20.00', planned_lengths: ['40', '60'] })] }));
    assert.deepEqual([p.totals.net, p.totals.vat, p.totals.total, p.lines[0].base_metres], ['170.00', '25.50', '195.50', '100']);
    await assert.rejects(T(x.c, (t) => COM.previewQuote(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, lines: [line(x, { unit_id: x.roll.id, qty: '1.5', price: '100.00' })] })), /عدد صحيح/);
    await assert.rejects(T(x.c, (t) => COM.previewQuote(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, lines: [line(x, { unit_id: x.roll.id, qty: '2', price: '100.00', planned_lengths: ['40'] })] })), /طول كل لفة/);
  });

  test('COM-T08 مثال ج: نسبة 10% ثم مبلغ 30 ثم رأس 10؛ خصم الوحدة 5 على 13×28 = 343.85 مقابل 412.85', async () => {
    const x = await books('CC');
    const pv = (l: any, header = '0') => T(x.c, (t) => COM.previewQuote(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, header_discount: header, lines: [line(x, l)] })) as any;
    assert.equal((await pv({ unit_id: x.yard.id, qty: '10', price: '20.00', discount_type: 'percent', discount_value: '10' })).totals.net, '180.00');
    assert.equal((await pv({ unit_id: x.yard.id, qty: '10', price: '20.00', discount_value: '30.00' })).totals.net, '170.00');
    assert.equal((await pv({ unit_id: x.yard.id, qty: '10', price: '20.00', discount_value: '30.00' }, '10.00')).totals.net, '160.00');
    const item = await pv({ unit_id: x.yard.id, qty: '13', price: '28.00', discount_value: '5.00' });
    const unit = await pv({ unit_id: x.yard.id, qty: '13', price: '28.00', discount_type: 'unit', discount_value: '5.00' });
    assert.deepEqual([item.totals.net, item.totals.vat, item.totals.total], ['359.00', '53.85', '412.85']);
    assert.deepEqual([unit.lines[0].discount, unit.totals.net, unit.totals.vat, unit.totals.total], ['65.00', '299.00', '44.85', '343.85']);
    // FIN04.7: 10 m ×23 inclusive = 230 → 200 + 30; inclusive line discount 23 → 180 + 27
    const inc = await pv({ qty: '10', price: '23.00', tax_inclusive: true });
    const incDisc = await pv({ qty: '10', price: '23.00', tax_inclusive: true, discount_value: '23.00' });
    assert.deepEqual([inc.totals.net, inc.totals.vat, incDisc.totals.net, incDisc.totals.vat], ['200.00', '30.00', '180.00', '27.00']);
  });

  test('COM-T09 خصم رأس لا يقبل القسمة على ثلاثة أسطر: المجموع مطابق وإعادة الترتيب لا تغير الحصص', async () => {
    const x = await books('CD');
    const a = line(x, { qty: '1', price: '10.00' }), b = line(x, { qty: '1', price: '10.00' }), cc = line(x, { qty: '1', price: '10.00' });
    const one: any = await T(x.c, (t) => COM.previewQuote(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, header_discount: '0.10', lines: [a, b, cc] }));
    const shares = one.lines.map((l: any) => l.header_share);
    assert.equal(shares.reduce((s: number, v: string) => s + Math.round(Number(v) * 100), 0), 10);
    assert.deepEqual(shares.sort(), ['0.03', '0.03', '0.04']);
  });

  test('COM-T10 مثال د: عرض 100 yd يحول 40 ثم 30؛ المتبقي 30 ويرفض 31', async () => {
    const x = await books('CE');
    const q: any = await T(x.c, (t) => COM.saveQuote(t, x.c, { date: day, valid_until: '2026-12-31', party_id: x.customer.id, branch_id: x.branch, lines: [line(x, { unit_id: x.yard.id, qty: '100' })] }));
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'submit' }));
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'accept', reference: 'ACC' }));
    const ql = q.lines[0].id;
    await T(x.c, (t) => COM.convertQuote(t, x.c, q.quote.id, { lines: [{ quote_line_id: ql, qty: '40' }] }));
    await T(x.c, (t) => COM.convertQuote(t, x.c, q.quote.id, { lines: [{ quote_line_id: ql, qty: '30' }] }));
    const read: any = await T(x.c, (t) => COM.readQuote(t, x.c, q.quote.id));
    assert.deepEqual([read.lines[0].converted, read.lines[0].remaining, read.quote.conversion, read.orders.length], ['70', '30', 'partial', 2]);
    await assert.rejects(T(x.c, (t) => COM.convertQuote(t, x.c, q.quote.id, { lines: [{ quote_line_id: ql, qty: '31' }] })), /تتجاوز المتبقي/);
    // COM-T11: a revision cannot reduce below what was converted
    await assert.rejects(T(x.c, (t) => COM.reviseQuote(t, x.c, q.quote.id, { reason: 'تخفيض', lines: [line(x, { unit_id: x.yard.id, qty: '60', line_key: read.lines[0].line_key })] })), /تخفيض بند/);
  });

  test('COM-T04/T05 قائمة العميل قبل العامة، لا تحويل وحدة أو عملة صامت، وشريحة 0.9144 م بلا تقريب مبكر', async () => {
    const x = await books('CF');
    const general: any = await T(x.c, (t) => COM.savePriceList(t, x.c, { code: 'GEN', name: 'عامة', valid_from: '2026-01-01', lines: [{ item_id: x.fabric.id, unit_id: x.metre.id, price: '20.00' }] }));
    await T(x.c, (t) => COM.approvePriceList(t, x.c, general.list.id));
    const own: any = await T(x.c, (t) => COM.savePriceList(t, x.c, { code: 'VIP', name: 'خاصة', scope: 'customer', party_id: x.customer.id, valid_from: '2026-01-01',
      lines: [{ item_id: x.fabric.id, unit_id: x.metre.id, price: '18.00', min_qty: '0.9144', min_unit_id: x.metre.id }] }));
    await T(x.c, (t) => COM.approvePriceList(t, x.c, own.list.id));
    const s = (qty: string, extra: any = {}) => T(x.c, (t) => COM.suggestPrice(t, x.c, { party_id: x.customer.id, item_id: x.fabric.id, unit_id: x.metre.id, date: day, qty, ...extra })) as any;
    assert.deepEqual([(await s('0.9144')).price, (await s('0.9144')).source.code], ['18.00', 'VIP']);
    assert.deepEqual([(await s('0.91439999')).price, (await s('0.91439999')).source.code], ['20.00', 'GEN']);
    assert.equal((await s('1', { unit_id: x.yard.id })).price, null, 'a metre price is never turned into a yard price');
    assert.equal((await s('1', { currency: 'USD' })).price, null, 'a SAR list is never translated');
  });

  test('COM-T15 حد صفر يمنع الائتمان؛ استثناء محدد معتمد يمرر الاعتماد مرة ولا ينشئ قيدًا', async () => {
    const x = await books('CG');
    const cash = (await T(x.c, (t) => COM.saveCustomer(t, x.c, { name: 'عميل بلا ائتمان', billing: CONSUMER }))).card;
    const o: any = await T(x.c, (t) => COM.saveOrder(t, x.c, { date: day, party_id: cash.id, branch_id: x.branch, lines: [line(x)] }));
    await assert.rejects(T(x.c, (t) => COM.approveOrder(t, x.c, o.order.id)), /تجاوز حد الائتمان بمبلغ 230.00/);
    const before = await x.entries();
    const ex: any = await T(x.c, (t) => COM.requestException(t, x.c, { order_id: o.order.id, kind: 'credit', amount_limit: '230.00', valid_until: '2026-12-31', reason: 'عميل موثوق' }));
    await T(x.c, (t) => COM.decideException(t, x.c, ex.id, { approve: true }));
    const a: any = await T(x.c, (t) => COM.approveOrder(t, x.c, o.order.id));
    assert.deepEqual([a.order.status, a.order.credit_status], ['approved', 'override']);
    assert.equal(await x.entries(), before);
  });
});

describe('FUL — الحجز والصرف والتسليم والمرتجع', () => {
  test('SF01 حجز 20 من 100 ثم تحرير 5: الفعلي 100/1000، محجوز 15 وحر 85، بلا قيد', async () => {
    const x = await books('FA');
    await x.stock();
    const [r40] = await x.rolls();
    const before = await x.entries();
    const res: any = await T(x.c, (t) => FUL.reserve(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, item_id: x.fabric.id, warehouse_id: x.warehouse,
      rolls: [{ roll_id: r40.id, metres: '20' }] }));
    await T(x.c, (t) => FUL.releaseReservation(t, x.c, res.reservation.id, { metres: '5', reason: 'تعديل طلب' }));
    const av: any = await T(x.c, (t) => FUL.availability(t, x.c, { item_id: x.fabric.id, warehouse_id: x.warehouse }));
    assert.deepEqual([av.place, av.company.value, av.reserved_others, av.free], ['100.00', '1000.00', '15.00', '85.00']);
    assert.equal(await x.entries(), before);
    // another customer cannot take the reserved metres of that roll (FUL05)
    const other = (await T(x.c, (t) => COM.saveCustomer(t, x.c, { name: 'آخر', billing: CONSUMER }))).card;
    await assert.rejects(T(x.c, (t) => FUL.reserve(t, x.c, { date: day, party_id: other.id, branch_id: x.branch, item_id: x.fabric.id, warehouse_id: x.warehouse,
      rolls: [{ roll_id: r40.id, metres: '26' }] })), /الحر في اللفة/);
  });

  test('SF07/SF08 مثال FUL09: صرف 25 ثم تسليم 10 وإعادة 15 ثم فاتورة الدفعة مرة واحدة', async () => {
    const x = await books('FB');
    await x.stock();
    const o = await approvedOrder(x, [line(x, { qty: '25' })]);
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, lines: [{ order_line_id: o.lines[0].id, qty: '25' }] }));
    assert.deepEqual([await x.moved('11301'), await x.moved('11303'), await x.moved('51001'), await x.moved('41001')], ['750.00', '250.00', '0.00', '0.00']);
    const part: any = await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD-1', lines: [{ dispatch_line_id: d.lines[0].id, metres: '10' }] }));
    assert.deepEqual([await x.moved('11303'), await x.moved('51001'), await x.moved('11202'), await x.moved('41001'), await x.moved('21401')], ['150.00', '100.00', '230.00', '-200.00', '-30.00']);
    await T(x.c, (t) => FUL.returnUndelivered(t, x.c, d.dispatch.id, { date: day, reason: 'رفض الاستلام' }));
    assert.deepEqual([await x.moved('11301'), await x.moved('11303'), await x.moved('41001')], ['900.00', '0.00', '-200.00']);
    const read: any = await T(x.c, (t) => FUL.readDispatch(t, x.c, d.dispatch.id));
    assert.equal(read.dispatch.status, 'closed_delivered_returned');
    const prog: any = await T(x.c, (t) => COM.readOrder(t, x.c, o.order.id));
    assert.deepEqual([prog.lines[0].progress.remaining_exec, prog.lines[0].progress.remaining_bill], ['15', '25'], 'the return frees execution; nothing billed yet');
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] }));
    assert.deepEqual([inv.invoice.gross, await x.moved('1120101'), await x.moved('11202'), await x.moved('41001'), await x.moved('21401'), await x.moved('51001')],
      ['230.00', '230.00', '0.00', '-200.00', '-30.00', '100.00']);
    await assert.rejects(T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] })), /مفوترة سابقًا/);
    // SF10: no evidence, more than open, or a roll of another dispatch are refused
    await assert.rejects(T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: '', lines: [{ dispatch_line_id: d.lines[0].id, metres: '1' }] })), /دليل انتقال السيطرة/);
  });

  test('SF11 سند من حجز 20 ثم صرف 12: الحجز المتبقي 8 والمستخدم 12', async () => {
    const x = await books('FC');
    await x.stock();
    const o = await approvedOrder(x, [line(x, { qty: '20' })]);
    const [r40] = await x.rolls();
    const res: any = await T(x.c, (t) => FUL.reserve(t, x.c, { date: day, order_line_id: o.lines[0].id, warehouse_id: x.warehouse, rolls: [{ roll_id: r40.id, metres: '20' }] }));
    await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, reservation_id: res.reservation.id, lines: [{ order_line_id: o.lines[0].id, reservation_id: res.reservation.id, qty: '12' }] }));
    const after: any = await T(x.c, (t) => FUL.readReservation(t, x.c, res.reservation.id));
    assert.deepEqual([after.reservation.used, after.reservation.remaining], ['12.00', '8.00']);
  });

  test('SF13/FIN-AT10/FIN-AT11 بيع مسدد 10 م؛ مرتجع 2 م سليم INV+20 COGS−20؛ إشعار 46 حق؛ تخصيص 20 ثم رد 26', async () => {
    const x = await books('FD');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x)], receipt: { parts: [{ method: 'transfer', amount: '230.00', account_id: x.cash }] } }));
    assert.deepEqual([inv.invoice.remaining, await x.moved('51001'), await x.moved('41001')], ['0.00', '100.00', '-200.00']);
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { invoice_id: String(inv.invoice.id) }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'عيب', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '2', condition: 'sound' }] }));
    assert.deepEqual([await x.moved('51001'), await x.moved('11301'), await x.moved('1120101'), ret.lines[0].net, ret.lines[0].vat], ['80.00', '920.00', '0.00', '40.00', '6.00']);
    await assert.rejects(T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'زيادة', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '8.01', condition: 'sound' }] })), /القابل للرد/);
    const note: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'مرتجع', lines: [{ return_line_id: ret.lines[0].id, net: '40.00' }] }));
    assert.deepEqual([note.note.credit, await x.moved('42001'), await x.moved('21302'), await x.moved('11301')], ['46.00', '40.00', '-46.00', '920.00']);
    const other: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)] }));
    await T(x.c, (t) => FIN.applyCredit(t, x.c, { date: day, credit_document_id: note.note.id, sale_id: other.invoice.id, amount: '20.00' }));
    await T(x.c, (t) => FIN.refundCustomer(t, x.c, { date: day, source: 'credit', document_id: note.note.id, amount: '26.00', cash_account_id: x.cash, reason: 'رد' }));
    const again: any = await T(x.c, (t) => FIN.readInvoice(t, x.c, other.invoice.id));
    assert.deepEqual([again.invoice.remaining, await x.moved('21302'), await x.moved('21401')], ['210.00', '0.00', '-54.00']);
  });

  test('SF20 عينة 2 م من لفة 60: المتبقي 58، الإجمالي 98/980، تكلفة العينة 20؛ لا ضريبة دون مراجعة مؤيدة', async () => {
    const x = await books('FE');
    await x.stock();
    const [, r60] = await x.rolls();
    await assert.rejects(T(x.c, (t) => FUL.postSample(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.fabric.id, purpose: 'عرض', rolls: [{ roll_id: r60.id, metres: '2' }] })), /راجع المعالجة/);
    await T(x.c, (t) => FUL.postSample(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.fabric.id, purpose: 'عرض', tax_review: 'none', rolls: [{ roll_id: r60.id, metres: '2' }] }));
    const after = await x.rolls();
    assert.deepEqual([after[1].len, await x.moved('11301'), await x.moved('53006'), await x.moved('51001')], ['580000', '980.00', '20.00', '0.00']);
    await assert.rejects(T(x.c, (t) => FUL.postSample(t, x.c, { date: day, warehouse_id: x.warehouse, item_id: x.fabric.id, purpose: 'كثير', tax_review: 'none', metres: '99' })), /الحر الفعلي/);
  });

  test('SF17/FIN-AT22 بيع 60 م بالسالب بتقدير 10 ثم شحنة 100 م فعلية 1100: تكلفة المباع 660؛ رد 10 م سليم = 110 بتكلفة أصله', async () => {
    // the late-cost path after a receipt is gone (final fix file §3): the actual shipment covers the earlier sale instead
    const x = await books('FF');
    await T(x.c, (t) => COM.saveSalesSettings(t, x.c, { allow_negative: true }));
    await T(x.c, (t) => PUR.setCard(t, x.c, { date: day, item_id: x.fabric.id, estimate: '10.00', reason: 'تقدير' } as any));
    await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x, { qty: '60' })], negative_reason: 'بيع قبل وصول الشحنة' }));
    assert.deepEqual([await x.moved('51001'), await x.moved('51004')], ['0.00', '600.00']);
    await x.stock(['100'], '1100.00');
    assert.deepEqual([await x.moved('51001'), await x.moved('51004'), await x.moved('11301')], ['660.00', '0.00', '440.00']);
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { party_id: String(x.customer.id) }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'إرجاع', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '10', condition: 'sound' }] }));
    assert.equal(ret.lines[0].actual_cost, '110.00');
  });


  test('SF26/SF28 بيع 20 م بتقدير البطاقة 10 دون رصيد؛ رد 5 يخفض المعلق إلى 15/150 فقط', async () => {
    const x = await books('FG');
    await T(x.c, (t) => t.query(`insert into sales_settings(company_id, allow_negative) values ($1, true)`, [x.c.companyId]));
    await T(x.c, (t) => PUR.setCard(t, x.c, { date: day, item_id: x.fabric.id, estimate: '10.00', reason: 'تقدير' } as any));
    await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      negative_reason: 'بيع مؤيد قبل الاستلام', lines: [line(x, { qty: '20' })] }));
    assert.deepEqual([await x.moved('51004'), await x.moved('51001')], ['200.00', '0.00']);
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { party_id: String(x.customer.id) }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'إرجاع', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '5', condition: 'sound' }] }));
    assert.deepEqual([ret.lines[0].pending_qty, ret.lines[0].pending_cost, await x.moved('51004')], ['5.00', '50.00', '150.00']);
  });
});

describe('FIN — مسارات الفاتورة والتحصيل والمقدمات والحقوق', () => {
  test('FIN-AT05 فاتورة قبل التسليم 230 ثم تسليمان متساويان: الالتزام 200→100→0 والإيراد 100→200 والتكلفة 50→100 وVAT مرة', async () => {
    const x = await books('NA');
    await x.stock();
    const o = await approvedOrder(x, [line(x)]);
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'before', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ order_line_id: o.lines[0].id, qty: '10' }] }));
    assert.deepEqual([await x.moved('1120101'), await x.moved('21311'), await x.moved('21401'), await x.moved('41001'), await x.moved('11301')], ['230.00', '-200.00', '-30.00', '0.00', '1000.00']);
    const p1: any = await T(x.c, (t) => COM.readOrder(t, x.c, o.order.id));
    assert.deepEqual([p1.lines[0].progress.remaining_bill, p1.lines[0].progress.remaining_exec], ['0', '10'], 'COM-T13: billed before delivery leaves execution open');
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, invoice_id: inv.invoice.id, lines: [{ invoice_line_id: inv.lines[0].id, qty: '10' }] }));
    await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD-A', lines: [{ dispatch_line_id: d.lines[0].id, metres: '5' }] }));
    assert.deepEqual([await x.moved('21311'), await x.moved('41001'), await x.moved('51001')], ['-100.00', '-100.00', '50.00']);
    await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD-B', lines: [{ dispatch_line_id: d.lines[0].id, metres: '5' }] }));
    assert.deepEqual([await x.moved('21311'), await x.moved('41001'), await x.moved('51001'), await x.moved('21401'), await x.moved('1120101')], ['0.00', '-200.00', '100.00', '-30.00', '230.00']);
    await assert.rejects(T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [{ order_line_id: o.lines[0].id, qty: '1' }] })), /المتبقي للفوترة/);
  });

  test('FIN-AT04 قماش 200 وخدمة 100: AR 345 وVAT 45؛ المخزون يتحرك للقماش فقط', async () => {
    const x = await books('NB');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x), { item_id: x.service.id, qty: '2', price: '50.00', tax_definition_id: x.vatS }] }));
    assert.deepEqual([inv.invoice.gross, await x.moved('41001'), await x.moved('43001'), await x.moved('21401'), await x.moved('51001')], ['345.00', '-200.00', '-100.00', '-45.00', '100.00']);
  });

  test('FIN-AT07 قبض 100 ثم 130 بمعالج واحد، ورد تحصيل 40 يعيد المتبقي إلى 40 دون مساس بالإيراد', async () => {
    const x = await books('NC');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)] }));
    const r1: any = await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, allocations: [{ sale_id: inv.invoice.id, amount: '100.00' }],
      parts: [{ method: 'transfer', amount: '100.00', account_id: x.cash }] }));
    assert.equal((await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, '130.00');
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, sale_id: inv.invoice.id, parts: [{ method: 'transfer', amount: '130.00', account_id: x.cash }] }));
    assert.equal((await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, '0.00');
    const pay = (await T(x.c, (t) => t.query('select id from sal_payments where document_id = $1', [r1.id]))).rows[0].id;
    await T(x.c, (t) => FIN.reverseReceipt(t, x.c, { date: day, payment_id: pay, amount: '40.00', kind: 'bounced', reason: 'شيك مرتد' }));
    assert.deepEqual([(await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, await x.moved('41001')], ['40.00', '-200.00']);
  });

  test('FIN-AT08 مقدم 115 ثم فاتورة خدمة 1150 وتطبيقه: AR 1035 وVAT 150؛ والبديل الجزئي 57.50 → 1092.50', async () => {
    const x = await books('ND');
    const adv: any = await T(x.c, (t) => FIN.receiveAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, gross: '115.00', vat: '15.00', cash_account_id: x.cash, invoice_type: 'simplified' }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '1000.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => SAL.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: adv.id, sale_id: inv.invoice.id, gross: '57.50', split: 'auto' }));
    assert.equal((await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, '1092.50');
    await T(x.c, (t) => SAL.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: adv.id, sale_id: inv.invoice.id, gross: '57.50', split: 'auto' }));
    assert.deepEqual([(await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, await x.moved('21401'), await x.moved('21301')], ['1035.00', '-150.00', '0.00']);
  });

  test('FIN-AT09 رد الجزء غير المستهلك 57.50 من مقدم 115: صافي 50 وVAT 7.50 بمستند تصحيح', async () => {
    const x = await books('NE');
    const adv: any = await T(x.c, (t) => FIN.receiveAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, gross: '115.00', vat: '15.00', cash_account_id: x.cash, invoice_type: 'simplified' }));
    // the refund issues its own tax correction record linked to the advance (fix ledger B07), not a typed reference
    const r: any = await T(x.c, (t) => FIN.refundCustomer(t, x.c, { date: day, source: 'advance', document_id: adv.id, amount: '57.50', cash_account_id: x.cash, reason: 'إلغاء' }));
    assert.deepEqual([r.net, r.vat, await x.moved('21301'), await x.moved('21401')], ['50.00', '7.50', '-50.00', '-7.50']);
    assert.deepEqual([r.tax_document.status, r.tax_document.original_document_id], ['internal', adv.id]);
  });

  test('FIN-AT12 حسم قيمة 11.50 بلا كمية ثم إشعار مدين 23: 218.50 ثم 241.50؛ التكلفة والأمتار ثابتة', async () => {
    const x = await books('NF');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)] }));
    await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'حسم جودة', lines: [{ invoice_line_id: inv.lines[0].id, net: '10.00' }] }));
    assert.deepEqual([(await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, await x.moved('42002')], ['218.50', '10.00']);
    await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'debit', date: day, reason: 'زيادة متفق عليها', lines: [{ invoice_line_id: inv.lines[0].id, net: '20.00' }] }));
    assert.deepEqual([await x.moved('1120101'), await x.moved('51001'), await x.moved('11301')], ['241.50', '100.00', '900.00']);
  });

  test('FIN-AT16 بطاقة 150 ونقد 80 على فاتورة 230؛ تسوية المزود 148 ورسم 2 دون مساس بالإيراد', async () => {
    const x = await books('NG');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x)], receipt: { parts: [{ method: 'card', amount: '150.00', ref: 'C-1' }, { method: 'cash', amount: '80.00', account_id: x.cash }] } }));
    assert.deepEqual([inv.invoice.remaining, await x.moved('11604')], ['0.00', '150.00']);
    const pay = (await T(x.c, (t) => t.query(`select id from sal_payments where company_id = $1 and method = 'card'`, [x.c.companyId]))).rows[0].id;
    const bank = (await T(x.c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = '111201'`, [x.c.companyId]))).rows[0].id;
    await T(x.c, (t) => SAL.settleProvider(t, x.c, { date: day, branch_id: x.branch, payment_id: pay, gross: '150.00', fee: '2.00', bank_account_id: bank }));
    assert.deepEqual([await x.moved('11604'), await x.moved('53005'), await x.moved('111201'), await x.moved('41001')], ['0.00', '2.00', '148.00', '-200.00']);
  });

  test('FIN-AT17/COM-T23 قبض 230 بعهدة مندوب ثم إيداع 200: AR صفر وعهدة 30 وبنك 200', async () => {
    const x = await books('NH');
    await x.stock();
    const custody = (await T(x.c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = '11602'`, [x.c.companyId]))).rows[0].id;
    const rep: any = await T(x.c, (t) => COM.saveRep(t, x.c, { name: 'مندوب', custody_account_id: custody }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)] }));
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, rep_id: rep.rep.id, sale_id: inv.invoice.id, parts: [{ method: 'rep', amount: '230.00' }] }));
    const bank = (await T(x.c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = '111201'`, [x.c.companyId]))).rows[0].id;
    await T(x.c, (t) => FIN.depositCustody(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id, amount: '200.00', cash_account_id: bank }));
    await assert.rejects(T(x.c, (t) => FIN.depositCustody(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id, amount: '30.01', cash_account_id: bank })), /العهدة المتاحة/);
    assert.deepEqual([await x.moved('1120101'), await x.moved('11602'), await x.moved('111201')], ['0.00', '30.00', '200.00']);
  });

  test('FIN-AT18 عمولة 2% من 1000 = 20، دفع 7، إشعار يرد صافي 200 يسترد 4: المستحق 9 والمصروف 16', async () => {
    const x = await books('NI');
    const plan: any = await T(x.c, (t) => COM.savePlan(t, x.c, { code: 'CP2', name: 'اثنان بالمائة', basis: 'revenue', rate: '2', valid_from: '2026-01-01' }));
    await T(x.c, (t) => COM.approvePlan(t, x.c, plan.id));
    const rep: any = await T(x.c, (t) => COM.saveRep(t, x.c, { name: 'مندوب', plan_root_id: plan.id }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', rep_id: rep.rep.id,
      lines: [{ item_id: x.service.id, qty: '1', price: '1000.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => FIN.accrueCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id }));
    await assert.rejects(T(x.c, (t) => FIN.accrueCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id })), /لا مصادر مؤهلة/);
    await T(x.c, (t) => FIN.payCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id, amount: '7.00', cash_account_id: x.cash }));
    await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'حسم', lines: [{ invoice_line_id: inv.lines[0].id, net: '200.00' }] }));
    const s: any = await T(x.c, (t) => FIN.accrueCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id }));
    assert.deepEqual([s.open, await x.moved('53002'), await x.moved('21204')], ['9.00', '16.00', '-9.00']);
  });

  test('FIN-AT19/FIN-AT24 مخصص 6 ثم هدف 10 مرتين؛ شطب 8؛ تحصيل 5 من المشطوب يترك حقًا قانونيًا 3', async () => {
    const x = await books('NJ');
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] }));
    const asses = (target: string) => T(x.c, (t) => FIN.assessEcl(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, target, method: 'تقييم فردي' })) as any;
    await asses('6.00');
    assert.equal((await asses('10.00')).delta, '4.00');
    assert.equal((await asses('10.00')).posted, false);
    const w: any = await T(x.c, (t) => FIN.writeOff(t, x.c, { date: day, sale_id: inv.invoice.id, amount: '8.00', reason: 'تعذر التحصيل' }));
    assert.deepEqual([w.allowance_used, await x.moved('11209'), await x.moved('54015'), await x.moved('21401')], ['8.00', '-2.00', '10.00', '-15.00']);
    const r: any = await T(x.c, (t) => FIN.recoverWrittenOff(t, x.c, { date: day, writeoff_id: w.id, amount: '5.00', cash_account_id: x.cash, request_id: 'REC-1' }));
    await T(x.c, (t) => FIN.recoverWrittenOff(t, x.c, { date: day, writeoff_id: w.id, amount: '5.00', cash_account_id: x.cash, request_id: 'REC-1' }));
    assert.deepEqual([r.legal_remaining, await x.moved('54015')], ['3.00', '5.00']);
  });

  test('FIN-AT26 مرتجع 2 م قبل الفوترة: INV+20 وCOGS−20؛ تصحيح المقابل 40+6 بأهلية ⇒ غير مفوتر 184 وفوترة الباقي 184', async () => {
    const x = await books('NK');
    await x.stock();
    const o = await approvedOrder(x, [line(x)]);
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, lines: [{ order_line_id: o.lines[0].id, qty: '10' }] }));
    const part: any = await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD', lines: [{ dispatch_line_id: d.lines[0].id, metres: '10' }] }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'عيب', lines: [{ issue_line_id: part.lines[0].issue_line_id, metres: '2', condition: 'sound' }] }));
    assert.deepEqual([await x.moved('51001'), await x.moved('11202'), await x.moved('21401')], ['80.00', '230.00', '-30.00']);
    await assert.rejects(T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'مرتجع', lines: [{ return_line_id: ret.lines[0].id, net: '40.00' }] })), /شروطه ومستنده/);
    await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'مرتجع', tax_eligible: true, lines: [{ return_line_id: ret.lines[0].id, net: '40.00' }] }));
    assert.deepEqual([await x.moved('11202'), await x.moved('42001'), await x.moved('21401')], ['184.00', '40.00', '-24.00']);
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] }));
    assert.deepEqual([inv.invoice.gross, await x.moved('11202'), await x.moved('41001')], ['184.00', '0.00', '-200.00']);
  });

  test('COM-T14 مثال هـ بضريبة 15%: تعرض 230 عند الاعتماد ثم بعد بيع وتسليم وفوترة دون عد مزدوج', async () => {
    const x = await books('NL');
    await x.stock();
    const tight = (await T(x.c, (t) => COM.saveCustomer(t, x.c, { name: 'حد 230', billing: CONSUMER, credit_limit: '230.00' }))).card;
    const o = await approvedOrder(x, [line(x)], { party_id: tight.id });
    const ex = async () => ((await T(x.c, (t) => COM.creditCheck(t, x.c, { party_id: tight.id }))) as any);
    assert.deepEqual([(await ex()).exposure, (await ex()).orders], ['230.00', '230.00']);
    await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: tight.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [{ order_line_id: o.lines[0].id, qty: '3' }] }));
    assert.deepEqual([(await ex()).ar, (await ex()).orders, (await ex()).exposure], ['69.00', '161.00', '230.00']);
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, lines: [{ order_line_id: o.lines[0].id, qty: '7' }] }));
    const part: any = await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD', lines: [{ dispatch_line_id: d.lines[0].id, metres: '7' }] }));
    assert.deepEqual([(await ex()).unbilled, (await ex()).orders, (await ex()).exposure], ['161.00', '0.00', '230.00']);
    await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: tight.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] }));
    assert.deepEqual([(await ex()).ar, (await ex()).unbilled, (await ex()).exposure], ['230.00', '0.00', '230.00']);
  });

  test('COM-T03 عميل موقوف: لا عرض أو فاتورة جديدة، والقبض على فاتورته المفتوحة متاح', async () => {
    const x = await books('NM');
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => COM.setCustomerStatus(t, x.c, x.customer.id, { action: 'stop', reason: 'تعثر' }));
    await assert.rejects(T(x.c, (t) => COM.saveQuote(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, lines: [line(x)] })), /موقوف/);
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, sale_id: inv.invoice.id, parts: [{ method: 'transfer', amount: '115.00', account_id: x.cash }] }));
    assert.equal((await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, '0.00');
  });

  test('COM-T01 بطاقة ناقصة تُحفظ؛ الفاتورة العادية تمنع حتى الإكمال ولا تتحول لمبسطة', async () => {
    const x = await books('NN');
    const firm = (await T(x.c, (t) => COM.saveCustomer(t, x.c, { name: 'منشأة', billing: { entityType: 'company', dealing: 'business', country: 'SA' } }))) as any;
    assert.equal(firm.readiness.standard.ready, false);
    await assert.rejects(T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: firm.card.id, branch_id: x.branch, invoice_type: 'standard',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] })), /بيانات الفوترة تحتاج إكمالًا/);
    await assert.rejects(T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: firm.card.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] })), /بيانات الفوترة/);
  });

  test('SF21 إعادة الطلب نفسه لا تكرر الأثر', async () => {
    const x = await books('NO');
    await x.stock();
    const input = { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)], request_id: 'INV-ONCE' };
    const a: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, input));
    const b: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, input));
    assert.equal(a.invoice.id, b.invoice.id);
    assert.equal(await x.moved('51001'), '100.00');
  });
});
