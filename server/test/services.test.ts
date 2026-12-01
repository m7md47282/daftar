// The service card (handoff step 4 of 4): server side of SRV-01..SRV-16, including the purchase-invoice link the
// handoff lists as still to build (SRV-11..13): a service card on a shipment-eligible or a direct cost line.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_srv_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-srv-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const A = await import('../src/core/accounts.ts');
const M = await import('../src/trader/masters.ts');
const P = await import('../src/trader/products.ts');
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
const svc = (c: Ctx, input: any, id?: number) => T(c, (t) => P.saveProduct(t, c, { kind: 'service', ...input }, id));
const books = (c: Ctx) => T(c, async (t) => (await t.query(`select (select count(*) from journal_entries)::int as e, (select count(*) from journal_lines)::int as l,
  (select coalesce(sum(qty_milli),0)::text from item_stock) as q, (select count(*) from item_valuations)::int as v, (select count(*) from supplier_open)::int as s`)).rows[0]);
async function entry(c: Ctx, docId: number) {
  const { rows } = await T(c, (t) => t.query(
    `select d.code, sum(jl.debit)::numeric(20,2)::text as dr, sum(jl.credit)::numeric(20,2)::text as cr
     from pur_documents p join journal_lines jl on jl.entry_id = p.entry_id join account_definitions d on d.account_id = jl.account_id and d.valid_to is null
     where p.id = $1 group by d.code order by d.code`, [docId]));
  return Object.fromEntries(rows.map((r: any) => [r.code, r.dr !== '0.00' ? `Dr ${r.dr}` : `Cr ${r.cr}`]));
}

