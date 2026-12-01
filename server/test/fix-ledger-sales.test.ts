// The fix ledger of 2026-10-22, sales side: payment identity apart from the retry key (A04), refunds from a chosen
// account (A05), roll-unit orders (A08), the allowed negative (A09), net billing after a return (A10), foreign receipts
// (A11), the unbilled sub-ledger (A13) and the sales screens' reviews (B07–B11).
// Sales additions (handoff 2026-10-21, files 01–04): the numbered examples of COM, FUL/SF and FIN-AT reproduced on the
// server's own engine. Each test builds an isolated company; stock comes from a real receipt with real rolls.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_ledsal_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-ledsal-${randomBytes(3).toString('hex')}`;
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
const M = await import('../src/trader/masters.ts');
const TR = await import('../src/trader/reports.ts');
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
async function approvedOrder(x: Books, lines: any[], over: any = {}) {
  const o: any = await T(x.c, (t) => COM.saveOrder(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, currency: 'SAR', warehouse_id: x.warehouse, lines, ...over }));
  return (await T(x.c, (t) => COM.approveOrder(t, x.c, o.order.id))) as any;
}

describe('A04 — one external payment, one receipt', () => {
  test('the same transfer from a second screen returns the first receipt; a different payment under it is refused', async () => {
    const x = await books('LS04');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)] }));
    const pay = (amount: string, ref: string, extra: any = {}, req?: string) => T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id,
      allocations: [{ sale_id: inv.invoice.id, amount }], parts: [{ method: 'transfer', amount, account_id: x.cash, ref, ...extra }], request_id: req }));
    const first: any = await pay('100.00', 'QA22S-CR01', {}, 'A04-1');
    const n = await x.entries();
    const again: any = await pay('100.00', ' qa22s-cr01 ', {}, 'A04-2'); // another session, another key, the same payment
    assert.equal(again.id, first.id);
    assert.equal(again.replayed, true);
    assert.equal(await x.entries(), n);
    await assert.rejects(pay('130.00', 'QA22S-CR01'), (e: any) => e.status === 409 && e.details?.previous?.document_id === first.id);
    const second: any = await pay('130.00', 'QA22S-CR01', { ref_part: '2' });
    assert.notEqual(second.id, first.id);
    assert.equal((await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, '0.00');
    assert.equal(await x.moved('1120101'), '0.00');
  });
});

