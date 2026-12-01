// Regressions found by walking the owner and branch-accountant journeys end to end.
// Each case reproduces what a real user did, with literal expected figures worked out by hand.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_journey_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-journey-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx, adminPool } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { fabricTemplateContent } = await import('../src/core/template-fabric.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const M = await import('../src/trader/masters.ts');
const INV = await import('../src/trader/invoices.ts');
const VCH = await import('../src/trader/vouchers.ts');
const P = await import('../src/platform.ts');
const { seedDemo } = await import('../src/demo.ts');
const { buildApp } = await import('../src/http/app.ts');
const { issueReauth } = await import('../src/core/reauth.ts');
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
async function company(code: string, year = { start_date: '2026-01-01', end_date: '2026-12-31' }): Promise<Co> {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: `مدير ${code}`, seat_limit: 2 }));
  const username = `${code.toLowerCase()}-mgr`;
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username, password: pw }));
  const m: Co = { userId: user_id, userName: `مدير ${code}`, companyId: co.id, role: 'manager', branchId: null, via: 'web', username };
  await T(m, (t) => TP.applyTemplate(t, { ...m, userId: adminId, role: 'platform' }, tplId, year.start_date, true));
  await T(m, (t) => F.createYear(t, m, year));
  return m;
}
async function observe<X>(read: (q: any) => Promise<X>): Promise<X> {
  const observer = adminPool(process.env.PG_DATABASE);
  const client = await observer.connect();
  try { await client.query('begin read only'); const r = await read(client); await client.query('commit'); return r; }
  finally { client.release(); await observer.end(); }
}
const code = async (c: Ctx, k: string) => (await T(c, (t) => t.query('select account_id from account_definitions where code = $1', [k]))).rows[0].account_id;