describe('بطاقة الخدمة', () => {
  test('SRV-01/03/10 name, SKU and unit only: SRV-0001, 43001/51003 suggested, no fabric fields, no stock or entry', async () => {
    const c = await company('SV1');
    const blank: any = await T(c, (t) => P.blankProduct(t, c, 'service'));
    assert.deepEqual([blank.sku, blank.service_unit, blank.defaults.service_revenue.code, blank.defaults.service_expense.code], ['SRV-0001', 'خدمة', '43001', '51003']);
    const before = await books(c);
    const r: any = await svc(c, { sku: blank.sku, name_ar: 'نقل وارد', service_unit: 'خدمة' });
    assert.deepEqual([r.card.kind, r.card.purchase_price, r.card.sale_price, r.card.category_id, r.card.description], ['service', null, null, null, null]);
    assert.deepEqual([r.accounts_state.revenue.account.code, r.accounts_state.expense.account.code], ['43001', '51003']);
    assert.ok(!('unit_profile' in r) && !('inventory_account_id' in r.card), 'no fabric units or inventory account on a service');
    for (const [k, v] of [['model', 'X'], ['width', '150'], ['composition', 'قطن'], ['estimated_cost', '5'], ['inventory_account_id', await acct(c, '11301')]] as [string, unknown][])
      await assert.rejects(svc(c, { sku: `S-${k}`, name_ar: 'خ', service_unit: 'خدمة', [k]: v }), /خاص بالقماش/);
    assert.deepEqual(await books(c), before, 'a service card has no metres, stock value or entry');
    const list: any = await T(c, (t) => P.listProducts(t, c, { kind: 'service' }));
    assert.deepEqual([list.rows[0].service_unit, list.rows[0].model, list.stats.service], ['خدمة', null, 1]);
  });

  test('a service card keeps its cost treatment: expense by default, an asset spread over the goods when chosen, anything else refused', async () => {
    const c = await company('SVT');
    const plain: any = await svc(c, { sku: 'SRV-T1', name_ar: 'صيانة', service_unit: 'خدمة' });
    assert.equal(plain.card.cost_treatment, 'expense');
    const freight: any = await svc(c, { sku: 'SRV-T2', name_ar: 'شحن بحري', service_unit: 'خدمة', cost_treatment: 'inventory' });
    assert.equal(freight.card.cost_treatment, 'inventory');
    assert.equal(freight.defaults.service_asset.code, '11701', 'the asset account comes from the chart (the shipment clearing role)');
    const again: any = await svc(c, { name_ar: 'شحن بحري', version: freight.card.version }, freight.card.id);
    // the asset account is the company's shipment clearing account: a manager moves it while it holds nothing
    const other = freight.accounts.asset.find((a: any) => a.code !== '11701' && a.code.startsWith('117'))
      ?? freight.accounts.asset.find((a: any) => a.code !== '11701');
    assert.ok(!freight.accounts.asset.some((a: any) => a.code.startsWith('113')), 'inventory accounts are not offered');
    await assert.rejects(svc(c, { name_ar: 'شحن بحري', version: again.card.version, asset_account_id: freight.accounts.inventory?.[0]?.id ?? -1 }, freight.card.id), /حساب أصل/);
    const moved: any = await svc(c, { name_ar: 'شحن بحري', version: again.card.version, asset_account_id: other.id }, freight.card.id);
    assert.equal(moved.defaults.service_asset.id, other.id);
    const plainNow: any = await T(c, (t) => P.readProduct(t, c, plain.card.id));
    assert.equal(plainNow.defaults.service_asset.id, other.id, 'one account for the whole company');
    assert.equal(again.card.cost_treatment, 'inventory', 'an edit without the field keeps it');
    await assert.rejects(svc(c, { sku: 'SRV-T3', name_ar: 'خ', service_unit: 'خدمة', cost_treatment: 'other' }), /مصروف، أو أصل/);
    const list: any = await T(c, (t) => P.listProducts(t, c, { kind: 'service' }));
    assert.deepEqual(list.rows.map((r: any) => r.cost_treatment).sort(), ['expense', 'inventory']);
  });

  test('SRV-02/04/05/06 SKU shared with fabrics in any case; usage; prices blank vs zero; the 50-character unit', async () => {
    const c = await company('SV2');
    await T(c, (t) => P.saveProduct(t, c, { sku: 'Cut-1', name_ar: 'قماش' }));
    await assert.rejects(svc(c, { sku: 'CUT-1', name_ar: 'خ', service_unit: 'خدمة' }), /مستخدم لصنف أو خدمة/);
    await assert.rejects(svc(c, { sku: 'S1', name_ar: 'خ', service_unit: 'خدمة', purchasable: false, sellable: false }), /الشراء أو البيع/);
    const r: any = await svc(c, { sku: 'S2', name_ar: 'خ', service_unit: 'ساعة', purchase_price: '', sale_price: '0', sale_includes_tax: true });
    assert.deepEqual([r.card.purchase_price, r.card.sale_price, r.card.sale_includes_tax, r.card.purchase_includes_tax], [null, '0.00', true, false]);
    await assert.rejects(svc(c, { sku: 'S3', name_ar: 'خ', service_unit: 'خدمة', purchase_price: '-1' }), /غير سالب/);
    await assert.rejects(svc(c, { sku: 'S4', name_ar: 'خ', service_unit: 'خدمة', sale_price: '1.005' }), /منزلتين/);
    await svc(c, { sku: 'S5', name_ar: 'خ', service_unit: 'و'.repeat(50) });
    await assert.rejects(svc(c, { sku: 'S6', name_ar: 'خ', service_unit: 'و'.repeat(51) }), /50/);
    await assert.rejects(svc(c, { sku: 'S7', name_ar: 'خ', service_unit: '  ' }), /وحدة الخدمة/);
    await assert.rejects(svc(c, { name_ar: 'خ', service_unit: 'خدمة', kind: 'fabric', version: r.card.version }, r.card.id), /ثابت/);
  });

  test('SRV-07/08 taxes: reverse charge allowed, goods imports refused; accounts by class, not a group or a stopped one', async () => {
    const c = await company('SV3');
    await T(c, (t) => VAT.seedTaxes(t, c));
    const id = async (code: string) => (await T(c, (t) => t.query('select id from tax_definitions where code = $1', [code]))).rows[0].id;
    const ok: any = await svc(c, { sku: 'R1', name_ar: 'خدمة مستوردة', service_unit: 'خدمة', purchase_tax_id: await id('RCM') });
    assert.equal(ok.card.purchase_tax_id, await id('RCM'));
    await assert.rejects(svc(c, { sku: 'R2', name_ar: 'خ', service_unit: 'خدمة', purchase_tax_id: await id('IMP-PAID') }), /استيراد بضائع/);
    await assert.rejects(svc(c, { sku: 'R3', name_ar: 'خ', service_unit: 'خدمة', purchase_tax_id: await id('IMP-RETURN') }), /استيراد بضائع/);
    const no = (input: any, re: RegExp) => assert.rejects(svc(c, { sku: `R${randomBytes(2).toString('hex')}`, name_ar: 'خ', service_unit: 'خدمة', ...input }), re);
    await no({ revenue_account_id: await acct(c, '43') }, /إيراد الخدمة/);
    await no({ revenue_account_id: await acct(c, '51003') }, /إيراد الخدمة/);
    await no({ expense_account_id: await acct(c, '43001') }, /مصروف/);
    await no({ expense_account_id: await acct(c, '11701') }, /مصروف/);
    const e = await acct(c, '51003');
    await T(c, (t) => A.setStopDate(t, c, e, '2026-01-02'));
    await no({ expense_account_id: e }, /مصروف/);
    const still: any = await svc(c, { name_ar: 'خدمة مستوردة', service_unit: 'خدمة', version: ok.card.version }, ok.card.id);
    assert.equal(still.card.expense_account_id, e, 'an unchanged account stays on the card; the setup fault shows');
    assert.equal(still.accounts_state.expense.ok, false);
  });

  test('SRV-09 a stale version is refused with nothing written; rights are enforced', async () => {
    const c = await company('SV4');
    const r: any = await svc(c, { sku: 'V1', name_ar: 'خ', service_unit: 'خدمة' });
    await svc(c, { name_ar: 'خ2', service_unit: 'خدمة', version: r.card.version }, r.card.id);
    await assert.rejects(svc(c, { name_ar: 'خ3', service_unit: 'خدمة', version: r.card.version }, r.card.id), /أعد قراءة/);
    assert.equal((await T(c, (t) => P.readProduct(t, c, r.card.id)) as any).card.name_ar, 'خ2');
    const viewer: Ctx = { ...c, role: 'employee', grants: ['view'] };
    await assert.rejects(T(viewer, (t) => P.saveProduct(t, viewer, { kind: 'service', sku: 'V2', name_ar: 'خ', service_unit: 'خدمة' } as any)), /صلاحية/);
  });

  test('SRV-11/12/13/16 on a purchase invoice: a shipment-eligible service from another supplier, a direct one on its own account, never as goods', async () => {
    const c = await company('SV5');
    await T(c, (t) => VAT.seedTaxes(t, c));
    const vatS = (await T(c, (t) => t.query(`select id from tax_definitions where code = 'VAT-S'`))).rows[0].id;
    const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    const fabricSupplier: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد قماش', legal_name: 'مورد القماش', vat_status: 'registered', tax_number: '300000000000013', address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } }));
    const carrier: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND002', name: 'شركة نقل', legal_name: 'شركة النقل', vat_status: 'registered', tax_number: '300000000000023', address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } }));
    const transport: any = await svc(c, { sku: 'SRV-0001', name_ar: 'نقل وارد', service_unit: 'رحلة', purchase_price: '450', sellable: false });
    const ship = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش', party_id: fabricSupplier.card.id, branch_id: branch.id, ownership: 'in_transit' }));
    const before = (await T(c, (t) => t.query(`select coalesce(sum(metres),0)::text as m from purchasing_document_lines where company_id = $1`, [c.companyId]))).rows[0].m;
    const inv: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: carrier.card.id, shipment_id: ship.id,
      lines: [{ kind: 'shared', service_id: transport.card.id, amount: '450.00' }],
      tax: { definition_id: vatS, deductible_percent: '100', deductible_confirmed: true } } as any));
    assert.deepEqual(await entry(c, inv.id), { '11501': 'Dr 67.50', '11701': 'Dr 450.00', '2110101': 'Cr 517.50' });
    const line = (await T(c, (t) => t.query('select item_id, metres::text, item_snapshot from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0];
    assert.deepEqual([line.item_id, line.metres, line.item_snapshot.name_ar, line.item_snapshot.service_unit, line.item_snapshot.service_id], [null, '0', 'نقل وارد', 'رحلة', transport.card.id]);
    assert.equal((await T(c, (t) => t.query(`select coalesce(sum(metres),0)::text as m from purchasing_document_lines where company_id = $1`, [c.companyId]))).rows[0].m, before, 'no service metres');
    // a direct (not capitalised) service lands on its own cost account, not the generic ineligible role
    const direct: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: carrier.card.id, shipment_id: ship.id,
      lines: [{ kind: 'ineligible', service_id: transport.card.id, amount: '100.00' }] } as any));
    assert.deepEqual(await entry(c, direct.id), { '2110101': 'Cr 100.00', '51003': 'Dr 100.00' });
    // an asset not spread over goods: the service's own asset account (a prepayment by default), outside the shipment
    const insurance: any = await svc(c, { sku: 'SRV-0009', name_ar: 'تأمين سنوي', service_unit: 'خدمة', sellable: false, cost_treatment: 'asset' });
    assert.equal(insurance.defaults.service_own_asset.code, '11402');
    const kept_: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: carrier.card.id,
      lines: [{ kind: 'ineligible', asset: true, service_id: insurance.card.id, amount: '1200.00' }] } as any));
    assert.deepEqual(await entry(c, kept_.id), { '11402': 'Dr 1200.00', '2110101': 'Cr 1200.00' });
    const other = insurance.accounts.asset.find((a: any) => a.code === '12305');
    const moved: any = await svc(c, { name_ar: 'تأمين سنوي', service_asset_account_id: other.id, version: insurance.card.version }, insurance.card.id);
    assert.equal(moved.card.service_asset_account_id, other.id, 'the asset account is the card\'s own and can change');
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: carrier.card.id,
      lines: [{ kind: 'ineligible', asset: true, service_id: transport.card.id, amount: '10.00' }] } as any)), /بلا حساب أصل/);
    // never a goods line, never on the older direct invoice that moves stock
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: carrier.card.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: transport.card.id, amount: '10.00', metres: '1.00' }] } as any)), /بطاقة خدمة/);
    await assert.rejects(T(c, (t) => INV.createInvoice(t, c, { kind: 'purchase', branch_id: branch.id, party_id: carrier.card.id, date: '2026-10-18', payment_method: 'cash',
      lines: [{ item_id: transport.card.id, qty: 1, price: '10' }] })), /بطاقة خدمة/);
    // a stopped or not-for-purchase service is refused on a new invoice; the posted one keeps its snapshot
    await svc(c, { name_ar: 'نقل وارد (معدل)', service_unit: 'رحلة', active: false, sellable: false, version: transport.card.version }, transport.card.id);
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: carrier.card.id, shipment_id: ship.id,
      lines: [{ kind: 'shared', service_id: transport.card.id, amount: '50.00' }] } as any)), /موقوف/);
    const kept = (await T(c, (t) => t.query('select item_snapshot from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0].item_snapshot;
    assert.equal(kept.name_ar, 'نقل وارد');
  });
});
