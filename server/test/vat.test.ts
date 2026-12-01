// VAT settings (handoff «شاشة إعدادات ضريبة القيمة المضافة» v1.0): definitions and versions, the approval reference,
// the purchase-invoice treatments with the handoff's own figures (§12), one customs declaration per company,
// and the unpaid-import disclosure sheet. Server side of VAT-01..VAT-61 where the screens exist.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_vat_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-vat-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const A = await import('../src/core/accounts.ts');
const M = await import('../src/trader/masters.ts');
const VAT = await import('../src/trader/vat.ts');
const SUP = await import('../src/trader/suppliers.ts');
const PUR = await import('../src/trader/purchasing.ts');
const { today } = await import('../src/core/audit.ts');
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
const acct = async (c: Ctx, code: string) => (await T(c, (t) => t.query(
  `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`, [c.companyId, code]))).rows[0]?.id as number;

// A company with the approved defaults, a branch, an item, a foreign and a local supplier, and an open shipment.
async function trading(code: string) {
  const c = await company(code);
  await T(c, (t) => VAT.seedTaxes(t, c));
  const defs = (await T(c, (t) => t.query('select id, code from tax_definitions'))).rows as { id: number; code: string }[];
  const tax = (k: string) => defs.find((d) => d.code === k)!.id;
  const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
  const item = await T(c, (t) => M.saveItem(t, c, { code: 'A1', name_ar: 'قماش', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const foreign: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد صيني', scope: 'foreign' }));
  const local: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND002', name: 'مورد محلي', legal_name: 'شركة المورد المحلي', vat_status: 'registered', tax_number: '300000000000003', address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } }));
  const ship = async (party: number) => T(c, (t) => PUR.openShipment(t, c, { name: `ش-${randomBytes(2).toString('hex')}`, party_id: party, branch_id: branch.id, ownership: 'in_transit' }));
  return { c, tax, branch, item, foreign: foreign.card.id as number, local: local.card.id as number, ship };
}
// The journal of one purchase document, by account code: debit and credit in riyals.
async function entry(c: Ctx, docId: number) {
  const { rows } = await T(c, (t) => t.query(
    `select d.code, sum(jl.debit)::numeric(20,2)::text as dr, sum(jl.credit)::numeric(20,2)::text as cr
     from pur_documents p join journal_lines jl on jl.entry_id = p.entry_id join account_definitions d on d.account_id = jl.account_id and d.valid_to is null
     where p.id = $1 group by d.code order by d.code`, [docId]));
  return Object.fromEntries(rows.map((r: any) => [r.code, r.dr !== '0.00' ? `Dr ${r.dr}` : `Cr ${r.cr}`]));
}
const usdInvoice = (k: Awaited<ReturnType<typeof trading>>, shipId: number, tax: any, extra: any = {}) => T(k.c, (t) => PUR.postInvoice(t, k.c, {
  date: '2026-10-18', branch_id: k.branch.id, party_id: k.foreign, shipment_id: shipId, currency: 'USD', rate: '3.75',
  lines: [{ kind: 'goods', item_id: k.item.id, amount: '1000.00', metres: '100.00' }], tax, ...extra,
} as any));
const customs = (ref: string, extra: any = {}) => ({ reference: ref, date: '2026-10-18', base: '5000.00', tax: '750.00', importer_confirmed: true, ...extra });

describe('ضريبة القيمة المضافة — الإعدادات', () => {
  test('VAT-01/03 seeding gives the seven approved definitions on 11501/21401; a new domestic definition saves with an empty English name', async () => {
    const c = await company('VT1');
    await assert.rejects(T(c, (t) => VAT.createTax(t, c, { code: 'x', name_ar: '' })), /أدخل الاسم بالعربية/);
    const list: any = await T(c, (t) => VAT.seedTaxes(t, c));
    assert.deepEqual(list.stats, { definitions: 7, active: 7 });
    const ret = list.rows.find((r: any) => r.code === 'IMP-RETURN');
    assert.deepEqual([ret.mechanism, ret.active, ret.current.rate, ret.current.input_account.code, ret.current.output_account.code], ['import_return', true, '15.00', '11501', '21401']);
    assert.equal(list.rows.find((r: any) => r.code === 'VAT-Z').current.reason_required, true);
    await assert.rejects(T(c, (t) => VAT.seedTaxes(t, c)), /لا تُستبدل/);
    const made: any = await T(c, (t) => VAT.createTax(t, c, { code: 'vat-s2', name_ar: 'محلية ثانية', rate: '15', effective_from: '2026-01-01' }));
    assert.deepEqual([made.definition.code, made.versions[0].name_en, made.versions[0].for_sale, made.versions[0].input_account.code], ['VAT-S2', null, true, '11501']);
  });

  test('VAT-02/04/05/06/08 names, codes, rates and combinations are checked; nothing is rounded silently', async () => {
    const c = await company('VT2');
    const no = (input: any, re: RegExp) => assert.rejects(T(c, (t) => VAT.createTax(t, c, { name_ar: 'ضريبة', rate: '15', ...input })), re);
    await no({ code: 'A1', name_ar: 'ا'.repeat(161) }, /160/);
    await T(c, (t) => VAT.createTax(t, c, { code: 'AB-1', name_ar: 'أ', rate: '15' }));
    await no({ code: 'ab-1' }, /مستخدم/);
    await no({ code: '-AB' }, /الرمز/);
    await no({ code: 'A B' }, /الرمز/);
    await no({ code: 'R1', rate: '-1' }, /رقم موجب/);
    await no({ code: 'R2', rate: '100.01' }, /لا تتجاوز 100/);
    await no({ code: 'R3', rate: '15.555' }, /منزلتين/);
    await no({ code: 'R4', rate: '1e1' }, /رقم موجب/);
    await no({ code: 'R5', rate: '0' }, /أكبر من صفر/);
    await no({ code: 'R6', category: 'Z', rate: '5' }, /نسبتها صفر/);
    await no({ code: 'R7', mechanism: 'import_paid', for_sale: true }, /للشراء فقط/);
    await no({ code: 'R8', mechanism: 'import_return', category: 'Z', rate: '0' }, /بتصنيف S/);
    const ar: any = await T(c, (t) => VAT.createTax(t, c, { code: 'R9', name_ar: 'عربية', rate: '١٥٫٥٠' }));
    assert.equal(ar.versions[0].rate, '15.50');
  });

  test('VAT-16/17/18 only eligible input/output accounts: not a group, stopped, settlement, bank or withholding account', async () => {
    const c = await company('VT3');
    const no = (input: any, re: RegExp) => assert.rejects(T(c, (t) => VAT.createTax(t, c, { code: `K${randomBytes(2).toString('hex')}`, name_ar: 'ض', rate: '15', ...input })), re);
    await no({ input_account_id: await acct(c, '115') }, /مدخلات مؤهلًا/);
    await no({ input_account_id: await acct(c, '11502') }, /مدخلات مؤهلًا/);
    await no({ input_account_id: await acct(c, '111201') }, /مدخلات مؤهلًا/);
    await no({ input_account_id: await acct(c, '11301') }, /مدخلات مؤهلًا/);
    await no({ output_account_id: await acct(c, '21402') }, /مخرجات مؤهلًا/);
    await no({ output_account_id: await acct(c, '21405') }, /مخرجات مؤهلًا/);
    await no({ output_account_id: await acct(c, '11501') }, /مخرجات مؤهلًا/);
    // a posting child under 115 qualifies; once its parent is stopped it no longer does
    const g = await acct(c, '115');
    const child = await T(c, (t) => A.createAccount(t, c, { parent_id: g, code: '11509', name: 'مدخلات فرع', is_group: false, nature: 'debit', closing: 'permanent', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 } }));
    const ok: any = await T(c, (t) => VAT.createTax(t, c, { code: 'CHILD', name_ar: 'ض', rate: '15', input_account_id: child.id }));
    assert.equal(ok.versions[0].input_account.code, '11509');
    await T(c, (t) => A.setStopDate(t, c, g, '2026-01-02'));
    await no({ input_account_id: child.id }, /مدخلات مؤهلًا/);
  });

  test('VAT-10/11/12/13/14 versions: fixed identity, no same-day or backdated version, the right version per date, old snapshots kept', async () => {
    const k = await trading('VT4');
    const c = k.c;
    let d: any = await T(c, (t) => VAT.readTax(t, c, k.tax('VAT-S')));
    await assert.rejects(T(c, (t) => VAT.addTaxVersion(t, c, k.tax('VAT-S'), { code: 'VAT-X', name_ar: 'x', rate: '15', effective_from: today(), version: d.definition.version })), /لا يتغير الرمز/);
    await assert.rejects(T(c, (t) => VAT.addTaxVersion(t, c, k.tax('VAT-S'), { category: 'Z', name_ar: 'x', rate: '15', effective_from: today(), version: d.definition.version })), /لا يتغير/);
    await assert.rejects(T(c, (t) => VAT.addTaxVersion(t, c, k.tax('VAT-S'), { name_ar: 'x', rate: '15', effective_from: '2026-02-01', version: d.definition.version })), /من اليوم أو بعده/);
    // a domestic invoice under the current version, then a future version at 16%
    const shipL = await k.ship(k.local);
    const inv: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: k.branch.id, party_id: k.local, shipment_id: shipL.id,
      lines: [{ kind: 'goods', item_id: k.item.id, amount: '1000.00', metres: '10.00' }], tax: { definition_id: k.tax('VAT-S'), deductible_percent: '100', deductible_confirmed: true } } as any));
    const future = `${Number(today().slice(0, 4)) + 1}-01-01`;
    d = await T(c, (t) => VAT.addTaxVersion(t, c, k.tax('VAT-S'), { name_ar: 'ضريبة محلية معدلة', rate: '16', effective_from: future, version: d.definition.version }));
    await assert.rejects(T(c, (t) => VAT.addTaxVersion(t, c, k.tax('VAT-S'), { name_ar: 'y', rate: '17', effective_from: future, version: d.definition.version })), /بعده/);
    assert.equal(d.suggested_from > future, true);
    const now: any = await T(c, (t) => VAT.listTaxes(t, c, { q: 'VAT-S' }));
    assert.equal(now.rows.find((r: any) => r.code === 'VAT-S').current.rate, '15.00', 'a future version is not today\'s');
    const then: any = await T(c, (t) => VAT.listTaxes(t, c, { q: 'VAT-S', on: future }));
    assert.equal(then.rows.find((r: any) => r.code === 'VAT-S').current.rate, '16.00');
    const early: any = await T(c, (t) => VAT.listTaxes(t, c, { on: '2025-06-01' }));
    assert.equal(early.rows[0].current, null, 'before the first version nothing is in force');
    const snap = (await T(c, (t) => t.query('select snapshot from purchase_tax_snapshots where document_id = $1', [inv.id]))).rows[0].snapshot;
    assert.equal(snap.version.rate, '15.00');
    assert.equal((await entry(c, inv.id))['11501'], 'Dr 150.00');
    await assert.rejects(T(c, (t) => t.query(`update tax_definition_versions set rate = 1`)));
  });

  test('VAT-09/15/20 search and filters, paging by 10; stopping blocks new use only; reactivating changes only the status', async () => {
    const k = await trading('VT5');
    const c = k.c;
    const codes = async (q: any) => (await T(c, (t) => VAT.listTaxes(t, c, q)) as any).rows.map((r: any) => r.code);
    assert.deepEqual(await codes({ q: 'احتساب عكسي' }), ['RCM']);
    assert.deepEqual(await codes({ q: 'reverse' }), ['RCM']);
    assert.deepEqual(await codes({ q: 'imp-' }), ['IMP-PAID', 'IMP-RETURN']);
    assert.deepEqual(await codes({ q: 'استيراد', mechanism: 'import_return' }), ['IMP-RETURN']);
    assert.deepEqual(await codes({ category: 'E' }), ['VAT-E']);
    assert.deepEqual((await codes({ usage: 'sale' })).length, 4);
    for (let i = 0; i < 5; i++) await T(c, (t) => VAT.createTax(t, c, { code: `P${i}`, name_ar: `ضريبة ${i}`, rate: '15' }));
    const p2: any = await T(c, (t) => VAT.listTaxes(t, c, { page: 2 }));
    assert.deepEqual([p2.total, p2.rows.length], [12, 2]);
    const d: any = await T(c, (t) => VAT.readTax(t, c, k.tax('IMP-RETURN')));
    const stopped: any = await T(c, (t) => VAT.setTaxActive(t, c, k.tax('IMP-RETURN'), { active: false, version: d.definition.version }));
    assert.deepEqual(await codes({ status: 'stopped' }), ['IMP-RETURN']);
    const ship = await k.ship(k.foreign);
    await assert.rejects(usdInvoice(k, ship.id, { definition_id: k.tax('IMP-RETURN'), customs: customs('C-STOP') }), /موقوف/);
    const back: any = await T(c, (t) => VAT.setTaxActive(t, c, k.tax('IMP-RETURN'), { active: true, version: stopped.definition.version }));
    assert.deepEqual(back.versions.map((v: any) => v.name_ar), stopped.versions.map((v: any) => v.name_ar));
    await assert.rejects(T(c, (t) => VAT.setTaxActive(t, c, k.tax('IMP-RETURN'), { active: false, version: d.definition.version })), /جلسة أخرى/);
  });

  test('VAT-19/21/22 the approval reference is separate: incomplete enabled records are refused; validity is by date', async () => {
    const c = await company('VT6');
    await assert.rejects(T(c, (t) => VAT.saveAuthorization(t, c, { enabled: true })), /أدخل مرجع/);
    await assert.rejects(T(c, (t) => VAT.saveAuthorization(t, c, { enabled: true, reference: 'R', valid_from: '2026-10-01' })), /سارية حتى/);
    await assert.rejects(T(c, (t) => VAT.saveAuthorization(t, c, { enabled: true, reference: 'R', valid_from: '2026-10-10', valid_to: '2026-10-01' })), /لا يسبق/);
    await T(c, (t) => VAT.saveAuthorization(t, c, { enabled: true, reference: 'ZATCA-1', valid_from: '2026-10-01', valid_to: '2026-12-31' }));
    assert.equal((await T(c, (t) => VAT.authorizationAt(t, c, '2026-10-18'))).valid, true);
    assert.equal((await T(c, (t) => VAT.authorizationAt(t, c, '2027-01-01'))).valid, false);
    await T(c, (t) => VAT.saveAuthorization(t, c, { enabled: false, reference: 'ZATCA-1', valid_from: '2026-10-01', valid_to: '2026-12-31' }));
    const r: any = await T(c, (t) => VAT.readAuthorization(t, c));
    assert.deepEqual([r.history.length, r.today.valid], [2, false]);
  });

  test('VAT-58 rights: view only cannot define, version, stop or record approval', async () => {
    const k = await trading('VT7');
    const viewer: Ctx = { ...k.c, role: 'employee', grants: ['view'] };
    await T(viewer, (t) => VAT.listTaxes(t, viewer));
    await assert.rejects(T(viewer, (t) => VAT.createTax(t, viewer, { code: 'Q', name_ar: 'q', rate: '15' })), /صلاحية/);
    await assert.rejects(T(viewer, (t) => VAT.setTaxActive(t, viewer, k.tax('VAT-S'), { active: false, version: 1 })), /صلاحية/);
    await assert.rejects(T(viewer, (t) => VAT.saveAuthorization(t, viewer, { enabled: false })), /صلاحية/);
    const none: Ctx = { ...k.c, role: 'employee', grants: [] };
    await assert.rejects(T(none, (t) => VAT.listTaxes(t, none)), /صلاحية/);
  });
});

