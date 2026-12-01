import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { pageRows, type PageQuery } from '../core/paging.ts';
import { audit } from '../core/audit.ts';
import { saveProduct } from './products.ts';
import { ensureUnits } from './units.ts';

// Products and costs → item categories (handoff step 2 of 4). A category only organises cards for search, filters and
// counts. It carries no account, tax, price, unit, quantity or balance, and saving it posts nothing.

const bad = (field: string, msg: string): never => fail(msg, 400, { field });

// Uniqueness form, as stored in code_key/name_key: NFKC, case folded, inner spaces collapsed.
export const uniqueKey = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
// Search form, wider and never stored: also drops diacritics and folds hamza, taa marbuta and alef maqsura.
export const searchKey = (s: unknown) => uniqueKey(String(s ?? ''))
  .replace(/[ً-ْـ]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
  .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));

// Managing categories follows the inventory (fabric cycle) right, like units; reading follows view.
const canManage = (c: Ctx) => hasGrant(c, 'fabric');
const requireManage = (c: Ctx) => { if (!canManage(c)) fail('لا تملك صلاحية إدارة التصنيفات', 403); };

const COLS = `k.id, k.code, k.name, k.description, k.active, k.version, k.demo_key, k.created_at, k.updated_at,
  (select count(*) from items i where i.company_id = k.company_id and i.category_id = k.id)::int as product_count`;

export async function suggestCode(tx: Tx, c: Ctx) {
  const { rows } = await tx.query('select code_key from item_categories where company_id = $1', [c.companyId]);
  const used = new Set(rows.map((r) => r.code_key));
  for (let n = 1; ; n++) { const code = `CAT-${String(n).padStart(4, '0')}`; if (!used.has(uniqueKey(code))) return code; }
}

export async function listCategories(tx: Tx, c: Ctx, query: { q?: string; status?: string } & PageQuery = {}) {
  requireOp(c, 'view');
  const { rows } = await tx.query(`select ${COLS} from item_categories k where k.company_id = $1 order by k.code_key`, [c.companyId]);
  const q = searchKey(query.q);
  const filtered = rows.filter((k) => (!q || [k.code, k.name, k.description].some((v) => searchKey(v).includes(q))) &&
    (query.status !== 'active' || k.active) && (query.status !== 'stopped' || !k.active));
  const { rows: [{ linked }] } = await tx.query('select count(*)::int as linked from items where company_id = $1 and category_id is not null', [c.companyId]);
  return {
    ...pageRows(filtered, query),
    stats: { defined: rows.length, active: rows.filter((k) => k.active).length, linked },
    can: { manage: canManage(c) },
  };
}

export async function readCategory(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'view');
  const { rows: [k] } = await tx.query(`select ${COLS} from item_categories k where k.id = $1 and k.company_id = $2`, [id, c.companyId]);
  if (!k) fail('التصنيف غير موجود', 404);
  return { category: k, can: { manage: canManage(c) } };
}

export async function blankCategory(tx: Tx, c: Ctx) {
  requireOp(c, 'view');
  return { code: await suggestCode(tx, c), can: { manage: canManage(c) } };
}

type Input = { code?: string; name?: string; description?: string; active?: unknown; version?: number };

function clean(input: Input) {
  const name = String(input.name ?? '').trim();
  if (!name) bad('name', 'أدخل اسم التصنيف');
  if (name.length > 160) bad('name', 'اسم التصنيف حتى 160 حرفًا');
  const description = String(input.description ?? '').trim();
  if (description.length > 2000) bad('description', 'الوصف حتى 2000 حرف');
  if (input.active !== undefined && typeof input.active !== 'boolean') bad('active', 'الحالة: نشط أو موقوف');
  return { name, nameKey: uniqueKey(name), description: description || null };
}

async function taken(tx: Tx, c: Ctx, column: 'code_key' | 'name_key', key: string, exceptId: number | null) {
  const { rows: [r] } = await tx.query(`select id from item_categories where company_id = $1 and ${column} = $2 and ($3::int is null or id <> $3)`, [c.companyId, key, exceptId]);
  return r?.id as number | undefined;
}

// A race between two saves of the same code or name ends at the database's unique keys; the loser gets the same message.
async function guarded<X>(fn: () => Promise<X>): Promise<X> {
  try { return await fn(); } catch (e: any) {
    if (e?.code === '23505' && /code_key/.test(e.constraint ?? e.detail ?? '')) fail('رمز التصنيف مستخدم لتصنيف آخر', 409, { field: 'code' });
    if (e?.code === '23505' && /name_key/.test(e.constraint ?? e.detail ?? '')) fail('اسم التصنيف مستخدم لتصنيف آخر', 409, { field: 'name' });
    throw e;
  }
}

