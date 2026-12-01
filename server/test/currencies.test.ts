// Settings → foreign currencies (handoff «قائمة العملات وإضافة عملة» v1.0, CUR-01..CUR-23, server side).
// Rates are typed by hand: rate and effective date only, SAR for one foreign unit. Saving posts nothing.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_currencies_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-currencies-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const { fabricTemplateContent } = await import('../src/core/template-fabric.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const A = await import('../src/core/accounts.ts');
const CUR = await import('../src/trader/currencies.ts');
const PUR = await import('../src/trader/purchasing.ts');
const { today } = await import('../src/core/audit.ts');
const { buildApp } = await import('../src/http/app.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, chart253 = 0, chart157 = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  chart253 = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
  chart157 = (await platformTx((t) => TP.publishTemplate(t, adminId, fabricTemplateContent()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

type Co = Ctx & { username: string };
async function company(code: string, tpl = chart253): Promise<Co> {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const username = `${code.toLowerCase()}-mgr`;
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username, password: pw }));
  const c: Co = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web', username };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return c;
}
const acct = async (c: Ctx, code: string) => (await T(c, (t) => t.query(
  `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`,
  [c.companyId, code]))).rows[0]?.id as number | undefined;
const employee = (c: Ctx, grants: string[]): Ctx => ({ ...c, role: 'employee', grants });
const usd = (extra: Record<string, unknown> = {}) => ({ code: 'USD', rate: '3.75', effective_date: '2026-10-01', ...extra });
const counts = (c: Ctx) => T(c, async (t) => (await t.query(
  `select (select count(*) from journal_entries where company_id = $1)::int as entries,
          (select count(*) from journal_lines where company_id = $1)::int as lines,
          (select count(*) from stock_events where company_id = $1)::int as stock,
          (select count(*) from pur_documents where company_id = $1)::int as docs`, [c.companyId])).rows[0]);

describe('العملات الأجنبية — الخادم', () => {
  test('CUR-01 a new company shows SAR as base at 1 and no seeded foreign currencies or rates', async () => {
    const c = await company('CU1');
    const list = await T(c, (t) => CUR.listCurrencies(t, c));
    assert.deepEqual(list.rows.map((r: any) => [r.code, r.base, r.rate, r.gain_account]), [['SAR', true, '1.00000000', null]]);
    assert.equal(list.base.code, 'SAR');
    const rates = await T(c, (t) => t.query('select count(*)::int as n from currency_rates'));
    assert.equal(rates.rows[0].n, 0);
  });

  test('CUR-02/03/11/23 USD at 3.75 makes one currency, one rate, the 44002/57001 identities, and posts nothing', async () => {
    const c = await company('CU2');
    const before = await counts(c);
    const r: any = await T(c, (t) => CUR.createCurrency(t, c, usd()));
    assert.equal(r.currency.code, 'USD');
    assert.equal(r.currency.decimals, 2);
    assert.equal(r.current.rate, '3.75000000');
    assert.equal(r.current.effective_date, '2026-10-01');
    assert.equal(r.link.gain_account.id, await acct(c, '44002'));
    assert.equal(r.link.loss_account.id, await acct(c, '57001'));
    assert.equal(r.link.gain_account.code, '44002');
    const rows = await T(c, (t) => t.query(`select (select count(*) from currencies)::int as cur, (select count(*) from currency_rates)::int as rates, (select count(*) from currency_links)::int as links`));
    assert.deepEqual(rows.rows[0], { cur: 1, rates: 1, links: 1 });
    // CUR-03: the rate row has no source, attachment or reason column, and the save took none
    const cols = await T(c, (t) => t.query(`select column_name from information_schema.columns where table_name = 'currency_rates' order by ordinal_position`));
    assert.deepEqual(cols.rows.map((x: any) => x.column_name), ['id', 'company_id', 'currency_id', 'rate', 'effective_date', 'created_by', 'created_at']);
    assert.deepEqual(await counts(c), before);
    const list = await T(c, (t) => CUR.listCurrencies(t, c));
    const row = list.rows.find((x: any) => x.code === 'USD');
    assert.equal(row.rate, '3.75000000');
    assert.equal(row.rate_date, '2026-10-01');
    assert.equal(row.setup_issue, false);
  });

  test('CUR-04/05 duplicates in any case and SAR are refused, in the module and over HTTP', async () => {
    const c = await company('CU4');
    await T(c, (t) => CUR.createCurrency(t, c, usd()));
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd({ code: 'usd' }))), /هذه العملة موجودة بالفعل/);
    await T(c, (t) => CUR.setStatus(t, c, 'USD', { status: 'suspended', version: 1 }));
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd())), /موجودة بالفعل/);
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd({ code: 'SAR', rate: '1' }))), /الريال السعودي هو العملة الأساسية/);
    await assert.rejects(T(c, (t) => CUR.setStatus(t, c, 'SAR', { status: 'suspended', version: 1 })), /لا تقبل الإيقاف/);
    await assert.rejects(T(c, (t) => CUR.addRate(t, c, 'SAR', { rate: '2', effective_date: '2026-10-01', version: 1 })), /1/);
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd({ code: 'XYZ' }))), /اختر العملة/);
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd({ code: '' }))), /اختر العملة/);
    const app = buildApp();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: c.username, password: pw } });
    const cookie = login.cookies.map((k: any) => `${k.name}=${k.value}`).join('; ');
    const res = await app.inject({ method: 'POST', url: '/api/currencies', headers: { cookie, 'x-company-id': String(c.companyId) }, payload: usd({ code: 'Usd' }) });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /موجودة بالفعل/);
    const n = await T(c, (t) => t.query(`select count(*)::int as n from currencies where code = 'USD'`));
    assert.equal(n.rows[0].n, 1);
    await app.close();
  });

  test('CUR-06/07/08 the rate is positive, at most eight places, never rounded, and Arabic digits read as typed', () => {
    for (const bad of ['', '   ', '0', '0.00', '-3.75', '-0']) assert.throws(() => CUR.parseRate(bad), /أكبر من صفر/, bad);
    for (const bad of ['abc', 'NaN', 'Infinity', '1e3', '3.7.5', '3,75', '1,000.5', '3٬750', '3.']) assert.throws(() => CUR.parseRate(bad), /رقميًا واضحًا/, bad);
    assert.throws(() => CUR.parseRate('0.123456789'), /ثماني منازل/);
    assert.equal(CUR.parseRate('0.12345678'), '0.12345678');
    assert.equal(CUR.parseRate('٣٫٧٥'), '3.75000000');
    assert.equal(CUR.parseRate('٣.٧٥'), '3.75000000');
    assert.equal(CUR.parseRate('.5'), '0.50000000');
    assert.equal(CUR.parseRate('007.1'), '7.10000000');
  });

  test('CUR-07 a rate with eight places is kept exactly; a ninth place is refused with nothing saved', async () => {
    const c = await company('CU7');
    const r: any = await T(c, (t) => CUR.createCurrency(t, c, { code: 'JPY', rate: '0.02512345', effective_date: '2026-10-01' }));
    assert.equal(r.current.rate, '0.02512345');
    assert.equal(r.currency.decimals, 0);
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, { code: 'EUR', rate: '4.123456789', effective_date: '2026-10-01' })), /ثماني منازل/);
    const n = await T(c, (t) => t.query(`select count(*)::int as n from currencies where code = 'EUR'`));
    assert.equal(n.rows[0].n, 0);
  });

  test('CUR-10 a missing or impossible effective date is refused', async () => {
    const c = await company('CU10');
    for (const d of ['', '2026-02-30', '18/10/2026', undefined])
      await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd({ effective_date: d }))), /حدد تاريخ سريان صحيحًا/);
  });

  test('CUR-12/13 the choices follow the live chart: new eligible accounts appear; groups, assets, liabilities, stopped and foreign ones are refused', async () => {
    const c = await company('CU12');
    const other = await company('CU12B');
    const parent44 = await acct(c, '44');
    const added = await T(c, (t) => A.createAccount(t, c, { parent_id: parent44, code: '44099', name: 'مكاسب عملة إضافية', is_group: false, nature: 'credit', closing: 'temporary', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 } }));
    const choices: any = await T(c, (t) => CUR.accountChoices(t, c));
    assert.ok(choices.gain.some((a: any) => a.id === added.id && a.code === '44099' && /44/.test(a.path)));
    assert.ok(!choices.loss.some((a: any) => a.id === added.id));
    assert.ok(!choices.gain.some((a: any) => a.id === parent44), 'a group is context, not a choice');
    assert.equal(choices.defaults.gain.code, '44002');
    assert.equal(choices.defaults.loss.code, '57001');
    // the new eligible account can be saved as the gain link by the manager
    const r: any = await T(c, (t) => CUR.createCurrency(t, c, usd({ gain_account_id: added.id })));
    assert.equal(r.link.gain_account.id, added.id);
    const refuse = async (side: 'gain_account_id' | 'loss_account_id', id: number | undefined, code: string) =>
      assert.rejects(T(c, (t) => CUR.createCurrency(t, c, { code, rate: '1.2', effective_date: '2026-10-01', [side]: id })), /غير متاح لهذا الربط/);
    await refuse('gain_account_id', parent44, 'EUR');
    await refuse('gain_account_id', await acct(c, '57001'), 'EUR');
    await refuse('loss_account_id', await acct(c, '44002'), 'EUR');
    await refuse('gain_account_id', await acct(c, '111201'), 'EUR');
    await refuse('loss_account_id', await acct(c, '2110102'), 'EUR');
    await refuse('gain_account_id', await acct(other, '44002'), 'EUR');
    await T(c, (t) => A.setStopDate(t, c, added.id, '2026-01-02'));
    await refuse('gain_account_id', added.id, 'EUR');
    const n = await T(c, (t) => t.query(`select count(*)::int as n from currencies where code = 'EUR'`));
    assert.equal(n.rows[0].n, 0);
  });

  test('CUR-14 an account stopped after the form opened is refused at save, with no silent substitute', async () => {
    const c = await company('CU14');
    const opened: any = await T(c, (t) => CUR.accountChoices(t, c));
    const gain = opened.defaults.gain.id;
    await T(c, (t) => A.setStopDate(t, c, gain, '2026-01-02'));
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd({ gain_account_id: gain }))), /غير متاح لهذا الربط/);
    // without a choice there is no valid default left either; nothing is created or renumbered
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd())), /يلزم تحديد حساب مكاسب فروق العملة من شجرة الحسابات/);
    const n = await T(c, (t) => t.query(`select (select count(*) from currencies)::int as cur, (select count(*) from accounts)::int as accounts`));
    assert.equal(n.rows[0].cur, 0);
  });

  test('CUR-15 a company whose chart has no 44002/57001 is asked to pick; no account is created or renumbered', async () => {
    const c = await company('CU15', chart157);
    assert.equal(await acct(c, '44002'), undefined);
    const accountsBefore = (await T(c, (t) => t.query('select count(*)::int as n from accounts'))).rows[0].n;
    const choices: any = await T(c, (t) => CUR.accountChoices(t, c));
    assert.equal(choices.defaults.gain, null);
    assert.equal(choices.defaults.loss, null);
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, usd())), /يلزم تحديد حساب مكاسب فروق العملة من شجرة الحسابات/);
    const r: any = await T(c, (t) => CUR.createCurrency(t, c, usd({ gain_account_id: choices.gain[0].id, loss_account_id: choices.loss[0].id })));
    assert.equal(r.link.gain_account.id, choices.gain[0].id);
    assert.equal((await T(c, (t) => t.query('select count(*)::int as n from accounts'))).rows[0].n, accountsBefore);
    // an existing company's own approved fx link (the dated role binding) is the default, not a guessed code
    await T(c, (t) => PUR.bindRole(t, c, { role_key: 'fx_gain', account_id: choices.gain[1].id, date: '2026-01-01' }));
    await T(c, (t) => PUR.bindRole(t, c, { role_key: 'fx_loss', account_id: choices.loss[1].id, date: '2026-01-01' }));
    const bound: any = await T(c, (t) => CUR.accountChoices(t, c));
    assert.equal(bound.defaults.gain.id, choices.gain[1].id);
    assert.equal(bound.defaults.loss.id, choices.loss[1].id);
    const eur: any = await T(c, (t) => CUR.createCurrency(t, c, { code: 'EUR', rate: '4.2', effective_date: '2026-10-01' }));
    assert.deepEqual([eur.link.gain_account.id, eur.link.loss_account.id], [choices.gain[1].id, choices.loss[1].id]);
  });

  test('CUR-16/17 a repeated request returns the first result; a failing save leaves nothing behind', async () => {
    const c = await company('CU16');
    const first: any = await T(c, (t) => CUR.createCurrency(t, c, usd({ request_id: 'req-1' })));
    const again: any = await T(c, (t) => CUR.createCurrency(t, c, usd({ request_id: 'req-1' })));
    assert.equal(again.replayed, true);
    assert.equal(again.currency.id, first.currency.id);
    const [a, b2] = await Promise.allSettled([
      T(c, (t) => CUR.createCurrency(t, c, { code: 'EUR', rate: '4.1', effective_date: '2026-10-01', request_id: 'req-2' })),
      T(c, (t) => CUR.createCurrency(t, c, { code: 'EUR', rate: '4.1', effective_date: '2026-10-01', request_id: 'req-2' })),
    ]);
    assert.ok(a.status === 'fulfilled' || b2.status === 'fulfilled');
    const rows = await T(c, (t) => t.query(`select code, (select count(*) from currency_rates r where r.currency_id = cu.id)::int as rates from currencies cu order by code`));
    assert.deepEqual(rows.rows, [{ code: 'EUR', rates: 1 }, { code: 'USD', rates: 1 }]);
    // CUR-17: the link step fails after the currency and rate inserts would have run → none of them stay
    await assert.rejects(T(c, (t) => CUR.createCurrency(t, c, { code: 'GBP', rate: '4.9', effective_date: '2026-10-01', loss_account_id: 999999 })), /غير متاح/);
    const gbp = await T(c, (t) => t.query(`select count(*)::int as n from currencies where code = 'GBP'`));
    assert.equal(gbp.rows[0].n, 0);
  });

  test('CUR-18 rights are enforced by the server: view, manage, and link', async () => {
    const c = await company('CU18');
    const viewer = employee(c, ['view']);
    const keeper = employee(c, ['view', 'chart']);
    await assert.rejects(T(viewer, (t) => CUR.createCurrency(t, viewer, usd())), /لا تملك صلاحية/);
    await T(viewer, (t) => CUR.listCurrencies(t, viewer));
    const made: any = await T(keeper, (t) => CUR.createCurrency(t, keeper, usd()));
    assert.equal(made.can.link, false);
    const choices: any = await T(c, (t) => CUR.accountChoices(t, c));
    const alt = choices.gain.find((a: any) => a.code !== '44002');
    if (alt) await assert.rejects(T(keeper, (t) => CUR.createCurrency(t, keeper, { code: 'EUR', rate: '4', effective_date: '2026-10-01', gain_account_id: alt.id })), /لمدير الشركة/);
    await assert.rejects(T(keeper, (t) => CUR.changeLink(t, keeper, 'USD', { gain_account_id: choices.defaults.gain.id, loss_account_id: choices.defaults.loss.id, effective_from: '2026-11-01', reason: 'x', version: 1 })), /لمدير الشركة/);
    await assert.rejects(T(viewer, (t) => CUR.addRate(t, viewer, 'USD', { rate: '3.76', effective_date: '2026-10-02', version: 1 })), /لا تملك صلاحية/);
    await assert.rejects(T(viewer, (t) => CUR.setStatus(t, viewer, 'USD', { status: 'suspended', version: 1 })), /لا تملك صلاحية/);
    const nothing = employee(c, []);
    await assert.rejects(T(nothing, (t) => CUR.listCurrencies(t, nothing)), /لا تملك صلاحية/);
  });

  test('CUR-19 a future rate is scheduled, not today\'s; a correction keeps the old version and becomes the one suggested', async () => {
    const c = await company('CU19');
    const on = today();
    const future = `${Number(on.slice(0, 4)) + 1}-01-15`;
    let r: any = await T(c, (t) => CUR.createCurrency(t, c, usd({ effective_date: '2026-01-01' })));
    r = await T(c, (t) => CUR.addRate(t, c, 'USD', { rate: '3.80', effective_date: future, version: r.currency.version }));
    assert.equal(r.current.rate, '3.75000000');
    assert.equal(r.scheduled.effective_date, future);
    const list = await T(c, (t) => CUR.listCurrencies(t, c));
    assert.equal(list.rows.find((x: any) => x.code === 'USD').rate, '3.75000000');
    assert.equal(list.rows.find((x: any) => x.code === 'USD').scheduled_date, future);
    r = await T(c, (t) => CUR.addRate(t, c, 'USD', { rate: '3.7501', effective_date: '2026-01-01', version: r.currency.version }));
    assert.equal(r.corrected, true);
    assert.equal(r.current.rate, '3.75010000');
    const jan = r.rates.filter((x: any) => x.effective_date === '2026-01-01');
    assert.deepEqual(jan.map((x: any) => [x.rate, x.current_version, x.corrected]), [['3.75010000', true, true], ['3.75000000', false, true]]);
    // rows are evidence: they cannot be edited or removed in place
    await assert.rejects(T(c, (t) => t.query(`update currency_rates set rate = 9 where company_id = $1`, [c.companyId])));
    // §7.1: the suggestion is the newest on or before the document date, never a future rate or a default 1
    const s1: any = await T(c, (t) => CUR.suggestRate(t, c, 'USD', '2026-06-30'));
    assert.deepEqual([s1.rate, s1.effective_date, s1.exact], ['3.75010000', '2026-01-01', false]);
    assert.equal(await T(c, (t) => CUR.suggestRate(t, c, 'USD', '2025-12-31')), null);
  });

  test('CUR-20 two people saving the same record: the second is told to refresh, nothing is overwritten', async () => {
    const c = await company('CU20');
    const r: any = await T(c, (t) => CUR.createCurrency(t, c, usd()));
    const v = r.currency.version;
    await T(c, (t) => CUR.addRate(t, c, 'USD', { rate: '3.76', effective_date: '2026-10-02', version: v }));
    await assert.rejects(T(c, (t) => CUR.addRate(t, c, 'USD', { rate: '3.77', effective_date: '2026-10-02', version: v })), /تغيرت البيانات بواسطة مستخدم آخر/);
    await assert.rejects(T(c, (t) => CUR.setStatus(t, c, 'USD', { status: 'suspended', version: v })), /تغيرت البيانات/);
    await assert.rejects(T(c, (t) => CUR.setStatus(t, c, 'USD', { status: 'suspended' })), /تغيرت البيانات/);
    const rates = await T(c, (t) => t.query(`select rate::text from currency_rates where effective_date = '2026-10-02'`));
    assert.deepEqual(rates.rows.map((x: any) => x.rate), ['3.76000000']);
  });

  test('CUR-21 search tolerates case and Arabic digits; the status filter and SAR row behave', async () => {
    const c = await company('CU21');
    await T(c, (t) => CUR.createCurrency(t, c, usd()));
    const eur: any = await T(c, (t) => CUR.createCurrency(t, c, { code: 'EUR', rate: '4.1', effective_date: '2026-10-01' }));
    await T(c, (t) => CUR.setStatus(t, c, 'EUR', { status: 'suspended', version: eur.currency.version }));
    const codes = async (q: Record<string, string>) => (await T(c, (t) => CUR.listCurrencies(t, c, q))).rows.map((r: any) => r.code);
    assert.deepEqual(await codes({ q: 'usd' }), ['USD']);
    assert.deepEqual(await codes({ q: 'دولار' }), ['USD']);
    assert.deepEqual(await codes({ q: 'euro' }), ['EUR']);
    assert.deepEqual(await codes({ status: 'suspended' }), ['EUR']);
    assert.deepEqual(await codes({ status: 'active' }), ['SAR', 'USD']);
    assert.deepEqual(await codes({}), ['SAR', 'EUR', 'USD']);
    assert.deepEqual(await codes({ q: 'riyal' }), ['SAR']);
    assert.deepEqual(await codes({ q: 'zzz' }), []);
  });

  test('§5–6 link change is dated and keeps history; suspension stops nothing old; reactivation checks the links', async () => {
    const c = await company('CU22');
    const before = await counts(c);
    let r: any = await T(c, (t) => CUR.createCurrency(t, c, usd()));
    const parent57 = await acct(c, '57');
    const alt = await T(c, (t) => A.createAccount(t, c, { parent_id: parent57, code: '57099', name: 'خسائر عملة أخرى', is_group: false, nature: 'debit', closing: 'temporary', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 } }));
    const gain = r.link.gain_account.id;
    await assert.rejects(T(c, (t) => CUR.changeLink(t, c, 'USD', { gain_account_id: gain, loss_account_id: alt.id, effective_from: '2026-12-01', version: r.currency.version })), /سبب تغيير الربط/);
    r = await T(c, (t) => CUR.changeLink(t, c, 'USD', { gain_account_id: gain, loss_account_id: alt.id, effective_from: '2026-12-01', reason: 'فصل خسائر الدولار', version: r.currency.version }));
    assert.equal(r.links.length, 2);
    assert.equal(r.link.loss_account.code, '57001', 'today the first link is still in force');
    assert.deepEqual(await T(c, (t) => CUR.linkFor(t, c, 'USD', '2026-12-05')), { gain_account_id: gain, loss_account_id: alt.id });
    await assert.rejects(T(c, (t) => CUR.changeLink(t, c, 'USD', { gain_account_id: gain, loss_account_id: alt.id, effective_from: '2026-11-01', reason: 'x', version: r.currency.version })), /بعده/);
    r = await T(c, (t) => CUR.setStatus(t, c, 'USD', { status: 'suspended', version: r.currency.version }));
    assert.equal(r.currency.status, 'suspended');
    assert.equal(r.rates.length, 1, 'rates stay visible');
    // a suspended currency still takes rates (needed to settle or revalue what is open)
    r = await T(c, (t) => CUR.addRate(t, c, 'USD', { rate: '3.74', effective_date: '2026-10-05', version: r.currency.version }));
    await T(c, (t) => A.setStopDate(t, c, gain, '2026-01-02'));
    await assert.rejects(T(c, (t) => CUR.setStatus(t, c, 'USD', { status: 'active', version: r.currency.version })), /غير متاح لهذا الربط/);
    const audit = await T(c, (t) => t.query(`select action from audit_log where entity = 'currency' order by id`));
    assert.deepEqual(audit.rows.map((x: any) => x.action), ['currency.create', 'currency.link', 'currency.suspend', 'currency.rate.add']);
    assert.deepEqual(await counts(c), before, 'no entry, line, stock event or document from any of it');
  });
});
