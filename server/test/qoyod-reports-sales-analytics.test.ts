// Qoyod parity for the sales and product analytics (2026-11-22; docs/workflows/qoyod-reports-parity-sales-analytics.md):
// invoice lines with revenue before VAT, COGS and margin (after notes and returns), product sales and purchases per
// period, new customers and invoices per period, product sales shares, and product cost and margins against the average.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_qsan_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-qsan-${randomBytes(3).toString('hex')}`;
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
const COM = await import('../src/trader/sales-commercial.ts');
const FIN = await import('../src/trader/sales-finance.ts');
const FUL = await import('../src/trader/sales-fulfil.ts');
const SAN = await import('../src/trader/reports-sales-analytics.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = '2026-10-21';
const later = '2026-11-10';
const CONSUMER = { entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });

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
  const warehouse = (await T(c, (t) => t.query('select id, name from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branch.id]))).rows[0];
  const vatS = (await T(c, (t) => t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]))).rows[0].id as number;
  const units = ((await T(c, (t) => U.listUnits(t, c))) as any).rows as any[];
  const metre = units.find((u) => u.key === 'metre');
  const fabric = ((await T(c, (t) => P.saveProduct(t, c, { sku: `${code}-F1`, name_ar: 'قماش اختبار', purchase_tax_id: vatS, sale_tax_id: vatS } as any))) as any).card;
  const service = ((await T(c, (t) => P.saveProduct(t, c, { kind: 'service', sku: `${code}-S1`, name_ar: 'قص وتجهيز', service_unit: 'خدمة', sale_tax_id: vatS } as any))) as any).card;
  const customer = (await T(c, (t) => COM.saveCustomer(t, c, { name: 'عميل الهامش', billing: CONSUMER, credit_limit: '100000.00' }))).card;
  const supplier = (await T(c, (t) => SUP.createSupplier(t, c, { reference: `${code}-SUP`, name: `مورد ${code}`, legal_name: `مورد ${code}`, tax_number: '300000000000003',
    vat_status: 'registered', address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } } as any))).card;
  // 100 m at 1000 (10 a metre) the way the shipment cycle brings it: a shipment billed at its cost, received in rolls 40 + 60
  const ship: any = await T(c, (t) => PUR.openShipment(t, c, { name: `${code}-LOT`, branch_id: branch.id, party_id: supplier.id, ownership: 'in_transit' }));
  await T(c, (t) => PUR.postInvoice(t, c, { date: day, branch_id: branch.id, party_id: supplier.id, shipment_id: ship.id, external_ref: `${code}-LOT`,
    lines: [{ kind: 'goods', item_id: fabric.id, amount: '1000.00', metres: '100.0000' }] } as any));
  await T(c, (t) => PUR.postReceipt(t, c, { date: day, warehouse_id: warehouse.id, shipment_id: ship.id, lines: [{ item_id: fabric.id, rolls: [{ metres: '40' }, { metres: '60' }] }] }));
  return { c, branch: branch.id as number, warehouse: warehouse.id as number, warehouseName: warehouse.name as string, vatS, metre, fabric, service, customer };
}
type Books = Awaited<ReturnType<typeof books>>;
const line = (x: Books, over: any = {}) => ({ item_id: x.fabric.id, unit_id: x.metre.id, qty: '10', price: '20.00', discount_type: 'amount', discount_value: '0', tax_definition_id: x.vatS, ...over });
const sell = (x: Books, lines: any[], date = day) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
  warehouse_id: x.warehouse, lines })) as Promise<any>;

