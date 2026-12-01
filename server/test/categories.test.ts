// Item categories (handoff step 2 of 4): server side of CAT-01..CAT-16. Organisation only — no account or balance.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_cats_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-cats-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const M = await import('../src/trader/masters.ts');
const CAT = await import('../src/trader/categories.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return c;
}
const make = (c: Ctx, input: any) => T(c, (t) => CAT.createCategory(t, c, input));
const item = (c: Ctx, code: string, extra: any = {}) => T(c, (t) => M.saveItem(t, c, { code, name_ar: `صنف ${code}`, units: [{ name: 'متر', factor: 1, is_default: true }], ...extra }));
const money = (c: Ctx) => T(c, async (t) => (await t.query(`select (select count(*) from journal_entries)::int as e, (select count(*) from journal_lines)::int as l,
  (select coalesce(sum(qty_milli),0)::text from item_stock) as q, (select count(*) from accounts)::int as a`)).rows[0]);

describe('تصنيفات الأصناف', () => {
  test('CAT-01/02/03/06 suggested code, required name, the 60/160/2000 limits, an empty description, no reason', async () => {
    const c = await company('CT1');
    assert.equal((await T(c, (t) => CAT.blankCategory(t, c)) as any).code, 'CAT-0001');
    await assert.rejects(make(c, { code: '  ', name: 'أ' }), /أدخل رمز التصنيف/);
    await assert.rejects(make(c, { code: 'X', name: '   ' }), /أدخل اسم التصنيف/);
    const ok: any = await make(c, { code: 'C'.repeat(60), name: 'ن'.repeat(160), description: 'و'.repeat(2000) });
    assert.deepEqual([ok.category.version, ok.category.active, ok.category.product_count], [1, true, 0]);
    await assert.rejects(make(c, { code: 'C'.repeat(61), name: 'ب' }), /60/);
    await assert.rejects(make(c, { code: 'Y', name: 'ن'.repeat(161) }), /160/);
    await assert.rejects(make(c, { code: 'Z', name: 'ج', description: 'و'.repeat(2001) }), /2000/);
    await assert.rejects(make(c, { code: 'A\u0007', name: 'د' }), /محارف تحكم/);
    const blank: any = await make(c, { code: '  CAT-0001 ', name: ' أقمشة  رجالية ', description: '' });
    assert.deepEqual([blank.category.code, blank.category.name, blank.category.description], ['CAT-0001', 'أقمشة  رجالية', null]);
    assert.equal((await T(c, (t) => CAT.blankCategory(t, c)) as any).code, 'CAT-0002', 'the suggestion skips used codes');
  });

  test('CAT-04 duplicates after NFKC, case and spaces are refused, also when two saves race', async () => {
    const c = await company('CT2');
    await make(c, { code: 'Men', name: 'أقمشة رجالية' });
    await assert.rejects(make(c, { code: 'MEN', name: 'أخرى' }), /رمز التصنيف مستخدم/);
    await assert.rejects(make(c, { code: 'Ｍｅｎ', name: 'أخرى' }), /رمز التصنيف مستخدم/, 'full-width letters fold by NFKC');
    await assert.rejects(make(c, { code: 'N1', name: 'أقمشة   رجالية' }), /اسم التصنيف مستخدم/);
    const race = await Promise.allSettled([make(c, { code: 'R1', name: 'سباق' }), make(c, { code: 'r1', name: 'سباق آخر' })]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  });

  test('CAT-05/12 name and description change; the code does not; a stale version is refused with nothing written', async () => {
    const c = await company('CT3');
    const k: any = await make(c, { code: 'K1', name: 'قديم' });
    const v2: any = await T(c, (t) => CAT.updateCategory(t, c, k.category.id, { name: 'جديد', description: 'وصف', version: 1 }));
    assert.deepEqual([v2.category.name, v2.category.description, v2.category.version, v2.category.code], ['جديد', 'وصف', 2, 'K1']);
    await assert.rejects(T(c, (t) => CAT.updateCategory(t, c, k.category.id, { code: 'K2', name: 'جديد', version: 2 })), /ثابت/);
    await assert.rejects(T(c, (t) => CAT.updateCategory(t, c, k.category.id, { name: 'ثالث', version: 1 })), /أعد قراءة/);
    assert.equal((await T(c, (t) => CAT.readCategory(t, c, k.category.id)) as any).category.name, 'جديد');
    const log = (await T(c, (t) => t.query(`select before->>'name' as b, after->>'name' as a, user_id, reason from audit_log where action = 'category.update'`))).rows[0];
    assert.deepEqual([log.b, log.a, log.user_id, log.reason], ['قديم', 'جديد', c.userId, null]);
  });

  test('CAT-07/08/09/10/14 stopping keeps links and counts; a card keeps its stopped category; new links are refused; reactivation; no money moves', async () => {
    const c = await company('CT4');
    const before = await money(c);
    const k: any = await make(c, { code: 'K1', name: 'أقمشة' });
    const a = await item(c, 'A1', { category_id: k.category.id });
    await item(c, 'A2', { category_id: k.category.id });
    let list: any = await T(c, (t) => CAT.listCategories(t, c));
    assert.deepEqual([list.rows[0].product_count, list.stats.linked], [2, 2]);
    const stopped: any = await T(c, (t) => CAT.updateCategory(t, c, k.category.id, { active: false, version: 1 }));
    assert.equal(stopped.category.product_count, 2, 'links and counts stay');
    const edited = await T(c, (t) => M.saveItem(t, c, { name_ar: 'صنف معدل', category_id: k.category.id, units: [{ name: 'متر', factor: 1, is_default: true }] }, a.id));
    assert.ok(edited);
    await T(c, (t) => M.saveItem(t, c, { name_ar: 'صنف معدل مرة', units: [{ name: 'متر', factor: 1, is_default: true }] }, a.id));
    assert.equal((await T(c, (t) => M.getItem(t, c, a.id)) as any).category_id, k.category.id, 'not sent: the card keeps its category');
    await assert.rejects(item(c, 'B1', { category_id: k.category.id }), /موقوف/);
    await assert.rejects(item(c, 'B2', { category_id: 999999 }), /غير موجود/);
    await T(c, (t) => CAT.updateCategory(t, c, k.category.id, { active: true, version: 2 }));
    await item(c, 'B3', { category_id: k.category.id });
    list = await T(c, (t) => CAT.listCategories(t, c));
    assert.deepEqual([list.rows.length, list.rows[0].product_count], [1, 3]);
    const filtered = await T(c, (t) => M.listItems(t, c, '', k.category.id));
    assert.deepEqual(filtered.map((r: any) => r.code).sort(), ['A1', 'A2', 'B3']);
    assert.deepEqual(await money(c), before, 'no entry, no stock, no account from categories');
  });

  test('CAT-09 search folds Arabic spelling and covers the description; the status filter works', async () => {
    const c = await company('CT5');
    await make(c, { code: 'K1', name: 'أقمشة مفروشات', description: 'ستائر وكنب' });
    const k2: any = await make(c, { code: 'K2', name: 'خدمات الشحن' });
    await T(c, (t) => CAT.updateCategory(t, c, k2.category.id, { active: false, version: 1 }));
    const codes = async (q: any) => (await T(c, (t) => CAT.listCategories(t, c, q)) as any).rows.map((r: any) => r.code);
    assert.deepEqual(await codes({ q: 'اقمشه' }), ['K1']);
    assert.deepEqual(await codes({ q: 'كنب' }), ['K1']);
    assert.deepEqual(await codes({ q: 'k2' }), ['K2']);
    assert.deepEqual(await codes({ status: 'stopped' }), ['K2']);
    assert.deepEqual(await codes({ status: 'active' }), ['K1']);
  });

  test('CAT-15/16 rights and company bounds; the sample load adds once, keeps user edits and reports clashes', async () => {
    const c = await company('CT6');
    const other = await company('CT6B');
    const k: any = await make(c, { code: 'K1', name: 'خاص' });
    await assert.rejects(T(other, (t) => CAT.readCategory(t, other, k.category.id)), /غير موجود/);
    const viewer: Ctx = { ...c, role: 'employee', grants: ['view'] };
    await T(viewer, (t) => CAT.listCategories(t, viewer));
    await assert.rejects(T(viewer, (t) => CAT.createCategory(t, viewer, { code: 'V', name: 'v' })), /صلاحية/);
    await assert.rejects(T(viewer, (t) => CAT.loadDemo(t, viewer)), /صلاحية/);
    await make(c, { code: 'X9', name: 'أقمشة مفروشات' });
    const before = await money(c);
    const first: any = await T(c, (t) => CAT.loadDemo(t, c));
    assert.deepEqual([first.added.filter((x: string) => x.startsWith('D-CAT')).length, first.conflicts.length, first.skipped.length, first.added.filter((x: string) => x.startsWith('D-SRV')).length], [3, 1, 0, 3]);
    const mine = (await T(c, (t) => t.query(`select id, version from item_categories where demo_key = 'DEMO-CAT-001'`))).rows[0];
    await T(c, (t) => CAT.updateCategory(t, c, mine.id, { name: 'رجالي (عدلته)', version: mine.version }));
    const second: any = await T(c, (t) => CAT.loadDemo(t, c));
    assert.equal(second.added.length, 0);
    assert.equal((await T(c, (t) => CAT.readCategory(t, c, mine.id)) as any).category.name, 'رجالي (عدلته)', 'a reload never overwrites');
    const counts = (await T(c, (t) => t.query(`select (select count(*) from item_categories where demo_key is not null)::int as k, (select count(*) from items where code like 'D-FAB-%')::int as i`))).rows[0];
    assert.deepEqual(counts, { k: 3, i: 4 });
    const after = await money(c);
    assert.deepEqual([after.e, after.l, after.q, after.a], [before.e, before.l, before.q, before.a], 'samples carry no balance or entry');
    assert.equal(CAT.DEMO.set, 'daftar-catalog-demo-v1');
  });
});
