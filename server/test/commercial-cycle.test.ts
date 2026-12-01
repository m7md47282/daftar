// Commercial cycle oracle: purchase, sale, partial returns, cash and credit, and the
// settlement rule (an invoice or voucher entry is corrected only through its document).
// Every expected figure below is a literal worked out by hand from the cycle; actual
// state is read after commit through a separate read-only connection, never through
// the product's money, ledger or report functions.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_cycle_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-cycle-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx, adminPool } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { fabricTemplateContent } = await import('../src/core/template-fabric.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const M = await import('../src/trader/masters.ts');
const INV = await import('../src/trader/invoices.ts');
const VCH = await import('../src/trader/vouchers.ts');
const { buildApp } = await import('../src/http/app.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tplId = (await platformTx((t) => TP.publishTemplate(t, adminId, fabricTemplateContent()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

type Co = Ctx & { username: string };
async function company(code: string): Promise<Co> {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: `مدير ${code}`, seat_limit: 2 }));
  const username = `${code.toLowerCase()}-mgr`;
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username, password: pw }));
  const m: Co = { userId: user_id, userName: `مدير ${code}`, companyId: co.id, role: 'manager', branchId: null, via: 'web', username };
  await T(m, (t) => TP.applyTemplate(t, { ...m, userId: adminId, role: 'platform' }, tplId, '2026-01-01', true));
  await T(m, (t) => F.createYear(t, m, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return m;
}

// committed state, read only, by an observer that is not the application role
async function observe<X>(read: (q: any) => Promise<X>): Promise<X> {
  const observer = adminPool(process.env.PG_DATABASE);
  const client = await observer.connect();
  try { await client.query('begin read only'); const r = await read(client); await client.query('commit'); return r; }
  finally { client.release(); await observer.end(); }
}
// debit minus credit per pack account, as exact numeric text
async function ledger(c: Ctx) {
  return observe(async (q) => {
    const { rows: [co] } = await q.query('select pack_accounts from companies where id = $1', [c.companyId]);
    const { rows: [b] } = await q.query('select cash_account_id from branches where company_id = $1 order by id limit 1', [c.companyId]);
    const accounts: Record<string, number> = { ...co.pack_accounts, cash: b.cash_account_id ?? co.pack_accounts.cash };
    const out: Record<string, string> = {};
    for (const [k, id] of Object.entries(accounts)) {
      if (!['sales', 'sales_returns', 'cogs', 'inventory', 'input_vat', 'output_vat', 'customers', 'suppliers', 'cash'].includes(k)) continue;
      const { rows: [r] } = await q.query('select coalesce(sum(debit - credit), 0)::numeric(20,2)::text as n from journal_lines where company_id = $1 and account_id = $2', [c.companyId, id]);
      out[k] = r.n;
    }
    const { rows: [tb] } = await q.query('select sum(debit)::text as d, sum(credit)::text as c from journal_lines where company_id = $1', [c.companyId]);
    out.total_debit = tb.d; out.total_credit = tb.c;
    return out;
  });
}
async function documentVat(c: Ctx) {
  return observe(async (q) => (await q.query(
    `select kind, sum(vat)::text as vat, sum(subtotal - discount)::text as net, sum(total)::text as total, sum(cost_total)::text as cost, count(*)::int as n
     from invoices where company_id = $1 group by kind order by kind`, [c.companyId])).rows);
}
async function stock(itemId: number) {
  return observe(async (q) => {
    const { rows: [i] } = await q.query('select total_qty_milli::text as qty, stock_value::text as value from items where id = $1', [itemId]);
    const { rows: [w] } = await q.query('select coalesce(sum(qty_milli), 0)::text as qty from item_stock where item_id = $1', [itemId]);
    return { qty_milli: i.qty, value_halalas: i.value, warehouse_qty_milli: w.qty };
  });
}

async function fixture(code: string) {
  const c = await company(code);
  const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
  const supplier = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد الدورة' }));
  const customer = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل الدورة' }));
  const item = await T(c, (t) => M.saveItem(t, c, { code: `CY-${code}`, name_ar: 'قماش الدورة', base_unit: 'متر', vat_rate_pct: 15,
    units: [{ name: 'متر', factor: 1, price: 100, is_default: true }] }));
  // fund the branch cash so cash documents never depend on a negative balance
  const cash = (await observe((q) => q.query('select cash_account_id from branches where id = $1', [branch.id]))).rows[0].cash_account_id
    ?? (await T(c, (t) => INV.packAccounts(t, c))).cash;
  const capital = (await T(c, (t) => t.query(`select account_id from account_definitions where code = '310101'`))).rows[0].account_id;
  await T(c, (t) => J.postEntry(t, c, { date: '2026-01-02', description: 'رأس مال الدورة', purpose: 'opening', equity_class: 'contribution',
    lines: [{ account_id: cash, debit: '10000.00' }, { account_id: capital, credit: '10000.00' }] }));
  const doc = (input: any) => T(c, (t) => INV.createInvoice(t, c, { branch_id: branch.id, ...input }));
  return { c, branch, supplier, customer, item, doc, cash, capital };
}

describe('دورة تجارية مستقلة', () => {
  test('CYC-01 purchase, sale, partial returns, cash and credit: document VAT equals ledger VAT, stock equals movements', async () => {
    const { c, supplier, customer, item, doc } = await fixture('CYC1');
    const line = (qty: number, price?: string) => [{ item_id: item.id, unit_name: 'متر', qty, ...(price ? { price } : {}) }];
    const sup = { party_id: supplier.id }, cus = { party_id: customer.id };

    // P1 credit 10 @ 40.00: net 400.00 vat 60.00. stock 10 / 400.00
    const p1 = await doc({ kind: 'purchase', ...sup, date: '2026-03-01', payment_method: 'credit', lines: line(10, '40') });
    // P2 cash 10 @ 60.00: net 600.00 vat 90.00 paid 690.00. stock 20 / 1000.00 (average 50.00)
    const p2 = await doc({ kind: 'purchase', ...sup, date: '2026-03-02', payment_method: 'cash', lines: line(10, '60') });
    // S1 credit 6 @ 100.00: net 600.00 vat 90.00, cost 1000.00*6/20 = 300.00. stock 14 / 700.00
    const s1 = await doc({ kind: 'sale', ...cus, date: '2026-03-03', payment_method: 'credit', lines: line(6) });
    // S2 cash 4 @ 100.00: net 400.00 vat 60.00, cost 700.00*4/14 = 200.00. stock 10 / 500.00
    const s2 = await doc({ kind: 'sale', ...cus, date: '2026-03-04', payment_method: 'cash', lines: line(4) });
    assert.deepEqual([p1.cost_total, p2.cost_total, s1.cost_total, s2.cost_total], [400, 600, 300, 200]);

    // SR1 partial credit return of S1, 2 units: net 200.00 vat 30.00, source cost 300.00*2/6 = 100.00. stock 12 / 600.00
    const sr1 = await doc({ kind: 'sale_return', ...cus, date: '2026-03-05', payment_method: 'credit', original_invoice_number: s1.number, lines: line(2) });
    // SR2 cash refund of S2, 1 unit: net 100.00 vat 15.00, source cost 200.00/4 = 50.00. stock 13 / 650.00
    const sr2 = await doc({ kind: 'sale_return', ...cus, date: '2026-03-06', payment_method: 'cash', original_invoice_number: s2.number, lines: line(1) });
    // PR1 credit return to P1, 3 units: net 120.00 vat 18.00, source cost 400.00*3/10 = 120.00. stock 10 / 530.00
    const pr1 = await doc({ kind: 'purchase_return', ...sup, date: '2026-03-07', payment_method: 'credit', original_invoice_number: p1.number, lines: line(3) });
    // PR2 cash return to P2, 2 units: net 120.00 vat 18.00, source cost 600.00*2/10 = 120.00. stock 8 / 410.00
    const pr2 = await doc({ kind: 'purchase_return', ...sup, date: '2026-03-08', payment_method: 'cash', original_invoice_number: p2.number, lines: line(2) });
    // PR3 credit return to P1 at an agreed 35.00, 2 units: net 70.00 vat 10.50, source cost 400.00*2/10 = 80.00,
    // the 10.00 difference goes to cost of sales. stock 6 / 330.00
    const pr3 = await doc({ kind: 'purchase_return', ...sup, date: '2026-03-09', payment_method: 'credit', original_invoice_number: p1.number, lines: line(2, '35') });
    assert.deepEqual([sr1.cost_total, sr2.cost_total, pr1.cost_total, pr2.cost_total, pr3.cost_total], [100, 50, 120, 120, 80]);
    assert.deepEqual([pr3.net_exact, pr3.vat_exact, pr3.total_exact], ['70.00', '10.50', '80.50']);

    // refusals leave no effect
    const before = await ledger(c);
    await assert.rejects(doc({ kind: 'purchase_return', ...sup, date: '2026-03-10', payment_method: 'credit', lines: line(1) }), /مرتجع المشتريات يحتاج رقم الفاتورة الأساسية/);
    await assert.rejects(doc({ kind: 'purchase_return', ...sup, date: '2026-03-10', payment_method: 'credit', original_invoice_number: p1.number, lines: line(6) }), /أكبر من المتبقي/);
    await assert.rejects(doc({ kind: 'sale_return', ...cus, date: '2026-03-10', payment_method: 'credit', original_invoice_number: s1.number, lines: line(5) }), /أكبر من المتبقي/);
    assert.deepEqual(await ledger(c), before);

    // document VAT (halalas) per kind
    assert.deepEqual((await documentVat(c)).map((r: any) => [r.kind, r.n, r.net, r.vat, r.total, r.cost]), [
      ['purchase', 2, '100000', '15000', '115000', '100000'],
      ['purchase_return', 3, '31000', '4650', '35650', '32000'],
      ['sale', 2, '100000', '15000', '115000', '50000'],
      ['sale_return', 2, '30000', '4500', '34500', '15000'],
    ]);
    // ledger: output VAT 150.00 - 45.00 = 105.00 credit; input VAT 150.00 - 46.50 = 103.50 debit
    // inventory 1000 - 300 - 200 + 100 + 50 - 120 - 120 - 80 = 330.00; COGS 300 + 200 - 100 - 50 + 10 = 360.00
    // cash 10000 - 690 + 460 - 115 + 138 = 9793.00; customers 690 - 230 = 460.00; suppliers 460 - 138 - 80.50 = 241.50 credit
    assert.deepEqual(await ledger(c), {
      sales: '-1000.00', sales_returns: '300.00', cogs: '360.00', inventory: '330.00', input_vat: '103.50', output_vat: '-105.00',
      customers: '460.00', suppliers: '-241.50', cash: '9793.00', total_debit: '15064.50', total_credit: '15064.50',
    });
    // stock: +10 +10 -6 -4 +2 +1 -3 -2 -2 = 6 units, value 330.00 = the inventory account
    assert.deepEqual(await stock(item.id), { qty_milli: '6000', value_halalas: '33000', warehouse_qty_milli: '6000' });
  });

  test('CYC-02 a purchase return that empties stock takes the remaining value; nothing is written off outside the journal', async () => {
    const { c, supplier, customer, item, doc } = await fixture('CYC2');
    const line = (qty: number, price?: string) => [{ item_id: item.id, unit_name: 'متر', qty, ...(price ? { price } : {}) }];
    // buy 10 @ 5.00 and 10 @ 15.00: stock 20 / 200.00; sell 15 at cost 200.00*15/20 = 150.00: stock 5 / 50.00
    await doc({ kind: 'purchase', party_id: supplier.id, date: '2026-04-01', payment_method: 'credit', lines: line(10, '5') });
    const second = await doc({ kind: 'purchase', party_id: supplier.id, date: '2026-04-02', payment_method: 'credit', lines: line(10, '15') });
    await doc({ kind: 'sale', party_id: customer.id, date: '2026-04-03', payment_method: 'credit', lines: line(15) });
    // return the last 5 to the second purchase: supplier credit 75.00 + vat 11.25, source cost 75.00, but only 50.00
    // is on hand, so the return removes 50.00 and the 25.00 difference reduces cost of sales
    const pr = await doc({ kind: 'purchase_return', party_id: supplier.id, date: '2026-04-04', payment_method: 'credit', original_invoice_number: second.number, lines: line(5) });
    assert.deepEqual([pr.net_exact, pr.vat_exact, pr.cost_total_exact], ['75.00', '11.25', '50.00']);
    assert.deepEqual(await stock(item.id), { qty_milli: '0', value_halalas: '0', warehouse_qty_milli: '0' });
    const l = await ledger(c);
    // inventory 50 + 150 - 150 - 50 = 0; COGS 150 - 25 = 125.00; input VAT 7.50 + 22.50 - 11.25 = 18.75
    assert.deepEqual([l.inventory, l.cogs, l.input_vat, l.output_vat, l.suppliers], ['0.00', '125.00', '18.75', '-225.00', '-143.75']);
  });

  test('CYC-03 settlement rule: invoice and voucher entries refuse generic reversal; manual entries still reverse', async () => {
    const { c, supplier, customer, item, doc, cash, capital } = await fixture('CYC3');
    await doc({ kind: 'purchase', party_id: supplier.id, date: '2026-05-01', payment_method: 'credit', lines: [{ item_id: item.id, unit_name: 'متر', qty: 2, price: '50' }] });
    const sale = await doc({ kind: 'sale', party_id: customer.id, date: '2026-05-02', payment_method: 'credit', lines: [{ item_id: item.id, unit_name: 'متر', qty: 1 }] });
    const voucher = await T(c, (t) => VCH.createVoucher(t, c, { kind: 'receipt', date: '2026-05-03', lines: [{ party_id: customer.id, amount: '50' }] }));
    const manual = await T(c, (t) => J.postEntry(t, c, { date: '2026-05-04', description: 'قيد يدوي', purpose: 'normal',
      lines: [{ account_id: cash, debit: '7.00' }, { account_id: capital, credit: '7.00' }] }));
    const before = await ledger(c);
    const app = buildApp();
    try {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: c.username, password: pw } });
      assert.equal(login.statusCode, 200);
      const headers = { cookie: String(login.headers['set-cookie']).split(';')[0], 'x-company-id': String(c.companyId) };
      const rev = (id: number) => app.inject({ method: 'POST', url: `/api/entries/${id}/reverse`, payload: { date: '2026-05-05', reason: 'تصحيح' }, headers });
      const invRes = await rev(sale.entry_id), vchRes = await rev(voucher.entry_id);
      assert.equal(invRes.statusCode, 409); assert.match(invRes.body, /مرتجع/);
      assert.equal(vchRes.statusCode, 409); assert.match(vchRes.body, /ألغِ السند/);
      // a direct linked reversal through the public journal command is refused too
      const e = await T(c, (t) => J.getEntry(t, c, sale.entry_id));
      await assert.rejects(T(c, (t) => J.postEntry(t, c, { date: '2026-05-05', description: 'عكس مباشر', purpose: 'normal', reverses_entry_id: sale.entry_id,
        lines: e.lines.map((l: any) => ({ account_id: l.account_id, debit: l.credit, credit: l.debit, party_id: l.party_id, cost_center_id: l.cost_center_id })) })),
        (err: any) => err.status === 409);
      // a reversal draft saved before this rule existed cannot be posted
      const stale = await T(c, (t) => t.query(
        `insert into drafts(company_id, purpose, date, description, branch_id, reverses_entry_id, lines, created_by, updated_by)
         values ($1, 'normal', '2026-05-05', 'عكس قديم', $2, $3, $4, $5, $5) returning id, version`,
        [c.companyId, e.branch_id, e.id, JSON.stringify(e.lines.map((l: any) => ({ account_id: l.account_id, debit: l.credit === '0.00' ? '' : l.credit, credit: l.debit === '0.00' ? '' : l.debit, party_id: l.party_id }))), c.userId]));
      await assert.rejects(T(c, (t) => J.postDraft(t, c, stale.rows[0].id, stale.rows[0].version)), (err: any) => err.status === 409);
      assert.deepEqual(await ledger(c), before, 'refusals leave the books unchanged');

      // the manual entry still reverses and posts
      const manRes = await rev(manual.id);
      assert.equal(manRes.statusCode, 200);
      const draft = manRes.json();
      const posted = await app.inject({ method: 'POST', url: `/api/drafts/${draft.id}/post`, payload: { version: draft.version }, headers });
      assert.equal(posted.statusCode, 200);
      // the voucher is corrected through its document
      const voided = await app.inject({ method: 'POST', url: `/api/vouchers/id/${voucher.id}/void`, payload: { reason: 'خطأ', date: '2026-05-06' }, headers });
      assert.equal(voided.statusCode, 200);
    } finally { await app.close(); }
    // the invoice is still in force: document VAT 15.00 equals ledger output VAT 15.00
    const l = await ledger(c);
    assert.equal(l.output_vat, '-15.00');
    assert.equal(l.cash, '10000.00');
  });
});