// One company:
//   A (day):   10 m at 20 → net 200, cost 100; 2 m come back (cost 20) and a credit note of 40 is raised on the return
//   B (day):   10 m at 20 less 10% → net 180, cost 100; plus a service 2 × 50 → net 100, no cost
//   C (later): 5 m at 20 → net 100, cost 50
//   D (later): 1 m, deleted — out of every report
let scene: Promise<{ x: Books; a: any; b: any; cc: any }> | null = null;
const theScene = () => (scene ??= (async () => {
  const x = await books('QSA1');
  const a = await sell(x, [line(x)]);
  const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { invoice_id: String(a.invoice.id) }));
  const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'عيب', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '2', condition: 'sound' }] }));
  await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'مرتجع', lines: [{ return_line_id: ret.lines[0].id, net: '40.00' }] }));
  const b = await sell(x, [line(x, { discount_type: 'percent', discount_value: '10' }), { item_id: x.service.id, qty: '2', price: '50.00', tax_definition_id: x.vatS }]);
  const cc = await sell(x, [line(x, { qty: '5' })], later);
  const d = await sell(x, [line(x, { qty: '1' })], later);
  await T(x.c, (t) => FIN.cancelInvoice(t, x.c, d.invoice.id, { reason: 'خطأ إدخال' }));
  return { x, a, b, cc };
})());