async function bank(x: Books) {
  return (await T(x.c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
    where a.company_id = $1 and d.code like '1112%' and not a.is_group and a.deleted_at is null order by d.code limit 1`, [x.c.companyId]))).rows[0]?.id as number;
}

describe('A05 — a refund leaves from the account the user chose', () => {
  test('a credit right of 26: no account is refused, 27 is refused, 26 goes to the chosen bank once', async () => {
    const x = await books('LS05');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x)], receipt: { parts: [{ method: 'transfer', amount: '230.00', account_id: x.cash }] } }));
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { invoice_id: String(inv.invoice.id) }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'عيب', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '2', condition: 'sound' }] }));
    const note: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'مرتجع', lines: [{ return_line_id: ret.lines[0].id, net: '40.00' }] }));
    const other: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x)] }));
    await T(x.c, (t) => FIN.applyCredit(t, x.c, { date: day, credit_document_id: note.note.id, sale_id: other.invoice.id, amount: '20.00' }));
    const b = await bank(x);
    assert.ok(b, 'a bank account in the chart');
    const refund = (over: any) => T(x.c, (t) => FIN.refundCustomer(t, x.c, { date: day, source: 'credit', document_id: note.note.id, amount: '26.00', reason: 'رد الحق', ref: 'TRF-77', method: 'transfer', ...over }));
    await assert.rejects(refund({}), /اختر حساب البنك أو الصندوق/);
    await assert.rejects(refund({ amount: '27.00', cash_account_id: b }), /المتاح للرد 26.00/);
    const before = await x.entries();
    const r: any = await refund({ cash_account_id: b, request_id: 'A05-1' });
    const again: any = await refund({ cash_account_id: b, request_id: 'A05-1' });
    assert.equal(again.replayed, true);
    assert.equal(await x.entries(), before + 1);
    const lines = (await T(x.c, (t) => t.query(`select l.account_id, l.debit::text, l.credit::text from journal_lines l join sal_documents d on d.entry_id = l.entry_id where d.id = $1 order by l.line_no`, [r.id]))).rows;
    assert.deepEqual(lines.map((l: any) => [l.account_id === b, l.debit, l.credit]).filter((l: any) => l[0]), [[true, '0.00', '26.00']]);
    assert.equal(await x.moved('21302'), '0.00');
    const doc = (await T(x.c, (t) => t.query('select payload from sal_documents where id = $1', [r.id]))).rows[0].payload;
    assert.deepEqual([doc.ref, doc.method, doc.cash_account_id], ['TRF-77', 'transfer', b]);
  });
});

describe('A08 — an order sold by the roll, reserved, dispatched, delivered and billed', () => {
  test('one roll at 1440 planned 120 m, the real roll 125 m: reserved and dispatched whole; the invoice bills 1440 + 216 once', async () => {
    const x = await books('LS08');
    await x.stock(['125', '25'], '1500.00');
    const [r125, r25] = await x.rolls();
    const o = await approvedOrder(x, [line(x, { unit_id: x.roll.id, qty: '1', price: '1440.00', planned_lengths: ['120'] })]);
    const reserve = (rolls: any[]) => T(x.c, (t) => FUL.reserve(t, x.c, { date: day, order_line_id: o.lines[0].id, warehouse_id: x.warehouse, rolls }));
    await assert.rejects(reserve([{ roll_id: r125.id, metres: '120' }]), /كامل الحر في اللفة/);
    await assert.rejects(reserve([{ roll_id: r125.id, metres: '125' }, { roll_id: r25.id, metres: '25' }]), /يتجاوز المتبقي للتنفيذ/);
    const before = await x.entries();
    const res: any = await reserve([{ roll_id: r125.id, metres: '125' }]);
    assert.equal(await x.entries(), before, 'a reservation posts nothing');
    await assert.rejects(reserve([{ roll_id: r25.id, metres: '25' }]), /يتجاوز المتبقي للتنفيذ/);
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, reservation_id: res.reservation.id }));
    assert.deepEqual([await x.moved('11303'), await x.moved('41001')], ['1250.00', '0.00']);
    const part: any = await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD-A08', lines: [{ dispatch_line_id: d.lines[0].id, qty: '1' }] }));
    assert.deepEqual([await x.moved('11303'), await x.moved('51001'), await x.moved('11202'), await x.moved('41001'), await x.moved('21401')], ['0.00', '1250.00', '1656.00', '-1440.00', '-216.00']);
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] }));
    assert.deepEqual([inv.invoice.gross, await x.moved('1120101'), await x.moved('11202'), await x.moved('41001'), await x.moved('51001')], ['1656.00', '1656.00', '0.00', '-1440.00', '1250.00']);
    assert.equal((await x.rolls()).find((r: any) => r.id === r125.id).len, '0');
  });
});

describe('A09 — an authorised negative sale and its cover', () => {
  test('2 m sold from zero at an estimate of 10, then 1 m and 2 m in at 12: stock 1 m / 12, actual cost 24, nothing pending', async () => {
    const x = await books('LS09');
    await T(x.c, (t) => COM.saveSalesSettings(t, x.c, { allow_negative: true }));
    await T(x.c, (t) => PUR.setCard(t, x.c, { date: day, item_id: x.fabric.id, estimate: '10.00', reason: 'تقدير البيع بالسالب' } as any));
    const sell = (extra: any) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x, { qty: '2' })], ...extra }));
    await assert.rejects(sell({}), /البيع بالسالب استثناء/);
    await assert.rejects(sell({ negative_reason: '   ' }), /البيع بالسالب استثناء/);
    const clerk = { ...x.c, role: 'employee' as const };
    await assert.rejects(T(clerk, (t) => FIN.postInvoice(t, clerk, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x, { qty: '2' })], negative_reason: 'طلب عاجل' })));
    await sell({ negative_reason: 'تسليم عاجل قبل وصول الشحنة' });
    assert.deepEqual([await x.moved('1120101'), await x.moved('41001'), await x.moved('21401')], ['46.00', '-40.00', '-6.00']);
    // the pending role in this chart is 51004 (estimated cost of goods sold, pending)
    const status = async () => [await x.moved('11301'), await x.moved('51001'), await x.moved('51004')];
    assert.deepEqual(await status(), ['-20.00', '0.00', '20.00']);
    await x.stock(['1'], '12.00');
    assert.deepEqual(await status(), ['-10.00', '12.00', '10.00']);
    await x.stock(['2'], '24.00');
    assert.deepEqual(await status(), ['12.00', '24.00', '0.00']);
    assert.deepEqual([await x.moved('1120101'), await x.moved('41001'), await x.moved('21401')], ['46.00', '-40.00', '-6.00']);
  });
});

describe('A10 — billing what stayed after a return before the invoice', () => {
  test('2 m delivered, 1 m back, the unbilled 20 + 3 corrected; the invoice line reads 1 × 20, VAT 3, 23', async () => {
    const x = await books('LS10');
    await x.stock();
    const o = await approvedOrder(x, [line(x, { qty: '2' })]);
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, lines: [{ order_line_id: o.lines[0].id, qty: '2' }] }));
    const part: any = await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD-A10', lines: [{ dispatch_line_id: d.lines[0].id, metres: '2' }] }));
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { delivery_part_id: String(part.part.id) }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'عيب', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '1', condition: 'sound' }] }));
    await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'مرتجع قبل الفوترة', tax_eligible: true, lines: [{ return_line_id: ret.lines[0].id, net: '20.00' }] }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] }));
    const read: any = await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id));
    const l = read.lines[0];
    assert.deepEqual([l.qty ?? l.contract_qty, l.metres, l.price, l.net, l.vat], ['1', '1.00', '20.00', '20.00', '3.00']);
    assert.deepEqual([inv.invoice.net ?? read.invoice.net, inv.invoice.vat ?? read.invoice.vat, inv.invoice.gross], ['20.00', '3.00', '23.00']);
    assert.equal(await x.moved('11202'), '0.00');
    const prog: any = await T(x.c, (t) => COM.readOrder(t, x.c, o.order.id));
    assert.equal(prog.lines[0].progress.remaining_bill, '0');
  });
});

describe('A11 — a receipt on a foreign-currency invoice', () => {
  test('115 USD at 3.75, revalued at 3.80 to 437; received at 3.70 into a SAR bank: Dr bank 425.50 + FX loss 11.50 / Cr foreign customers 437', async () => {
    const x = await books('LS11');
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', currency: 'USD', rate: '3.75',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => PUR.revalueCurrency(t, x.c, { date: day, branch_id: x.branch, currency: 'USD', rate: '3.80' } as any));
    const src: any = await T(x.c, (t) => FIN.customerSources(t, x.c, x.customer.id));
    const row = src.invoices.find((i: any) => i.document_id === inv.invoice.id);
    assert.deepEqual([row.currency, row.remaining_original, row.remaining], ['USD', '115.00', '437.00']);
    const before = await x.moved('57001');
    const b = await bank(x);
    const got: any = await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, sale_id: inv.invoice.id, currency_amount: '115.00',
      parts: [{ method: 'transfer', amount: '425.50', account_id: b, ref: 'USD-A11' }], request_id: 'A11-1' }));
    assert.deepEqual([got.released, got.exchange], ['437.00', '-11.50']);
    assert.equal((Number(await x.moved('57001')) - Number(before)).toFixed(2), '11.50');
    const again: any = await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, sale_id: inv.invoice.id, currency_amount: '115.00',
      parts: [{ method: 'transfer', amount: '425.50', account_id: b, ref: 'USD-A11' }], request_id: 'A11-1' }));
    assert.equal(again.id, got.id);
    const after: any = await T(x.c, (t) => FIN.customerSources(t, x.c, x.customer.id));
    assert.equal(after.invoices.find((i: any) => i.document_id === inv.invoice.id), undefined);
  });
});

describe('A13 — the customer statement after an invoice releases the unbilled right', () => {
  test('two delivered parts 92 + 138, billed one after the other: unbilled 138 then 0, receivables 92 then 230, once each', async () => {
    const x = await books('LS13');
    await x.stock();
    const o = await approvedOrder(x, [line(x, { qty: '10' })]);
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, { date: day, warehouse_id: x.warehouse, lines: [{ order_line_id: o.lines[0].id, qty: '10' }] }));
    const deliver = (m: string, ref: string) => T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: ref, lines: [{ dispatch_line_id: d.lines[0].id, metres: m }] }));
    const p1: any = await deliver('4', 'POD-1'), p2: any = await deliver('6', 'POD-2');
    const st = async () => ((await T(x.c, (t) => FIN.customerStatement(t, x.c, { party_id: x.customer.id }))) as any).closing;
    assert.deepEqual([(await st()).unbilled, (await st()).receivables], ['230.00', '0.00']);
    const bill = (p: any) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [p.part.id] }));
    await bill(p1);
    assert.deepEqual([(await st()).unbilled, (await st()).receivables], ['138.00', '92.00']);
    await bill(p2);
    assert.deepEqual([(await st()).unbilled, (await st()).receivables], ['0.00', '230.00']);
    assert.deepEqual([await x.moved('11202'), await x.moved('41001')], ['0.00', '-200.00']);
  });
});

describe('B07 — an advance receipt with its source, then its use and its refund', () => {
  test('115 = 100 + 15 on an order, a second receipt under the same bank reference refused; 57.50 applied, 57.50 refunded with a linked tax record', async () => {
    const x = await books('LB07');
    const o = await approvedOrder(x, [{ item_id: x.service.id, qty: '1', price: '1000.00', tax_definition_id: x.vatS }]);
    const other = (await T(x.c, (t) => COM.saveCustomer(t, x.c, { name: 'عميل آخر', billing: CONSUMER }))).card;
    const b = await bank(x);
    const receive = (over: any) => T(x.c, (t) => FIN.receiveAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, gross: '115.00', vat: '15.00', cash_account_id: b,
      invoice_type: 'simplified', order_id: o.order.id, ref: 'ADV-TRF-9', ...over }));
    await assert.rejects(receive({ party_id: other.id }), /لعميل آخر/);
    const adv: any = await receive({});
    await assert.rejects(receive({}), (e: any) => e.status === 409 && e.details?.previous?.document_id === adv.id);
    const doc = (await T(x.c, (t) => t.query('select payload from sal_documents where id = $1', [adv.id]))).rows[0].payload;
    assert.deepEqual([doc.order_id, doc.ref, doc.cash_account_id], [o.order.id, 'ADV-TRF-9', b]);
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => SAL.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: adv.id, sale_id: inv.invoice.id, gross: '57.50', split: 'auto' }));
    const r: any = await T(x.c, (t) => FIN.refundCustomer(t, x.c, { date: day, source: 'advance', document_id: adv.id, amount: '57.50', cash_account_id: b, reason: 'إلغاء الباقي' }));
    assert.deepEqual([r.net, r.vat, r.tax_document.original_document_id], ['50.00', '7.50', adv.id]);
    await assert.rejects(T(x.c, (t) => FIN.refundCustomer(t, x.c, { date: day, source: 'advance', document_id: adv.id, amount: '0.01', cash_account_id: b, reason: 'زيادة' })), /المتاح للرد/);
    assert.deepEqual([await x.moved('21301'), (await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining], ['0.00', '57.50']);
  });
});

describe('C01 — the saved quote and order keep their summary', () => {
  test('10 yd × 22, line discount 5, document discount 5: 220 − 5 − 5 = 210, VAT 31.50, 241.50 after save, conversion and reopening', async () => {
    const x = await books('LC01');
    const q: any = await T(x.c, (t) => COM.saveQuote(t, x.c, { date: day, valid_until: '2026-12-31', party_id: x.customer.id, branch_id: x.branch, header_discount: '5.00',
      lines: [line(x, { unit_id: x.yard.id, qty: '10', price: '22.00', discount_value: '5.00' })] }));
    const read: any = await T(x.c, (t) => COM.readQuote(t, x.c, q.quote.id));
    const t = read.totals;
    assert.deepEqual([t.gross, t.line_discounts, t.header_discount, t.net, t.vat, t.total], ['220.00', '5.00', '5.00', '210.00', '31.50', '241.50']);
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'submit' }));
    await T(x.c, (t) => COM.quoteDecision(t, x.c, q.quote.id, { action: 'accept', reference: 'C01-ACC' }));
    const o: any = await T(x.c, (t) => COM.convertQuote(t, x.c, q.quote.id, { lines: [{ quote_line_id: q.lines[0].id, qty: '10' }] }));
    const ro: any = await T(x.c, (t) => COM.readOrder(t, x.c, o.order.id));
    assert.deepEqual([ro.totals.gross, ro.totals.line_discounts, ro.totals.header_discount, ro.totals.net, ro.totals.vat, ro.totals.total], ['220.00', '5.00', '5.00', '210.00', '31.50', '241.50']);
  });
});

describe('B16 — settling a payment provider', () => {
  test('a card right of 150: 151 refused; 150 settles as bank 148 + fees 2, once per statement', async () => {
    const x = await books('LB16');
    await x.stock();
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x)] }));
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, allocations: [{ sale_id: inv.invoice.id, amount: '230.00' }],
      parts: [{ method: 'cash', amount: '80.00', account_id: x.cash }, { method: 'card', amount: '150.00', ref: 'POS-1' }] }));
    const rights: any[] = await T(x.c, (t) => SREP.providerRights(t, x.c, {}));
    assert.deepEqual(rights.map((r) => [r.method, r.open]), [['card', '150.00']]);
    const b = await bank(x);
    const settle = (amount: string, over: any = {}) => T(x.c, (t) => FIN.settleCards(t, x.c, { date: day, branch_id: x.branch, statement_ref: 'STMT-01', bank_account_id: b, fee: '2.00',
      payments: [{ payment_id: rights[0].payment_id, amount }], ...over }));
    await assert.rejects(settle('151.00'), /يتجاوز المتاح/);
    await assert.rejects(settle('150.00', { bank_account_id: undefined }), /اختر البنك/);
    const r: any = await settle('150.00', { request_id: 'B16-1' });
    assert.deepEqual([r.gross, r.fee, r.net], ['150.00', '2.00', '148.00']);
    const again: any = await settle('150.00', { request_id: 'B16-1' });
    assert.equal(again.replayed, true);
    await assert.rejects(settle('0.01', { statement_ref: 'stmt-01' }), /مسجل سابقًا/);
    assert.deepEqual([await x.moved('11604'), await x.moved('53005'), await x.moved('21401'), await x.moved('41001')], ['0.00', '2.00', '-30.00', '-200.00']);
    assert.equal((await T(x.c, (t) => SREP.providerRights(t, x.c, {})) as any[]).length, 0);
  });
});

describe('B17 — an entry opens its own source and its correction', () => {
  test('the refund entry names the refund; the refund names its advance and its tax record; the advance lists the refund', async () => {
    const x = await books('LB17');
    const b = await bank(x);
    const adv: any = await T(x.c, (t) => FIN.receiveAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, gross: '115.00', vat: '15.00', cash_account_id: b, invoice_type: 'simplified' }));
    const r: any = await T(x.c, (t) => FIN.refundCustomer(t, x.c, { date: day, source: 'advance', document_id: adv.id, amount: '115.00', cash_account_id: b, reason: 'إلغاء' }));
    const entryNo = (await T(x.c, (t) => t.query('select e.number from sal_documents d join journal_entries e on e.id = d.entry_id where d.id = $1', [r.id]))).rows[0].number;
    const entry: any = await T(x.c, (t) => J.findEntry(t, x.c, entryNo));
    assert.deepEqual([entry.source.family, entry.source.kind, entry.source.id], ['sales', 'refund', r.id]);
    const doc: any = await T(x.c, (t) => FIN.readSalesDoc(t, x.c, r.id));
    assert.deepEqual([doc.source.id, doc.source.kind, doc.tax_document.status], [adv.id, 'advance', 'internal']);
    assert.equal(doc.document.entry_number, entryNo);
    const back: any = await T(x.c, (t) => FIN.readSalesDoc(t, x.c, adv.id));
    assert.deepEqual(back.corrections.map((c: any) => c.id), [r.id]);
  });
});

describe('G01 — the customer list and the credit check read one balance', () => {
  test('an invoice from the older screen counts on the list as it does in the credit check and the ledger', async () => {
    const x = await books('LG01');
    await x.stock();
    await T(x.c, (t) => INV.createInvoice(t, x.c, { kind: 'sale', party_id: x.customer.id, branch_id: x.branch, date: day, payment_method: 'credit', lines: [{ item_id: x.fabric.id, qty: 5, price: '20' }] }));
    const list: any[] = await T(x.c, (t) => COM.listCustomers(t, x.c, {}));
    const row = list.find((r) => r.id === x.customer.id);
    const exp: any = await T(x.c, (t) => COM.exposure(t, x.c, x.customer.id));
    assert.equal(row.balance, exp.ar);
    assert.equal(row.balance, await x.moved('1120101'));
    assert.notEqual(row.balance, '0.00');
  });
});

// ================================================================ final fix file 2026-10-22: the shipment cycle and the negative cover

async function negativeBooks(code: string) {
  const x = await books(code);
  await T(x.c, (t) => COM.saveSalesSettings(t, x.c, { allow_negative: true }));
  await T(x.c, (t) => PUR.setCard(t, x.c, { date: day, item_id: x.fabric.id, estimate: '10.00', reason: 'تقدير البطاقة' } as any));
  return x;
}
// a shipment billed at its actual goods cost, with an optional shared cost that then needs an approved allocation
async function billedShipment(x: Books, ref: string, metres: string, cost: string, shared?: string) {
  const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: ref, branch_id: x.branch, party_id: x.supplier.id, ownership: 'in_transit' }));
  await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.supplier.id, shipment_id: ship.id, external_ref: `${ref}-G`,
    lines: [{ kind: 'goods', item_id: x.fabric.id, amount: cost, metres }] } as any));
  if (shared) await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.supplier.id, shipment_id: ship.id, external_ref: `${ref}-S`,
    lines: [{ kind: 'shared', amount: shared, description: 'نقل' }] } as any));
  return ship;
}
const receive = (x: Books, ship: any, lengths: string[], request_id?: string) => T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, request_id,
  lines: [{ item_id: x.fabric.id, rolls: lengths.map((metres) => ({ metres })) }] }));
const sellTwenty = (x: Books) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
  warehouse_id: x.warehouse, lines: [line(x, { qty: '20' })], negative_reason: 'بيع قبل وصول الشحنة' }));
const state = async (x: Books) => ({ inv: await x.moved('11301'), cogs: await x.moved('51001'), pending: await x.moved('51004'), clearing: await x.moved('11701'),
  place: String((await T(x.c, (t) => t.query('select coalesce(sum(qty), 0)::bigint as q from stock_places where company_id = $1 and warehouse_id <> 0', [x.c.companyId]))).rows[0].q),
  rolls: (await x.rolls()).reduce((s: number, r: any) => s + Number(r.len), 0) / 10_000 });

describe('T01–T03 — no receipt before the final cost, no cost change after the first receipt', () => {
  test('a shared cost without an approved allocation refuses the receipt; approval posts nothing; the first receipt locks the cost', async () => {
    const x = await books('LT01');
    const ship = await billedShipment(x, 'T01', '30', '300.00', '60.00');
    const before = await x.entries();
    await assert.rejects(receive(x, ship, ['30']), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
    await assert.rejects(T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'x',
      lines: [{ item_id: x.fabric.id, metres: '30', cost: '300.00' }] } as any)), /قبل اكتمال التكاليف الفعلية/);
    assert.equal((await x.rolls()).length, 0);
    assert.equal(await x.entries(), before);
    // T02: approval fixes the cost and adds no quantity or entry
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    assert.equal(await x.entries(), before);
    assert.equal(await x.moved('11301'), '0.00');
    // T03: the first (partial) receipt locks the shipment's cost; the rest is received at the same cost
    const first: any = await receive(x, ship, ['10']);
    assert.equal(first.lines[0].cost, '120.00');
    await assert.rejects(T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.supplier.id, shipment_id: ship.id, external_ref: 'T01-LATE',
      lines: [{ kind: 'shared', amount: '10.00', description: 'متأخر' }] } as any)), /تكلفة هذه الشحنة مقفلة بعد بدء الاستلام المخزني/);
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'metres' })), /مقفلة/);
    await assert.rejects(T(x.c, (t) => PUR.postCashCost(t, x.c, { date: day, branch_id: x.branch, shipment_id: ship.id, cost_type: 'customs', scope: 'shared', reference: 'T01-CUS',
      amount: '5.00', cash_account_id: x.cash, description: 'رسم', eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true } as any)), /مقفلة/);
    const rest: any = await receive(x, ship, ['20']);
    assert.equal(rest.lines[0].cost, '240.00');
    assert.deepEqual([await x.moved('11301'), await x.moved('11701')], ['360.00', '0.00']);
    const card: any = await T(x.c, (t) => PUR.readShipment(t, x.c, ship.id));
    assert.deepEqual([card.cost_locked, card.ready_to_receive], [true, true]);
  });
});

describe('T04–T08 — a sale below zero covered by the actual receipt', () => {
  test('T04/T08: 20 m sold from zero at 10, then 30 m at 360: stock 10 m / 120, COGS 240, nothing pending; the roll keeps 10 m', async () => {
    const x = await negativeBooks('LT04');
    await sellTwenty(x);
    assert.deepEqual(await state(x), { inv: '-200.00', cogs: '0.00', pending: '200.00', clearing: '0.00', place: '-200000', rolls: 0 });
    const ship = await billedShipment(x, 'T04', '30', '360.00');
    await receive(x, ship, ['30']);
    assert.deepEqual(await state(x), { inv: '120.00', cogs: '240.00', pending: '0.00', clearing: '0.00', place: '100000', rolls: 10 });
    assert.deepEqual([await x.moved('41001'), await x.moved('1120101')], ['-400.00', '460.00']);
    const bal: any = await T(x.c, (t) => SREP.rollBalances(t, x.c, {}));
    assert.equal(bal.out_of_step, 0);
  });

  test('T05/T06: received 10 then 20 from the same final cost; a retried receipt posts once', async () => {
    const x = await negativeBooks('LT05');
    await sellTwenty(x);
    const ship = await billedShipment(x, 'T05', '30', '360.00');
    const a: any = await receive(x, ship, ['10'], 'T05-R1');
    const again: any = await receive(x, ship, ['10'], 'T05-R1');
    assert.equal(again.id, a.id);
    assert.deepEqual(await state(x), { inv: '-100.00', cogs: '120.00', pending: '100.00', clearing: '240.00', place: '-100000', rolls: 0 });
    await receive(x, ship, ['20']);
    assert.deepEqual(await state(x), { inv: '120.00', cogs: '240.00', pending: '0.00', clearing: '0.00', place: '100000', rolls: 10 });
  });

  test('T07: the policy off refuses; no estimate and no average refuses without a partial posting', async () => {
    const x = await books('LT07');
    const before = await x.entries();
    await assert.rejects(sellTwenty(x), /سياسة الشركة لا تسمح بالبيع بالسالب/);
    await T(x.c, (t) => COM.saveSalesSettings(t, x.c, { allow_negative: true }));
    await assert.rejects(sellTwenty(x));
    assert.equal(await x.entries(), before);
  });

  test('T25: 5 m back before the cover: −15 / −150 with 150 pending; then 30 m at 360: 15 m / 180, COGS 180', async () => {
    const x = await negativeBooks('LT25');
    const inv: any = await sellTwenty(x);
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { invoice_id: String(inv.invoice.id) }));
    await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'إرجاع', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '5', condition: 'sound' }] }));
    const s1 = await state(x);
    assert.deepEqual([s1.inv, s1.pending, s1.place], ['-150.00', '150.00', '-150000']);
    const ship = await billedShipment(x, 'T25', '30', '360.00');
    await receive(x, ship, ['30']);
    const s2 = await state(x);
    assert.deepEqual([s2.inv, s2.cogs, s2.pending, s2.clearing, s2.place, s2.rolls], ['180.00', '180.00', '0.00', '0.00', '150000', 15]);
  });

  test('T26: the actual 8 below the estimate 10: stock 10 m / 80, COGS 160, nothing pending', async () => {
    const x = await negativeBooks('LT26');
    await sellTwenty(x);
    const ship = await billedShipment(x, 'T26', '30', '240.00');
    await receive(x, ship, ['30']);
    assert.deepEqual(await state(x), { inv: '80.00', cogs: '160.00', pending: '0.00', clearing: '0.00', place: '100000', rolls: 10 });
  });
});

describe('T10/T11 — dispatch from an approved order without a reservation', () => {
  test('order and line ids differ (as on the demo): 3 m dispatched, 2 delivered, 1 returned undelivered, the 2 billed once', async () => {
    const x = await books('LT10');
    await x.stock();
    // an earlier order with several lines, so the next order's line id is not its order id
    await T(x.c, (t) => COM.saveOrder(t, x.c, { date: day, party_id: x.customer.id, branch_id: x.branch, currency: 'SAR', warehouse_id: x.warehouse, lines: [line(x), line(x), line(x)] }));
    const o = await approvedOrder(x, [line(x, { qty: '3' })]);
    assert.notEqual(o.lines[0].id, o.order.id);
    const body = { date: day, warehouse_id: x.warehouse, order_id: o.order.id, lines: [{ order_line_id: o.lines[0].id, qty: '3' }], request_id: 'T10-D' };
    const d: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, body));
    const again: any = await T(x.c, (t) => FUL.createDispatch(t, x.c, body));
    assert.equal(again.dispatch.id, d.dispatch.id);
    assert.deepEqual([await x.moved('11303'), await x.moved('11301')], ['30.00', '970.00']);
    const part: any = await T(x.c, (t) => FUL.confirmDelivery(t, x.c, { dispatch_id: d.dispatch.id, date: day, evidence_ref: 'POD-T10', lines: [{ dispatch_line_id: d.lines[0].id, metres: '2' }] }));
    await T(x.c, (t) => FUL.returnUndelivered(t, x.c, d.dispatch.id, { date: day, reason: 'رفض متر', lines: [{ dispatch_line_id: d.lines[0].id, metres: '1' }] }));
    await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'after', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', delivery_part_ids: [part.part.id] }));
    assert.deepEqual([await x.moved('11303'), await x.moved('11301'), await x.moved('51001'), await x.moved('41001'), await x.moved('11202')], ['0.00', '980.00', '20.00', '-40.00', '0.00']);
    const prog: any = await T(x.c, (t) => COM.readOrder(t, x.c, o.order.id));
    assert.deepEqual([prog.lines[0].progress.remaining_exec, prog.lines[0].progress.remaining_bill], ['1', '1']);
  });
});

describe('T22 — a new credit note takes back its commission once', () => {
  test('2% on 200 = 4; a note of 40 + 6 takes back 0.80: expense 3.20, payable 3.20; a retried note and a second accrual add nothing', async () => {
    const x = await books('LT22');
    const plan: any = await T(x.c, (t) => COM.savePlan(t, x.c, { code: 'CP2', name: 'اثنان بالمائة', basis: 'revenue', rate: '2', valid_from: '2026-01-01' }));
    await T(x.c, (t) => COM.approvePlan(t, x.c, plan.id));
    const rep: any = await T(x.c, (t) => COM.saveRep(t, x.c, { name: 'مندوب', plan_root_id: plan.id }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', rep_id: rep.rep.id,
      lines: [{ item_id: x.service.id, qty: '1', price: '200.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => FIN.accrueCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id }));
    assert.deepEqual([await x.moved('53002'), await x.moved('21204')], ['4.00', '-4.00']);
    const note = () => T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'حسم قيمة', tax_eligible: true, request_id: 'T22-N',
      lines: [{ invoice_line_id: inv.lines[0].id, net: '40.00', vat: '6.00' }] }));
    const n1: any = await note();
    const n2: any = await note();
    assert.equal(n2.note?.id ?? n2.id, n1.note?.id ?? n1.id);
    assert.equal((await T(x.c, (t) => FIN.readInvoice(t, x.c, inv.invoice.id)) as any).invoice.remaining, '184.00');
    await T(x.c, (t) => FIN.accrueCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id }));
    await assert.rejects(T(x.c, (t) => FIN.accrueCommission(t, x.c, { date: day, branch_id: x.branch, rep_id: rep.rep.id })), /لا مصادر مؤهلة/);
    assert.deepEqual([await x.moved('53002'), await x.moved('21204')], ['3.20', '-3.20']);
  });
});

// ================================================================ 2026-11-19: a sound return while the item is short (demo return 136)
describe('a sound return while stock is negative covers the shortage', () => {
  test('400 @ 9, sold 150/100/200, 10 back from the second sale, then 240 @ 12: stock 200 / 2400, cost of sales 4080, nothing pending, no rounding', async () => {
    const x = await books('LNR1');
    await T(x.c, (t) => COM.saveSalesSettings(t, x.c, { allow_negative: true }));
    await x.stock(['400'], '3600.00');
    const sale = (qty: string, price: string, extra: any = {}) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch,
      invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x, { qty, price })], ...extra })) as Promise<any>;
    await sale('150', '18.00');
    const second = await sale('100', '19.00');
    await sale('200', '20.00', { negative_reason: 'بيع قبل وصول الشحنة' });
    const book = async () => ({ inv: await x.moved('11301'), cogs: await x.moved('51001'), pending: await x.moved('51004'),
      rounding: [await x.moved('51005'), await x.moved('51091')].find((v) => v !== '0.00') ?? '0.00' });
    const val = async () => (await T(x.c, (t) => t.query('select qty::text, value::text, pending_qty::text, pending_value::text from item_valuations where company_id = $1 and item_id = $2',
      [x.c.companyId, x.fabric.id]))).rows[0];
    assert.deepEqual(await book(), { inv: '-450.00', cogs: '3600.00', pending: '450.00', rounding: '0.00' });
    // 10 sound metres back from the second sale (their cost 90) into the same warehouse
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { invoice_id: String(second.invoice.id) }));
    const ret: any = await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'إرجاع سليم', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '10', condition: 'sound' }] }));
    assert.equal(ret.lines[0].actual_cost, '90.00', 'the return carries its original cost');
    assert.deepEqual(await book(), { inv: '-360.00', cogs: '3600.00', pending: '360.00', rounding: '0.00' }, 'inventory +90, pending 450 → 360, no rounding');
    const v = await val();
    assert.deepEqual([v.qty, v.value, v.pending_qty, v.pending_value], ['-400000', '-36000', '400000', '36000']);
    // nothing for the repair to do once the return was costed by the corrected rule
    const none: any = await T(x.c, (t) => PUR.recostItem(t, x.c, { item_id: x.fabric.id, date: day, event_id: ret.lines[0].event_id ?? 0, reason: 'فحص', request_id: 'recost-check' }));
    assert.equal(none.lines.length, 0);
    // the cover arrives: 240 m at 12
    await x.stock(['240'], '2880.00');
    const end = await book();
    assert.deepEqual(end, { inv: '2400.00', cogs: '4080.00', pending: '0.00', rounding: '0.00' });
    const w = await val();
    assert.deepEqual([w.qty, w.value, w.pending_qty, w.pending_value], ['2000000', '240000', '0', '0'], 'item report: 200 m worth 2400, matching the ledger');
  });
});

describe('repair of a return posted under the old rule (demo entry 136)', () => {
  test('books left as the old rule posted them are corrected by one linked entry; a second run posts nothing', async () => {
    const x = await books('LNR2');
    await T(x.c, (t) => COM.saveSalesSettings(t, x.c, { allow_negative: true }));
    await x.stock(['400'], '3600.00');
    const sale = (qty: string, extra: any = {}) => T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch,
      invoice_type: 'simplified', warehouse_id: x.warehouse, lines: [line(x, { qty })], ...extra })) as Promise<any>;
    await sale('150');
    const second = await sale('100');
    await sale('200', { negative_reason: 'بيع قبل وصول الشحنة' });
    const exits: any[] = await T(x.c, (t) => FUL.returnableExits(t, x.c, { invoice_id: String(second.invoice.id) }));
    await T(x.c, (t) => FUL.receiveReturn(t, x.c, { date: day, warehouse_id: x.warehouse, reason: 'إرجاع سليم', lines: [{ issue_line_id: exits[0].issue_line_id, metres: '10', condition: 'sound' }] }));
    // put the books where the old rule left them: entry 136 posted inv +450 / cogs −90 / rounding −360, i.e. against the
    // corrected return inv +360, cogs −90, rounding −360, pending +90 more; the saved valuation as the old fold kept it
    const acc = async (code: string) => (await T(x.c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`, [x.c.companyId, code]))).rows[0]?.id as number;
    const rounding = (await acc('51005')) ?? (await acc('51091'));
    await T(x.c, async (t) => J.postOwnedEntry(t, x.c, { date: day, description: 'محاكاة القاعدة القديمة', purpose: 'normal', lines: [
      { account_id: await acc('11301'), debit: '360.00' }, { account_id: await acc('51004'), debit: '90.00' },
      { account_id: await acc('51001'), credit: '90.00' }, { account_id: rounding, credit: '360.00' }] } as any, { origin: 'invoice' } as any));
    await T(x.c, (t) => t.query(`update item_valuations set value = 0, pending_qty = 500000, pending_value = 45000, bucket_cogs = bucket_cogs - 9000, bucket_rounding = bucket_rounding - 36000
      where company_id = $1 and item_id = $2`, [x.c.companyId, x.fabric.id]));
    const book = async () => [await x.moved('11301'), await x.moved('51001'), await x.moved('51004'), await x.moved('51005'), await x.moved('51091')];
    assert.deepEqual(await book(), ['0.00', '3510.00', '450.00', ...(rounding === (await acc('51005')) ? ['-360.00', '0.00'] : ['0.00', '-360.00'])]);
    const ev = (await T(x.c, (t) => t.query(`select id from stock_events where company_id = $1 and item_id = $2 and kind = 'customer_return'`, [x.c.companyId, x.fabric.id]))).rows[0].id;
    const fix: any = await T(x.c, (t) => PUR.recostItem(t, x.c, { item_id: x.fabric.id, date: day, event_id: ev, reason: 'مرتجع سليم والمخزون سالب', request_id: 'recost-negative-return:t' }));
    assert.ok(fix.document_id && fix.lines.length);
    assert.deepEqual(await book(), ['-360.00', '3600.00', '360.00', '0.00', '0.00'], 'the books now read as the corrected rule');
    const link = (await T(x.c, (t) => t.query('select event_id from pur_document_links where document_id = $1', [fix.document_id]))).rows[0];
    assert.equal(link.event_id, ev, 'the correction is linked to the return');
    const again: any = await T(x.c, (t) => PUR.recostItem(t, x.c, { item_id: x.fabric.id, date: day, event_id: ev, reason: 'x', request_id: 'recost-negative-return:t' }));
    assert.equal(again.replayed, true);
    await x.stock(['240'], '2880.00');
    assert.deepEqual(await book(), ['2400.00', '4080.00', '0.00', '0.00', '0.00']);
  });
});

