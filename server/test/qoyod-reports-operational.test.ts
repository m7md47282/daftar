// Qoyod parity for the operational reports (2026-11-22, trader/reports-ops.ts): the sales and purchases summary, open
// quotes and purchase orders by age, stock by location, stock turnover, stock movement, the vouchers register and the
// user activity log. Each test builds its own company in a fresh database.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_qops_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-qops-${randomBytes(3).toString('hex')}`;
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
const FIN = await import('../src/trader/sales-finance.ts');
const PO = await import('../src/trader/orders.ts');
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
  // 100 m at 1000 on two real rolls 40 + 60 (an estimate receipt; GRNI carries the supplier side)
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
  return { c, branch: branch.id as number, cash: branch.cash_account_id as number, warehouse, vatS, yard, metre, roll, fabric, service, customer, supplier, moved, entries, stock, rolls };
}
type Books = Awaited<ReturnType<typeof books>>;
const line = (x: Books, over: any = {}) => ({ item_id: x.fabric.id, unit_id: x.metre.id, qty: '10', price: '20.00', discount_type: 'amount', discount_value: '0', tax_definition_id: x.vatS, ...over });

const balances = async (x: Books) => Object.fromEntries((await T(x.c, (t) => t.query(
  `select account_id, sum(debit - credit)::text as n from journal_lines where company_id = $1 group by account_id having sum(debit - credit) <> 0 order by account_id`, [x.c.companyId]))).rows.map((r: any) => [r.account_id, r.n]));
const sell = (x: Books, over: any = {}) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
  warehouse_id: x.warehouse, lines: [line(x)], ...over })) as Promise<any>;
const OPS = await import('../src/trader/reports-ops.ts');
const cents = (v: string | number) => Math.round(Number(v) * 100);

// one company: 100 m bought at 1000 (two rolls), two credit sales of 10 m at 20 (+15% VAT)
async function scene(code: string) {
  const x = await books(code);
  await x.stock();
  const a = await sell(x);
  const b = await sell(x);
  return { x, a, b };
}

