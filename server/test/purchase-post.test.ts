// The two-year fabric purchase in section 12.4, posted through the existing journal.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { issue, money, qty, receive, text } from '../src/trader/purchase-math.ts';

process.env.PG_DATABASE = `daftar_pur_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const A = await import('../src/core/accounts.ts');
const B = await import('../src/core/books.ts');
const CL = await import('../src/core/closing.ts');
const { issueReauth } = await import('../src/core/reauth.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>, opts?: any) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn, opts);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tplId = (await platformTx((t) => TP.publishTemplate(t, adminId, approvedFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

test('a 2026 purchase and a 2027 purchase share one opening and do not double the profit', async () => {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, {
    code: 'PUR1', name: 'مشتريات اختبار', manager_email: 'pur1@m.test', manager_name: 'مدير',
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: 'pur1-mgr', password: pw }));
  const m: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(m, (t) => TP.applyTemplate(t, { ...m, role: 'platform' }, tplId, '2025-01-01', true, []));
  for (const [s, e, name] of [['2026-01-01', '2026-12-31', '2026'], ['2027-01-01', '2027-12-31', '2027']] as const)
    await T(m, (t) => F.createYear(t, m, { start_date: s, end_date: e, name }));
  const id = async (code: string) => {
    const { rows: [r] } = await T(m, (t) => t.query(
      `select a.id, a.parent_id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.company_id = $1 and d.code = $2`, [m.companyId, code]));
    return r as { id: number; parent_id: number };
  };
  const bank = (await id('111201')).id, inventory = (await id('11301')).id, clearing = (await id('11701')).id;
  const suppliers = (await id('21101')).id, sales = (await id('41001')).id, cogs = (await id('51001')).id;
  const line = (account_id: number, debit?: string, credit?: string) => ({ account_id, debit: debit ?? null, credit: credit ?? null });
  const post = (date: string, description: string, lines: ReturnType<typeof line>[]) =>
    T(m, (t) => J.postEntry(t, m, { date, description, purpose: 'normal', lines }));

  await post('2026-11-01', 'فاتورة قماش ونقل', [line(clearing, '1200.00'), line(suppliers, undefined, '1200.00')]);
  await post('2026-11-02', 'استلام 100 متر', [line(inventory, '1200.00'), line(clearing, undefined, '1200.00')]);
  await post('2026-11-10', 'بيع 40 متر', [line(bank, '800.00'), line(sales, undefined, '800.00'), line(cogs, '480.00'), line(inventory, undefined, '480.00')]);

  const open = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-12-31', mode: 'after_adjustments' }));
  const cell = (account: number, field: string) => open.rows.find((r) => r.account_id === account)?.[field] ?? '0.00';
  assert.equal(cell(inventory, 'opening_debit'), '720.00');
  assert.equal(cell(bank, 'opening_debit'), '800.00');
  assert.equal(cell(suppliers, 'opening_credit'), '1200.00');
  assert.equal(cell(sales, 'opening_credit'), '0.00');
  assert.equal(cell(cogs, 'opening_debit'), '0.00');
  assert.equal(open.opening_basis.provisional, '320.00');
  assert.equal(open.opening_basis.provisional_kind, 'ربح');

  const held = receive({ quantity: qty('60.00'), value: money('720.00') }, qty('100.00'), money('1500.00'));
  assert.equal(text(held.average), '13.88');
  // the value is kept exactly; the shown average 13.88 never rebuilds it (BLOCK-03)
  assert.equal(text(held.value), '2220.00');
  assert.equal(text(held.rounding), '0.00');
  await post('2027-01-05', 'فاتورة الدفعة الثانية', [line(clearing, '1500.00'), line(suppliers, undefined, '1500.00')]);
  await post('2027-01-05', 'استلام الدفعة الثانية', [line(inventory, '1500.00'), line(clearing, undefined, '1500.00')]);
  const sold = issue(held, qty('60.00'));
  assert.equal(text(sold.cost), '832.50');
  await post('2027-01-10', 'بيع 60 متر', [line(bank, '1200.00'), line(sales, undefined, '1200.00'), line(cogs, '832.50'), line(inventory, undefined, '832.50')]);

  const year = (await T(m, (t) => F.listYears(t, m))).find((y) => y.start_date === '2026-01-01');
  const token = await T(m, (t) => issueReauth(t, m.userId, m.companyId, 'year.close', pw));
  const closed = await T(m, (t) => CL.closeYear(t, m, { year_id: year.id, mode: 'final', reason: 'إقفال اختبار المشتريات', reauth: token }), { serializable: true });
  assert.equal(closed.net_result, '320.00');
  const again = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-12-31', mode: 'after_adjustments' }));
  const { rows: [coRow] } = await T(m, (t) => t.query('select result_account_id from companies where id = $1', [m.companyId]));
  const retained = again.rows.find((r) => r.account_id === coRow.result_account_id);
  assert.equal(again.opening_basis.provisional, '0.00');
  assert.equal(again.opening_basis.recorded, '320.00');
  assert.equal(retained.opening_credit, '320.00');
  assert.equal(again.rows.find((r) => r.account_id === inventory).opening_debit, '720.00');
});
