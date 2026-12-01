// Qoyod parity for the receivable/payable and tax reports (2026-11-22): the VAT return's credit/debit note split and
// carried-forward/corrections net, the tax invoice registers, the tax journal (its net is the return's), aging as of a
// date with comparison columns and documents, dues by customer/supplier, and the statement's document type column.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_qrpt_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-qrpt-${randomBytes(3).toString('hex')}`;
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
const TR = await import('../src/trader/reports.ts');
const B = await import('../src/core/books.ts');
const cents = (v: string | number) => Math.round(Number(v) * 100);

// one company: stock bought on a 15% purchase invoice, two credit sales of 200 + 30, a credit note of 20 + 3 on the first
async function scene(code: string) {
  const x = await books(code);
  await x.stock();
  const a = await sell(x);
  const b = await sell(x);
  const il = (a.lines as any[])[0];
  await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'خصم لاحق', lines: [{ invoice_line_id: il.id, net: '20.00' }] }));
  return { x, a, b };
}

describe('Qoyod parity — tax reports (2026-11-22)', () => {
  test('VAT return: the adjustment splits into credit and sales debit notes; carried forward and corrections give the net due', async () => {
    const { x } = await scene('QR01');
    const r: any = await T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31', carried: '5', correction: '2.50' }));
    const s = r.return.sales.find((l: any) => l.category === 'S');
    assert.equal(s.amount, 400);
    assert.equal(s.credit_notes, -20);
    assert.equal(s.debit_notes, 0);
    assert.equal(s.adjustment, -20);
    assert.equal(s.vat, 57);                              // 60 − 3
    assert.equal(r.return.carried_forward, 5);
    assert.equal(r.return.corrections, 2.5);
    assert.equal(cents(r.return.net_due), cents(r.return.net) - 500 + 250);
    assert.equal(r.company.name, 'شركة QR01');
    // defaults leave the old figures as they were
    const plain: any = await T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    assert.equal(plain.return.net_due, plain.return.net);
    await assert.rejects(T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31', correction: '5000.01' })), /بين -5000 و5000/);
    await assert.rejects(T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31', carried: '-1' })), /لا تكون سالبة/);
  });

  test('tax journal: one row per tax document, debit = input VAT, credit = output VAT; its net is the return\'s net', async () => {
    const { x } = await scene('QR02');
    const r: any = await T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    const j: any = await T(x.c, (t) => TR.taxJournal(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    assert.equal(cents(j.totals.net), cents(r.return.net));
    assert.equal(cents(j.totals.credit), 6000);           // two invoices × 30
    assert.equal(cents(j.totals.debit), cents(r.return.input_vat) + 300);
    const inv = j.rows.filter((l: any) => l.type === 'sales_invoice');
    assert.equal(inv.length, 2);
    assert.deepEqual([inv[0].credit, inv[0].debit, inv[0].standard, inv[0].type_label], ['30.00', '0.00', '30.00', 'فاتورة مبيعات']);
    const cn = j.rows.find((l: any) => l.type === 'sales_credit_note');
    assert.deepEqual([cn.debit, cn.credit, cn.standard, cn.type_label], ['3.00', '0.00', '-3.00', 'إشعار دائن']);
    const bill = j.rows.find((l: any) => l.type === 'purchase_invoice');
    assert.equal(cents(bill.debit), cents(r.return.input_vat));
    assert.equal(cents(bill.standard) + cents(bill.debit), 0);
    // the standard-rate column adds up to the net when nothing is zero-rated or exempt
    assert.equal(j.rows.reduce((s: number, l: any) => s + cents(l.standard), 0), cents(j.totals.net));
    const sales: any = await T(x.c, (t) => TR.taxJournal(t, x.c, { from: '2026-01-01', to: '2026-12-31', type: 'sales' }));
    assert.equal(sales.rows.length, 3);
    assert.equal(sales.totals.net, '57.00');
  });

  test('tax invoice registers: each invoice with party tax number and dates; the exclusions; purchases from both engines', async () => {
    const { x, a } = await scene('QR03');
    const s: any = await T(x.c, (t) => TR.taxInvoices(t, x.c, { side: 'sales', from: '2026-01-01', to: '2026-12-31' }));
    assert.equal(s.rows.length, 2);
    assert.deepEqual([s.rows[0].base, s.rows[0].vat, s.rows[0].total, s.rows[0].date, s.rows[0].party], ['200.00', '30.00', '230.00', day, 'عميل المراجعة']);
    assert.deepEqual(s.totals, { count: 2, base: '400.00', vat: '60.00', total: '460.00' });
    const credited = s.rows.find((l: any) => l.id === a.invoice.id);
    assert.equal(credited.credited, true);
    const ex: any = await T(x.c, (t) => TR.taxInvoices(t, x.c, { side: 'sales', from: '2026-01-01', to: '2026-12-31', exclude_credited: true }));
    assert.equal(ex.rows.length, 1);
    const gov: any = await T(x.c, (t) => TR.taxInvoices(t, x.c, { side: 'sales', from: '2026-01-01', to: '2026-12-31', exclude_government: true }));
    assert.equal(gov.rows.length, 2);                     // an individual buyer is not government
    const p: any = await T(x.c, (t) => TR.taxInvoices(t, x.c, { side: 'purchases', from: '2026-01-01', to: '2026-12-31' }));
    const r: any = await T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    assert.equal(p.rows.length, 1);
    assert.equal(cents(p.totals.vat), cents(r.purchases.vat));
    assert.equal(p.rows[0].party_vat, '300000000000003');
    assert.equal(p.rows[0].reference, 'QR03-LOT-1');
    const none: any = await T(x.c, (t) => TR.taxInvoices(t, x.c, { side: 'sales', from: '2026-11-01', to: '2026-11-30' }));
    assert.deepEqual(none.totals, { count: 0, base: '0.00', vat: '0.00', total: '0.00' });
  });
});

describe('Qoyod parity — receivables and payables (2026-11-22)', () => {
  test('aging as of a date: later documents and lines are out; combined kinds; documents; comparison columns', async () => {
    const { x } = await scene('QR04');
    const now: any = await T(x.c, (t) => TR.agingReport(t, x.c, { kind: 'customer', date: '2026-12-31', detail: true, compare: 'month', periods: 3 }));
    const row = now.rows.find((r: any) => r.id === x.customer.id);
    assert.equal(row.balance, '437.00');                  // 460 − 23
    assert.deepEqual(now.columns, ['2026-12-31', '2026-11-30', '2026-10-31', '2026-09-30']);
    assert.deepEqual(row.at, ['437.00', '437.00', '437.00', '0.00']);
    assert.equal(row.documents.length, row.open_invoices);
    assert.ok(row.documents.every((d: any) => d.date === day && d.days_late >= 0));
    assert.equal(now.column_totals[3], '0.00');
    // before the invoices were issued the customer owed nothing and does not show
    const before: any = await T(x.c, (t) => TR.agingReport(t, x.c, { kind: 'customer', date: '2026-10-20' }));
    assert.equal(before.rows.some((r: any) => r.id === x.customer.id), false);
    // the combined report marks each row with its kind
    const all: any = await T(x.c, (t) => TR.agingReport(t, x.c, { kind: 'all', date: '2026-12-31' }));
    assert.ok(all.rows.some((r: any) => r.kind === 'customer' && r.id === x.customer.id));
    assert.ok(all.rows.some((r: any) => r.kind === 'supplier' && r.id === x.supplier.id));
    assert.equal(all.totals_by_kind.customer.balance, now.totals.balance);
  });

  test('dues by customer and supplier: the columns add up to the ledger balance', async () => {
    const { x } = await scene('QR05');
    const cu: any = await T(x.c, (t) => TR.partyDues(t, x.c, { kind: 'customer', date: '2026-12-31' }));
    const r = cu.rows.find((p: any) => p.id === x.customer.id);
    assert.equal(r.net, '437.00');
    assert.equal(cents(r.net), cents(r.invoices) + cents(r.debit_notes) - cents(r.credit_notes) - cents(r.unapplied) + cents(r.other));
    assert.equal(cents(r.invoices) - cents(r.credit_notes), 43700);
    assert.equal(r.other, '0.00');
    const su: any = await T(x.c, (t) => TR.partyDues(t, x.c, { kind: 'supplier', date: '2026-12-31', only_due: true }));
    const v = su.rows.find((p: any) => p.id === x.supplier.id);
    assert.ok(v && Number(v.net) > 0);
    assert.equal(cents(v.net), cents(v.invoices) - cents(v.debit_notes) - cents(v.unapplied) + cents(v.other));
    assert.ok(su.rows.every((p: any) => Number(p.net) > 0));
  });

  test('statement lines carry the document type and reference; the type filter keeps the running balance', async () => {
    const { x, b } = await scene('QR06');
    const st: any = await T(x.c, (t) => B.partyStatement(t, x.c, x.customer.id, { from: '2026-01-01', to: '2026-12-31' }));
    const inv = st.lines.filter((l: any) => l.doc_type === 'invoices');
    assert.equal(inv.length, 2);
    assert.equal(inv[0].doc_label, 'فاتورة مبيعات');
    assert.ok(inv.some((l: any) => l.reference === String(b.invoice.number)));
    assert.ok(st.lines.some((l: any) => l.doc_type === 'notes' && l.doc_label === 'إشعار دائن'));
    const only: any = await T(x.c, (t) => B.partyStatement(t, x.c, x.customer.id, { from: '2026-01-01', to: '2026-12-31', type: 'notes' }));
    assert.ok(only.lines.length >= 1 && only.lines.every((l: any) => l.doc_type === 'notes'));
    assert.equal(only.closing, st.closing);
    assert.equal(only.lines.at(-1).balance, st.lines.find((l: any) => l.line_id === only.lines.at(-1).line_id).balance);
  });
});