export async function createCategory(tx: Tx, c: Ctx, input: Input) {
  requireManage(c);
  const code = String(input.code ?? '').trim();
  if (!code) bad('code', 'أدخل رمز التصنيف');
  if (code.length > 60) bad('code', 'رمز التصنيف حتى 60 حرفًا');
  if (/[\u0000-\u001f\u007f-\u009f]/.test(code)) bad('code', 'رمز التصنيف لا يحتوي محارف تحكم');
  const k = clean(input);
  const codeKey = uniqueKey(code);
  if (await taken(tx, c, 'code_key', codeKey, null)) fail('رمز التصنيف مستخدم لتصنيف آخر', 409, { field: 'code' });
  if (await taken(tx, c, 'name_key', k.nameKey, null)) fail('اسم التصنيف مستخدم لتصنيف آخر', 409, { field: 'name' });
  const { rows: [row] } = await guarded(() => tx.query(
    `insert into item_categories(company_id, code, code_key, name, name_key, description, active, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [c.companyId, code, codeKey, k.name, k.nameKey, k.description, input.active !== false, c.userId]));
  await audit(tx, c, 'category.create', 'item_category', row.id, { after: { code, name: k.name, description: k.description, active: input.active !== false } });
  return readCategory(tx, c, row.id);
}

// The code and identity stay; name, description and status change, with the version checked.
export async function updateCategory(tx: Tx, c: Ctx, id: number, input: Input) {
  requireManage(c);
  const { rows: [before] } = await tx.query('select * from item_categories where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!before) fail('التصنيف غير موجود', 404);
  if (input.version == null || Number(input.version) !== before.version) fail('تغير التصنيف من نافذة أخرى؛ أعد قراءة النسخة المحفوظة قبل الحفظ', 409);
  if (input.code !== undefined && String(input.code).trim() !== before.code) bad('code', 'رمز التصنيف ثابت بعد الحفظ');
  const k = clean({ name: input.name ?? before.name, description: input.description ?? before.description ?? '', active: input.active });
  if (await taken(tx, c, 'name_key', k.nameKey, id)) fail('اسم التصنيف مستخدم لتصنيف آخر', 409, { field: 'name' });
  const active = input.active === undefined ? before.active : input.active === true;
  await guarded(() => tx.query(
    `update item_categories set name = $2, name_key = $3, description = $4, active = $5, version = version + 1, updated_by = $6, updated_at = now() where id = $1`,
    [id, k.name, k.nameKey, k.description, active, c.userId]));
  await audit(tx, c, 'category.update', 'item_category', id, {
    before: { name: before.name, description: before.description, active: before.active }, after: { name: k.name, description: k.description, active } });
  return readCategory(tx, c, id);
}

// For item cards: an active category, or the stopped one the card already had. A missing one is refused, never created.
export async function categoryFor(tx: Tx, c: Ctx, categoryId: unknown, current: number | null) {
  if (categoryId === null || categoryId === '' || categoryId === undefined) return null;
  const id = Number(categoryId);
  const { rows: [k] } = await tx.query('select id, name, active from item_categories where id = $1 and company_id = $2', [Number.isInteger(id) ? id : 0, c.companyId]);
  if (!k) fail('التصنيف غير موجود', 400, { field: 'category_id' });
  if (!k.active && k.id !== current) fail(`التصنيف «${k.name}» موقوف ولا يُسند لبطاقة جديدة`, 400, { field: 'category_id' });
  return k as { id: number; name: string; active: boolean };
}

// ---------------------------------------------------------------- sample set (download and a duplicate-safe load)

export const DEMO = {
  set: 'daftar-catalog-demo-v1', tag: 'demo', note: 'بيانات تجريبية للمراجعة فقط؛ لا أرصدة ولا قيود ولا فواتير ولا شحنات.',
  categories: [
    { key: 'DEMO-CAT-001', code: 'D-CAT-001', name: 'أقمشة رجالية', description: 'أقمشة الثياب والبدل الرجالية.' },
    { key: 'DEMO-CAT-002', code: 'D-CAT-002', name: 'أقمشة نسائية وبطانات', description: 'أقمشة العبايات والفساتين والبطانات.' },
    { key: 'DEMO-CAT-003', code: 'D-CAT-003', name: 'أقمشة مفروشات', description: 'أقمشة الستائر والكنب والمفارش.' },
    { key: 'DEMO-CAT-004', code: 'D-CAT-004', name: 'خدمات الشحن والتجهيز', description: 'خدمات النقل والتخليص والتجهيز.' },
  ],
  // purchase and wholesale per yard, retail per metre, SAR before VAT. The fourth has no model, colour or width on purpose.
  fabrics: [
    { key: 'D-FAB-001', code: 'D-FAB-001', name: 'قماش أثواب قطني أبيض — تجريبي', category: 'DEMO-CAT-001', model: 'TH-100', color: 'أبيض', width: '150', purchase: '12.50', wholesale: '17.00', retail: '24.00' },
    { key: 'D-FAB-002', code: 'D-FAB-002', name: 'قماش كريب عبايات أسود — تجريبي', category: 'DEMO-CAT-002', model: 'CR-200', color: 'أسود', width: '145', purchase: '18.00', wholesale: '24.00', retail: '34.00' },
    { key: 'D-FAB-003', code: 'D-FAB-003', name: 'قماش ستائر بيج — تجريبي', category: 'DEMO-CAT-003', model: 'CU-300', color: 'بيج', width: '280', purchase: '28.00', wholesale: '37.00', retail: '52.00' },
    { key: 'D-FAB-004', code: 'D-FAB-004', name: 'قماش بطانة — تجريبي', category: 'DEMO-CAT-002', model: null, color: null, width: null, purchase: '5.50', wholesale: '8.00', retail: '12.00' },
  ] as { key: string; code: string; name: string; category: string; model: string | null; color: string | null; width: string | null; purchase: string; wholesale: string; retail: string }[],
  // SAR before VAT; a blank sale price means the document decides
  services: [
    { key: 'D-SRV-001', code: 'D-SRV-001', name: 'نقل شحنة أقمشة — تجريبي', category: 'DEMO-CAT-004', unit: 'خدمة', purchasable: true, sellable: false, purchase: '450.00', sale: null },
    { key: 'D-SRV-002', code: 'D-SRV-002', name: 'أتعاب تخليص شحنة — تجريبي', category: 'DEMO-CAT-004', unit: 'خدمة', purchasable: true, sellable: false, purchase: '650.00', sale: null },
    { key: 'D-SRV-003', code: 'D-SRV-003', name: 'قص وتجهيز أقمشة — تجريبي', category: 'DEMO-CAT-004', unit: 'خدمة', purchasable: true, sellable: true, purchase: '30.00', sale: '60.00' },
  ] as { key: string; code: string; name: string; category: string; unit: string; purchasable: boolean; sellable: boolean; purchase: string; sale: string | null }[],
};

// Adds the sample categories and fabric cards once. An existing sample row is left as the user edited it; a code or
// name already used by someone else's row is reported, never replaced. Services wait for the service card (step 4).
export async function loadDemo(tx: Tx, c: Ctx) {
  requireManage(c);
  const report = { added: [] as string[], kept: [] as string[], conflicts: [] as string[], skipped: [] as string[] };
  const ids = new Map<string, number>();
  for (const d of DEMO.categories) {
    const { rows: [mine] } = await tx.query('select id from item_categories where company_id = $1 and demo_key = $2', [c.companyId, d.key]);
    if (mine) { ids.set(d.key, mine.id); report.kept.push(d.code); continue; }
    const clash = (await taken(tx, c, 'code_key', uniqueKey(d.code), null)) ?? (await taken(tx, c, 'name_key', uniqueKey(d.name), null));
    if (clash) { report.conflicts.push(`${d.code} — ${d.name}`); continue; }
    const { rows: [row] } = await tx.query(
      `insert into item_categories(company_id, code, code_key, name, name_key, description, demo_key, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [c.companyId, d.code, uniqueKey(d.code), d.name, uniqueKey(d.name), `${d.description} (تجريبي)`, d.key, c.userId]);
    ids.set(d.key, row.id); report.added.push(d.code);
  }
  // fabrics through the card itself: units, prices, the local VAT default when defined, the approved accounts
  await ensureUnits(tx, c);
  const { rows: units } = await tx.query(`select id, key from units where company_id = $1`, [c.companyId]);
  const unit = (k: string) => units.find((u) => u.key === k)?.id;
  const { rows: [vat] } = await tx.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S' and active`, [c.companyId]);
  for (const f of DEMO.fabrics) {
    const { rows: [has] } = await tx.query('select id, name_ar from items where company_id = $1 and sku_key = $2', [c.companyId, uniqueKey(f.code)]);
    if (has) { (has.name_ar === f.name ? report.kept : report.conflicts).push(f.code); continue; }
    const prices = unit('yard')
      ? [{ unit_id: unit('yard'), purchase_price: f.purchase, wholesale_price: f.wholesale }, { unit_id: unit('metre'), retail_price: f.retail }]
      : [{ unit_id: unit('metre'), purchase_price: f.purchase, wholesale_price: f.wholesale, retail_price: f.retail }];
    await saveProduct(tx, c, {
      kind: 'fabric', sku: f.code, name_ar: f.name, category_id: ids.get(f.category) ?? null, model: f.model ?? undefined, color: f.color ?? undefined,
      width: f.width ?? undefined, purchase_tax_id: vat?.id ?? null, sale_tax_id: vat?.id ?? null, prices,
    });
    report.added.push(f.code);
  }
  for (const sv of DEMO.services) {
    const { rows: [has] } = await tx.query('select id, name_ar from items where company_id = $1 and sku_key = $2', [c.companyId, uniqueKey(sv.code)]);
    if (has) { (has.name_ar === sv.name ? report.kept : report.conflicts).push(sv.code); continue; }
    await saveProduct(tx, c, { kind: 'service', sku: sv.code, name_ar: sv.name, category_id: ids.get(sv.category) ?? null, service_unit: sv.unit,
      purchasable: sv.purchasable, sellable: sv.sellable, purchase_price: sv.purchase, sale_price: sv.sale } as any);
    report.added.push(sv.code);
  }
  await audit(tx, c, 'category.demo', 'company', c.companyId, { after: report });
  return report;
}