describe('ضريبة القيمة المضافة — فواتير الشراء والإفصاح (أمثلة §12)', () => {
  test('VAT-28/07/36 domestic 1,000 + 150: 100% deductible, 40% deductible, and the defaults (zero deductible, reason for Z)', async () => {
    const k = await trading('VT10');
    const post = async (tax: any) => { const s = await k.ship(k.local); return T(k.c, (t) => PUR.postInvoice(t, k.c, { date: '2026-10-18', branch_id: k.branch.id, party_id: k.local, shipment_id: s.id,
      lines: [{ kind: 'goods', item_id: k.item.id, amount: '1000.00', metres: '10.00' }], tax } as any)); };
    const full: any = await post({ definition_id: k.tax('VAT-S'), deductible_percent: '100', deductible_confirmed: true });
    assert.deepEqual(await entry(k.c, full.id), { '11501': 'Dr 150.00', '11701': 'Dr 1000.00', '2110101': 'Cr 1150.00' });
    const part: any = await post({ definition_id: k.tax('VAT-S'), deductible_percent: '40', deductible_confirmed: true });
    assert.deepEqual(await entry(k.c, part.id), { '11501': 'Dr 60.00', '11701': 'Dr 1090.00', '2110101': 'Cr 1150.00' });
    await assert.rejects(post({ definition_id: k.tax('VAT-S'), deductible_percent: '40' }), /أكد مراجعة أهلية الخصم/);
    const none: any = await post({ definition_id: k.tax('VAT-S') });
    assert.deepEqual(await entry(k.c, none.id), { '11701': 'Dr 1150.00', '2110101': 'Cr 1150.00' }, 'no confirmed deductibility: nothing to 11501');
    // the typed reason of VAT-Z is optional now (final fix file §10)
    const z: any = await post({ definition_id: k.tax('VAT-Z'), reason: 'تصدير' });
    assert.deepEqual(await entry(k.c, z.id), { '11701': 'Dr 1000.00', '2110101': 'Cr 1000.00' });
  });

  test('VAT-29/30/33 import paid at customs, 1,000 USD × 3.75 with declaration 5,000 / 750: 100% and 40% deductible', async () => {
    const k = await trading('VT11');
    const bank = await acct(k.c, '111201');
    const a: any = await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-PAID'), customs: customs('CUS-100'), deductible_percent: '100', deductible_confirmed: true, payment_account_id: bank });
    assert.deepEqual(await entry(k.c, a.id), { '111201': 'Cr 750.00', '11501': 'Dr 750.00', '11701': 'Dr 3750.00', '2110102': 'Cr 3750.00' });
    const b: any = await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-PAID'), customs: customs('CUS-040'), deductible_percent: '40', deductible_confirmed: true, payment_account_id: bank });
    assert.deepEqual(await entry(k.c, b.id), { '111201': 'Cr 750.00', '11501': 'Dr 300.00', '11701': 'Dr 4200.00', '2110102': 'Cr 3750.00' });
    // 21402 is not a way to pay customs VAT
    await assert.rejects(usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-PAID'), customs: customs('CUS-BAD'), payment_account_id: await acct(k.c, '21402') }), /البنك أو الصندوق/);
    const sheet: any = await T(k.c, (t) => VAT.importDisclosure(t, k.c, { from: '2026-10-01', to: '2026-10-31' }));
    assert.equal(sheet.rows.length, 0, 'paid imports are not in the unpaid-import sheet');
  });

  test('VAT-31/32 unpaid import: the entry is goods and supplier only; the disclosure carries 750 with its deductible share', async () => {
    const k = await trading('VT12');
    const a: any = await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-RETURN'), customs: customs('UNP-100'), deductible_percent: '100', deductible_confirmed: true });
    assert.deepEqual(await entry(k.c, a.id), { '11701': 'Dr 3750.00', '2110102': 'Cr 3750.00' });
    const b: any = await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-RETURN'), customs: customs('UNP-040'), deductible_percent: '40', deductible_confirmed: true });
    assert.deepEqual(await entry(k.c, b.id), { '11701': 'Dr 3750.00', '2110102': 'Cr 3750.00' });
    const c3: any = await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-RETURN'), customs: customs('UNP-000') });
    const sheet: any = await T(k.c, (t) => VAT.importDisclosure(t, k.c, { from: '2026-10-01', to: '2026-10-31' }));
    const row = (ref: string) => sheet.rows.find((r: any) => r.customs_reference === ref);
    assert.deepEqual([row('UNP-100').tax, row('UNP-100').input, row('UNP-100').non_deductible], ['75000', '75000', '0']);
    assert.deepEqual([row('UNP-040').tax, row('UNP-040').input, row('UNP-040').non_deductible], ['75000', '30000', '45000']);
    assert.deepEqual([row('UNP-000').input, row('UNP-000').confirmed], ['0', false]);
    assert.ok(row('UNP-000').warnings.some((w: string) => /موافقة/.test(w)), 'no approval on file is a review warning, not a block');
    assert.deepEqual(sheet.totals, { tax: '225000', input: '105000', net: '120000', base: '1500000', non_deductible: '120000' });
    assert.ok(c3.id);
    const posted = (await T(k.c, (t) => t.query(`select count(*)::int as n from journal_lines jl join account_definitions d on d.account_id = jl.account_id and d.valid_to is null where jl.company_id = $1 and d.code in ('11501','21401','21402')`, [k.c.companyId]))).rows[0].n;
    assert.equal(posted, 0, 'no tax line from preparing the disclosure');
  });

  test('VAT-34/35/37/61 declaration checks: missing data, one-halala tolerance, several lines once, local supplier refused', async () => {
    const k = await trading('VT13');
    const s = async () => (await k.ship(k.foreign)).id;
    const tax = (cu: any) => ({ definition_id: k.tax('IMP-RETURN'), customs: cu });
    await assert.rejects(usdInvoice(k, await s(), tax(customs('', {}))), /رقم البيان/);
    await assert.rejects(usdInvoice(k, await s(), tax(customs('M1', { date: '' }))), /تاريخ البيان/);
    await assert.rejects(usdInvoice(k, await s(), tax(customs('M2', { date: '2026-10-19' }))), /لا يتجاوز/);
    await assert.rejects(usdInvoice(k, await s(), tax(customs('M3', { base: '' }))), /وعاء/);
    await assert.rejects(usdInvoice(k, await s(), tax(customs('M4', { tax: '' }))), /ضريبة البيان/);
    await assert.rejects(usdInvoice(k, await s(), tax(customs('M5', { importer_confirmed: false }))), /المستورد/);
    await assert.rejects(usdInvoice(k, await s(), tax(customs('M6', { tax: '750.02' }))), /لا تطابق/);
    await usdInvoice(k, await s(), tax(customs('M7', { tax: '750.01' })));
    const two: any = await T(k.c, async (t) => PUR.postInvoice(t, k.c, { date: '2026-10-18', branch_id: k.branch.id, party_id: k.foreign, shipment_id: await s(), currency: 'USD', rate: '3.75',
      lines: [{ kind: 'goods', item_id: k.item.id, amount: '600.00', metres: '60.00' }, { kind: 'goods', item_id: k.item.id, amount: '400.00', metres: '40.00' }],
      tax: { definition_id: k.tax('IMP-PAID'), customs: customs('M8'), deductible_percent: '100', deductible_confirmed: true } } as any));
    assert.deepEqual(await entry(k.c, two.id), { '111201': 'Cr 750.00', '11501': 'Dr 750.00', '11701': 'Dr 3750.00', '2110102': 'Cr 3750.00' });
    const localShip = await k.ship(k.local);
    await assert.rejects(T(k.c, (t) => PUR.postInvoice(t, k.c, { date: '2026-10-18', branch_id: k.branch.id, party_id: k.local, shipment_id: localShip.id,
      lines: [{ kind: 'goods', item_id: k.item.id, amount: '1000.00', metres: '1.00' }], tax: tax(customs('M9')) } as any)), /مصنف محليًا/);
  });

  test('VAT-38/39/57 a declaration is used once: paid then unpaid, another invoice number, another date, or at the same time', async () => {
    const k = await trading('VT14');
    const s = async () => (await k.ship(k.foreign)).id;
    await usdInvoice(k, await s(), { definition_id: k.tax('IMP-PAID'), customs: customs('DUP 1') }, { external_ref: 'INV-1' });
    await assert.rejects(usdInvoice(k, await s(), { definition_id: k.tax('IMP-RETURN'), customs: customs('dup-1') }, { external_ref: 'INV-2' }), /مستخدم في مستند معتمد/);
    await assert.rejects(usdInvoice(k, await s(), { definition_id: k.tax('IMP-PAID'), customs: customs('DUP1', { date: '2026-10-17' }) }, { external_ref: 'INV-3' }), /مستخدم/);
    const [x, y] = await Promise.allSettled([
      usdInvoice(k, await s(), { definition_id: k.tax('IMP-RETURN'), customs: customs('RACE-9') }, { external_ref: 'R-A' }),
      usdInvoice(k, await s(), { definition_id: k.tax('IMP-RETURN'), customs: customs('RACE-9') }, { external_ref: 'R-B' }),
    ]);
    assert.equal([x, y].filter((r) => r.status === 'fulfilled').length, 1);
    const n = (await T(k.c, (t) => t.query(`select count(*)::int as n from pur_documents where external_ref in ('R-A','R-B')`))).rows[0].n;
    assert.equal(n, 1, 'no orphan invoice for the refused one');
  });

  test('VAT-40/41 reverse charge on an imported service: checks first, then 562.50 output, 225 input, 337.50 cost, supplier 3,750', async () => {
    const k = await trading('VT15');
    const s = (await k.ship(k.foreign)).id;
    const service = (tax: any) => T(k.c, (t) => PUR.postInvoice(t, k.c, { date: '2026-10-18', branch_id: k.branch.id, party_id: k.foreign, shipment_id: s, currency: 'USD', rate: '3.75',
      lines: [{ kind: 'shared', amount: '1000.00' }], tax } as any));
    const ok = { non_resident: true, service: true, place_in_kingdom: true };
    await assert.rejects(service({ definition_id: k.tax('RCM'), nature: 'service', rcm: { ...ok, place_in_kingdom: false } }), /مكان التوريد/);
    await assert.rejects(service({ definition_id: k.tax('RCM'), rcm: ok }), /خدمة/);
    const r: any = await service({ definition_id: k.tax('RCM'), nature: 'service', rcm: ok, deductible_percent: '40', deductible_confirmed: true });
    assert.deepEqual(await entry(k.c, r.id), { '11501': 'Dr 225.00', '11701': 'Dr 4087.50', '21401': 'Cr 562.50', '2110102': 'Cr 3750.00' });
  });

  test('VAT-47/48/49/50/52/53 the sheet: period by declaration date, reversed and paid excluded, exceptions apart, nothing written, CSV safe', async () => {
    const k = await trading('VT16');
    await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-RETURN'), customs: customs('SEP-1', { date: '2026-09-28' }) });
    const sup: any = await T(k.c, (t) => SUP.readSupplier(t, k.c, k.foreign));
    await T(k.c, (t) => SUP.updateSupplier(t, k.c, k.foreign, { name: '=HYPERLINK("x")', version: sup.card.version }));
    await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-RETURN'), customs: customs('OCT-1') });
    await usdInvoice(k, (await k.ship(k.foreign)).id, { definition_id: k.tax('IMP-PAID'), customs: customs('OCT-2') });
    const counts = async () => (await T(k.c, (t) => t.query(`select (select count(*) from journal_entries)::int as e, (select count(*) from customs_declarations)::int as d`))).rows[0];
    const before = await counts();
    const oct: any = await T(k.c, (t) => VAT.importDisclosure(t, k.c, { from: '2026-10-01', to: '2026-10-31' }));
    assert.deepEqual(oct.rows.map((r: any) => r.customs_reference), ['OCT-1']);
    const sep: any = await T(k.c, (t) => VAT.importDisclosure(t, k.c, { from: '2026-09-01', to: '2026-09-30' }));
    assert.deepEqual(sep.rows.map((r: any) => r.customs_reference), ['SEP-1'], 'by the declaration date, not the invoice date');
    assert.equal(sep.rows[0].supplier, 'مورد صيني', 'the supplier name as the invoice saw it, not today\'s card');
    await assert.rejects(T(k.c, (t) => VAT.importDisclosure(t, k.c, { from: '2026-10-31', to: '2026-10-01' })), /بداية الفترة/);
    const csv = await T(k.c, (t) => VAT.importDisclosureCsv(t, k.c, { from: '2026-10-01', to: '2026-10-31' }));
    assert.ok(csv.startsWith('﻿"مسودة إفصاح واردات غير مسددة — للمراجعة فقط"'));
    assert.ok(csv.includes('"750.00"') && csv.includes('"OCT-1"'));
    assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), 'a formula-looking name is written as text');
    assert.deepEqual(await counts(), before, 'reading, filtering and exporting write nothing');
  });
});
