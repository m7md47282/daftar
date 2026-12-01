// The fabric card (handoff step 3 of 4): server side of FP-02..FP-24 where the screens exist.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_prod_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-prod-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const A = await import('../src/core/accounts.ts');
const M = await import('../src/trader/masters.ts');
const P = await import('../src/trader/products.ts');
const U = await import('../src/trader/units.ts');
const CAT = await import('../src/trader/categories.ts');
const VAT = await import('../src/trader/vat.ts');
const SUP = await import('../src/trader/suppliers.ts');
const PUR = await import('../src/trader/purchasing.ts');
const INV = await import('../src/trader/invoices.ts');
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
const save = (c: Ctx, input: any, id?: number) => T(c, (t) => P.saveProduct(t, c, input, id));
const units = async (c: Ctx) => Object.fromEntries((await T(c, (t) => U.listUnits(t, c)) as any).rows.map((u: any) => [u.key, u]));
const books = (c: Ctx) => T(c, async (t) => (await t.query(`select (select count(*) from journal_entries)::int as e, (select count(*) from journal_lines)::int as l,
  (select coalesce(sum(qty_milli),0)::text from item_stock) as q, (select coalesce(sum(qty),0)::text from item_valuations) as vq,
  (select coalesce(sum(value),0)::text from item_valuations) as vv, (select count(*) from accounts)::int as a`)).rows[0]);