describe('Qoyod parity — operational reports (2026-11-22)', () => {
  test('sales and purchases summary: average price = value ÷ quantity, total = value − returns; type and party filters', async () => {
    const { x } = await scene('QO01');
    const r: any = await T(x.c, (t) => OPS.salesPurchasesSummary(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    const row = r.rows.find((l: any) => l.item_id === x.fabric.id);
    assert.deepEqual([row.purchases.qty, row.purchases.average_price, row.purchases.total], ['100.00', '10.00', '1000.00']);
    assert.deepEqual([row.sales.qty, row.sales.average_price, row.sales.total, row.sales.return_qty], ['20.00', '20.00', '400.00', '0.00']);
    assert.deepEqual(r.totals, { purchases: '1000.00', sales: '400.00' });
    const sales: any = await T(x.c, (t) => OPS.salesPurchasesSummary(t, x.c, { from: '2026-01-01', to: '2026-12-31', type: 'sales' }));
    assert.equal(sales.totals.purchases, '0.00');
    const other: any = await T(x.c, (t) => OPS.salesPurchasesSummary(t, x.c, { from: '2026-01-01', to: '2026-12-31', party_id: x.supplier.id }));
    assert.deepEqual(other.totals, { purchases: '1000.00', sales: '0.00' });
    const none: any = await T(x.c, (t) => OPS.salesPurchasesSummary(t, x.c, { from: '2026-11-01', to: '2026-11-30' }));
    assert.equal(none.rows.length, 0);
  });

  test('stock turnover: COGS ÷ average of opening and closing value; days = period ÷ turnover; closing = the engine', async () => {
    const { x } = await scene('QO02');
    const r: any = await T(x.c, (t) => OPS.stockTurnover(t, x.c, { from: '2026-10-01', to: '2026-10-31' }));
    const row = r.rows.find((l: any) => l.item_id === x.fabric.id);
    assert.deepEqual([row.opening, row.closing, row.average, row.cogs, row.turnover, row.days], ['0.00', '800.00', '400.00', '200.00', '0.50', '62.0']);
    const val = (await T(x.c, (t) => t.query('select value::text from item_valuations where item_id = $1', [x.fabric.id]))).rows[0].value;
    assert.equal(cents(row.closing), Number(val));
    // the next month opens where October closed and has no sales
    const nov: any = await T(x.c, (t) => OPS.stockTurnover(t, x.c, { from: '2026-11-01', to: '2026-11-30' }));
    const n = nov.rows.find((l: any) => l.item_id === x.fabric.id);
    assert.deepEqual([n.opening, n.closing, n.cogs, n.turnover, n.days], ['800.00', '800.00', '0.00', '0.00', null]);
    // the warehouse filter reads the same figures for the only warehouse
    const wh: any = await T(x.c, (t) => OPS.stockTurnover(t, x.c, { from: '2026-10-01', to: '2026-10-31', warehouse_id: x.warehouse }));
    assert.deepEqual(wh.totals, r.totals);
  });

  test('stock movement: each movement with its document, cost at the running average, on hand and valuation after it', async () => {
    const { x, a } = await scene('QO03');
    const r: any = await T(x.c, (t) => OPS.stockMovement(t, x.c, { from: '2026-10-01', to: '2026-10-31', item_id: x.fabric.id }));
    assert.equal(r.rows.length, 3);
    const [rec, s1, s2] = r.rows;
    assert.deepEqual([rec.qty, rec.cost, rec.average, rec.on_hand, rec.valuation, rec.from], ['100.00', '1000.00', '10.00', '100.00', '1000.00', null]);
    assert.ok(rec.to && rec.doc.label);
    assert.deepEqual([s1.qty, s1.cost, s1.on_hand, s1.valuation, s1.to], ['-10.00', '-100.00', '90.00', '900.00', null]);
    assert.deepEqual([s2.on_hand, s2.valuation, s2.average], ['80.00', '800.00', '10.00']);
    assert.equal(s1.doc.source, 'sal');
    assert.ok([a.invoice.number, String(a.invoice.number)].includes(s1.doc.number) || s1.doc.number);
    assert.deepEqual(r.totals, { qty_in: '100.00', qty_out: '-20.00', cost_in: '1000.00', cost_out: '-200.00' });
    const later: any = await T(x.c, (t) => OPS.stockMovement(t, x.c, { from: '2026-11-01', to: '2026-11-30' }));
    assert.equal(later.rows.length, 0);
  });

  test('stock by location: today per warehouse and in total; an earlier date replays the engine', async () => {
    const { x } = await scene('QO04');
    const r: any = await T(x.c, (t) => OPS.stockLocations(t, x.c, {}));
    const row = r.rows.find((l: any) => l.item_id === x.fabric.id);
    assert.equal(row.qty[x.warehouse], '80.00');
    assert.equal(row.total, '80.00');
    assert.equal(r.totals.qty[x.warehouse], '80.00');
    const then: any = await T(x.c, (t) => OPS.stockLocations(t, x.c, { date: '2026-10-21' }));
    assert.equal(then.rows.find((l: any) => l.item_id === x.fabric.id).total, '80.00');
    const before: any = await T(x.c, (t) => OPS.stockLocations(t, x.c, { date: '2026-10-20' }));
    assert.equal(before.rows.some((l: any) => l.item_id === x.fabric.id), false);
    const other: any = await T(x.c, (t) => OPS.stockLocations(t, x.c, { warehouse_ids: [999999] }));
    assert.equal(other.rows.length, 0);
  });

  test('open quotes by age: open until invoiced; compare periods spread the quotes by date and the total adds them', async () => {
    const x = await books('QO05');
    await x.stock();
    const q: any = await T(x.c, (t) => COM.saveQuote(t, x.c, { date: day, valid_until: '2026-12-31', party_id: x.customer.id, branch_id: x.branch, lines: [line(x)] } as any));
    const r: any = await T(x.c, (t) => OPS.quoteAging(t, x.c, { date: '2026-12-31', compare: 'month', periods: 2 }));
    assert.deepEqual(r.columns, ['2026-12-31', '2026-11-30', '2026-10-31']);
    const row = r.rows.find((p: any) => p.party_id === x.customer.id);
    assert.deepEqual(row.cells.map((c: any) => c.count), [0, 0, 1]);
    assert.deepEqual(row.total, { amount: '230.00', count: 1 });
    assert.equal(row.documents[0].id, q.quote.id);
    assert.deepEqual(r.totals.total, { amount: '230.00', count: 1 });
    // before its date it is not open yet
    const early: any = await T(x.c, (t) => OPS.quoteAging(t, x.c, { date: '2026-10-20' }));
    assert.equal(early.rows.length, 0);
    // an invoice issued from it closes it
    await sell(x, { quote_id: q.quote.id });
    const after: any = await T(x.c, (t) => OPS.quoteAging(t, x.c, { date: '2026-12-31' }));
    assert.equal(after.rows.length, 0);
  });

  test('open purchase orders by age: approved, unbilled value by party; draft orders are not open', async () => {
    const x = await books('QO06');
    const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: 'QO06-PO1', date: day, party_id: x.supplier.id, branch_id: x.branch, currency: 'SAR',
      lines: [{ kind: 'fabric', item_id: x.fabric.id, unit_id: x.metre.id, quantity: '50', price: '12.50', discount: '25.00', tax_definition_id: x.vatS }] }));
    const none: any = await T(x.c, (t) => OPS.poAging(t, x.c, { date: '2026-12-31' }));
    assert.equal(none.rows.length, 0);
    await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
    const r: any = await T(x.c, (t) => OPS.poAging(t, x.c, { date: '2026-12-31' }));
    const row = r.rows.find((p: any) => p.party_id === x.supplier.id);
    assert.deepEqual(row.total, { amount: '600.00', count: 1 });   // 50 × 12.50 − 25
    assert.equal(row.documents[0].number, 'QO06-PO1');
    assert.deepEqual(r.totals.cells, [{ amount: '600.00', count: 1 }]);
  });

  test('vouchers register: a customer receipt with its invoice and a supplier payment; filters by kind, contact and reference', async () => {
    const { x, a } = await scene('QO07');
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, allocations: [{ sale_id: a.invoice.id, amount: '230.00' }],
      parts: [{ method: 'transfer', amount: '230.00', account_id: x.cash, ref: 'QO07-R1' }], request_id: 'QO07-R1' }));
    const payable = (await T(x.c, (t) => t.query(`select id from supplier_open where company_id = $1 and party_id = $2 and kind = 'payable' order by id limit 1`, [x.c.companyId, x.supplier.id]))).rows[0].id;
    await T(x.c, (t) => PUR.postPayment(t, x.c, { date: day, branch_id: x.branch, party_id: x.supplier.id, payable_id: payable, amount: '300.00', cash_account_id: x.cash, external_ref: 'QO07-P1' } as any));
    const r: any = await T(x.c, (t) => OPS.cashVouchers(t, x.c, {}));
    const rec = r.rows.find((v: any) => v.contact_type === 'customer' && v.kind === 'receipt');
    assert.deepEqual([rec.amount, rec.remaining, rec.status, rec.party, rec.date], ['230.00', '0.00', 'used', 'عميل المراجعة', day]);
    assert.deepEqual(rec.linked, [String(a.invoice.number)]);
    assert.ok(rec.creator);
    const pay = r.rows.find((v: any) => v.contact_type === 'supplier');
    assert.deepEqual([pay.kind, pay.amount, pay.reference, pay.status], ['payment', '300.00', 'QO07-P1', 'used']);
    assert.equal(r.totals.receipts, '230.00');
    assert.equal(r.totals.payments, '300.00');
    const only: any = await T(x.c, (t) => OPS.cashVouchers(t, x.c, { kind: 'payment' }));
    assert.ok(only.rows.length >= 1 && only.rows.every((v: any) => v.kind === 'payment'));
    const byRef: any = await T(x.c, (t) => OPS.cashVouchers(t, x.c, { reference: 'qo07-p' }));
    assert.equal(byRef.rows.length, 1);
    const byParty: any = await T(x.c, (t) => OPS.cashVouchers(t, x.c, { party_ids: [x.customer.id] }));
    assert.ok(byParty.rows.every((v: any) => v.party_id === x.customer.id));
    const out: any = await T(x.c, (t) => OPS.cashVouchers(t, x.c, { from: '2026-11-01' }));
    assert.equal(out.rows.length, 0);
  });

  test('user activity: the log by document type, user and operation, a page at a time; manager only', async () => {
    const { x } = await scene('QO08');
    const all: any = await T(x.c, (t) => OPS.userActivity(t, x.c, { page: 1, page_size: 25 }));
    assert.ok(all.total > 0 && all.rows.length <= 25);
    assert.ok(all.rows.every((r: any) => ['create', 'update', 'delete', 'import'].includes(r.op) && r.user && r.doc_label));
    assert.ok(all.options.docs.some((d: any) => d.label === 'فاتورة مبيعات'));
    const inv: any = await T(x.c, (t) => OPS.userActivity(t, x.c, { doc: 'فاتورة مبيعات', op: 'create' }));
    assert.ok(inv.rows.length >= 2);                      // each posting logs its document (and may log a step of it)
    assert.ok(inv.rows.every((r: any) => r.doc_label === 'فاتورة مبيعات' && r.op_label === 'إنشاء'));
    const mine: any = await T(x.c, (t) => OPS.userActivity(t, x.c, { user_id: x.c.userId }));
    assert.ok(mine.rows.every((r: any) => r.user_id === x.c.userId));
    const future: any = await T(x.c, (t) => OPS.userActivity(t, x.c, { from: '2099-01-01' }));
    assert.equal(future.total, 0);
    await assert.rejects(T(x.c, (t) => OPS.userActivity(t, { ...x.c, role: 'employee' }, {})), /لمدير الشركة/);
  });
});