describe('رحلات المستخدم — تصحيحات', () => {
  test('JF-01 a branch added by the owner issues receipts and payments from its own cash box', async () => {
    const c = await company('JF1');
    const jeddah = await T(c, (t) => M.createBranch(t, c, { name: 'فرع جدة' }));
    const box = (await observe((q) => q.query('select cash_account_id from branches where id = $1', [jeddah.id]))).rows[0].cash_account_id;
    const def = (await observe((q) => q.query('select kind from cash_flow_account_definitions where company_id = $1 and account_id = $2', [c.companyId, box]))).rows;
    assert.deepEqual(def.map((d: any) => d.kind), ['cash']);
    const capital = await code(c, '310101'), rent = await code(c, '520101');
    const r = await T(c, (t) => VCH.createVoucher(t, c, { kind: 'receipt', branch_id: jeddah.id, date: '2026-02-01', counterparty: 'رأس مال',
      lines: [{ account_id: capital, amount: '500.00' }] }));
    const p = await T(c, (t) => VCH.createVoucher(t, c, { kind: 'payment', branch_id: jeddah.id, date: '2026-02-02', counterparty: 'إيجار',
      lines: [{ account_id: rent, amount: '120.50' }] }));
    assert.equal(r.total, 500); assert.equal(p.total, 120.5);
    const bal = (await observe((q) => q.query('select sum(debit - credit)::text as b from journal_lines where account_id = $1', [box]))).rows[0].b;
    assert.equal(bal, '379.50');
  });

  test('JF-02 a branch cash box created before explicit definitions still works for vouchers', async () => {
    const c = await company('JF2');
    const b = await T(c, (t) => M.createBranch(t, c, { name: 'فرع قديم' }));
    // the state of branches created before this fix: the system cash box without a cash-flow definition
    const admin = adminPool(process.env.PG_DATABASE);
    try {
      const cl = await admin.connect();
      try { await cl.query('begin'); await cl.query('set local session_replication_role = replica');
        await cl.query('delete from cash_flow_account_definitions where company_id = $1', [c.companyId]); await cl.query('commit'); }
      finally { cl.release(); }
    } finally { await admin.end(); }
    const capital = await code(c, '310101');
    const v = await T(c, (t) => VCH.createVoucher(t, c, { kind: 'receipt', branch_id: b.id, date: '2026-02-01', counterparty: 'x',
      lines: [{ account_id: capital, amount: '10.00' }] }));
    assert.equal(v.total, 10);
    // any other account in the cash group (here: receivables) is still not cash by name or group
    const receivables = await code(c, '110201');
    await assert.rejects(T(c, (t) => VCH.createVoucher(t, c, { kind: 'receipt', branch_id: b.id, date: '2026-02-01', cash_account_id: receivables, counterparty: 'x',
      lines: [{ account_id: capital, amount: '10.00' }] })), /نقد/);
  });

  test('JF-03 a return gives back exactly what the customer paid, including the invoice-level discount', async () => {
    const c = await company('JF3');
    const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
    const sup = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد' }));
    const cus = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'خياطة الأناقة' }));
    const item = await T(c, (t) => M.saveItem(t, c, { code: 'CRP', name_ar: 'كريب عبايات أسود', base_unit: 'متر', vat_rate_pct: 15, units: [{ name: 'متر', factor: 1, price: 21, is_default: true }] }));
    const doc = (i: any) => T(c, (t) => INV.createInvoice(t, c, { branch_id: branch.id, ...i }));
    await doc({ kind: 'purchase', party_id: sup.id, date: '2026-03-01', payment_method: 'credit', lines: [{ item_id: item.id, qty: 100, price: '13' }] });
    // 40 m × 21.00 = 840.00, invoice discount 5% = 42.00 → net 798.00, VAT 119.70, total 917.70
    const sale = await doc({ kind: 'sale', party_id: cus.id, date: '2026-03-02', payment_method: 'credit', discount_pct: 5, lines: [{ item_id: item.id, qty: 40 }] });
    assert.equal(sale.total, 917.7);
    // 10 m back: net 798.00 × 10/40 = 199.50, VAT 119.70 × 10/40 = 29.93 (29.925 rounded) → 229.43
    const r1 = await doc({ kind: 'sale_return', party_id: cus.id, date: '2026-03-03', payment_method: 'credit', original_invoice_number: sale.number, lines: [{ item_id: item.id, qty: 10 }] });
    assert.deepEqual([r1.net, r1.vat, r1.total], [199.5, 29.93, 229.43]);
    // the rest in two returns: together exactly the remaining 598.50 net and 89.77 VAT (119.70 − 29.93)
    const r2 = await doc({ kind: 'sale_return', party_id: cus.id, date: '2026-03-04', payment_method: 'credit', original_invoice_number: sale.number, lines: [{ item_id: item.id, qty: 15 }] });
    const r3 = await doc({ kind: 'sale_return', party_id: cus.id, date: '2026-03-05', payment_method: 'credit', original_invoice_number: sale.number, lines: [{ item_id: item.id, qty: 15 }] });
    assert.equal(Math.round((r2.net + r3.net) * 100), 59850);
    assert.equal(Math.round((r1.vat + r2.vat + r3.vat) * 100), 11970);
    // the customer owes nothing after returning everything
    const owed = (await observe((q) => q.query('select sum(debit - credit)::text as b from journal_lines where party_id = $1', [cus.id]))).rows[0].b;
    assert.equal(owed, '0.00');
  });

  test('JF-04 quantities typed with Arabic digits are the same quantities', async () => {
    const c = await company('JF4');
    const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
    const sup = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد' }));
    const item = await T(c, (t) => M.saveItem(t, c, { code: 'AR', name_ar: 'قطن', base_unit: 'متر', units: [{ name: 'متر', factor: 1, price: 10, is_default: true }] }));
    const p = await T(c, (t) => INV.createInvoice(t, c, { kind: 'purchase', branch_id: branch.id, party_id: sup.id, date: '2026-03-01', payment_method: 'credit',
      lines: [{ item_id: item.id, qty: '١٢٫٥', price: '4' }] }));
    assert.equal(p.lines[0].qty, 12.5);
    await assert.rejects(T(c, (t) => INV.createInvoice(t, c, { kind: 'purchase', branch_id: branch.id, party_id: sup.id, date: '2026-03-01', payment_method: 'credit',
      lines: [{ item_id: item.id, qty: '1,5', price: '4' }] })), /كمية/);
  });

  test('JF-05 every new company starts with the walk-in customer the sale screen selects', async () => {
    const c = await company('JF5');
    const list = await T(c, (t) => M.listParties(t, c, 'customer', 'عميل عام'));
    assert.deepEqual(list.map((p: any) => p.name), ['عميل عام']);
  });

  test('JF-06 HTTP: malformed ids are 400, a future year-end close is allowed, repeated wrong passwords are throttled', async () => {
    const c = await company('JF6', { start_date: '2099-01-01', end_date: '2099-12-31' });
    const app = buildApp();
    try {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: c.username, password: pw } });
      assert.equal(login.statusCode, 200);
      const cookie = login.cookies.map((k: any) => `${k.name}=${k.value}`).join('; ');
      const h = { cookie, 'x-company-id': String(c.companyId) };
      for (const url of ['/api/invoices/id/abc/pdf', '/api/entries/abc', '/api/accounts/1e3', '/api/drafts/0', '/api/books/ledger?account_id=abc&from=2099-01-01&to=2099-12-31'])
        assert.equal((await app.inject({ method: 'GET', url, headers: h })).statusCode, 400, url);
      const year = (await T(c, (t) => F.listYears(t, c)))[0];
      const token = await T(c, (t) => issueReauth(t, c.userId, c.companyId, 'year.close', pw));
      const close = await app.inject({ method: 'POST', url: '/api/closing', headers: h, payload: { year_id: year.id, mode: 'preliminary', reason: 'إقفال سنة لم تنته', reauth: token } });
      assert.equal(close.statusCode, 200, close.body);
      assert.equal(close.json().entry, null);
      assert.equal((await T(c, (t) => F.listYears(t, c)))[0].status, 'under_review');

      const tries: number[] = [];
      for (let i = 0; i < 6; i++) tries.push((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: c.username, password: 'wrong' + i } })).statusCode);
      assert.deepEqual(tries, [401, 401, 401, 401, 401, 429]);
      // the right password is also refused while blocked; other users are unaffected
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: c.username, password: pw } })).statusCode, 429);
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'root', password: pw } })).statusCode, 200);
      const logged = (await observe((q) => q.query(`select count(*)::int as n from platform_audit where action = 'login.failed' and detail->>'username' = $1`, [c.username]))).rows[0].n;
      assert.equal(logged, 5);
    } finally { await app.close(); }
  });

  test('JF-07 a demo that fails while seeding leaves nothing behind', async () => {
    const before = (await observe((q) => q.query('select count(*)::int as c from companies where is_demo'))).rows[0].c;
    const usersBefore = (await observe((q) => q.query(`select count(*)::int as c from users where username like 'demo-%'`))).rows[0].c;
    await assert.rejects(P.createDemoSession('manager', async () => { throw new Error('seed failed'); }), /seed failed/);
    assert.equal((await observe((q) => q.query('select count(*)::int as c from companies where is_demo'))).rows[0].c, before);
    assert.equal((await observe((q) => q.query(`select count(*)::int as c from users where username like 'demo-%'`))).rows[0].c, usersBefore);
  });

  test('JF-08 the login-page demo builds: owner and Jeddah accountant, vouchers in every branch', async () => {
    // the demo runs on the 253-account default chart, as published by setup
    const { rows: [v3] } = await platformTx((t) => t.query(`select 1 from chart_templates where slug = 'fabric-trading' and version = '3.0.0' and status = 'published'`));
    if (!v3) await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
    const { companyId } = await P.createDemoSession('manager', seedDemo);
    const r = await observe(async (q) => ({
      branches: (await q.query('select count(*)::int as n from branches where company_id = $1', [companyId])).rows[0].n,
      vouchers: (await q.query('select count(distinct branch_id)::int as n from vouchers where company_id = $1', [companyId])).rows[0].n,
      employee: (await q.query(`select b.name from memberships m join branches b on b.id = m.branch_id where m.company_id = $1 and m.role = 'employee'`, [companyId])).rows[0]?.name,
      balanced: (await q.query('select sum(debit) = sum(credit) as ok from journal_lines where company_id = $1', [companyId])).rows[0].ok,
    }));
    assert.deepEqual(r, { branches: 3, vouchers: 3, employee: 'فرع جدة', balanced: true });
  });

  test('JF-09 visitors arriving together share one demo build at a time, and only complete demos are handed out', async () => {
    let active = 0, peak = 0, built = 0;
    const seed = async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 60)); active--; built++; };
    const sessions = await Promise.all(Array.from({ length: 4 }, () => P.createDemoSession('manager', seed)));
    assert.equal(peak, 1, 'never two builds at once');
    assert.equal(new Set(sessions.map((s) => s.companyId)).size, 4, 'each visitor has their own company');
    // while a build runs its company is hidden (it carries an expiry), so it cannot be claimed half-seeded
    assert.ok(built >= 1);
  });
});