describe('retest 2026-11-19 — stock balances as of a date', () => {
  test('20 m at 240 received on 10 Nov, 5 m sold on 15 Nov: nothing on 9 Nov, 20 / 240 on 12 Nov, 15 / 180 on 16 Nov', async () => {
    const x = await books('LRT1');
    const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: 'LRT1-LOT', branch_id: x.branch, party_id: x.supplier.id, ownership: 'in_transit' }));
    await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: '2026-11-10', branch_id: x.branch, party_id: x.supplier.id, shipment_id: ship.id, external_ref: 'LRT1-LOT',
      lines: [{ kind: 'goods', item_id: x.fabric.id, amount: '240.00', metres: '20.0000' }] } as any));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: '2026-11-10', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.fabric.id, rolls: [{ metres: '20' }] }] }));
    await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: '2026-11-15', path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified', warehouse_id: x.warehouse,
      lines: [line(x, { qty: '5' })] }));
    const at = async (to: string) => ((await T(x.c, (t) => TR.stockReport(t, x.c, { to }))) as any).lines.filter((l: any) => l.item_id === x.fabric.id)
      .map((l: any) => [l.qty, l.value, l.avg_cost]);
    assert.deepEqual(await at('2026-11-09'), [], 'before its first movement the item does not appear');
    assert.deepEqual(await at('2026-11-12'), [[20, 240, 12]]);
    assert.deepEqual(await at('2026-11-16'), [[15, 180, 12]]);
    const now = ((await T(x.c, (t) => TR.stockReport(t, x.c, {}))) as any).lines.filter((l: any) => l.item_id === x.fabric.id).map((l: any) => [l.qty, l.value]);
    assert.deepEqual(now, [[15, 180]], 'today reads the saved balance, the same figures');
  });
});

