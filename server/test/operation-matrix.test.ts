// Operation grants, invitation scope, company-level movements, and report context.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_ops_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const A = await import('../src/core/accounts.ts');
const B = await import('../src/core/books.ts');
const TP = await import('../src/core/templates.ts');
const M = await import('../src/trader/masters.ts');
const { toCsv } = await import('../src/http/export.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(
    `insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`,
    [CO.hashPassword(pw)])).rows[0].id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

test('grants, invitation scope, company-level filter, and CSV context', async () => {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, {
    code: 'OPS', name: 'شركة العمليات', manager_email: 'ops@m.test', manager_name: 'مدير العمليات',
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: 'ops-mgr', password: pw }));
  const m: Ctx = { userId: user_id, userName: 'مدير العمليات', companyId: co.id, role: 'manager', branchId: null, via: 'web' };

  await T(m, (t) => TP.setManualChart(t, m));
  const cash = await T(m, (t) => A.createAccount(t, m, { code: '1101', name: 'الصندوق', classification: 'asset', is_group: false, nature: 'debit', closing: 'permanent', start_date: '2026-01-01' }));
  const cap = await T(m, (t) => A.createAccount(t, m, { code: '3101', name: 'رأس المال', classification: 'equity', is_group: false, nature: 'credit', closing: 'permanent', start_date: '2026-01-01' }));
  await T(m, (t) => F.createYear(t, m, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  const { rows: [main] } = await T(m, (t) => t.query('select id from branches order by id limit 1'));
  const jeddah = await T(m, (t) => M.createBranch(t, m, { name: 'جدة' }));
  const post = (amount: string, branch_id: number | null) => T(m, (t) => J.postEntry(t, m, {
    date: '2026-03-01', description: 'حركة', purpose: 'normal', branch_id,
    lines: [{ account_id: cash.id, debit: amount }, { account_id: cap.id, credit: amount }],
  }));
  await post('11.11', null);
  await post('22.22', main.id);
  await post('33.33', jeddah.id);

  const range = { from: '2026-01-01', to: '2026-12-31', mode: 'raw' as const };
  const debitOf = (tb: { rows: { code: string; debit: string }[] }) => tb.rows.find((r) => r.code === '1101')!.debit;
  const companyLevel = await T(m, (t) => B.trialBalance(t, m, { ...range, company_level: true }));
  const named = await T(m, (t) => B.trialBalance(t, m, { ...range, branch_id: main.id }));
  const all = await T(m, (t) => B.trialBalance(t, m, range));
  assert.equal(companyLevel.branch_name, 'على مستوى الشركة');
  assert.equal(debitOf(companyLevel), '11.11');
  assert.equal(debitOf(named), '22.22');
  assert.equal(debitOf(all), '66.66');
  assert.equal(all.company_name, 'شركة العمليات');
  assert.equal(typeof all.book_version, 'number');
  // the read time is stamped by the HTTP route; report content stays deterministic for frozen copies
  assert.equal((all as any).issued_at, undefined);
  const csv = toCsv('trial_balance', all);
  assert.match(csv, /شركة العمليات/);
  assert.match(csv, new RegExp(`إصدار القراءة ${all.book_version}`));

  const invited = await T(m, (t) => CO.inviteMember(t, m, {
    role: 'employee', email: 'clerk@ops.test', display_name: 'موظف العرض', grants: ['view', 'draft'],
  }));
  const before = await T(m, (t) => t.query('select token_hash from invitations where id = $1', [invited.id]));
  const seats = await T(m, (t) => CO.seatUsage(t, m.companyId));
  assert.equal(seats.pending_invites, 1);
  assert.equal(seats.used, 1);
  await T(m, (t) => CO.updateInvitation(t, m, invited.id, { branch_id: jeddah.id, grants: ['draft'] }));
  const after = await T(m, (t) => t.query('select token_hash, operation_grants, branch_id from invitations where id = $1', [invited.id]));
  assert.equal(after.rows[0].token_hash, before.rows[0].token_hash);
  assert.deepEqual(after.rows[0].operation_grants, ['draft']);
  assert.equal(after.rows[0].branch_id, jeddah.id);
  const seatsAfter = await T(m, (t) => CO.seatUsage(t, m.companyId));
  assert.equal(seatsAfter.used, 1);
  const { rows: [logged] } = await T(m, (t) => t.query(`select before::text || after::text as body from audit_log where action = 'invitation.update' and entity_id = $1`, [invited.id]));
  assert.equal(logged.body.includes(invited.token), false);

  const { user_id: empId } = await platformTx((t) => CO.acceptInvitation(t, invited.token, { username: 'ops-clerk', password: pw }));
  const listed = await T(m, (t) => CO.listMembers(t, m));
  const member = listed.members.find((x: { user_id: number }) => x.user_id === empId);
  assert.deepEqual(member.operation_grants, ['draft']);
  assert.equal(member.branch_id, jeddah.id);
  const emp: Ctx = { userId: empId, userName: 'موظف العرض', companyId: co.id, role: 'employee', branchId: jeddah.id, via: 'web', grants: ['draft'] };
  await assert.rejects(T(emp, (t) => J.postEntry(t, emp, {
    date: '2026-03-02', description: 'محاولة ترحيل', purpose: 'normal',
    lines: [{ account_id: cash.id, debit: '1.00' }, { account_id: cap.id, credit: '1.00' }],
  })), /الترحيل/);
  await T(emp, (t) => J.saveDraft(t, emp, {
    date: '2026-03-02', description: 'مسودة فقط', purpose: 'normal',
    lines: [{ account_id: cash.id, debit: '1.00' }, { account_id: cap.id, credit: '1.00' }],
  }));
  await assert.rejects(T(emp, (t) => B.trialBalance(t, emp, { ...range, company_level: true })), /مستوى الشركة/);

  await T(m, (t) => CO.setMemberGrants(t, m, member.id, ['journal']));
  const bundled: Ctx = { ...emp, grants: ['journal'] };
  const posted = await T(bundled, (t) => J.postEntry(t, bundled, {
    date: '2026-03-03', description: 'ترحيل بحزمة القيود', purpose: 'normal',
    lines: [{ account_id: cash.id, debit: '1.00' }, { account_id: cap.id, credit: '1.00' }],
  }));
  assert.ok(posted.number);
});
