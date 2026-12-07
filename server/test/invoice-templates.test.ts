// Invoice print templates: the company may add a logo, header, footer and signature.
// The ZATCA body stays a sibling of that markup, and a template that wraps or drops it is refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_tpl_${randomBytes(3).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-tpl-${randomBytes(3).toString('hex')}`;
const { DomainError } = await import('../src/core/errors.ts');
const { DEFAULT_SHELL, readBrand } = await import('../src/pdf/template.ts');
const { invoiceHtml, previewInvoiceHtml } = await import('../src/pdf/render.ts');
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const CO = await import('../src/core/companies.ts');
const BRAND = await import('../src/trader/invoice-templates.ts');
type Ctx = import('../src/core/types.ts').Ctx;

const png = 'data:image/png;base64,' + 'A'.repeat(40);
const company = {
  name: 'منشأة التدريب', address: 'الرياض', vat_number: '310123456700003', cr_number: '1010654321',
  phone: '0112345678', invoice_footer: 'شكراً لتعاملكم', paper: 'A4',
};

function rejects(fn: () => unknown) {
  return assert.rejects(async () => { fn(); }, (e: unknown) => e instanceof DomainError);
}

test('a template adds the company marks and keeps the tax invoice body', async () => {
  const brand = readBrand({
    html: DEFAULT_SHELL, logo: png, signature: png,
    header_html: 'حسابنا <b>SA00</b><script>alert(1)</script>',
    footer_html: '<img src="https://evil.test/x.png">تذييل الشركة',
  });
  const html = await previewInvoiceHtml(company, brand);
  assert.match(html, /src="data:image\/png;base64,/);
  assert.match(html, /حسابنا <b>SA00<\/b>/);
  assert.doesNotMatch(html, /<script|alert\(1\)|evil\.test/);
  assert.match(html, /تذييل الشركة/);
  assert.match(html, /class="zatca-lock"/);
  for (const bit of ['فاتورة ضريبية', 'معلومات البائع', '310123456700003', 'معلومات المشتري', 'تاريخ ووقت الإصدار', 'رمز الاستجابة السريعة', 'المجموع مع الضريبة']) {
    assert.ok(html.includes(bit), bit);
  }
  const plain = await invoiceHtml({ kind: 'sale', number: 1, date: '2026-11-16', lines: [], net: 0, vat: 0, total: 0, discount: 0, zatca: { type: 'simplified' } }, company, null);
  assert.doesNotMatch(plain, /class="zatca-lock"/);
  assert.match(plain, /شكراً لتعاملكم/);
});

test('the tax body cannot be wrapped, dropped, or doubled', () => {
  assert.throws(() => readBrand({ html: '<div>{{document}}</div>' }), (e: unknown) => e instanceof DomainError);
  assert.throws(() => readBrand({ html: '<p>بلا نص</p>' }), (e: unknown) => e instanceof DomainError);
  assert.throws(() => readBrand({ html: '{{document}}{{document}}' }), (e: unknown) => e instanceof DomainError);
  return rejects(() => readBrand({ html: DEFAULT_SHELL, logo: 'https://evil.test/logo.png' }));
});

let adminId = 0;
const pw = randomBytes(18).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

test('the company keeps several templates and one of them prints', async () => {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code: 'TPL', name: 'شركة القوالب', manager_email: 'tpl@m.test', manager_name: 'مدير', seat_limit: 2 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: 'tpl-mgr', password: pw }));
  const c: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  const first = await T(c, (t) => BRAND.save(t, c, { name: 'الأول', html: DEFAULT_SHELL, header_html: 'ترويسة', is_default: false }));
  assert.equal(first.is_default, true);
  const second = await T(c, (t) => BRAND.save(t, c, { name: 'الثاني', html: DEFAULT_SHELL, footer_html: 'تذييل', is_default: true }));
  assert.equal(second.is_default, true);
  const again = await T(c, (t) => BRAND.get(t, c, first.id));
  assert.equal(again.is_default, false);
  const used = await T(c, (t) => BRAND.active(t, c));
  assert.equal(used?.footer_html, 'تذييل');
  const listed = await T(c, (t) => BRAND.list(t, c));
  assert.equal(listed.templates.length, 2);
  await T(c, (t) => BRAND.remove(t, c, second.id));
  assert.equal(await T(c, (t) => BRAND.active(t, c)), null);
});
