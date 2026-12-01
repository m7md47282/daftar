// Purchases → suppliers (handoff «قائمة الموردين وبطاقة إضافة مورد» v1.0), server side of SUP-01..SUP-55,
// plus the document hooks the card feeds: a stopped supplier, the branch scope, the card's accounts and its terms.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_suppliers_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-suppliers-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const { fabricTemplateContent } = await import('../src/core/template-fabric.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const A = await import('../src/core/accounts.ts');
const M = await import('../src/trader/masters.ts');
const SUP = await import('../src/trader/suppliers.ts');
const CUR = await import('../src/trader/currencies.ts');
const PUR = await import('../src/trader/purchasing.ts');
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

async function company(code: string, tpl = chart253): Promise<Ctx> {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return c;
}
const acct = async (c: Ctx, code: string) => (await T(c, (t) => t.query(
  `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`,
  [c.companyId, code]))).rows[0]?.id as number | undefined;
const employee = (c: Ctx, grants: string[], branchId: number | null = null): Ctx => ({ ...c, role: 'employee', grants, branchId });
const counts = (c: Ctx) => T(c, async (t) => (await t.query(
  `select (select count(*) from journal_entries where company_id = $1)::int as entries, (select count(*) from stock_events where company_id = $1)::int as stock`, [c.companyId])).rows[0]);
const make = (c: Ctx, extra: Record<string, unknown> = {}) => T(c, (t) => SUP.createSupplier(t, c, { name: 'مورد', reference: `R-${randomBytes(3).toString('hex')}`, ...extra } as any));