describe('retest 2026-11-19 — an allocation is dated no earlier than its advance and invoice', () => {
  test('advance of 1 Dec, invoice of 22 Dec: 19 Nov refused, 22 Dec posts on 22 Dec', async () => {
    const x = await books('LRT2');
    const b = await bank(x);
    const adv: any = await T(x.c, (t) => FIN.receiveAdvance(t, x.c, { date: '2026-12-01', branch_id: x.branch, party_id: x.customer.id, gross: '115.00', vat: '15.00', cash_account_id: b,
      invoice_type: 'simplified', ref: 'LRT2-ADV' }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: '2026-12-22', path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatS }] }));
    const apply = (date: string) => T(x.c, (t) => SAL.applyAdvance(t, x.c, { date, branch_id: x.branch, advance_id: adv.id, sale_id: inv.invoice.id, gross: '115.00', split: 'auto' }));
    await assert.rejects(apply('2026-11-19'), /يسبق تاريخ المقدم 2026-12-01/);
    await assert.rejects(apply('2026-12-10'), /يسبق تاريخ الفاتورة 2026-12-22/);
    const done: any = await apply('2026-12-22');
    const e = (await T(x.c, (t) => t.query('select e.date::text from sal_documents d join journal_entries e on e.id = d.entry_id where d.id = $1', [done.id]))).rows[0];
    assert.equal(e.date, '2026-12-22', 'the posted entry carries the allocation date');
  });
});