describe('Qoyod parity: تفاصيل الفاتورة وتقرير هامش الربح', () => {
  test('one row per invoice line; revenue before VAT, COGS after returns, margin per line and per invoice', async () => {
    const { x, a, b, cc } = await theScene();
    const r: any = await T(x.c, (t) => SAN.invoiceMargin(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    assert.equal(r.company.name, 'شركة QSA1');
    assert.equal(r.rows.length, 4, 'A, B (two lines), C; the deleted invoice is out');
    const [ra, rb1, rb2, rc] = r.rows;
    assert.equal(ra.number, String(a.invoice.number));
    assert.equal(ra.customer, 'عميل الهامش');
    assert.equal(ra.date, day);
    // A: 10 × 20 = 200 before VAT; the return's credit note of 40 and returned cost of 20 come off
    assert.deepEqual([ra.qty, ra.unit_price, ra.discount, ra.discount_pct, ra.revenue], ['10', '20.00', '0.00', '0.00', '200.00']);
    assert.deepEqual([ra.adjustments, ra.net_revenue, ra.cogs, ra.margin, ra.margin_pct], ['40.00', '160.00', '80.00', '80.00', '50.00']);
    assert.equal(ra.invoice_margin, '80.00');
    // B: 10% off 200 → 180; cost 100; the service line has no cost; the invoice margin is shown once
    assert.deepEqual([rb1.number, rb1.line_no, rb1.discount, rb1.discount_pct, rb1.revenue, rb1.cogs, rb1.margin, rb1.margin_pct], [String(b.invoice.number), 1, '20.00', '10.00', '180.00', '100.00', '80.00', '44.44']);
    assert.deepEqual([rb2.kind, rb2.qty, rb2.unit_price, rb2.revenue, rb2.cogs, rb2.margin, rb2.margin_pct], ['service', '2', '50.00', '100.00', '0.00', '100.00', '100.00']);
    assert.equal(rb1.invoice_margin, '180.00');
    assert.equal(rb2.invoice_margin, null);
    // Qoyod's formula on a line with no notes: (revenue − COGS) ÷ revenue
    assert.equal(rc.revenue, '100.00'); assert.equal(rc.cogs, '50.00'); assert.equal(rc.margin_pct, '50.00'); assert.equal(rc.number, String(cc.invoice.number));
    assert.deepEqual(r.totals, { invoices: 3, lines: 4, revenue: '580.00', adjustments: '40.00', net_revenue: '540.00', cogs: '230.00', margin: '310.00', margin_pct: '57.41' });
  });

  test('filters: invoice number, customer name and the issue-date range', async () => {
    const { x, b } = await theScene();
    const byNo: any = await T(x.c, (t) => SAN.invoiceMargin(t, x.c, { number: `INV${b.invoice.number}` }));
    assert.deepEqual(byNo.rows.map((r: any) => r.line_no), [1, 2]);
    const none: any = await T(x.c, (t) => SAN.invoiceMargin(t, x.c, { customer: 'لا أحد' }));
    assert.equal(none.rows.length, 0);
    const some: any = await T(x.c, (t) => SAN.invoiceMargin(t, x.c, { customer: 'الهامش', from: later, to: later }));
    assert.equal(some.rows.length, 1);
    assert.equal(some.totals.margin, '50.00');
  });
});

describe('Qoyod parity: product sales / purchases trend lines', () => {
  test('without a comparison: one column, everything up to the date, fabric in metres', async () => {
    const { x } = await theScene();
    const r: any = await T(x.c, (t) => SAN.productTrend(t, x.c, 'sales', { date: '2026-11-21' }));
    assert.deepEqual(r.columns, ['2026-11-21']);
    const f = r.rows.find((z: any) => z.item_id === x.fabric.id), s = r.rows.find((z: any) => z.item_id === x.service.id);
    assert.deepEqual(f.values, ['25'], 'A 10 + B 10 + C 5; invoice quantities, the deleted one out');
    assert.equal(f.unit, 'متر');
    assert.deepEqual(s.values, ['2']);
    assert.equal(s.unit, 'خدمة');
    assert.equal(r.rows[0].item_id, x.fabric.id, 'largest first');
  });

  test('with a comparison: the date and N earlier dates, each column the unit ending on it', async () => {
    const { x } = await theScene();
    const r: any = await T(x.c, (t) => SAN.productTrend(t, x.c, 'sales', { date: '2026-11-21', compare: 'month', periods: 2 }));
    assert.deepEqual(r.columns, ['2026-09-21', '2026-10-21', '2026-11-21']);
    assert.deepEqual(r.rows.find((z: any) => z.item_id === x.fabric.id).values, ['0', '20', '5']);
    assert.equal(r.rows.find((z: any) => z.item_id === x.fabric.id).total, '25');
    const w: any = await T(x.c, (t) => SAN.productTrend(t, x.c, 'sales', { date: '2026-11-21', compare: 'week', periods: 1 }));
    assert.deepEqual(w.columns, ['2026-11-14', '2026-11-21']);
    assert.deepEqual(w.rows.find((z: any) => z.item_id === x.fabric.id).values, ['5', '0']);
  });

  test('category filter, and purchases by the invoice metres', async () => {
    const { x } = await theScene();
    const cat = (await T(x.c, (t) => t.query(`insert into item_categories(company_id, code, code_key, name, name_key) values ($1, 'QSA', 'qsa', 'أقمشة', 'أقمشة') returning id`, [x.c.companyId]))).rows[0].id;
    await T(x.c, (t) => t.query('update items set category_id = $2 where id = $1', [x.fabric.id, cat]));
    const r: any = await T(x.c, (t) => SAN.productTrend(t, x.c, 'sales', { date: '2026-11-21', category_id: cat }));
    assert.deepEqual(r.rows.map((z: any) => z.item_id), [x.fabric.id]);
    assert.equal(r.category, 'أقمشة');
    assert.ok(r.categories.some((k: any) => k.id === cat));
    const p: any = await T(x.c, (t) => SAN.productTrend(t, x.c, 'purchases', { date: '2026-11-21' }));
    assert.deepEqual(p.rows.map((z: any) => [z.item_id, z.values[0]]), [[x.fabric.id, '100']]);
    const before: any = await T(x.c, (t) => SAN.productTrend(t, x.c, 'purchases', { date: '2026-10-20' }));
    assert.equal(before.rows.length, 0);
    await T(x.c, (t) => t.query('update items set category_id = null where id = $1', [x.fabric.id]));
  });
});

describe('Qoyod parity: العملاء الجدد / الفواتير الجديدة', () => {
  test('a count per period: invoices by issue date (deleted out), customers by the day their card was created', async () => {
    const { x } = await theScene();
    const inv: any = await T(x.c, (t) => SAN.countTrend(t, x.c, 'invoices', { date: '2026-11-21' }));
    assert.deepEqual([inv.columns, inv.values, inv.series], [['2026-11-21'], [3], 'فواتير المبيعات']);
    const m: any = await T(x.c, (t) => SAN.countTrend(t, x.c, 'invoices', { date: '2026-11-21', compare: 'month', periods: 1 }));
    assert.deepEqual([m.columns, m.values], [['2026-10-21', '2026-11-21'], [2, 1]]);
    const cu: any = await T(x.c, (t) => SAN.countTrend(t, x.c, 'customers', { date: today() }));
    // «عميل عام» (made with the company) and «عميل الهامش»
    assert.deepEqual([cu.values, cu.series], [[2], 'إضافة عميل']);
    const old: any = await T(x.c, (t) => SAN.countTrend(t, x.c, 'customers', { date: '2026-01-01' }));
    assert.deepEqual(old.values, [0]);
  });
});

describe('Qoyod parity: حصص مبيعات المنتجات', () => {
  test('quantity per product between two dates, with its share', async () => {
    const { x } = await theScene();
    const r: any = await T(x.c, (t) => SAN.productSalesShare(t, x.c, { from: '2026-10-01', to: '2026-10-31' }));
    assert.deepEqual(r.rows.map((z: any) => [z.item_id, z.qty, z.share]), [[x.fabric.id, '20', '90.91'], [x.service.id, '2', '9.09']]);
    assert.equal(r.total, '22');
    const nov: any = await T(x.c, (t) => SAN.productSalesShare(t, x.c, { from: '2026-11-01', to: '2026-11-30' }));
    assert.deepEqual(nov.rows.map((z: any) => [z.qty, z.share]), [['5', '100.00']]);
    await assert.rejects(T(x.c, (t) => SAN.productSalesShare(t, x.c, { from: '2026-11-02', to: '2026-11-01' })), /البداية بعد/);
  });
});

describe('Qoyod parity: تقرير تكلفة وهوامش المنتج', () => {
  test('card prices with and without VAT against the average cost per metre; margin and % of the net sale price', async () => {
    const { x } = await theScene();
    // purchase 11.50 a metre with VAT, retail 20.00 a metre before VAT
    await T(x.c, (t) => t.query(`insert into item_prices(company_id, item_id, unit_id, purchase_price, retail_price, wholesale_price, purchase_includes_tax, sale_includes_tax)
      values ($1, $2, $3, 1150, 2000, 1800, true, false) on conflict (item_id, unit_id) do update set purchase_price = 1150, retail_price = 2000, wholesale_price = 1800, purchase_includes_tax = true, sale_includes_tax = false`,
      [x.c.companyId, x.fabric.id, x.metre.id]));
    const r: any = await T(x.c, (t) => SAN.productCostMargin(t, x.c, {}));
    const f = r.rows.find((z: any) => z.item_id === x.fabric.id);
    assert.deepEqual([f.type_label, f.location, f.qty, f.unit], ['منتج', x.warehouseName, '77', 'متر'], '100 − 10 + 2 − 10 − 5');
    assert.deepEqual([f.purchase_price, f.net_purchase_price, f.average_cost, f.sale_price, f.net_sale_price, f.margin, f.margin_pct],
      ['11.50', '10.00', '10.00', '23.00', '20.00', '10.00', '50.00']);
    const s = r.rows.find((z: any) => z.item_id === x.service.id);
    assert.deepEqual([s.type_label, s.location, s.qty, s.average_cost, s.margin], ['خدمة', '', '0', null, null]);
    const w: any = await T(x.c, (t) => SAN.productCostMargin(t, x.c, { tier: 'wholesale', type: 'product', warehouse_id: x.warehouse }));
    assert.deepEqual(w.rows.map((z: any) => [z.item_id, z.net_sale_price, z.margin, z.margin_pct]), [[x.fabric.id, '18.00', '8.00', '44.44']]);
    const byName: any = await T(x.c, (t) => SAN.productCostMargin(t, x.c, { q: 'قص', type: 'service' }));
    assert.deepEqual(byName.rows.map((z: any) => z.item_id), [x.service.id]);
    const elsewhere: any = await T(x.c, (t) => SAN.productCostMargin(t, x.c, { warehouse_id: 999999 }));
    assert.equal(elsewhere.rows.length, 0);
  });
});
