// Annual opening, a future year-end close, and a chart start before the current year.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_open_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const A = await import('../src/core/accounts.ts');
const B = await import('../src/core/books.ts');
const ST = await import('../src/core/statements.ts');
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

async function company(code: string, start = '2025-01-01') {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, {
    code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: `مدير ${code}`,
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const m: Ctx = { userId: user_id, userName: `مدير ${code}`, companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(m, (t) => TP.applyTemplate(t, { ...m, role: 'platform' }, tplId, start, true, []));
  for (const [s, e] of [['2026-01-01', '2026-12-31'], ['2027-01-01', '2027-12-31']] as const)
    await T(m, (t) => F.createYear(t, m, { start_date: s, end_date: e }));
  const { rows } = await T(m, (t) => t.query(
    `select a.id, a.closing, a.classification, a.branch_id, d.code from accounts a
     join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.deleted_at is null and not a.is_group`));
  const { rows: [co2] } = await T(m, (t) => t.query('select result_account_id from companies where id = $1', [m.companyId]));
  const pick = (fn: (r: any) => boolean) => rows.find(fn).id as number;
  return {
    m, re: co2.result_account_id as number,
    bank: pick((r) => r.classification === 'asset' && r.closing === 'permanent' && !r.branch_id),
    sales: pick((r) => r.classification === 'revenue' && r.closing === 'temporary'),
    expense: pick((r) => r.classification === 'expense' && r.closing === 'temporary'),
  };
}
const post = (c: Ctx, date: string, lines: { account_id: number; debit?: string; credit?: string }[], extra: any = {}) =>
  T(c, (t) => J.postEntry(t, c, { date, description: 'افتتاح الاختبار', purpose: extra.purpose ?? 'normal', lines, ...extra }));
const reauth = (c: Ctx, action: 'year.close' | 'year.reopen' = 'year.close') => T(c, (t) => issueReauth(t, c.userId, c.companyId, action, pw));
const row = (tb: any, id: number) => tb.rows.find((r: any) => r.account_id === id);

test('annual opening carries an unclosed profit once, and a future close does not post it again', async () => {
  const { m, re, bank, sales, expense } = await company('OP1');
  await post(m, '2026-01-01', [{ account_id: bank, debit: '19000' }, { account_id: re, credit: '19000' }], { purpose: 'opening', equity_class: 'contribution' });
  await post(m, '2026-02-01', [{ account_id: bank, debit: '1000' }, { account_id: sales, credit: '1000' }]);
  await post(m, '2026-03-01', [{ account_id: expense, debit: '400' }, { account_id: bank, credit: '400' }]);
  const april = await T(m, (t) => B.trialBalance(t, m, { from: '2026-04-01', to: '2026-12-31', mode: 'after_adjustments' }));
  assert.equal(row(april, sales).opening_credit, '1000.00');
  assert.equal(row(april, expense).opening_debit, '400.00');
  const next = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-01-31', mode: 'after_adjustments' }));
  const raw = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-01-31', mode: 'raw' }));
  assert.equal(row(next, sales)?.opening_credit ?? '0.00', '0.00');
  assert.equal(row(next, expense)?.opening_debit ?? '0.00', '0.00');
  assert.equal(row(next, re).opening_credit, '19600.00');
  assert.equal(next.opening_basis.recorded, '19000.00');
  assert.equal(next.opening_basis.provisional, '600.00');
  assert.equal(next.opening_basis.provisional_kind, 'ربح');
  assert.equal(next.opening_basis.total, '19600.00');
  assert.equal(next.balanced, true);
  assert.equal(row(raw, sales).opening_credit, '1000.00');
  const led = await T(m, (t) => B.ledger(t, m, re, { from: '2027-01-01', to: '2027-01-31', mode: 'after_adjustments' }));
  assert.equal(led.opening, '19600.00');
  assert.equal(led.opening_side, 'دائن');
  const y2027 = (await T(m, (t) => F.listYears(t, m))).find((y) => y.start_date === '2027-01-01');
  await assert.rejects(T(m, (t) => CL.closeYear(t, { ...m, role: 'employee' }, { year_id: y2027.id, mode: 'preliminary', reason: 'لا', reauth: 'x' })), /الفترات والإقفال/);
  const y2026 = (await T(m, (t) => F.listYears(t, m))).find((y) => y.start_date === '2026-01-01');
  const token = await reauth(m);
  const first = await T(m, (t) => CL.closeYear(t, m, { year_id: y2026.id, mode: 'preliminary', reason: 'إقفال قبل نهاية السنة', reauth: token, request_id: 'op1-close' }));
  assert.equal(first.entry.date, '2026-12-31');
  assert.equal(first.net_result, '600.00');
  const token2 = await reauth(m);
  const again = await T(m, (t) => CL.closeYear(t, m, { year_id: y2026.id, mode: 'preliminary', reason: 'تكرار', reauth: token2, request_id: 'op1-other' }));
  assert.equal(again.repeated, true);
  assert.equal(again.run.id, first.run.id);
  const after = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-01-31', mode: 'after_adjustments' }));
  assert.equal(row(after, re).opening_credit, '19600.00');
  assert.equal(after.opening_basis.provisional, '0.00');
  const closes = await T(m, (t) => t.query(`select count(*)::int as n from journal_entries where purpose = 'closing'`));
  assert.equal(closes.rows[0].n, 1);
  const mid = await T(m, (t) => B.trialBalance(t, m, { from: '2026-01-01', to: '2026-10-16', mode: 'raw' }));
  assert.equal(row(mid, sales).credit, '1000.00');
  assert.equal(row(mid, sales).debit, '0.00');
  await assert.rejects(post(m, '2026-11-01', [{ account_id: expense, debit: '1' }, { account_id: bank, credit: '1' }]), /تحت المراجعة/);
});

test('a prior loss reduces retained earnings, and a zero net still closes the open accounts', async () => {
  const loss = await company('OP2');
  await post(loss.m, '2026-01-01', [{ account_id: loss.bank, debit: '19000' }, { account_id: loss.re, credit: '19000' }], { purpose: 'opening', equity_class: 'contribution' });
  await post(loss.m, '2026-06-01', [{ account_id: loss.expense, debit: '500' }, { account_id: loss.bank, credit: '500' }]);
  const tb = await T(loss.m, (t) => B.trialBalance(t, loss.m, { from: '2027-01-01', to: '2027-12-31', mode: 'before_adjustments' }));
  assert.equal(row(tb, loss.re).opening_credit, '18500.00');
  assert.equal(tb.opening_basis.provisional_kind, 'خسارة');
  assert.equal(tb.opening_basis.provisional, '500.00');

  const zero = await company('OP3');
  await post(zero.m, '2026-01-01', [{ account_id: zero.bank, debit: '19000' }, { account_id: zero.re, credit: '19000' }], { purpose: 'opening', equity_class: 'contribution' });
  await post(zero.m, '2026-06-01', [{ account_id: zero.bank, debit: '100' }, { account_id: zero.sales, credit: '100' }]);
  await post(zero.m, '2026-06-02', [{ account_id: zero.expense, debit: '100' }, { account_id: zero.bank, credit: '100' }]);
  const y = (await T(zero.m, (t) => F.listYears(t, zero.m))).find((x) => x.start_date === '2026-01-01');
  const ztoken = await reauth(zero.m);
  const closed = await T(zero.m, (t) => CL.closeYear(t, zero.m, { year_id: y.id, mode: 'preliminary', reason: 'نتيجة صفرية بحسابات مفتوحة', reauth: ztoken }));
  assert.equal(closed.net_result, '0.00');
  assert.equal(closed.entry.lines.length, 2);
  assert.ok(closed.entry.lines.every((l: any) => l.account_id !== zero.re));
  const empty = await company('OP4');
  const y0 = (await T(empty.m, (t) => F.listYears(t, empty.m))).find((x) => x.start_date === '2026-01-01');
  const etoken = await reauth(empty.m);
  const none = await T(empty.m, (t) => CL.closeYear(t, empty.m, { year_id: y0.id, mode: 'preliminary', reason: 'لا أرصدة مؤقتة', reauth: etoken }));
  assert.equal(none.entry, null);
});

test('a chart can start before this year, and a date before that start is refused', async () => {
  const { m, bank, re } = await company('OP5', '2026-01-01');
  await T(m, (t) => F.createYear(t, m, { start_date: '2025-01-01', end_date: '2025-12-31' }));
  await assert.rejects(post(m, '2025-06-01', [{ account_id: bank, debit: '10' }, { account_id: re, credit: '10' }], { purpose: 'opening', equity_class: 'contribution' }), /يبدأ استخدامه/);
  const moved = await T(m, (t) => A.advanceChartStart(t, m, '2025-01-01', 'فترة تاريخية'));
  assert.equal(moved.accounts > 0, true);
  const entry = await post(m, '2025-06-01', [{ account_id: bank, debit: '10' }, { account_id: re, credit: '10' }], { purpose: 'opening', equity_class: 'contribution' });
  assert.equal(entry.date, '2025-06-01');
  const tb = await T(m, (t) => B.trialBalance(t, m, { from: '2025-01-01', to: '2025-12-31', mode: 'raw' }));
  assert.equal(row(tb, bank).debit, '10.00');
});

test('manual close lines must match, a linked reversal does not double the opening, and a repeat does not reverse twice', async () => {
  const { m, re, bank, sales, expense } = await company('OP6');
  await post(m, '2026-01-01', [{ account_id: bank, debit: '19000' }, { account_id: re, credit: '19000' }], { purpose: 'opening', equity_class: 'contribution' });
  await post(m, '2026-02-01', [{ account_id: bank, debit: '1000' }, { account_id: sales, credit: '1000' }]);
  await post(m, '2026-03-01', [{ account_id: expense, debit: '400' }, { account_id: bank, credit: '400' }]);
  const y = (await T(m, (t) => F.listYears(t, m))).find((x) => x.start_date === '2026-01-01');
  const version = (await T(m, (t) => t.query('select book_version from companies where id = $1', [m.companyId]))).rows[0].book_version;
  await post(m, '2026-11-01', [{ account_id: expense, debit: '1' }, { account_id: bank, credit: '1' }]);
  const stale = await reauth(m);
  await assert.rejects(T(m, (t) => CL.closeYear(t, m, { year_id: y.id, mode: 'preliminary', reason: 'نسخة قديمة', reauth: stale, expected_book_version: version })), /المعاينة/);
  await assert.rejects(T(m, (t) => J.postEntry(t, m, {
    date: '2026-12-31', description: 'إقفال بالوصف فقط', purpose: 'closing' as any,
    lines: [{ account_id: sales, debit: '1000' }, { account_id: sales, credit: '1000' }],
  })), /إجراء إقفال السنة فقط/);
  const wrong = await reauth(m);
  await assert.rejects(T(m, (t) => CL.closeYear(t, m, {
    year_id: y.id, mode: 'preliminary', reason: 'أسطر ناقصة', reauth: wrong,
    lines: [{ account_id: sales, debit: '1000' }, { account_id: re, credit: '1000' }],
  })), /لا تطابق/);
  assert.equal((await T(m, (t) => t.query(`select count(*)::int as n from journal_entries where purpose = 'closing'`))).rows[0].n, 0);
  const ok = await reauth(m);
  const closed = await T(m, (t) => CL.closeYear(t, m, {
    year_id: y.id, mode: 'preliminary', reason: 'أسطر مطابقة', reauth: ok,
    lines: [
      { account_id: sales, debit: '1000' },
      { account_id: expense, credit: '401' },
      { account_id: re, credit: '599' },
    ],
  }));
  assert.equal(closed.entry.date, '2026-12-31');
  assert.equal(closed.net_result, '599.00');
  const open = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-01-31', mode: 'after_adjustments' }));
  assert.equal(row(open, re).opening_credit, '19599.00');
  assert.equal(open.opening_basis.provisional, '0.00');
  const back = await reauth(m);
  const reversed = await T(m, (t) => CL.reverseClose(t, m, { year_id: y.id, reason: 'تصحيح', reauth: back }));
  assert.equal(reversed.entry.reverses_entry_id, closed.entry.id);
  assert.equal(reversed.entry.date, '2026-12-31');
  const held = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-01-31', mode: 'after_adjustments' }));
  assert.equal(row(held, re).opening_credit, '19599.00');
  assert.equal(held.opening_basis.recorded, '19000.00');
  assert.equal(held.opening_basis.provisional, '599.00');
  const again = await reauth(m);
  const second = await T(m, (t) => CL.reverseClose(t, m, { year_id: y.id, reason: 'تكرار العكس', reauth: again }));
  assert.equal(second.repeated, true);
  assert.equal(second.run.id, reversed.run.id);
  const replacedTok = await reauth(m);
  const replaced = await T(m, (t) => CL.closeYear(t, m, { year_id: y.id, mode: 'preliminary', reason: 'بديل', reauth: replacedTok }));
  assert.equal(replaced.entry.source_entry_id, reversed.entry.id);
  const done = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-01-31', mode: 'after_adjustments' }));
  assert.equal(row(done, re).opening_credit, '19599.00');
  assert.equal(done.opening_basis.provisional, '0.00');
  assert.equal((await T(m, (t) => t.query(`select count(*)::int as n from journal_entries where purpose = 'closing'`))).rows[0].n, 3);
});

test('two overlapping closes leave one transfer', async () => {
  const { m, re, bank, sales } = await company('OP7');
  await post(m, '2026-01-01', [{ account_id: bank, debit: '100' }, { account_id: re, credit: '100' }], { purpose: 'opening', equity_class: 'contribution' });
  await post(m, '2026-02-01', [{ account_id: bank, debit: '40' }, { account_id: sales, credit: '40' }]);
  const y = (await T(m, (t) => F.listYears(t, m))).find((x) => x.start_date === '2026-01-01');
  const [a, b] = [await reauth(m), await reauth(m)];
  const out = await Promise.allSettled([
    T(m, (t) => CL.closeYear(t, m, { year_id: y.id, mode: 'preliminary', reason: 'أول', reauth: a, request_id: 'op7-a' }), { serializable: true }),
    T(m, (t) => CL.closeYear(t, m, { year_id: y.id, mode: 'preliminary', reason: 'ثان', reauth: b, request_id: 'op7-b' }), { serializable: true }),
  ]);
  let made = 0, replay = 0, conflict = 0;
  for (const r of out) {
    if (r.status === 'fulfilled') { if (r.value.repeated) replay++; else made++; }
    else if (r.reason?.code === '40001' || r.reason?.code === '40P01') conflict++;
    else throw r.reason;
  }
  assert.equal(made, 1);
  assert.equal(replay + conflict, 1);
  assert.equal((await T(m, (t) => t.query(`select count(*)::int as n from journal_entries where purpose = 'closing'`))).rows[0].n, 1);
  const next = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-12-31', mode: 'after_adjustments' }));
  assert.equal(row(next, re).opening_credit, '140.00');
});

test('statements reuse the annual opening, and reopening suspends later final years in order', async () => {
  const { m, re, bank, sales, expense } = await company('OP8');
  await post(m, '2026-01-01', [{ account_id: bank, debit: '19000' }, { account_id: re, credit: '19000' }], { purpose: 'opening', equity_class: 'contribution' });
  await post(m, '2026-02-01', [{ account_id: bank, debit: '1000' }, { account_id: sales, credit: '1000' }]);
  await post(m, '2026-03-01', [{ account_id: expense, debit: '400' }, { account_id: bank, credit: '400' }]);
  const tb = await T(m, (t) => B.trialBalance(t, m, { from: '2027-01-01', to: '2027-12-31', mode: 'after_adjustments' }));
  const bs = await T(m, (t) => ST.balanceSheet(t, m, { to: '2027-12-31' }));
  const eq = await T(m, (t) => ST.equityChanges(t, m, { from: '2027-01-01', to: '2027-12-31' }));
  assert.equal(tb.opening_basis.provisional_signed, '-600.00');
  assert.equal(bs.opening_basis.provisional, tb.opening_basis.provisional);
  assert.equal(bs.opening_basis.result_account.id, re);
  assert.match(bs.opening_basis.result_account.edition, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(typeof bs.opening_basis.book_version, 'number');
  assert.equal(bs.equity.find((l: any) => l.id === 'prior_unclosed').amount, '600.00');
  assert.equal(eq.components.find((c: any) => c.id === 'unclosed').opening, '600.00');
  assert.equal(bs.balanced, true);
  assert.equal(eq.issues.some((i: any) => i.code === 'equity_mismatch'), false);
  const years = await T(m, (t) => F.listYears(t, m));
  const y2026 = years.find((y) => y.start_date === '2026-01-01');
  const y2027 = years.find((y) => y.start_date === '2027-01-01');
  const c26 = await reauth(m);
  await T(m, (t) => CL.closeYear(t, m, { year_id: y2026.id, mode: 'final', reason: 'اعتماد 2026', reauth: c26 }));
  const c27 = await reauth(m);
  await T(m, (t) => CL.closeYear(t, m, { year_id: y2027.id, mode: 'final', reason: 'اعتماد 2027', reauth: c27 }));
  const before = (await T(m, (t) => t.query(`select count(*)::int as n from journal_entries where purpose = 'closing'`))).rows[0].n;
  const reopenTok = await reauth(m, 'year.reopen');
  const suspended = await T(m, (t) => F.reopenYear(t, m, y2026.id, 'under_review', 'adjustments_only', 'تصحيح سنة سابقة', reopenTok));
  assert.deepEqual(suspended.flagged_later_years.map((y) => y.name), [y2027.name]);
  assert.equal(suspended.flagged_later_years[0].to, 'under_review');
  const later = (await T(m, (t) => F.listYears(t, m))).find((y) => y.id === y2027.id);
  assert.equal(later.status, 'under_review');
  assert.equal(later.needs_dependency_review, true);
  assert.equal((await T(m, (t) => t.query(`select count(*)::int as n from journal_entries where purpose = 'closing'`))).rows[0].n, before);
  const early = await reauth(m);
  await assert.rejects(T(m, (t) => CL.closeYear(t, m, { year_id: y2027.id, mode: 'final', reason: 'قبل السابقة', reauth: early })), /السنوات السابقة/);
  const back = await reauth(m);
  await T(m, (t) => CL.closeYear(t, m, { year_id: y2026.id, mode: 'final', reason: 'إعادة اعتماد 2026', reauth: back }));
  const last = await reauth(m);
  const again = await T(m, (t) => CL.closeYear(t, m, { year_id: y2027.id, mode: 'final', reason: 'إعادة اعتماد 2027', reauth: last }));
  assert.equal(again.entry ?? null, null);
  assert.equal((await T(m, (t) => F.listYears(t, m))).find((y) => y.id === y2027.id).status, 'final');
});
