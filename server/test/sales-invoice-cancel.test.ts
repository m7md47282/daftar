import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_salcan_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-salcan-${randomBytes(3).toString('hex')}`;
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
const SREP = await import('../src/trader/stock-reports.ts');
const J = await import('../src/core/journal.ts');
const INV = await import('../src/trader/invoices.ts');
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
const cancel = (x: Books, id: number, reason = 'خطأ في الإدخال') => T(x.c, (t) => FIN.cancelInvoice(t, x.c, id, { reason })) as Promise<any>;

describe('deleting a sales invoice from the list (2026-11-18)', () => {
  test('a direct fabric sale: the metres return to their rolls, every balance is as before, the list shows it deleted', async () => {
    const x = await books('SC01');
    await x.stock();
    const before = await balances(x);
    const metresBefore = (await x.rolls()).reduce((s, r) => s + Number(r.len), 0);
    const inv = await sell(x);
    assert.ok((await x.rolls()).reduce((s, r) => s + Number(r.len), 0) < metresBefore);
    const out = await cancel(x, inv.invoice.id);
    assert.equal(out.cancelled, true);
    assert.ok(out.entry_number);
    assert.equal((await x.rolls()).reduce((s, r) => s + Number(r.len), 0), metresBefore);
    assert.deepEqual(await balances(x), before);
    const row = (await T(x.c, (t) => FIN.listInvoices(t, x.c, {})) as any[]).find((r) => r.id === inv.invoice.id);
    assert.equal(row.status, 'cancelled');
    assert.equal(row.cancel_reason, 'خطأ في الإدخال');
    assert.equal((await T(x.c, (t) => FIN.listInvoices(t, x.c, { status: 'open' })) as any[]).some((r) => r.id === inv.invoice.id), false);
    const tax = (await T(x.c, (t) => t.query("select status from sales_tax_documents where document_id = $1", [inv.invoice.id]))).rows[0];
    assert.equal(tax.status, 'cancelled');
    const read: any = await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id));
    assert.equal(read.invoice.paid, 'cancelled');
    await assert.rejects(cancel(x, inv.invoice.id), (e: any) => e.status === 409 && /محذوفة سابقًا/.test(e.message));
    // the stock can be sold again in full
    await sell(x, { lines: [line(x, { qty: '100' })] });
  });

  test('a service-only invoice: its entry is mirrored and the receivable closes', async () => {
    const x = await books('SC02');
    const before = await balances(x);
    const inv = await sell(x, { warehouse_id: undefined, lines: [{ item_id: x.service.id, qty: '2', price: '50.00', discount_type: 'amount', discount_value: '0', tax_definition_id: x.vatS }] });
    await cancel(x, inv.invoice.id);
    assert.deepEqual(await balances(x), before);
    const open = (await T(x.c, (t) => t.query(`select remaining_base::text from sal_open where document_id = $1 and kind = 'ar'`, [inv.invoice.id]))).rows[0];
    assert.equal(open.remaining_base, '0');
  });

  test('a paid or partly paid invoice is refused, and nothing changes', async () => {
    const x = await books('SC03');
    await x.stock();
    const paid = await sell(x, { receipt: { parts: [{ method: 'cash', amount: '230.00', account_id: x.cash }] } });
    await assert.rejects(cancel(x, paid.invoice.id), (e: any) => e.status === 409 && /سداد/.test(e.message));
    const part = await sell(x);
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, allocations: [{ sale_id: part.invoice.id, amount: '50.00' }],
      parts: [{ method: 'cash', amount: '50.00', account_id: x.cash }] }));
    const n = await x.entries();
    await assert.rejects(cancel(x, part.invoice.id), (e: any) => e.status === 409);
    assert.equal(await x.entries(), n);
    const rows = await T(x.c, (t) => FIN.listInvoices(t, x.c, {})) as any[];
    // dated 2026-10-21 with no credit terms: past due, so overdue with what was paid shown beside it
    assert.equal(rows.find((r) => r.id === part.invoice.id).status, 'overdue');
    assert.equal(rows.find((r) => r.id === part.invoice.id).paid_amount, '50.00');
    assert.equal(rows.find((r) => r.id === paid.invoice.id).status, 'paid');
    const later = await sell(x, { due_date: '2099-01-01' });
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, allocations: [{ sale_id: later.invoice.id, amount: '30.00' }],
      parts: [{ method: 'cash', amount: '30.00', account_id: x.cash }] }));
    assert.equal((await T(x.c, (t) => FIN.listInvoices(t, x.c, {})) as any[]).find((r) => r.id === later.invoice.id).status, 'partial');
    assert.equal((await T(x.c, (t) => FIN.listInvoices(t, x.c, { status: 'open' })) as any[]).some((r) => r.id === later.invoice.id), true);
  });

  test('an invoice already sent to the authority is refused', async () => {
    const x = await books('SC04');
    await x.stock();
    const inv = await sell(x);
    await T(x.c, (t) => t.query(`update sales_tax_documents set status = 'reported' where document_id = $1`, [inv.invoice.id]));
    await assert.rejects(cancel(x, inv.invoice.id), (e: any) => e.status === 409 && /للهيئة/.test(e.message));
  });

  test('the printable shape for the PDF', async () => {
    const x = await books('SC05');
    await x.stock();
    const inv = await sell(x);
    const p: any = await T(x.c, (t) => FIN.invoicePrint(t, x.c, inv.invoice.id));
    assert.equal(p.kind, 'sale');
    assert.equal(p.lines.length, 1);
    assert.equal(p.total, 230);
    assert.equal(p.zatca.type, 'simplified');
  });
});

describe('customer receipts: undo, edit, view (2026-11-18)', () => {
  const pay = (x: Books, allocations: any[], amount: string, extra: any = {}) => T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id,
    allocations, parts: [{ method: 'cash', amount, account_id: x.cash }], ...extra })) as Promise<any>;

  test('undo: the entry is mirrored, both invoices open again, the advance closes, a second undo is refused', async () => {
    const x = await books('SR01');
    await x.stock();
    const a = await sell(x), b = await sell(x);
    const before = await balances(x);
    const r = await pay(x, [{ sale_id: a.invoice.id, amount: '230.00' }, { sale_id: b.invoice.id, amount: '20.00' }], '300.00', { unallocated: 'advance' });
    const list = await T(x.c, (t) => FIN.listReceipts(t, x.c, {})) as any[];
    const row = list.find((l) => l.id === r.id);
    assert.deepEqual(row.allocations.map((l: any) => [l.invoice_number, l.amount]), [[a.invoice.number, '230.00'], [b.invoice.number, '20.00']]);
    const out: any = await T(x.c, (t) => FIN.voidReceipt(t, x.c, r.id, { reason: 'خطأ' }));
    assert.equal(out.voided, true);
    assert.deepEqual(await balances(x), before);
    assert.equal(((await T(x.c, (t) => FIN.readInvoice(t, x.c, a.invoice.id))) as any).invoice.remaining, '230.00');
    assert.equal(((await T(x.c, (t) => FIN.readInvoice(t, x.c, b.invoice.id))) as any).invoice.remaining, '230.00');
    assert.equal((await T(x.c, (t) => FIN.listReceipts(t, x.c, {})) as any[]).find((l) => l.id === r.id).voided, true);
    await assert.rejects(T(x.c, (t) => FIN.voidReceipt(t, x.c, r.id, {})), (e: any) => e.status === 409 && /محذوف سابقًا/.test(e.message));
  });

  test('edit: the old voucher is undone and the corrected one posted, oldest invoice settled first', async () => {
    const x = await books('SR02');
    await x.stock();
    const a = await sell(x), b = await sell(x);
    const r = await pay(x, [{ sale_id: b.invoice.id, amount: '100.00' }], '100.00');
    const read: any = await T(x.c, (t) => FIN.readReceipt(t, x.c, r.id));
    assert.equal(read.allocations[0].amount, '100.00');
    const next: any = await T(x.c, (t) => FIN.replaceReceipt(t, x.c, r.id, { date: day, branch_id: x.branch, party_id: x.customer.id,
      allocations: [{ sale_id: a.invoice.id, amount: '230.00' }, { sale_id: b.invoice.id, amount: '70.00' }], parts: [{ method: 'cash', amount: '300.00', account_id: x.cash }] }));
    assert.equal(next.replaces, r.id);
    assert.equal(((await T(x.c, (t) => FIN.readInvoice(t, x.c, a.invoice.id))) as any).invoice.remaining, '0.00');
    assert.equal(((await T(x.c, (t) => FIN.readInvoice(t, x.c, b.invoice.id))) as any).invoice.remaining, '160.00');
    assert.equal(((await T(x.c, (t) => FIN.readReceipt(t, x.c, r.id))) as any).receipt.voided, true);
    const p: any = await T(x.c, (t) => FIN.receiptPrint(t, x.c, next.id));
    assert.equal(p.lines.length, 2);
    assert.equal(p.total, 300);
  });

  test('a deleted invoice can be deleted once its receipt is undone', async () => {
    const x = await books('SR03');
    await x.stock();
    const a = await sell(x);
    const r = await pay(x, [{ sale_id: a.invoice.id, amount: '50.00' }], '50.00');
    await assert.rejects(cancel(x, a.invoice.id), (e: any) => e.status === 409);
    await T(x.c, (t) => FIN.voidReceipt(t, x.c, r.id, { reason: 'خطأ' }));
    const out = await cancel(x, a.invoice.id);
    assert.equal(out.cancelled, true);
  });
});

describe('quote → sales invoice, like a purchase order → purchase invoice (2026-11-18)', () => {
  test('an invoice from the quote is linked both ways; the quote lists it; a rejected quote is refused; the PDF shape', async () => {
    const x = await books('SQ01');
    await x.stock();
    const q: any = await T(x.c, (t) => COM.saveQuote(t, x.c, { date: day, valid_until: '2099-12-31', party_id: x.customer.id, branch_id: x.branch, payment_terms: 'نقدًا', lines: [line(x)] }));
    assert.equal(q.can.invoice, null);
    const inv = await sell(x, { quote_id: q.quote.id });
    assert.deepEqual(inv.invoice.quote, { id: q.quote.id, reference: q.quote.reference });
    const again: any = await T(x.c, (t) => COM.readQuote(t, x.c, q.quote.id));
    assert.deepEqual(again.invoices.map((i: any) => i.id), [inv.invoice.id]);
    const row = (await T(x.c, (t) => COM.listQuotes(t, x.c, {})) as any[]).find((r) => r.id === q.quote.id);
    assert.equal(row.invoice_numbers, String(inv.invoice.number));
    const p: any = await T(x.c, (t) => COM.quotePrint(t, x.c, q.quote.id));
    assert.equal(p.lines.length, 1);
    assert.equal(p.total, 230);
    assert.equal(p.payment_terms, 'نقدًا');
    // a deleted invoice leaves the quote's list
    await cancel(x, inv.invoice.id);
    assert.equal(((await T(x.c, (t) => COM.readQuote(t, x.c, q.quote.id))) as any).invoices.length, 0);
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'submit' }));
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'reject', reason: 'السعر' }));
    await assert.rejects(sell(x, { quote_id: q.quote.id }), (e: any) => e.status === 409 && /مرفوض/.test(e.message));
  });
});

describe('VAT return covers the sales engine (2026-11-19)', () => {
  test('an engine invoice counts, a deleted one does not, a credit note is the adjustment', async () => {
    const TR = await import('../src/trader/reports.ts');
    const x = await books('SV01');
    await x.stock();
    const a = await sell(x);                 // 200 + 30 VAT
    const b = await sell(x);
    await cancel(x, b.invoice.id);           // deleted: out of the return
    const il = (a.lines as any[])[0];
    await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'خصم لاحق', lines: [{ invoice_line_id: il.id, net: '20.00' }] }));
    const r: any = await T(x.c, (t) => TR.vatReport(t, x.c, { from: '2026-01-01', to: '2026-12-31' }));
    const s = r.return.sales.find((l: any) => l.category === 'S');
    assert.equal(s.count, 1);
    assert.equal(s.amount, 200);
    assert.equal(s.adjustment, -20);
    assert.equal(s.vat, 27);                  // 30 − 3
    assert.equal(r.output_vat, 27);
  });
});

describe('stock transfer documents (2026-11-19)', () => {
  test('draft → send (metres on the road) → receive; send+receive at once; refused beyond stock', async () => {
    const STR = await import('../src/trader/transfers.ts');
    const x = await books('ST01');
    await x.stock(['40', '60']);
    const { rows: [w2] } = await T(x.c, (t) => t.query(`insert into warehouses(company_id, branch_id, name) values ($1, (select branch_id from warehouses where id = $2), 'مستودع ثان') returning id`, [x.c.companyId, x.warehouse]));
    const place = async (w: number) => Number((await T(x.c, (t) => t.query('select coalesce(sum(qty), 0)::text as q from stock_places where item_id = $1 and warehouse_id = $2', [x.fabric.id, w]))).rows[0].q) / 10000;
    const d: any = await T(x.c, (t) => STR.saveTransfer(t, x.c, { date: day, from_warehouse_id: x.warehouse, to_warehouse_id: w2.id, lines: [{ item_id: x.fabric.id, metres: '30' }] }));
    assert.equal(d.transfer.status, 'draft');
    assert.equal(await place(x.warehouse), 100);
    await T(x.c, (t) => STR.sendTransfer(t, x.c, d.transfer.id, { date: day }));
    assert.equal(await place(x.warehouse), 70);
    assert.equal(await place(0), 30);
    const r: any = await T(x.c, (t) => STR.receiveTransfer(t, x.c, d.transfer.id, { date: day }));
    assert.equal(r.transfer.status, 'received');
    assert.equal(await place(w2.id), 30);
    assert.equal(await place(0), 0);
    const both: any = await T(x.c, (t) => STR.saveTransfer(t, x.c, { date: day, from_warehouse_id: x.warehouse, to_warehouse_id: w2.id, lines: [{ item_id: x.fabric.id, metres: '10' }], then: 'send_receive' }));
    assert.equal(both.transfer.status, 'received');
    assert.equal(await place(w2.id), 40);
    const big: any = await T(x.c, (t) => STR.saveTransfer(t, x.c, { date: day, from_warehouse_id: x.warehouse, to_warehouse_id: w2.id, lines: [{ item_id: x.fabric.id, metres: '500' }] }));
    await assert.rejects(T(x.c, (t) => STR.sendTransfer(t, x.c, big.transfer.id, {})), (e: any) => e.status === 409 && /المتاح/.test(e.message));
    assert.equal((await T(x.c, (t) => STR.listTransfers(t, x.c, {})) as any[]).length, 3);
  });
});

describe('one supplier payment over several invoices (2026-11-19)', () => {
  test('oldest first: the first invoice is settled, the rest goes to the next; an unasked excess is refused', async () => {
    const x = await books('SP01');
    await x.stock(['40', '60'], '1000.00');
    await x.stock(['50'], '500.00');
    const open = async () => (await T(x.c, (t) => t.query(`select id, remaining_original::text as r from supplier_open where company_id = $1 and party_id = $2 and kind = 'payable' order by id`, [x.c.companyId, x.supplier.id]))).rows as any[];
    const [a, b] = await open();
    const first = Number(a.r) / 100;
    const r: any = await T(x.c, (t) => PUR.payMany(t, x.c, { date: day, branch_id: x.branch, party_id: x.supplier.id, currency: 'SAR', cash_account_id: x.cash, total: (first + 100).toFixed(2), oldest: true } as any));
    assert.equal(r.payments.length, 2);
    const [a2, b2] = await open();
    assert.equal(a2.r, '0');
    assert.equal(Number(b2.r), Number(b.r) - 10000);
    await assert.rejects(T(x.c, (t) => PUR.payMany(t, x.c, { date: day, branch_id: x.branch, party_id: x.supplier.id, currency: 'SAR', cash_account_id: x.cash, total: '999999.00', oldest: true } as any)),
      (e: any) => /مقدمة/.test(e.message));
  });
});

describe('stock count and disposal documents (2026-11-19)', () => {
  test('shortage → loss 52001, overage → count gain, disposal → loss; all at average; posted is final', async () => {
    const SCN = await import('../src/trader/stock-counts.ts');
    const x = await books('SK01');
    await x.stock(['40', '60'], '1000.00'); // 100 m at 10.00
    const place = async () => Number((await T(x.c, (t) => t.query('select coalesce(sum(qty), 0)::text as q from stock_places where item_id = $1 and warehouse_id = $2', [x.fabric.id, x.warehouse]))).rows[0].q) / 10000;
    const sheet: any[] = await T(x.c, (t) => SCN.countSheet(t, x.c, x.warehouse));
    assert.equal(sheet.find((s) => s.item_id === x.fabric.id)?.system, '100.00');
    // count 95: a draft shows the plan and posts nothing
    const d: any = await T(x.c, (t) => SCN.saveCount(t, x.c, { kind: 'count', date: day, warehouse_id: x.warehouse, reason: 'جرد نهاية الشهر', lines: [{ item_id: x.fabric.id, metres: '95' }] }));
    assert.equal(d.count.status, 'draft');
    assert.equal(d.lines[0].result, 'shortage');
    assert.equal(Number(d.lines[0].diff), -5);
    assert.equal(d.lines[0].value, '-50.00');
    assert.equal(await place(), 100);
    const p: any = await T(x.c, (t) => SCN.postCount(t, x.c, d.count.id));
    assert.equal(p.count.status, 'posted');
    assert.equal(await place(), 95);
    assert.equal(await x.moved('52001'), '50.00');
    await assert.rejects(T(x.c, (t) => SCN.saveCount(t, x.c, { kind: 'count', warehouse_id: x.warehouse, lines: [{ item_id: x.fabric.id, metres: '1' }] }, d.count.id)), (e: any) => e.status === 409);
    // count 110: 15 m found, at 10.00 → gain 150.00
    const g: any = await T(x.c, (t) => SCN.saveCount(t, x.c, { kind: 'count', date: day, warehouse_id: x.warehouse, lines: [{ item_id: x.fabric.id, metres: '110' }], then: 'post' }));
    assert.equal(g.lines[0].result, 'overage');
    assert.equal(await place(), 110);
    assert.equal(await x.moved('44005'), '-150.00');
    // disposal of 10 m → loss 100.00 more
    const z: any = await T(x.c, (t) => SCN.saveCount(t, x.c, { kind: 'disposal', date: day, warehouse_id: x.warehouse, reason: 'تلف رطوبة', lines: [{ item_id: x.fabric.id, metres: '10' }], then: 'post' }));
    assert.equal(z.count.kind, 'disposal');
    assert.equal(await place(), 100);
    assert.equal(await x.moved('52001'), '150.00');
    assert.equal(await x.moved('11301'), (1000 - 50 + 150 - 100).toFixed(2));
    // a draft can be cancelled; a posted one cannot
    const c2: any = await T(x.c, (t) => SCN.saveCount(t, x.c, { kind: 'count', warehouse_id: x.warehouse, lines: [{ item_id: x.fabric.id, metres: '100' }] }));
    assert.equal((await T(x.c, (t) => SCN.cancelCount(t, x.c, c2.count.id)) as any).count.status, 'cancelled');
    await assert.rejects(T(x.c, (t) => SCN.cancelCount(t, x.c, z.count.id)), (e: any) => e.status === 409);
    assert.equal((await T(x.c, (t) => SCN.listCounts(t, x.c, { kind: 'count' })) as any[]).length, 3);
  });
});

describe('receivables and payables aging (2026-11-19)', () => {
  test('open invoices land in their bucket; the row adds up to the ledger balance', async () => {
    const TR = await import('../src/trader/reports.ts');
    const x = await books('AG01');
    await x.stock(['40', '60'], '1000.00');
    const r1: any = await sell(x, { date: '2026-08-01', due_date: '2026-08-10' }); // 101+ days late at 2026-11-19
    const r2: any = await sell(x, { date: '2026-11-01', due_date: '2026-12-01' }); // not due yet
    const a: any = await T(x.c, (t) => TR.agingReport(t, x.c, { kind: 'customer', date: '2026-11-19' }));
    const row = a.rows.find((r: any) => r.id === x.customer.id);
    assert.ok(row, 'customer listed');
    assert.equal(row.open_invoices, 2);
    assert.ok(Number(row.over90) > 0 && Number(row.current) > 0);
    assert.equal(Number(row.d30) + Number(row.d60) + Number(row.d90), 0);
    const sum = ['current', 'd30', 'd60', 'd90', 'over90', 'other'].reduce((s, k) => s + Number(row[k]), 0);
    assert.equal(sum.toFixed(2), Number(row.balance).toFixed(2));
    assert.equal(row.other, '0.00');
    void r1; void r2;
    const s: any = await T(x.c, (t) => TR.agingReport(t, x.c, { kind: 'supplier', date: '2026-11-19' }));
    const sp = s.rows.find((r: any) => r.id === x.supplier.id);
    assert.ok(sp && Number(sp.balance) > 0, 'supplier owed');
  });
});

describe('accounts added to the chart reach the statements (2026-11-19)', () => {
  test('a bank added under the bank group shows in cash, is accepted by vouchers, and a new expense lands in the income statement', async () => {
    const A = await import('../src/core/accounts.ts');
    const ST = await import('../src/core/statements.ts');
    const VCH = await import('../src/trader/vouchers.ts');
    const x = await books('NB01');
    const id = async (code: string) => (await T(x.c, (t) => t.query(
      `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`, [x.c.companyId, code]))).rows[0].id as number;
    // exactly what the chart screen sends: no statement line
    const bankGroup = await id('1112');
    const bank: any = await T(x.c, (t) => A.createAccount(t, x.c, { parent_id: bankGroup, code: '111202', name: 'بنك الراجحي', is_group: false, nature: 'debit', closing: 'permanent', start_date: '2026-01-01' }));
    const pres = (await T(x.c, (t) => t.query('select presentation from account_definitions where account_id = $1', [bank.id]))).rows[0].presentation;
    assert.deepEqual(pres, { type: 'fixed', line: 1 }, 'takes the line its sibling banks use');
    const cash = (await T(x.c, (t) => t.query('select kind from cash_flow_account_definitions where account_id = $1', [bank.id]))).rows[0];
    assert.equal(cash?.kind, 'cash', 'defined as cash so vouchers accept it');
    // a new expense under an expense group, also with no line
    const expGroup = (await T(x.c, (t) => t.query(
      `select a.parent_id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
        where a.company_id = $1 and not a.is_group and a.closing = 'temporary' and d.code = '52001'`, [x.c.companyId]))).rows[0].parent_id as number;
    const exp: any = await T(x.c, (t) => A.createAccount(t, x.c, { parent_id: expGroup, code: '99901', name: 'مصروف مضاف من الدليل', is_group: false, nature: 'debit', closing: 'temporary', start_date: '2026-01-01' }));
    const expPres = (await T(x.c, (t) => t.query('select presentation from account_definitions where account_id = $1', [exp.id]))).rows[0].presentation;
    assert.ok(expPres && (expPres.line ?? expPres.debit_line) >= 28, 'an expense takes an expense line of the income statement');
    // money into the new bank, then spent on the new expense
    await T(x.c, (t) => VCH.createVoucher(t, x.c, { kind: 'receipt', date: '2026-11-02', cash_account_id: bank.id, lines: [{ party_id: x.customer.id, amount: '500.00' }] }));
    await T(x.c, (t) => VCH.createVoucher(t, x.c, { kind: 'payment', date: '2026-11-03', cash_account_id: bank.id, lines: [{ account_id: exp.id, amount: '120.00' }] }));
    const bs: any = await T(x.c, (t) => ST.balanceSheet(t, x.c, { to: '2026-11-30' }));
    assert.ok(bs.assets[0].accounts.some((a: any) => a.account_id === bank.id && a.amount === '380.00'), 'the bank sits in cash with its balance');
    assert.ok(!bs.issues.some((i: any) => i.code === 'unmapped'), 'no account left out');
    const is: any = await T(x.c, (t) => ST.incomeStatement(t, x.c, { from: '2026-01-01', to: '2026-11-30' }));
    assert.ok(is.lines.some((l: any) => l.accounts.some((a: any) => a.account_id === exp.id && a.amount === '120.00')), 'the expense is in the income statement');
    assert.ok(!is.issues.some((i: any) => i.code === 'unmapped'));
  });
});