describe('retest 2026-11-19 — a card settlement takes its branch from the receipts', () => {
  test('two branches, no branch sent: 2185 settles as bank 2141.30 + fees 43.70, the provider right closes, no revenue or VAT again', async () => {
    const x = await books('LRT3');
    await T(x.c, (t) => M.createBranch(t, x.c, { name: 'فرع ثان' }));
    const inv: any = await T(x.c, (t) => FIN.postInvoice(t, x.c, { date: day, path: 'direct', party_id: x.customer.id, branch_id: x.branch, invoice_type: 'simplified',
      lines: [{ item_id: x.service.id, qty: '1', price: '1900.00', tax_definition_id: x.vatS }] }));
    await T(x.c, (t) => SAL.collect(t, x.c, { date: day, branch_id: x.branch, party_id: x.customer.id, allocations: [{ sale_id: inv.invoice.id, amount: '2185.00' }],
      parts: [{ method: 'card', amount: '2185.00', ref: 'T3-S04-CARD' }] }));
    const rights: any[] = await T(x.c, (t) => SREP.providerRights(t, x.c, {}));
    assert.equal(rights[0].branch_id, x.branch);
    const revenue = await x.moved('41001'), vat = await x.moved('21401');
    const b = await bank(x);
    const r: any = await T(x.c, (t) => FIN.settleCards(t, x.c, { date: day, statement_ref: 'LRT3-STMT', bank_account_id: b, fee: '43.70',
      payments: [{ payment_id: rights[0].payment_id, amount: '2185.00' }] }));
    assert.deepEqual([r.gross, r.fee, r.net], ['2185.00', '43.70', '2141.30']);
    const doc = (await T(x.c, (t) => t.query('select branch_id from sal_documents where id = $1', [r.id]))).rows[0];
    assert.equal(doc.branch_id, x.branch, 'the settlement sits in the receipt branch');
    assert.deepEqual([await x.moved('11604'), await x.moved('53005'), await x.moved('41001'), await x.moved('21401')], ['0.00', '43.70', revenue, vat]);
  });
});
