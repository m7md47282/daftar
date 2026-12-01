// Acceptance for the three approved notes: rent expense 54001, and trial-balance scope/view.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_notes_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const A = await import('../src/core/accounts.ts');
const B = await import('../src/core/books.ts');
const SN = await import('../src/core/snapshots.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, oldId = 0, currentId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>, opts?: any) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn, opts);
const ROU = ['12501', '12508', '12509', '21504', '22103', '54017', '55002'];

async function company(code: string, templateId: number | null) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, {
    code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: `مدير ${code}`,
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const m: Ctx = { userId: user_id, userName: `مدير ${code}`, companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  if (templateId) await T(m, (t) => TP.applyTemplate(t, m, templateId, '2026-01-01', true, []));
  return m;
}
async function counts(c: Ctx) {
  const { rows: [r] } = await T(c, (t) => t.query(`select count(*)::int as n, count(*) filter (where is_group)::int as g from accounts where deleted_at is null`));
  return { n: r.n, g: r.g, postable: r.n - r.g };
}
async function idOf(c: Ctx, code: string) {
  const { rows } = await T(c, (t) => t.query(
    `select a.id, a.template_origin, a.parent_id from accounts a
     join account_definitions d on d.account_id = a.id and d.valid_to is null
     where d.code = $1 and a.deleted_at is null`, [code]));
  return rows[0] as { id: number; template_origin: string | null; parent_id: number | null } | undefined;
}
async function entries(c: Ctx) {
  const { rows: [r] } = await T(c, (t) => t.query('select count(*)::int as n from journal_entries'));
  return r.n as number;
}

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  const current = approvedFabricTemplate();
  const old = structuredClone(current);
  old.version = '2.0.0';
  old.accounts.find((a) => a.code === '54001')!.module = 'rent';
  oldId = (await platformTx((t) => TP.publishTemplate(t, adminId, old))).id;
  currentId = (await platformTx((t) => TP.publishTemplate(t, adminId, current))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

test('a clean approved chart includes 54001 and leaves right-of-use accounts off', async () => {
  const c = await company('CLEAN', currentId);
  const n = await counts(c);
  assert.deepEqual(n, { n: 220, g: 57, postable: 163 });
  const rent = await idOf(c, '54001');
  assert.equal(rent?.template_origin, 'fabric-trading@2.1.0:54001');
  for (const code of ROU) assert.equal(await idOf(c, code), undefined, code);
  const again = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(again.status, 'present');
  assert.equal((await counts(c)).n, 220);
});

test('repair adds 54001 once under the renamed parent, and enabling right-of-use does not duplicate it', async () => {
  const c = await company('REPAIR', oldId);
  assert.equal(await idOf(c, '54001'), undefined);
  assert.equal((await counts(c)).n, 219);
  const parent = await idOf(c, '54');
  await T(c, (t) => A.addDefinition(t, c, parent!.id, { code: '54X', name: 'مصروفات تشغيل معدلة', valid_from: '2026-02-01' }));
  await T(c, (t) => A.createAccount(t, c, {
    parent_id: parent!.id, code: '54999', name: 'إيجارات مصروفة', is_group: false, nature: 'debit', closing: 'temporary',
    start_date: '2026-01-01', presentation: { type: 'fixed', line: 31 },
  }));
  const beforeEntries = await entries(c);
  const added = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(added.status, 'added');
  const rent = await idOf(c, '54001');
  assert.equal(rent?.parent_id, parent!.id);
  assert.equal(rent?.template_origin, 'fabric-trading@2.1.0:54001');
  assert.ok(await idOf(c, '54999'));
  const second = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(second.status, 'present');
  assert.equal(second.account_id, rent!.id);
  assert.equal(await entries(c), beforeEntries);
  await T(c, (t) => A.addDefinition(t, c, rent!.id, { code: '54001-X', name: 'إيجار المكتب', valid_from: '2026-03-01' }));
  const kept = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(kept.status, 'present');
  assert.equal(kept.account_id, rent!.id);
  assert.equal(kept.code, '54001-X');
  assert.equal((await T(c, (t) => t.query(`select count(*)::int as n from accounts where template_origin like '%:54001'`))).rows[0].n, 1);
  assert.equal(await entries(c), beforeEntries);
});

test('turning on right-of-use later does not create a second 54001', async () => {
  const c = await company('ROU', oldId);
  const added = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(added.status, 'added');
  await T(c, (t) => TP.enableModules(t, c, ['rent']));
  assert.equal((await T(c, (t) => t.query(`select count(*)::int as n from accounts where template_origin like '%:54001'`))).rows[0].n, 1);
  for (const code of ROU) assert.ok(await idOf(c, code), code);
});

test('a custom account already using 54001 is reported and can be linked without a duplicate', async () => {
  const c = await company('CLASH', oldId);
  const parent = await idOf(c, '54');
  const custom = await T(c, (t) => A.createAccount(t, c, {
    parent_id: parent!.id, code: '54001', name: 'إيجار خاص', is_group: false, nature: 'debit', closing: 'temporary',
    start_date: '2026-01-01', presentation: { type: 'fixed', line: 31 },
  }));
  const clash = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(clash.status, 'conflict');
  assert.equal(clash.account_id, custom.id);
  assert.equal((await T(c, (t) => t.query(`select count(*)::int as n from account_definitions where code = '54001' and valid_to is null`))).rows[0].n, 1);
  const linked = await T(c, (t) => TP.repairRentExpense(t, c, { link_account_id: custom.id }));
  assert.equal(linked.status, 'linked');
  assert.equal((await idOf(c, '54001'))?.template_origin, 'fabric-trading@2.1.0:54001');
  const again = await T(c, (t) => TP.repairRentExpense(t, c));
  assert.equal(again.status, 'present');
  assert.equal((await counts(c)).postable, 163);
});

test('trial balance scope, zeros, levels and totals stay on posting accounts', async () => {
  const c = await company('TB', null);
  await T(c, (t) => TP.setManualChart(t, c));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  const pres = (line: number) => ({ type: 'fixed' as const, line });
  const group = (code: string, name: string, classification: string, parent?: number) => T(c, (t) => A.createAccount(t, c, {
    parent_id: parent ?? null, code, name, classification, is_group: true, start_date: '2026-01-01',
  }));
  const leaf = (code: string, name: string, classification: string, nature: 'debit' | 'credit', closing: 'permanent' | 'temporary', parent: number, line: number) => T(c, (t) => A.createAccount(t, c, {
    parent_id: parent, code, name, classification, is_group: false, nature, closing, start_date: '2026-01-01', presentation: pres(line),
  }));
  const assets = (await group('1', 'الأصول', 'asset')).id;
  const cash = (await leaf('11', 'الصندوق', 'asset', 'debit', 'permanent', assets, 1)).id;
  const tree = (await group('L1', 'شجرة', 'asset')).id;
  const short = (await leaf('S2', 'ورقة قصيرة', 'asset', 'debit', 'permanent', tree, 1)).id;
  const g2 = (await group('G2', 'فرع', 'asset', tree)).id;
  const g3 = (await group('G3', 'مستوى 3', 'asset', g2)).id;
  const g4 = (await group('G4', 'مستوى 4', 'asset', g3)).id;
  const g5 = (await group('G5', 'مستوى 5', 'asset', g4)).id;
  const deep = (await leaf('G6', 'ورقة عميقة', 'asset', 'debit', 'permanent', g5, 1)).id;
  const exp = (await group('5', 'المصروفات', 'expense')).id;
  const p = (await group('54', 'تشغيل', 'expense', exp)).id;
  const a = (await leaf('54010', 'مدين مئة', 'expense', 'debit', 'temporary', p, 31)).id;
  const b = (await leaf('54020', 'دائن ثلاثون', 'expense', 'credit', 'temporary', p, 31)).id;
  const zero = (await leaf('54030', 'بلا حركة', 'expense', 'debit', 'temporary', p, 31)).id;
  const both = (await leaf('54040', 'متعادل', 'expense', 'debit', 'temporary', p, 31)).id;
  const other = (await group('59', 'أخرى', 'expense', exp)).id;
  await leaf('59001', 'خارج المجموعة', 'expense', 'debit', 'temporary', other, 31);
  const post = (lines: { account_id: number; debit?: string; credit?: string }[]) => T(c, (t) => J.postEntry(t, c, {
    date: '2026-03-01', description: 'اختبار ميزان', purpose: 'normal', lines,
  }));
  await post([{ account_id: a, debit: '100' }, { account_id: cash, credit: '100' }]);
  await post([{ account_id: cash, debit: '30' }, { account_id: b, credit: '30' }]);
  await post([{ account_id: both, debit: '10' }, { account_id: cash, credit: '10' }]);
  await post([{ account_id: cash, debit: '10' }, { account_id: both, credit: '10' }]);
  await post([{ account_id: short, debit: '5' }, { account_id: cash, credit: '5' }]);
  await post([{ account_id: deep, debit: '7' }, { account_id: cash, credit: '7' }]);
  await T(c, (t) => A.setStopDate(t, c, short, '2026-06-01', 'إيقاف بعد الحركة'));
  await T(c, (t) => A.addDefinition(t, c, deep, { code: 'ZZ9', name: 'ورقة بغير بادئة الأب', valid_from: '2026-04-01' }));
  const range = { from: '2026-01-01', to: '2026-12-31', mode: 'raw' as const };
  const hidden = await T(c, (t) => B.trialBalance(t, c, range));
  const shown = await T(c, (t) => B.trialBalance(t, c, { ...range, include_zero: true }));
  assert.equal(hidden.rows.some((r) => r.account_id === zero), false);
  assert.equal(shown.rows.some((r) => r.account_id === zero), true);
  assert.deepEqual(hidden.totals, shown.totals);
  const flat = hidden.rows.find((r) => r.account_id === both);
  assert.equal(flat?.debit, '10.00');
  assert.equal(flat?.credit, '10.00');
  assert.equal(flat?.closing_debit, '0.00');
  const stopped = hidden.rows.find((r) => r.account_id === short);
  assert.equal(stopped?.debit, '5.00');
  const parent = hidden.rows.find((r) => r.account_id === p);
  assert.equal(parent?.closing_debit, '100.00');
  assert.equal(parent?.closing_credit, '30.00');
  assert.equal(parent?.net, '70.00');
  assert.equal(parent?.net_side, 'مدين');
  const scoped = await T(c, (t) => B.trialBalance(t, c, { ...range, group_id: p, view: 'leaves' }));
  assert.deepEqual(scoped.rows.map((r) => r.code).sort(), ['54010', '54020', '54040']);
  assert.equal(scoped.totals.closing_debit, '100.00');
  assert.equal(scoped.totals.closing_credit, '30.00');
  const deepGroup = await T(c, (t) => B.trialBalance(t, c, { ...range, group_id: g2, view: 'leaves' }));
  assert.deepEqual(deepGroup.rows.map((r) => r.code), ['ZZ9']);
  assert.equal(deepGroup.totals.debit, '7.00');
  assert.equal(hidden.level_max, 6);
  const leaves = await T(c, (t) => B.trialBalance(t, c, { ...range, view: 'leaves' }));
  const upto = await T(c, (t) => B.trialBalance(t, c, { ...range, view: 'upto', level: 2 }));
  const exact = await T(c, (t) => B.trialBalance(t, c, { ...range, view: 'level', level: 4 }));
  assert.deepEqual(leaves.totals, upto.totals);
  assert.deepEqual(leaves.totals, exact.totals);
  assert.equal(exact.rows.some((r) => r.code === 'ZZ9'), false);
  const shortRow = exact.rows.find((r) => r.account_id === short);
  assert.equal(shortRow?.short_leaf, true);
  assert.equal(shortRow?.debit, '5.00');
  assert.equal(exact.level_min, 1);
  const above = await T(c, (t) => B.trialBalance(t, c, { ...range, group_id: g2, view: 'upto', level: 1 }));
  assert.equal(above.level, 2);
  assert.ok(above.rows.some((r) => r.account_id === g2));
  const frozen = await T(c, (t) => SN.freeze(t, c, {
    report_type: 'trial_balance', purpose: 'اختبار العرض',
    params: { ...range, view: 'level', level: 4, include_zero: false, group_id: null },
  }), { serializable: true });
  assert.deepEqual(frozen.content.rows.map((r: any) => r.account_id), exact.rows.map((r) => r.account_id));
  assert.deepEqual(frozen.content.totals, exact.totals);
});