describe('الموردون — الخادم', () => {
  test('SUP-01/02/03 empty list, then a new card with only a name: VND001, local/SAR/2110101/11401, all branches, settings terms; missing data listed; nothing posted', async () => {
    const c = await company('SP1');
    const empty: any = await T(c, (t) => SUP.listSuppliers(t, c));
    assert.deepEqual([empty.total, empty.summary.total, empty.rows.length], [0, 0, 0]);
    const opts: any = await T(c, (t) => SUP.formOptions(t, c));
    assert.equal(opts.reference, 'VND001');
    assert.equal(opts.defaults.local.payables.code, '2110101');
    assert.equal(opts.defaults.foreign.payables.code, '2110102');
    assert.equal(opts.defaults.local.advance.code, '11401');
    const before = await counts(c);
    const r: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: opts.reference, name: 'مصنع النسيج' }));
    assert.deepEqual([r.card.reference, r.card.scope, r.card.currency, r.card.status, r.card.branch_access, r.card.terms_mode],
      ['VND001', 'local', 'SAR', 'active', 'all', 'settings']);
    assert.equal(r.accounts.payables.code, '2110101');
    assert.equal(r.accounts.advance.code, '11401');
    assert.ok(r.missing.some((m: any) => m.field === 'legal_name') && r.missing.some((m: any) => m.field === 'country'));
    assert.deepEqual(await counts(c), before, 'no entry, no stock, no opening balance');
    assert.equal(r.money.balance, '0.00');
    assert.equal((await T(c, (t) => SUP.formOptions(t, c)) as any).reference, 'VND002');
    assert.equal(r.account_log.length, 0, 'a default link needs no reason and makes no log row');
  });

  test('SUP-04/05/06 name and reference are required; the reference is unique in any case or spacing, also under a race', async () => {
    const c = await company('SP4');
    await assert.rejects(make(c, { name: '' }), /أدخل اسم عرض المورد/);
    await assert.rejects(make(c, { reference: ' ' }), /أدخل الرقم المرجعي/);
    await make(c, { reference: 'VND010' });
    await assert.rejects(make(c, { reference: ' vnd010 ' }), /الرقم المرجعي مستخدم لمورد آخر/);
    const race = await Promise.allSettled([make(c, { reference: 'VND011', name: 'أ' }), make(c, { reference: 'vnd011', name: 'ب' })]);
    assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
    const n = await T(c, (t) => t.query(`select count(*)::int as n from parties where upper(reference) = 'VND011'`));
    assert.equal(n.rows[0].n, 1);
  });

  test('SUP-07/08 a similar legal name or tax number warns with the match; the acknowledgement covers only that match', async () => {
    const c = await company('SP7');
    const first: any = await make(c, { legal_name: 'شركة الحرير المحدودة', tax_number: '300000000000003', vat_status: 'registered' });
    let err: any;
    try { await make(c, { legal_name: '  شركة   الحرير المحدودة ' }); } catch (e) { err = e; }
    assert.equal(err?.status, 409);
    assert.equal(err.details.duplicates[0].id, first.card.id);
    const ok: any = await make(c, { name: 'مورد آخر', legal_name: 'شركة الحرير المحدودة', ack: err.details.ack });
    assert.ok(ok.card.id);
    // a different match (now the tax number too) is a new warning: the old acknowledgement does not cover it
    await assert.rejects(make(c, { legal_name: 'شركة الحرير المحدودة', tax_number: '300000000000003', vat_status: 'registered', ack: err.details.ack }), /مشابهة/);
    // editing only a phone on a card that matches does not ask again
    await T(c, (t) => SUP.updateSupplier(t, c, ok.card.id, { phone: '0501234567', version: ok.card.version }));
  });

  test('SUP-09/10/11/13 names stay separate; every tab survives one save; text numbers keep zeros; Arabic digits are read', async () => {
    const c = await company('SP9');
    const r: any = await make(c, {
      reference: '٠٠٧', name: 'العرض', legal_name: 'القانوني', trade_name: 'التجاري', contact_name: 'أحمد',
      phone: '+966 ٠٥٠١٢٣٤٥٦٧', phone2: '0012 345', email: 'a@b.sa',
      address: { country: 'SA', city: 'جدة', street: 'الملك', building: '0123', postal_code: '01234' },
      bank: { name: 'بنك', iban: 'SA03 8000 0000 6080 1016 7519', account_number: '000123', currency: 'SAR', country: 'SA' },
      branch_access: 'all', custom_fields: [{ name: 'لون', value: 'أزرق' }], notes: 'سطر\nثانٍ',
    });
    const k = r.card;
    assert.deepEqual([k.reference, k.name, k.legal_name, k.trade_name, k.contact_name], ['007', 'العرض', 'القانوني', 'التجاري', 'أحمد']);
    assert.deepEqual([k.phone, k.phone2, k.address.building, k.address.postal_code, k.bank.account_number], ['+966 0501234567', '0012 345', '0123', '01234', '000123']);
    assert.equal(k.bank.iban, 'SA0380000000608010167519');
    assert.deepEqual(k.custom_fields, [{ name: 'لون', value: 'أزرق' }]);
    assert.equal(k.notes, 'سطر\nثانٍ');
  });

  test('SUP-12/41/42/43/45/51 typed values are checked: email, site, IBAN, SWIFT, Saudi formats; foreign numbers are not forced Saudi', async () => {
    const c = await company('SP12');
    const no = (extra: any, re: RegExp) => assert.rejects(make(c, extra), re);
    await no({ email: 'a@b' }, /البريد/);
    await no({ email2: 'x' }, /البريد/);
    await no({ website: 'www.x.com' }, /http/);
    await no({ phone: 'abc' }, /رقم الاتصال/);
    await no({ bank: { iban: 'SA0380000000608010167518' } }, /الآيبان/);
    await no({ bank: { swift: 'ABC' } }, /SWIFT/);
    await no({ tax_number: '123', address: { country: 'SA' } }, /الرقم الضريبي السعودي/);
    await no({ vat_status: 'unregistered', tax_number: '300000000000003' }, /غير مسجل/);
    await no({ address: { country: 'SA', building: '12' } }, /أربعة أرقام/);
    await no({ address: { country: 'SA', postal_code: '123' } }, /خمسة أرقام/);
    await no({ address: { country: 'XX' } }, /دولة/);
    await no({ custom_fields: [{ name: 'أ', value: '1' }, { name: ' أ ', value: '2' }] }, /مكرر/);
    await no({ custom_fields: [{ name: '', value: 'قيمة' }] }, /بلا اسم/);
    const foreign: any = await make(c, { scope: 'foreign', tax_number: 'DE123456789', vat_status: 'registered', address: { country: 'DE' },
      bank: { iban: 'DE89370400440532013000', swift: 'deutdeff', country: 'DE', currency: 'SAR', account_number: '0532013000' } });
    assert.equal(foreign.card.tax_number, 'DE123456789');
    assert.equal(foreign.card.bank.swift, 'DEUTDEFF');
  });

  test('SUP-14/15/47 a repeated request returns the first card; a failed linked-customer step leaves nothing; the customer is created once', async () => {
    const c = await company('SP14');
    const a: any = await make(c, { reference: 'VND100', request_id: 'rq-1', customer: { mode: 'create', name: 'عميل المورد' } });
    const again: any = await make(c, { reference: 'VND100', request_id: 'rq-1', customer: { mode: 'create', name: 'عميل المورد' } });
    assert.equal(again.replayed, true);
    assert.equal(again.card.id, a.card.id);
    const cust = await T(c, (t) => t.query(`select count(*)::int as n from parties where kind = 'customer' and name = 'عميل المورد'`));
    assert.equal(cust.rows[0].n, 1);
    assert.equal(a.customer.name, 'عميل المورد');
    // the foreign customer account is not enabled: the whole save fails, no supplier, no customer
    await assert.rejects(make(c, { reference: 'VND101', customer: { mode: 'create', name: 'عميل خارجي', scope: 'foreign' } }), /1120102/);
    const left = await T(c, (t) => t.query(`select (select count(*) from parties where reference = 'VND101')::int as s, (select count(*) from parties where name = 'عميل خارجي')::int as k`));
    assert.deepEqual(left.rows[0], { s: 0, k: 0 });
  });

  test('SUP-16 two people saving the same card: the second is told to review the newer one', async () => {
    const c = await company('SP16');
    const r: any = await make(c);
    await T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { name: 'أول', version: r.card.version }));
    await assert.rejects(T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { name: 'ثانٍ', version: r.card.version })), /تغيرت البطاقة بواسطة مستخدم آخر/);
    await assert.rejects(T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { name: 'ثالث' })), /تغيرت البطاقة/);
  });

  test('SUP-17/19 search by reference, names, phone, email, tax number with filters; activity and completeness are separate', async () => {
    const c = await company('SP17');
    await make(c, { reference: 'VND201', name: 'نسيج الشرق', phone: '0555', email: 'east@x.sa' });
    const done: any = await make(c, { reference: 'VND202', name: 'حرير الغرب', scope: 'foreign', legal_name: 'West Silk Ltd', vat_status: 'unregistered',
      address: { country: 'CN', city: 'Shanghai', street: 'Main' } });
    await T(c, (t) => SUP.setSupplierStatus(t, c, done.card.id, { status: 'stopped', version: done.card.version }));
    const ids = async (q: any) => (await T(c, (t) => SUP.listSuppliers(t, c, q)) as any).rows.map((r: any) => r.reference);
    assert.deepEqual(await ids({ q: 'vnd201' }), ['VND201']);
    assert.deepEqual(await ids({ q: '٠٥٥٥' }), ['VND201']);
    assert.deepEqual(await ids({ q: 'EAST@' }), ['VND201']);
    assert.deepEqual(await ids({ q: 'west silk' }), ['VND202']);
    assert.deepEqual(await ids({ scope: 'foreign' }), ['VND202']);
    assert.deepEqual(await ids({ status: 'stopped' }), ['VND202']);
    assert.deepEqual(await ids({ completeness: 'complete' }), ['VND202']);
    assert.deepEqual(await ids({ completeness: 'incomplete', status: 'active' }), ['VND201']);
    const list: any = await T(c, (t) => SUP.listSuppliers(t, c));
    assert.deepEqual(list.summary, { total: 2, local: 1, foreign: 1, incomplete: 1 });
    const stopped = list.rows.find((r: any) => r.reference === 'VND202');
    assert.deepEqual([stopped.status, stopped.missing], ['stopped', 0]);
    await assert.rejects(T(c, (t) => SUP.supplierOpen(t, c, done.card.id, null)), /موقوف للتعامل الجديد/);
  });

  test('SUP-20/21/22/34 classification and currency are independent: local USD stays 2110101; foreign SAR stays 2110102; bank keeps its own currency', async () => {
    const c = await company('SP20');
    await T(c, (t) => CUR.createCurrency(t, c, { code: 'USD', rate: '3.75', effective_date: '2026-10-01' }));
    const local: any = await make(c, { currency: 'USD', bank: { currency: 'SAR' } });
    assert.deepEqual([local.card.scope, local.accounts.payables.code, local.card.currency, local.card.bank.currency], ['local', '2110101', 'USD', 'SAR']);
    const abroad: any = await make(c, { scope: 'foreign', currency: 'SAR' });
    assert.deepEqual([abroad.accounts.payables.code, abroad.accounts.advance.code], ['2110102', '11401']);
    const moved: any = await T(c, (t) => SUP.updateSupplier(t, c, local.card.id, { currency: 'SAR', version: local.card.version }));
    assert.deepEqual([moved.card.scope, moved.accounts.payables.code, moved.card.bank.currency, moved.account_log.length], ['local', '2110101', 'SAR', 0]);
    await assert.rejects(make(c, { currency: 'EUR' }), /فعّل العملة/);
  });

  test('SUP-23/29 changing accounts or classification on a card is the manager\'s, with a reason, and is logged', async () => {
    const c = await company('SP23');
    const r: any = await make(c);
    const clerk = employee(c, ['view', 'draft']);
    await assert.rejects(T(clerk, (t) => SUP.updateSupplier(t, clerk, r.card.id, { scope: 'foreign', payables_account_id: null as any, version: r.card.version })), /الربط/);
    const foreignAcc = await acct(c, '2110102');
    await assert.rejects(T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { scope: 'foreign', payables_account_id: foreignAcc, version: r.card.version })), /اكتب سبب تعديل الربط المحاسبي/);
    const done: any = await T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { scope: 'foreign', payables_account_id: foreignAcc, account_reason: 'مورد مستورد', version: r.card.version }));
    assert.equal(done.accounts.payables.code, '2110102');
    assert.equal(done.account_log.length, 1);
    assert.deepEqual([done.account_log[0].reason, done.account_log[0].before.scope, done.account_log[0].after.scope], ['مورد مستورد', 'local', 'foreign']);
    await assert.rejects(T(c, (t) => t.query(`update party_account_log set reason = 'x'`)));
    // creating with a non-default account also needs the right and a reason
    const keeper = employee(c, ['view', 'draft']);
    await assert.rejects(T(keeper, (t) => SUP.createSupplier(t, keeper, { reference: 'X1', name: 'x', payables_account_id: foreignAcc } as any)), /صلاحية تعديل الربط/);
  });

  test('SUP-24/25/26/27/28/30 eligibility: 21101, assets, liabilities outside suppliers, 11402/11403 refused; new eligible accounts appear; stopped and other company refused; a rename keeps the link', async () => {
    const c = await company('SP24');
    const other = await company('SP24B');
    const no = (extra: any, re = /اختر حساب حركة نشطًا مؤهلًا/) => assert.rejects(make(c, { ...extra, account_reason: 'سبب' }), re, JSON.stringify(extra));
    await no({ payables_account_id: await acct(c, '21101') });
    await no({ payables_account_id: await acct(c, '11401') });
    await no({ payables_account_id: await acct(c, '21701') });
    await no({ advance_account_id: await acct(c, '11402') });
    await no({ advance_account_id: await acct(c, '11403') });
    await no({ advance_account_id: await acct(c, '2110101') });
    await no({ payables_account_id: await acct(other, '2110101') });
    // a new posting account under 21101 appears for payables; a new one under 114 appears for advances only once marked
    const group = await acct(c, '21101');
    const extra = await T(c, (t) => A.createAccount(t, c, { parent_id: group, code: '2110109', name: 'موردو الخدمات', is_group: false, nature: 'credit', closing: 'permanent', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 } }));
    let opts: any = await T(c, (t) => SUP.formOptions(t, c));
    assert.ok(opts.accounts.payables.some((a: any) => a.id === extra.id));
    const g114 = await acct(c, '114');
    const adv2 = await T(c, (t) => A.createAccount(t, c, { parent_id: g114, code: '11409', name: 'مقدمات موردي الخدمات', is_group: false, nature: 'debit', closing: 'permanent', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 } }));
    opts = await T(c, (t) => SUP.formOptions(t, c));
    assert.ok(!opts.accounts.advances.some((a: any) => a.id === adv2.id), 'a name with «مقدم» is not enough');
    await T(c, (t) => SUP.tagAdvanceAccount(t, c, { account_id: adv2.id }));
    opts = await T(c, (t) => SUP.formOptions(t, c));
    assert.ok(opts.accounts.advances.some((a: any) => a.id === adv2.id));
    assert.ok(!opts.accounts.advances.some((a: any) => ['11402', '11403'].includes(a.code)));
    const r: any = await make(c, { payables_account_id: extra.id, advance_account_id: adv2.id, account_reason: 'خدمات' });
    assert.deepEqual([r.accounts.payables.code, r.accounts.advance.code], ['2110109', '11409']);
    // rename keeps identity and the link
    await T(c, (t) => A.addDefinition(t, c, extra.id, { name: 'موردو خدمات الشحن', valid_from: '2026-02-01' }));
    const again: any = await T(c, (t) => SUP.readSupplier(t, c, r.card.id));
    assert.equal(again.accounts.payables.name, 'موردو خدمات الشحن');
    // stopped after the card was opened: a save that sets it is refused; the linked card shows a setup fault
    await T(c, (t) => A.setStopDate(t, c, extra.id, '2026-01-02'));
    await no({ payables_account_id: extra.id });
    const fault: any = await T(c, (t) => SUP.readSupplier(t, c, r.card.id));
    assert.equal(fault.accounts.payables_ok, false);
    await assert.rejects(T(c, (t) => SUP.supplierAccount(t, c, r.card.id, 'payables')), /خلل في إعداد المورد/);
  });

  test('SUP-31 a company without the default accounts is asked to map them; nothing is created or renumbered', async () => {
    const c = await company('SP31', chart157);
    const before = (await T(c, (t) => t.query('select count(*)::int as n from accounts'))).rows[0].n;
    const opts: any = await T(c, (t) => SUP.formOptions(t, c));
    assert.equal(opts.defaults.local.advance, null);
    await assert.rejects(make(c), /يلزم مطابقة حساب دفعات المورد المقدمة/);
    assert.equal((await T(c, (t) => t.query('select count(*)::int as n from accounts'))).rows[0].n, before);
    // the manager completes the company's advance link explicitly; then the card saves with it, nothing created
    assert.ok(opts.advance_candidates.length > 0 && !opts.advance_candidates.some((a: any) => a.code === '11402'));
    const pick = opts.advance_candidates.find((a: any) => /مقدم/.test(a.name)) ?? opts.advance_candidates[0];
    const clerk = employee(c, ['view', 'draft']);
    await assert.rejects(T(clerk, (t) => SUP.mapAdvances(t, clerk, { account_id: pick.id })), /لمدير الشركة/);
    await T(c, (t) => SUP.mapAdvances(t, c, { account_id: pick.id }));
    await assert.rejects(T(c, (t) => SUP.mapAdvances(t, c, { account_id: pick.id })), /ربط مقدمات قائم/);
    const r: any = await make(c);
    assert.equal(r.accounts.advance.id, pick.id);
    assert.equal((await T(c, (t) => t.query('select count(*)::int as n from accounts'))).rows[0].n, before);
  });

  test('SUP-32 a card keeping a suspended currency saves; the suspended currency cannot be newly chosen', async () => {
    const c = await company('SP32');
    let usd: any = await T(c, (t) => CUR.createCurrency(t, c, { code: 'USD', rate: '3.75', effective_date: '2026-10-01' }));
    const r: any = await make(c, { currency: 'USD' });
    await T(c, (t) => CUR.setStatus(t, c, 'USD', { status: 'suspended', version: usd.currency.version }));
    const kept: any = await T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { notes: 'تعديل', version: r.card.version }));
    assert.equal(kept.card.currency, 'USD');
    assert.equal(kept.currency_status, 'suspended');
    await assert.rejects(make(c, { currency: 'USD' }), /فعّل العملة/);
  });

  test('SUP-35/36 terms: 0 stays immediate; the settings default moves only new documents', async () => {
    const c = await company('SP35');
    const zero: any = await make(c, { terms_mode: 'custom', terms_days: 0 });
    assert.deepEqual([zero.card.terms_mode, zero.card.terms_days], ['custom', 0]);
    await assert.rejects(make(c, { terms_mode: 'custom', terms_days: 3651 }), /3650/);
    await assert.rejects(make(c, { terms_mode: 'custom', terms_days: '' }), /3650/);
    const follow: any = await make(c);
    assert.equal(await T(c, (t) => SUP.supplierDueDays(t, c, follow.card.id)), null, 'no company default yet');
    await T(c, (t) => SUP.savePurchaseSettings(t, c, { payment_days: 45 }));
    assert.equal(await T(c, (t) => SUP.supplierDueDays(t, c, follow.card.id)), 45);
    assert.equal(await T(c, (t) => SUP.supplierDueDays(t, c, zero.card.id)), 0);
  });

  test('SUP-37/38/39 branch scope: all includes later branches; selected needs an active branch; new business outside it is refused', async () => {
    const c = await company('SP37');
    const main = (await T(c, (t) => M.structure(t, c))).branches[0];
    const jed = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    await assert.rejects(make(c, { branch_access: 'selected', branch_ids: [] }), /اختر فرعًا فعالًا واحدًا على الأقل/);
    const scoped: any = await make(c, { branch_access: 'selected', branch_ids: [main.id] });
    await assert.rejects(T(c, (t) => SUP.supplierOpen(t, c, scoped.card.id, jed.id)), /غير متاح لهذا الفرع/);
    await T(c, (t) => SUP.supplierOpen(t, c, scoped.card.id, main.id));
    const all: any = await make(c);
    const later = await T(c, (t) => M.createBranch(t, c, { name: 'الدمام' }));
    await T(c, (t) => SUP.supplierOpen(t, c, all.card.id, later.id));
    // a branch clerk sees only cards open to their branch
    const clerk = employee(c, ['view', 'draft'], jed.id);
    const seen: any = await T(clerk, (t) => SUP.listSuppliers(t, clerk));
    assert.ok(!seen.rows.some((r: any) => r.id === scoped.card.id));
    assert.ok(seen.rows.some((r: any) => r.id === all.card.id));
  });

  test('SUP-46/49 linking an existing customer keeps it; a stopped customer cannot be newly linked; unlinking keeps the customer', async () => {
    const c = await company('SP46');
    const cust = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل قائم', phone: '0500' }));
    const r: any = await make(c, { customer: { mode: 'existing', id: cust.id } });
    const saved: any = await T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { notes: 'مرة', version: r.card.version }));
    assert.equal(saved.card.linked_customer_id, cust.id);
    const k = (await T(c, (t) => t.query('select name, phone from parties where id = $1', [cust.id]))).rows[0];
    assert.deepEqual(k, { name: 'عميل قائم', phone: '0500' });
    const stopped = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل موقوف', stopped: true }));
    await assert.rejects(make(c, { customer: { mode: 'existing', id: stopped.id } }), /اختر عميلًا قائمًا ومتاحًا/);
    const un: any = await T(c, (t) => SUP.updateSupplier(t, c, r.card.id, { customer: { mode: 'none' }, version: saved.card.version }));
    assert.equal(un.card.linked_customer_id, null);
    assert.equal((await T(c, (t) => t.query('select count(*)::int as n from parties where id = $1', [cust.id]))).rows[0].n, 1);
  });

  test('SUP-50 a supplier file is stored, listed and readable; a bad file is refused and not listed', async () => {
    const c = await company('SP50');
    const r: any = await make(c);
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    await T(c, (t) => SUP.addSupplierFile(t, c, r.card.id, { filename: 'سجل.pdf', data: pdf }));
    await assert.rejects(T(c, (t) => SUP.addSupplierFile(t, c, r.card.id, { filename: 'x.exe', data: Buffer.from('MZ not allowed') })), /نوع الملف/);
    const card: any = await T(c, (t) => SUP.readSupplier(t, c, r.card.id));
    assert.deepEqual(card.attachments.map((a: any) => a.filename), ['سجل.pdf']);
  });

  test('SUP-52 rights come from the server: no view, no edit, no status, no account change', async () => {
    const c = await company('SP52');
    const r: any = await make(c);
    const none = employee(c, []);
    const reader = employee(c, ['view']);
    await assert.rejects(T(none, (t) => SUP.listSuppliers(t, none)), /صلاحية/);
    await assert.rejects(T(reader, (t) => SUP.createSupplier(t, reader, { reference: 'Z', name: 'z' })), /صلاحية/);
    await assert.rejects(T(reader, (t) => M.createParty(t, reader, { kind: 'supplier', name: 'تجاوز' })), /صلاحية/);
    await assert.rejects(T(reader, (t) => SUP.updateSupplier(t, reader, r.card.id, { name: 'z', version: r.card.version })), /صلاحية/);
    const clerk = employee(c, ['view', 'draft']);
    await assert.rejects(T(clerk, (t) => SUP.setSupplierStatus(t, clerk, r.card.id, { status: 'stopped', version: r.card.version })), /صلاحية الاعتماد/);
    await assert.rejects(T(clerk, (t) => SUP.tagAdvanceAccount(t, clerk, { account_id: 1 })), /لمدير الشركة/);
  });

  test('SUP-53 + documents: a stopped supplier cannot get a new advance or invoice, but its earlier invoice is still paid; advances use the card\'s account', async () => {
    const c = await company('SP53');
    const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    const cash = (await T(c, (t) => t.query('select cash_account_id from branches where id = $1', [branch.id]))).rows[0].cash_account_id;
    const item = await T(c, (t) => M.saveItem(t, c, { code: 'A1', name_ar: 'قماش', units: [{ name: 'متر', factor: 1, is_default: true }] }));
    await T(c, (t) => SUP.savePurchaseSettings(t, c, { payment_days: 30 }));
    const r: any = await make(c, { terms_mode: 'custom', terms_days: 10 });
    const sup = r.card.id;
    const ship = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش', party_id: sup, branch_id: branch.id, ownership: 'in_transit' }));
    const inv: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-06-01', branch_id: branch.id, party_id: sup, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: item.id, amount: '1000.00', metres: '100.00' }] }));
    const due = (await T(c, (t) => t.query('select due_date::text as d, supplier_snapshot from pur_documents where id = $1', [inv.id]))).rows[0];
    assert.equal(due.d, '2026-06-11', 'the supplier\'s own 10 days, not the 30-day default');
    assert.equal(due.supplier_snapshot.reference, r.card.reference);
    await T(c, (t) => PUR.postAdvance(t, c, { date: '2026-06-02', branch_id: branch.id, party_id: sup, amount: '200.00', cash_account_id: cash }));
    const lot = (await T(c, (t) => t.query(`select account_id from supplier_open where party_id = $1 and kind = 'advance'`, [sup]))).rows[0];
    assert.equal(lot.account_id, await acct(c, '11401'), 'the advance remembers its account');
    const card: any = await T(c, (t) => SUP.readSupplier(t, c, sup));
    assert.equal(card.money.balance, '1000.00');
    assert.equal(card.money.advances, '200.00', 'advances are shown apart, not netted against the payable');
    await T(c, (t) => SUP.setSupplierStatus(t, c, sup, { status: 'stopped', version: card.card.version }));
    await assert.rejects(T(c, (t) => PUR.postAdvance(t, c, { date: '2026-06-03', branch_id: branch.id, party_id: sup, amount: '50.00', cash_account_id: cash })), /موقوف للتعامل الجديد/);
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { date: '2026-06-03', branch_id: branch.id, party_id: sup, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: item.id, amount: '10.00', metres: '1.00' }] })), /موقوف/);
    const payable = (await T(c, (t) => t.query(`select id from supplier_open where party_id = $1 and kind = 'payable'`, [sup]))).rows[0];
    await T(c, (t) => PUR.postPayment(t, c, { date: '2026-06-04', branch_id: branch.id, party_id: sup, payable_id: payable.id, amount: '1000.00', cash_account_id: cash }));
    const list: any = await T(c, (t) => SUP.listSuppliers(t, c));
    assert.equal(list.rows[0].balance, '0.00');
  });
});
