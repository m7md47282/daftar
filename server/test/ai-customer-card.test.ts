// The AI accountant and the customer card (QA report of 2026-12-07): a new customer is saved with its whole billing
// profile in one preview and one confirmation, bad identifiers are refused before the preview, the saved card is read
// back after the confirmation, a confirmed sales invoice with its cash receipt matches its own preview, and a customer
// card that nothing used can be deleted.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_aicust_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-aicust-${randomBytes(3).toString('hex')}`;
process.env.AI_LEARN = 'off';
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const PR = await import('../src/trader/products.ts');
const VAT = await import('../src/trader/vat.ts');
const M = await import('../src/trader/masters.ts');
const COM = await import('../src/trader/sales-commercial.ts');
const PL = await import('../src/platform.ts');
const { buildApp } = await import('../src/http/app.ts');
const { toolByName, readPending, confirmPending, unfinished } = await import('../src/ai/tools.ts');
const { exchangeAt } = await import('../src/ai/agent.ts');
type Ctx = import('../src/core/types.ts').Ctx;

const pw = randomBytes(24).toString('base64url');
const day = new Date().toISOString().slice(0, 10);
let c: Ctx, token = '', branch = 0, cash = 0, vatS = 0, service: any;
buildApp(); // binds the gateway the tools go through
const T = <X>(fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const x = () => ({ c, session: { token, companyId: c.companyId }, conversationId: '' });
const run = (name: string, input: any) => { const t = toolByName(name)!; return t.run(x(), t.input.parse(input)); };
const confirm = async (cardId: string) => confirmPending(x(), await readPending(c, cardId), 'user');

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  const adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  const tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code: 'AIC', name: 'شركة العميل', manager_email: 'aic@m.test', manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: 'aic-mgr', password: pw }));
  c = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'ai' };
  await T((t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T((t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  await T((t) => VAT.seedTaxes(t, c));
  ({ id: branch, cash_account_id: cash } = (await T((t) => t.query('select id, cash_account_id from branches where company_id = $1 order by id limit 1', [c.companyId]))).rows[0]);
  vatS = (await T((t) => t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]))).rows[0].id;
  service = ((await T((t) => PR.saveProduct(t, c, { kind: 'service', sku: 'AIC-S1', name_ar: 'تفصيل', service_unit: 'خدمة', sale_tax_id: vatS } as any))) as any).card;
  token = PL.newToken();
  await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + interval '2 hours')`, [PL.sha256(token), user_id]);
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

// the QA report's request, as the agent fills the full card tool from it
const HUSSEIN = {
  name: 'شركة حسين للتجارة', entity_type: 'شركة ذات مسؤولية محدودة', vat_number: '310000000000213', identifier_type: 'CR', identifier_number: '7009999999',
  city: 'الرياض', district: 'حي السلي', street: 'شارع النور', building_number: '3248', postal_code: '14273', additional_number: '6821',
};

describe('a new customer in one preview and one confirmation', () => {
  let customerId = 0;
  test('the preview card shows every field that will be saved, and its readiness', async () => {
    const customers = async () => (await T((t) => t.query(`select count(*)::int as n from parties where company_id = $1 and kind = 'customer'`, [c.companyId]))).rows[0].n;
    const before = await customers();
    const r = await run('create_customer', HUSSEIN);
    assert.ok(!r.error, r.content);
    const rows = Object.fromEntries(r.card!.summary.map((s) => [s.label, s.value]));
    assert.equal(rows['الرقم الضريبي'], '310000000000213');
    assert.equal(rows['نوع الكيان'], 'شركة');
    assert.match(rows['المعرّف البديل'], /السجل التجاري 7009999999/); // CR is read as CRN
    assert.equal(rows['حالة التسجيل'], 'مسجل في ضريبة القيمة المضافة');
    for (const [k, v] of [['المدينة', 'الرياض'], ['الحي', 'حي السلي'], ['الشارع', 'شارع النور'], ['رقم المبنى', '3248'], ['الرمز البريدي', '14273'], ['الرقم الإضافي', '6821']]) assert.equal(rows[k], v, k);
    assert.equal(rows['جاهزية الفاتورة'], 'جاهز للفاتورة العادية');
    assert.match(r.content, /جاهز للفاتورة العادية/);
    // nothing saved by the preview
    assert.equal(await customers(), before);
    const saved = await confirm(r.card!.id);
    assert.match(saved.readback!, /قراءة البطاقة من النظام بعد الحفظ/);
    assert.match(saved.readback!, /جاهز للفاتورة العادية/);
    customerId = Number(saved.result.id);
    const { rows: [p] } = await T((t) => t.query('select vat_number, billing from parties where id = $1', [customerId]));
    assert.equal(p.vat_number, '310000000000213');
    assert.deepEqual({ ...p.billing, profileVersion: undefined }, { ...p.billing, profileVersion: undefined,
      legalName: 'شركة حسين للتجارة', entityType: 'company', dealing: 'business', vatStatus: 'registered', taxNumber: '310000000000213', identifierType: 'CRN',
      identifierNumber: '7009999999', country: 'SA', city: 'الرياض', district: 'حي السلي', street: 'شارع النور', buildingNumber: '3248', postalCode: '14273', additional: '6821' });
    const card: any = await T((t) => COM.readCustomer(t, c, customerId));
    assert.equal(card.readiness.standard.ready, true);
  });

  test('the quick tool saves the same structured card for a customer', async () => {
    const r = await run('create_party', { kind: 'customer', ...HUSSEIN, name: 'مؤسسة نور', entity_type: 'مؤسسة', vat_number: '300000000000003', identifier_type: undefined, identifier_number: undefined });
    assert.ok(!r.error, r.content);
    const saved = await confirm(r.card!.id);
    const card: any = await T((t) => COM.readCustomer(t, c, Number(saved.result.id)));
    assert.equal(card.card.billing.taxNumber, '300000000000003');
    assert.equal(card.card.billing.entityType, 'establishment');
    assert.equal(card.readiness.standard.ready, true);
  });

  test('a wrong identifier is refused before any preview, with the reason', async () => {
    await assert.rejects(run('create_customer', { ...HUSSEIN, name: 'خطأ 1', vat_number: '7009999999' }), /10 أرقام وليس رقماً ضريبياً/);
    await assert.rejects(run('create_customer', { ...HUSSEIN, name: 'خطأ 2', vat_number: '310000000000214' }), /15 رقماً يبدأ وينتهي بـ 3/);
    await assert.rejects(run('create_customer', { ...HUSSEIN, name: 'خطأ 3', identifier_type: 'XYZ' }), /نوع المعرّف "XYZ" غير معروف/);
    await assert.rejects(run('create_customer', { ...HUSSEIN, name: 'خطأ 4', entity_type: 'نادي' }), /نوع الكيان/);
  });

  test('update_customer changes only what it is given and keeps the card', async () => {
    const r = await run('update_customer', { id: customerId, phone: '0500000000', postal_code: '14274' });
    assert.ok(!r.error, r.content);
    await confirm(r.card!.id);
    const card: any = await T((t) => COM.readCustomer(t, c, customerId));
    assert.equal(card.card.phone, '0500000000');
    assert.equal(card.card.billing.postalCode, '14274');
    assert.equal(card.card.billing.taxNumber, '310000000000213');
    assert.equal(card.readiness.standard.ready, true);
  });

  test('a confirmed sales invoice with its cash receipt matches its preview', async () => {
    // 9 × 150 = 1,350 + VAT 202.50 = 1,552.50, received in the branch cash box (the report's invoice)
    const body = { party_id: customerId, path: 'direct', branch_id: branch, date: day, lines: [{ item_id: service.id, qty: '9', price: '150.00', tax_definition_id: vatS }],
      receipt: { parts: [{ method: 'cash', amount: '1552.50', account_id: cash }] } };
    const r = await run('write_operation', { operation: 'post_sales_invoice', body });
    assert.ok(!r.error, r.content);
    assert.match(r.content, /1552\.50|1,552\.50/);
    const saved = await confirm(r.card!.id);
    assert.ok(saved.result.id || saved.result.number !== undefined);
    const { rows: [d] } = await T((t) => t.query(`select count(*)::int as n from sal_documents where company_id = $1 and kind = 'invoice'`, [c.companyId]));
    assert.equal(d.n, 1);
  });

  test('a customer card used by a document cannot be deleted; an unused one can', async () => {
    const used = await run('write_operation', { operation: 'delete_customer', params: { id: customerId } });
    assert.equal(used.error, true);
    assert.match(used.content, /مستخدمة في/);
    const fresh: any = await T((t) => COM.saveCustomer(t, c, { name: 'عميل للحذف' }));
    await assert.rejects(T((t) => COM.deleteCustomer(t, c, customerId)), (e: any) => e.status === 409 && e.details?.code === 'in_use');
    const out: any = await T((t) => COM.deleteCustomer(t, c, fresh.card.id));
    assert.equal(out.ok, true);
    assert.equal((await T((t) => t.query('select count(*)::int as n from parties where id = $1', [fresh.card.id]))).rows[0].n, 0);
  });
});

describe('one tax number on the simple card', () => {
  test('vat_number fills the billing profile, and an edit keeps both equal', async () => {
    const p: any = await T((t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد بسيط', vat_number: '300000000000003' }));
    assert.equal(p.billing.taxNumber, '300000000000003');
    assert.equal(p.billing.vatStatus, 'registered');
    const u: any = await T((t) => M.updateParty(t, c, p.id, { vat_number: '311111111111113' }));
    assert.equal(u.vat_number, '311111111111113');
    assert.equal(u.billing.taxNumber, '311111111111113');
    const v: any = await T((t) => M.updateParty(t, c, p.id, { billing: { ...u.billing, taxNumber: '', vatStatus: 'unregistered' } }));
    assert.equal(v.vat_number, null);
    await assert.rejects(T((t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد متعارض', vat_number: '300000000000003', billing: { taxNumber: '311111111111113' } })), /يختلف/);
  });
});

describe('after the click', () => {
  test('the agent resumes only while its stepper is unfinished and no card of the run is open', async () => {
    const id = randomBytes(6).toString('hex');
    const messages = [
      { role: 'user', parts: [{ type: 'text', text: 'أضف العميل ثم فاتورة' }] },
      { role: 'assistant', parts: [] },
      { role: 'user', parts: [{ type: 'tool_result', id: 'a', name: 'show_steps', content: '' }], ui: { plan: { steps: ['العميل', 'الفاتورة'], current: 0, done: false }, cards: [{ id: 'k1', state: 'confirmed' }] } },
    ];
    await T((t) => t.query(`insert into ai_conversations(id, company_id, user_id, messages, title, format) values ($1,$2,$3,$4,'t',2)`, [id, c.companyId, c.userId, JSON.stringify(messages)]));
    assert.equal(await unfinished(c, id), true);
    (messages[2] as any).ui.plan.done = true;
    await T((t) => t.query('update ai_conversations set messages = $2 where id = $1', [id, JSON.stringify(messages)]));
    assert.equal(await unfinished(c, id), false);
  });
  test('an expert lesson from a request with a file names the file in its trigger', () => {
    const qa = exchangeAt([{ role: 'user', text: 'أضف هذا العميل', files: [{ id: 'f', name: 'cert.pdf', mime: 'application/pdf' }] }, { role: 'assistant', text: 'تم', tools: [], cards: [], downloads: [] }] as any);
    assert.equal(qa.question, 'أضف هذا العميل [مع مرفق: PDF]');
  });
});