describe('بطاقة القماش', () => {
  test('FP-02/06/18/20 a card with only a name and SKU: units, accounts and no specs, prices, tax or stock', async () => {
    const c = await company('FP2');
    const blank: any = await T(c, (t) => P.blankProduct(t, c));
    assert.equal(blank.sku, 'FAB-0001');
    const u = await units(c);
    const before = await books(c);
    const r: any = await save(c, { sku: blank.sku, name_ar: 'قماش أبيض' });
    assert.deepEqual([r.card.kind, r.card.sku, r.card.model, r.card.color, r.card.width, r.card.category_id, r.card.barcode, r.card.name_en, r.card.purchase_tax_id],
      ['fabric', 'FAB-0001', null, null, null, null, null, null, null]);
    assert.deepEqual([r.unit_profile.allowed_unit_ids, r.unit_profile.purchase_unit_id, r.unit_profile.wholesale_unit_id, r.unit_profile.retail_unit_id],
      [[u.metre.id, u.yard.id, u.roll.id], u.yard.id, u.yard.id, u.metre.id]);
    assert.deepEqual([r.accounts_state.inventory.account.code, r.accounts_state.revenue.account.code, r.accounts_state.cogs.account.code], ['11301', '41001', '51001']);
    assert.equal(r.accounts_state.integration, 'review_only');
    assert.deepEqual([r.prices, r.card.last_average, r.card.estimated_cost], [[], null, null]);
    assert.deepEqual(await books(c), before, 'saving a card posts nothing and moves no stock');
    assert.equal((await T(c, (t) => P.blankProduct(t, c)) as any).sku, 'FAB-0002');
  });

  test('FP-03/04/05 names, SKU limits and control characters; one SKU across fabrics, any case, Unicode or spacing, even stopped and under a race', async () => {
    const c = await company('FP3');
    const no = (input: any, re: RegExp) => assert.rejects(save(c, { name_ar: 'قماش', ...input }), re);
    await no({ sku: 'A1', name_ar: '  ' }, /أدخل اسم الصنف/);
    await no({ sku: '  ' }, /أدخل رمز الصنف/);
    await no({ sku: 'A2', name_ar: 'ن'.repeat(161) }, /160/);
    await no({ sku: 'S'.repeat(61) }, /60/);
    await no({ sku: 'A\u0001' }, /محارف تحكم/);
    await no({ sku: 'A3', model: 'م'.repeat(101) }, /100/);
    await no({ sku: 'A4', description: 'و'.repeat(2001) }, /2000/);
    const first: any = await save(c, { sku: 'Silk-Blue', name_ar: 'حرير أزرق' });
    await no({ sku: 'ＳＩＬＫ-ＢＬＵＥ' }, /مستخدم/);
    await no({ sku: ' silk-blue ' }, /مستخدم/);
    await save(c, { name_ar: 'حرير أزرق', active: false, version: first.card.version }, first.card.id);
    await no({ sku: 'SILK-BLUE' }, /ولو موقوفة/);
    await assert.rejects(T(c, (t) => M.saveItem(t, c, { code: 'silk-blue', name_ar: 'قديم', units: [{ name: 'متر', factor: 1 }] })), /مستخدم/);
    const race = await Promise.allSettled([save(c, { sku: 'R-1', name_ar: 'أ' }), save(c, { sku: 'r-1', name_ar: 'ب' })]);
    assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  });

  test('FP-06/07/23 specs: blank stays null, can be filled later, then cannot be replaced or cleared; width rules; the SKU and kind are fixed', async () => {
    const c = await company('FP6');
    let r: any = await save(c, { sku: 'W1', name_ar: 'قماش' });
    assert.equal(r.card.width, null, 'no assumed 150 cm');
    await assert.rejects(save(c, { sku: 'W2', name_ar: 'ق', width: '0' }), /العرض/);
    await assert.rejects(save(c, { sku: 'W3', name_ar: 'ق', width: '-5' }), /العرض/);
    await assert.rejects(save(c, { sku: 'W4', name_ar: 'ق', width: '150.123' }), /العرض/);
    r = await save(c, { name_ar: 'قماش', model: 'M-1', width: '١٥٠٫٥', version: r.card.version }, r.card.id);
    assert.deepEqual([r.card.model, r.card.width], ['M-1', '150.5']);
    r = await save(c, { name_ar: 'قماش', model: 'M-1', width: '150.5', color: 'أزرق', version: r.card.version }, r.card.id);
    await assert.rejects(save(c, { name_ar: 'قماش', model: 'M-2', width: '150.5', color: 'أزرق', version: r.card.version }, r.card.id), /الموديل مسجل ومحمي/);
    await assert.rejects(save(c, { name_ar: 'قماش', model: 'M-1', width: '', color: 'أزرق', version: r.card.version }, r.card.id), /العرض مسجل ومحمي/);
    await assert.rejects(save(c, { name_ar: 'قماش', model: 'M-1', width: '150.5', color: 'أزرق', sku: 'W9', version: r.card.version }, r.card.id), /ثابت/);
    await assert.rejects(save(c, { name_ar: 'قماش', model: 'M-1', width: '150.5', color: 'أزرق', kind: 'service', version: r.card.version }, r.card.id), /ثابت/);
    await assert.rejects(save(c, { name_ar: 'قماش آخر', model: 'M-1', width: '150.5', color: 'أزرق', version: r.card.version - 1 }, r.card.id), /أعد قراءة/);
  });

  test('FP-08/09/10 category and units come from their shared sources; a stopped unit or category is not newly assigned', async () => {
    const c = await company('FP8');
    const k: any = await T(c, (t) => CAT.createCategory(t, c, { code: 'K1', name: 'رجالي' }));
    const r: any = await save(c, { sku: 'C1', name_ar: 'ق', category_id: k.category.id });
    await T(c, (t) => CAT.updateCategory(t, c, k.category.id, { active: false, version: 1 }));
    await save(c, { name_ar: 'ق معدل', version: r.card.version }, r.card.id);
    await assert.rejects(save(c, { sku: 'C2', name_ar: 'ق', category_id: k.category.id }), /موقوف/);
    const cm: any = await T(c, (t) => U.createUnit(t, c, { code: 'CM', name_ar: 'سنتيمتر', factor: '0.01' }));
    const u = await units(c);
    const withCm: any = await save(c, { sku: 'C3', name_ar: 'ق', unit_profile: { allowed_unit_ids: [u.metre.id, cm.unit.id], purchase_unit_id: cm.unit.id, wholesale_unit_id: u.metre.id, retail_unit_id: cm.unit.id, version: 0 },
      prices: [{ unit_id: cm.unit.id, retail_price: '0.25' }] });
    assert.deepEqual([withCm.unit_profile.allowed_unit_ids, withCm.prices[0].retail_price], [[u.metre.id, cm.unit.id], '0.25']);
    await assert.rejects(save(c, { sku: 'C4', name_ar: 'ق', unit_profile: { allowed_unit_ids: [u.yard.id], purchase_unit_id: u.yard.id, wholesale_unit_id: u.yard.id, retail_unit_id: u.yard.id, version: 0 } }), /المتر/);
    await assert.rejects(save(c, { sku: 'C5', name_ar: 'ق', unit_profile: { allowed_unit_ids: [u.metre.id], purchase_unit_id: u.yard.id, wholesale_unit_id: u.metre.id, retail_unit_id: u.metre.id, version: 0 } }), /وحدة الشراء/);
    const n = (await T(c, (t) => t.query(`select count(*)::int as n from items where code in ('C4','C5')`))).rows[0].n;
    assert.equal(n, 0, 'a refused unit profile leaves no half-saved card');
  });

  test('FP-11/12 prices per unit: blank is not zero, negatives, extra places, duplicates and units not allowed are refused; no conversion', async () => {
    const c = await company('FP11');
    const u = await units(c);
    const r: any = await save(c, { sku: 'P1', name_ar: 'ق', prices: [
      { unit_id: u.yard.id, purchase_price: '12.50', wholesale_price: '17', purchase_includes_tax: false, sale_includes_tax: true },
      { unit_id: u.metre.id, retail_price: '0', wholesale_price: '' }, { unit_id: u.roll.id, retail_price: '1500' }] });
    const by = (id: number) => r.prices.find((p: any) => p.unit_id === id);
    assert.deepEqual([by(u.yard.id).purchase_price, by(u.yard.id).wholesale_price, by(u.yard.id).retail_price, by(u.yard.id).sale_includes_tax], ['12.50', '17.00', null, true]);
    assert.deepEqual([by(u.metre.id).retail_price, by(u.metre.id).wholesale_price], ['0.00', null], 'zero is kept; blank stays blank');
    assert.equal(by(u.roll.id).retail_price, '1500.00', 'a roll price is for the whole roll');
    const no = (prices: any[], re: RegExp) => assert.rejects(save(c, { sku: `PX${randomBytes(2).toString('hex')}`, name_ar: 'ق', prices }), re);
    await no([{ unit_id: u.yard.id, purchase_price: '-1' }], /غير سالب/);
    await no([{ unit_id: u.yard.id, purchase_price: '1.234' }], /منزلتين/);
    await no([{ unit_id: u.yard.id, purchase_price: '1' }, { unit_id: u.yard.id, retail_price: '2' }], /صف سعر واحد/);
    const cm: any = await T(c, (t) => U.createUnit(t, c, { code: 'CM', name_ar: 'سم', factor: '0.01' }));
    await no([{ unit_id: cm.unit.id, retail_price: '1' }], /غير مسموحة/);
  });

  test('FP-13/18 taxes: blank means no default; a stopped or unsuitable definition and reverse charge are refused; accounts are checked', async () => {
    const c = await company('FP13');
    await T(c, (t) => VAT.seedTaxes(t, c));
    const id = async (code: string) => (await T(c, (t) => t.query('select id from tax_definitions where code = $1', [code]))).rows[0].id;
    const r: any = await save(c, { sku: 'T1', name_ar: 'ق', purchase_tax_id: await id('VAT-S'), sale_tax_id: await id('VAT-S') });
    assert.equal(r.card.purchase_tax_id, await id('VAT-S'));
    await assert.rejects(save(c, { sku: 'T2', name_ar: 'ق', purchase_tax_id: await id('RCM') }), /الاحتساب العكسي/);
    await assert.rejects(save(c, { sku: 'T3', name_ar: 'ق', sale_tax_id: await id('IMP-PAID') }), /المتاحة للبيع/);
    const d: any = await T(c, (t) => VAT.readTax(t, c, 1));
    await T(c, (t) => VAT.setTaxActive(t, c, d.definition.id, { active: false, version: d.definition.version }));
    await assert.rejects(save(c, { sku: 'T4', name_ar: 'ق', purchase_tax_id: d.definition.id }), /النشطة/);
    const no = (input: any, re: RegExp) => assert.rejects(save(c, { sku: `T${randomBytes(2).toString('hex')}`, name_ar: 'ق', ...input }), re);
    await no({ inventory_account_id: await acct(c, '113') }, /المخزون/);
    await no({ inventory_account_id: await acct(c, '11303') }, /المخزون/);
    await no({ inventory_account_id: await acct(c, '11309') }, /المخزون/);
    await no({ inventory_account_id: await acct(c, '41001') }, /المخزون/);
    await no({ revenue_account_id: await acct(c, '51001') }, /الإيراد/);
    await no({ cogs_account_id: await acct(c, '41001') }, /تكلفة المباع/);
    const g = await acct(c, '113');
    const child = await T(c, (t) => A.createAccount(t, c, { parent_id: g, code: '11399', name: 'مخزون أقمشة فرعي', is_group: false, nature: 'debit', closing: 'permanent', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 } }));
    const ok: any = await save(c, { sku: 'T9', name_ar: 'ق', inventory_account_id: child.id });
    assert.equal(ok.accounts_state.inventory.account.code, '11399');
    await T(c, (t) => A.setStopDate(t, c, g, '2026-01-02'));
    await no({ inventory_account_id: child.id }, /المخزون/);
  });

  test('FP-17/21 usage: stopped or not-for-purchase blocks a new purchase invoice; not-for-sale blocks a new sale; the posted line keeps its snapshot', async () => {
    const c = await company('FP17');
    const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    const sup: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد' }));
    const r: any = await save(c, { sku: 'U1', name_ar: 'قماش أصلي', model: 'X1' });
    const ship = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش', party_id: sup.card.id, branch_id: branch.id, ownership: 'in_transit' }));
    const invoice = (extra: any = {}) => T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: r.card.id, amount: '100.00', metres: '10.00' }], ...extra } as any));
    const inv: any = await invoice();
    let v: any = await save(c, { name_ar: 'قماش أصلي', model: 'X1', purchasable: false, version: r.card.version }, r.card.id);
    await assert.rejects(invoice(), /غير متاح للشراء/);
    await assert.rejects(save(c, { name_ar: 'ق', model: 'X1', purchasable: false, sellable: false, version: v.card.version }, r.card.id), /الشراء أو البيع/);
    v = await save(c, { name_ar: 'اسم جديد', model: 'X1', purchasable: true, sellable: false, version: v.card.version }, r.card.id);
    const buyer = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل' }));
    await assert.rejects(T(c, (t) => INV.createInvoice(t, c, { kind: 'sale', branch_id: branch.id, party_id: buyer.id, date: '2026-10-18', payment_method: 'cash', lines: [{ item_id: r.card.id, qty: 1 }] })), /غير متاح للبيع/);
    v = await save(c, { name_ar: 'اسم جديد', model: 'X1', sellable: true, active: false, version: v.card.version }, r.card.id);
    await assert.rejects(invoice(), /موقوف/);
    const snap = (await T(c, (t) => t.query('select item_snapshot from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0].item_snapshot;
    assert.deepEqual([snap.name_ar, snap.sku, snap.model], ['قماش أصلي', 'U1', 'X1'], 'the posted line keeps the name it was posted with');
  });

  test('FP-22/24 rights, company bounds and the sample set: four fabrics with prices once, no stock or entry', async () => {
    const c = await company('FP22');
    const other = await company('FP22B');
    const r: any = await save(c, { sku: 'Z1', name_ar: 'ق' });
    await assert.rejects(T(other, (t) => P.readProduct(t, other, r.card.id)), /غير موجود/);
    const viewer: Ctx = { ...c, role: 'employee', grants: ['view'] };
    await T(viewer, (t) => P.listProducts(t, viewer));
    await assert.rejects(T(viewer, (t) => P.saveProduct(t, viewer, { sku: 'Z2', name_ar: 'ق' })), /صلاحية/);
    await T(c, (t) => VAT.seedTaxes(t, c));
    const before = await books(c);
    await T(c, (t) => CAT.loadDemo(t, c));
    const again: any = await T(c, (t) => CAT.loadDemo(t, c));
    assert.equal(again.added.length, 0);
    const list: any = await T(c, (t) => P.listProducts(t, c, { q: 'تجريبي' }));
    assert.equal(list.rows.filter((x: any) => x.sku.startsWith('D-FAB')).length, 4);
    const d1 = list.rows.find((x: any) => x.sku === 'D-FAB-001'), d4 = list.rows.find((x: any) => x.sku === 'D-FAB-004');
    const card: any = await T(c, (t) => P.readProduct(t, c, d1.id));
    const u = await units(c);
    const yard = card.prices.find((p: any) => p.unit_id === u.yard.id), metre = card.prices.find((p: any) => p.unit_id === u.metre.id);
    assert.deepEqual([yard.purchase_price, yard.wholesale_price, metre.retail_price, card.card.purchase_tax_id != null], ['12.50', '17.00', '24.00', true]);
    assert.deepEqual([d4.model, d4.color, d4.width], [null, null, null], 'the fourth sample has no specs on purpose');
    const after = await books(c);
    assert.deepEqual([after.e, after.l, after.q, after.vq, after.vv, after.a], [before.e, before.l, before.q, before.vq, before.vv, before.a]);
    const search: any = await T(c, (t) => P.listProducts(t, c, { q: 'TH-100' }));
    assert.deepEqual(search.rows.map((x: any) => x.sku), ['D-FAB-001'], 'search covers the model');
    const stats: any = await T(c, (t) => P.listProducts(t, c, { kind: 'fabric', status: 'active' }));
    assert.deepEqual([stats.stats.all, stats.stats.service], [stats.stats.fabric + 3, 3], 'the samples include three services');
  });
});
