// The AI accountant fills customer and supplier cards (2026-12-10). On the live system it wrote billing keys the card
// does not have (cr_number, vat_number, legal_form) and they were dropped in silence, so cards came out half empty.
// Now: common names land in the card's own fields, an unknown field is refused with the list of fields (so the agent
// corrects itself), older cards with stray keys still save, and the screen's supplier requests are unchanged.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_apf_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-apf-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const ONB = await import('../src/trader/onboarding.ts');
const SCOM = await import('../src/trader/sales-commercial.ts');
const SUP = await import('../src/trader/suppliers.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' } as Ctx;
  await T(c, (t) => ONB.quickStart(t, c, { start_date: '2026-01-01', accept_policy: true }));
  return c;
}
const billingOf = async (c: Ctx, id: number) => (await T(c, (t) => t.query('select billing, vat_number from parties where id = $1', [id]))).rows[0];

describe('the AI accountant fills customer and supplier cards completely', () => {
  test('a customer card: the names the agent used on the live system land in the card fields', async () => {
    const c = await company('APF1');
    const ai = { ...c, via: 'ai' } as Ctx;
    // exactly the keys the agent sent on 2026-12-0x, plus the national address
    const out: any = await T(ai, (t) => SCOM.saveCustomer(t, ai, {
      name: 'مؤسسة الريان للأقمشة', phone: '0551234567', email: 'info@rayan.test', contact_name: 'سالم',
      billing: { legalName: 'مؤسسة الريان للأقمشة', legal_form: 'مؤسسة', vat_number: '310123456700003', cr_number: '1010123456',
        country: 'SA', city: 'الرياض', district: 'العليا', street: 'التحلية', buildingNumber: '1234', postalCode: '12345', additional: '5678' } as any,
    }));
    const id = out.card?.id ?? out.id;
    const { billing, vat_number } = await billingOf(c, id);
    assert.equal(billing.taxNumber, '310123456700003');
    assert.equal(vat_number, '310123456700003');
    assert.equal(billing.vatStatus, 'registered', 'a VAT number means registered');
    assert.equal(billing.entityType, 'establishment', 'مؤسسة → establishment');
    assert.equal(billing.dealing, 'business');
    assert.equal(billing.identifierType, 'CRN');
    assert.equal(billing.identifierNumber, '1010123456', 'the commercial register is kept, not dropped');
    assert.equal(billing.postalCode, '12345');
    assert.ok(!('cr_number' in billing) && !('vat_number' in billing) && !('legal_form' in billing));
  });

  test('a customer card: a field the card does not have is refused with the list of fields', async () => {
    const c = await company('APF2');
    await assert.rejects(
      T(c, (t) => SCOM.saveCustomer(t, c, { name: 'عميل', billing: { legalName: 'عميل', fax_number: '011' } as any })),
      (e: any) => /fax_number/.test(e.message) && /identifierType/.test(e.message) && e.details?.field === 'billing.fax_number');
  });

  test('an older card that already holds a stray key still saves from the screen', async () => {
    const c = await company('APF3');
    const out: any = await T(c, (t) => SCOM.saveCustomer(t, c, { name: 'عميل قديم', billing: { legalName: 'عميل قديم', country: 'SA' } }));
    const id = out.card?.id ?? out.id;
    await T(c, (t) => t.query(`update parties set billing = billing || '{"cr_number":"1010999999"}'::jsonb where id = $1`, [id]));
    const card: any = await T(c, (t) => SCOM.readCustomer(t, c, id));
    const cur = card.card ?? card;
    const saved: any = await T(c, (t) => SCOM.saveCustomer(t, c, { ...cur, name: 'عميل قديم', billing: { ...cur.billing, city: 'جدة' }, version: cur.version }, id));
    assert.ok(saved);
    assert.equal((await billingOf(c, id)).billing.city, 'جدة');
  });

  test('a supplier card from the agent keeps the CR and VAT; an unknown field is refused; the screen is unchanged', async () => {
    const c = await company('APF4');
    const ai = { ...c, via: 'ai' } as Ctx;
    const s: any = await T(ai, (t) => SUP.createSupplier(t, ai, {
      reference: 'S-RYN', name: 'مصنع الريان', legal_name: 'شركة مصنع الريان', phone: '0112223333', email: 'sales@ryan.test',
      vat_number: '311111111100003', cr_number: '2050012345', iban: 'SA0380000000608010167519',
      address: { country: 'SA', city: 'الدمام', district: 'الفيصلية', street: 'الملك فهد', building: '4200', postal_code: '32241' },
    } as any));
    const card = s.card ?? s;
    assert.equal(card.tax_number, '311111111100003');
    assert.equal(card.vat_status, 'registered');
    assert.ok(card.custom_fields.some((f: any) => f.name === 'السجل التجاري' && f.value === '2050012345'), 'the CR is kept');
    assert.equal(card.bank.iban, 'SA0380000000608010167519');
    assert.equal(card.address.city, 'الدمام');
    await assert.rejects(T(ai, (t) => SUP.createSupplier(t, ai, { reference: 'S-X', name: 'س', fax: '1' } as any)), (e: any) => /fax/.test(e.message));
    // the screen's own request with an extra form key is untouched (no check outside the agent)
    const web: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'S-WEB', name: 'مورد الشاشة', ui_tab: 'main' } as any));
    assert.ok((web.card ?? web).id);
  });
});
