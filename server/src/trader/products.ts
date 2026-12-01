import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, isManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { pageRows, type PageQuery } from '../core/paging.ts';
import { audit, today } from '../core/audit.ts';
import { postingAccounts, type Acc } from './suppliers.ts';
import { categoryFor, searchKey, uniqueKey } from './categories.ts';
import { qtyText } from './purchase-math.ts';
import { ensureUnits, itemUnitProfile, saveItemUnitProfile } from './units.ts';

// Products and costs → items and product cards: the fabric card (handoff step 3 of 4). Fabrics and, later, services
// share the items table, so a SKU is unique across both. Saving a card creates no quantity, cost or entry; the actual
// average comes only from posted documents.

const bad = (field: string, msg: string): never => fail(msg, 400, { field });
const canManage = (c: Ctx) => hasGrant(c, 'fabric');
const requireManage = (c: Ctx) => { if (!canManage(c)) fail('لا تملك صلاحية إدارة بطاقات الأصناف', 403); };
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

// "12.50" → 1250 halalas; blank → null (a blank price is not zero). At most two places and ten whole digits.
export function moneyOrNull(raw: unknown, field: string, label: string, opts: { positive?: boolean } = {}): bigint | null {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const s = DIGITS(String(raw).trim()).replace('٫', '.');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) bad(field, `${label}: مبلغ غير سالب حتى منزلتين و10 أرقام صحيحة`);
  const [i, f = ''] = s.split('.');
  const v = BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
  if (opts.positive && v === 0n) bad(field, `${label} أكبر من صفر`);
  return v;
}
const halalaText = (v: bigint | string | null) => (v == null ? null : `${BigInt(v) / 100n}.${String(BigInt(v) % 100n).padStart(2, '0')}`);
const text = (raw: unknown, field: string, label: string, max: number) => {
  const s = String(raw ?? '').trim();
  if (s.length > max) bad(field, `${label} حتى ${max} حرف`);
  return s || null;
};

// ---------------------------------------------------------------- accounts and taxes the card may point at

// Inventory: posting assets under 113 except goods in transit (11303), consignment (11304) and the allowance (11309)
// with their children. Revenue: posting revenue accounts (root 4). Cost of sales: posting expenses under 51. Older
// charts also offer the company's linked inventory, sales and cost accounts. Never a group, a stopped account, a
// stopped parent or a broken chain (postingAccounts already drops those).
export async function productAccounts(tx: Tx, c: Ctx) {
  const all = await postingAccounts(tx, c, today());
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const pack = co?.pack_accounts ?? {};
  const excluded = ['11303', '11304', '11309'];
  const inventory = all.filter((a) => a.classification === 'asset' && !excluded.includes(a.code) && !a.ancestor_codes.some((x) => excluded.includes(x)) &&
    (a.ancestor_codes.includes('113') || a.id === pack.inventory));
  const revenue = all.filter((a) => a.classification === 'revenue');
  const cogs = all.filter((a) => a.classification === 'expense' && (a.ancestor_codes.includes('51') || a.id === pack.cogs));
  // a service's cost or expense: any posting expense account fitting its nature (51003 suggested)
  const expense = all.filter((a) => a.classification === 'expense');
  const pick = (list: Acc[], code: string, packId?: number) => list.find((a) => a.code === code) ?? list.find((a) => a.id === packId) ?? null;
  // a service treated as an asset posts to the shipment clearing role (11701 unless the company bound it elsewhere),
  // then moves into the goods' cost through the shipment's allocation; shown on the card, not chosen there
  const { rows: [bound] } = await tx.query(
    `select account_id from account_role_bindings where company_id = $1 and role_key = 'clearing' and effective_from <= $2
       and (effective_to is null or effective_to >= $2) order by effective_from desc limit 1`, [c.companyId, today()]);
  const asset = all.find((a) => (bound ? a.id === bound.account_id : a.code === '11701')) ?? null;
  // accounts it may move to: posting assets outside inventory (113), which receipts already debit
  const assets = all.filter((a) => a.classification === 'asset' && a.code !== '113' && !a.ancestor_codes.includes('113'));
  return { inventory, revenue, cogs, expense, assets, defaults: {
    inventory: pick(inventory, '11301', pack.inventory), revenue: pick(revenue, '41001', pack.sales), cogs: pick(cogs, '51001', pack.cogs),
    service_revenue: pick(revenue, '43001', pack.sales), service_expense: pick(expense, '51003'), service_asset: asset,
    // a service kept as an asset without spreading: a prepayment by default
    service_own_asset: pick(assets, '11402') ?? pick(assets, '110405') } };
}

// Active VAT definitions with a version in force today, for each use. Reverse charge on imported services is not a
// fabric's purchase default. The card stores the definition; documents pick the version in force on their date.
export async function productTaxes(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(
    `select d.id, d.code, d.mechanism, v.name_ar, v.rate::text as rate, v.for_purchase, v.for_sale
     from tax_definitions d join lateral (select * from tax_definition_versions x where x.definition_id = d.id and x.effective_from <= $2::date
       order by x.effective_from desc limit 1) v on true
     where d.company_id = $1 and d.active order by d.id`, [c.companyId, today()]);
  // a service may default to reverse charge, but never to a goods import (paid at the border or disclosed unpaid)
  return { purchase: rows.filter((r) => r.for_purchase && r.mechanism !== 'reverse_charge'), sale: rows.filter((r) => r.for_sale),
    service_purchase: rows.filter((r) => r.for_purchase && !['import_paid', 'import_return'].includes(r.mechanism)) };
}
const strip = (a: Acc | null) => (a ? { id: a.id, code: a.code, name: a.name, path: a.path } : null);

// ---------------------------------------------------------------- list

export async function listProducts(tx: Tx, c: Ctx, query: { q?: string; kind?: string; category?: string | number; status?: string } & PageQuery = {}) {
  requireOp(c, 'view');
  const { rows } = await tx.query(
    `select i.id, i.kind, i.code as sku, i.name_ar, i.name_en, i.model, i.color, i.width_cm::text as width, i.barcode, i.purchasable, i.sellable, i.active, i.service_unit, i.cost_treatment, i.service_asset_account_id, i.service_purchase_price,
            i.category_id, k.name as category_name, k.active as category_active,
            (select array_agg(u.code order by u.id) from item_unit_profiles p join units u on u.id = any(p.allowed_unit_ids) where p.item_id = i.id) as units,
            (select array_agg(barcode) from item_units x where x.item_id = i.id and x.barcode is not null) as unit_barcodes,
            (select coalesce(sum(sp.qty), 0) from stock_places sp where sp.company_id = i.company_id and sp.item_id = i.id and sp.warehouse_id <> 0)::text as stock_q,
            (select coalesce(sum(sp.qty), 0) from stock_places sp where sp.company_id = i.company_id and sp.item_id = i.id and sp.warehouse_id = 0)::text as transit_q,
            (select count(*) from rolls r where r.company_id = i.company_id and r.item_id = i.id and r.remaining_length > 0 and r.warehouse_id is not null)::int as roll_count,
            (select coalesce(sum(least(x.metres - x.used - x.released, r.remaining_length)), 0) from sales_reservation_rolls x join rolls r on r.id = x.roll_id
               where r.company_id = i.company_id and r.item_id = i.id and r.status = 'available' and x.metres - x.used - x.released > 0)::text as reserved_q
     from items i left join item_categories k on k.id = i.category_id where i.company_id = $1 order by i.code`, [c.companyId]);
  const q = searchKey(query.q);
  const cat = Number(query.category);
  const filtered = rows.filter((r) =>
    (!q || [r.name_ar, r.name_en, r.sku, String(r.id), r.model, r.color, r.barcode, ...(r.unit_barcodes ?? [])].some((v) => searchKey(v).includes(q))) &&
    (!['fabric', 'service'].includes(String(query.kind)) || r.kind === query.kind) &&
    (!(cat > 0) || r.category_id === cat) &&
    (query.status !== 'active' || r.active) && (query.status !== 'stopped' || !r.active));
  // a screen that asks for a page gets one page (the stats still count the whole catalog)
  const page = pageRows(filtered, query);
  return {
    // Quantities are what posted documents left in stock (metres); a card's own save never changes them.
    ...page,
    rows: page.rows.map(({ unit_barcodes: _b, stock_q, transit_q, reserved_q, service_purchase_price, ...r }) => r.kind === 'service' ? { ...r, purchase_price: halalaText(service_purchase_price) } : {
      ...r, stock: qtyText(BigInt(stock_q)), in_transit: qtyText(BigInt(transit_q)), reserved: qtyText(BigInt(reserved_q)),
      free: qtyText(BigInt(stock_q) - BigInt(reserved_q)),
    }),
    stats: { all: rows.length, fabric: rows.filter((r) => r.kind === 'fabric').length, service: rows.filter((r) => r.kind === 'service').length, active: rows.filter((r) => r.active).length },
    can: { manage: canManage(c) },
  };
}

// ---------------------------------------------------------------- one card

export async function nextSku(tx: Tx, c: Ctx, kind: 'fabric' | 'service' = 'fabric') {
  const prefix = kind === 'service' ? 'SRV-' : 'FAB-';
  const { rows } = await tx.query('select sku_key from items where company_id = $1', [c.companyId]);
  const used = new Set(rows.map((r) => r.sku_key));
  for (let n = 1; ; n++) { const sku = `${prefix}${String(n).padStart(4, '0')}`; if (!used.has(uniqueKey(sku))) return sku; }
}

export async function productOptions(tx: Tx, c: Ctx) {
  requireOp(c, 'view');
  const acc = await productAccounts(tx, c);
  const { rows: cats } = await tx.query('select id, code, name, active from item_categories where company_id = $1 order by code_key', [c.companyId]);
  return {
    accounts: { inventory: acc.inventory.map(strip), revenue: acc.revenue.map(strip), cogs: acc.cogs.map(strip), expense: acc.expense.map(strip), asset: acc.assets.map(strip) },
    defaults: { inventory: strip(acc.defaults.inventory), revenue: strip(acc.defaults.revenue), cogs: strip(acc.defaults.cogs),
      service_revenue: strip(acc.defaults.service_revenue), service_expense: strip(acc.defaults.service_expense), service_asset: strip(acc.defaults.service_asset), service_own_asset: strip(acc.defaults.service_own_asset) },
    taxes: await productTaxes(tx, c), categories: cats, can: { manage: canManage(c) },
  };
}

export async function blankProduct(tx: Tx, c: Ctx, kind = 'fabric') {
  requireOp(c, 'view');
  if (kind === 'service') return { kind, sku: await nextSku(tx, c, 'service'), service_unit: 'خدمة', ...(await productOptions(tx, c)) };
  if (kind !== 'fabric') fail('نوع البطاقة: قماش أو خدمة');
  await ensureUnits(tx, c);
  const { rows: [metre] } = await tx.query(`select id from units where company_id = $1 and conversion = 'base'`, [c.companyId]);
  const { rows: units } = await tx.query(`select id, key, code, name_ar, conversion, factor::text as factor, decimals, active from units where company_id = $1 order by id`, [c.companyId]);
  const byKey = (k: string) => units.find((u) => u.key === k);
  const yard = byKey('yard'), roll = byKey('roll');
  const allowed = [metre?.id, yard?.active ? yard.id : null, roll?.active ? roll.id : null].filter(Boolean);
  const wholesale = yard?.active ? yard.id : metre?.id;
  return {
    kind, sku: await nextSku(tx, c, 'fabric'),
    unit_profile: { version: 0, allowed_unit_ids: allowed, purchase_unit_id: wholesale, wholesale_unit_id: wholesale, retail_unit_id: metre?.id },
    units, ...(await productOptions(tx, c)),
  };
}

export async function readProduct(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'view');
  const { rows: [i] } = await tx.query(
    `select i.*, i.width_cm::text as width, k.name as category_name, k.active as category_active, v.estimate::text as estimate, v.last_actual::text as last_actual, v.version as estimate_version
     from items i left join item_categories k on k.id = i.category_id left join item_valuations v on v.item_id = i.id and v.company_id = i.company_id
     where i.id = $1 and i.company_id = $2`, [id, c.companyId]);
  if (!i) fail('الصنف غير موجود', 404);
  const opts = await productOptions(tx, c);
  if (i.kind === 'service') return readService(tx, c, i, opts);
  const { rows: prices } = await tx.query('select * from item_prices where item_id = $1 order by unit_id', [id]);
  const profile = await itemUnitProfile(tx, c, id);
  const acc = (list: any[], id2: number | null) => list.find((a) => a.id === id2) ?? null;
  const { rows: accRows } = await tx.query(`select a.id, d.code, d.name from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.id = any($1::int[])`,
    [[i.inventory_account_id, i.revenue_account_id, i.cogs_account_id].filter(Boolean)]);
  const named = (x: number | null) => accRows.find((a) => a.id === x) ?? null;
  return {
    card: {
      id: i.id, kind: i.kind, sku: i.code, name_ar: i.name_ar, name_en: i.name_en, category_id: i.category_id, category_name: i.category_name,
      category_active: i.category_active, model: i.model, color: i.color, width: i.width == null ? null : i.width.replace(/\.?0+$/, ''), barcode: i.barcode,
      purchasable: i.purchasable, sellable: i.sellable, active: i.active, composition: i.composition, origin: i.origin, description: i.description, terms: i.terms,
      purchase_tax_id: i.purchase_tax_id, sale_tax_id: i.sale_tax_id,
      inventory_account_id: i.inventory_account_id, revenue_account_id: i.revenue_account_id, cogs_account_id: i.cogs_account_id,
      estimated_cost: i.estimate == null ? null : halalaText(i.estimate), last_average: i.last_actual && BigInt(i.last_actual) > 0n ? halalaText(i.last_actual) : null,
      estimate_version: i.estimate_version ?? 0, version: i.version, created_at: i.created_at, updated_at: i.updated_at,
    },
    prices: prices.map((p) => ({ unit_id: p.unit_id, purchase_price: halalaText(p.purchase_price), wholesale_price: halalaText(p.wholesale_price), retail_price: halalaText(p.retail_price),
      purchase_includes_tax: p.purchase_includes_tax, sale_includes_tax: p.sale_includes_tax })),
    unit_profile: { version: profile.version, saved: profile.saved, allowed_unit_ids: profile.allowed_unit_ids, purchase_unit_id: profile.purchase_unit_id,
      wholesale_unit_id: profile.wholesale_unit_id, retail_unit_id: profile.retail_unit_id, stopped: profile.stopped },
    units: profile.units,
    accounts_state: {
      inventory: { account: named(i.inventory_account_id), ok: !!acc(opts.accounts.inventory, i.inventory_account_id) },
      revenue: { account: named(i.revenue_account_id), ok: !!acc(opts.accounts.revenue, i.revenue_account_id) },
      cogs: { account: named(i.cogs_account_id), ok: !!acc(opts.accounts.cogs, i.cogs_account_id) },
      integration: 'review_only',
    },
    ...opts,
  };
}

export type ProductInput = {
  kind?: string; sku?: string; name_ar?: string; name_en?: string; category_id?: number | null; model?: string; color?: string; width?: unknown; barcode?: string;
  purchasable?: boolean; sellable?: boolean; active?: boolean; composition?: string; origin?: string; description?: string; terms?: string;
  purchase_tax_id?: number | null; sale_tax_id?: number | null; inventory_account_id?: number; revenue_account_id?: number; cogs_account_id?: number;
  estimated_cost?: unknown; estimate_version?: number;
  unit_profile?: { allowed_unit_ids?: number[]; purchase_unit_id?: number; wholesale_unit_id?: number; retail_unit_id?: number; version?: number };
  prices?: { unit_id?: number; purchase_price?: unknown; wholesale_price?: unknown; retail_price?: unknown; purchase_includes_tax?: boolean; sale_includes_tax?: boolean }[];
  version?: number;
};

function width(raw: unknown): string | null {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const s = DIGITS(String(raw).trim()).replace('٫', '.');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s) || Number(s) <= 0) bad('width', 'العرض بالسنتيمتر: رقم موجب حتى منزلتين و10 أرقام صحيحة');
  return s.replace(/^0+(?=\d)/, '');
}

// Saves the card, its unit profile and its prices in one go: any failure leaves none of them written.
export async function saveProduct(tx: Tx, c: Ctx, input: ProductInput, id?: number) {
  requireManage(c);
  const before = id ? (await tx.query('select * from items where id = $1 and company_id = $2 for update', [id, c.companyId])).rows[0] : null;
  if (id && !before) fail('الصنف غير موجود', 404);
  if (before && (input.version == null || Number(input.version) !== before.version)) fail('تغيرت بطاقة الصنف من نافذة أخرى؛ أعد قراءة النسخة المحفوظة قبل الحفظ', 409);
  const kind = before ? before.kind : String(input.kind ?? 'fabric');
  if (!['fabric', 'service'].includes(kind)) bad('kind', 'نوع البطاقة: قماش أو خدمة');
  if (before && input.kind !== undefined && input.kind !== before.kind) bad('kind', 'نوع البطاقة ثابت بعد الإنشاء');
  if (kind === 'service') return saveService(tx, c, input, before);

  const name = String(input.name_ar ?? '').trim();
  if (!name) bad('name_ar', 'أدخل اسم الصنف بالعربية');
  if (name.length > 160) bad('name_ar', 'الاسم بالعربية حتى 160 حرفًا');
  const nameEn = text(input.name_en, 'name_en', 'الاسم بالإنجليزية', 160);
  let sku = String(input.sku ?? '').trim();
  if (before) {
    if (input.sku !== undefined && sku !== before.code) bad('sku', 'رمز الصنف ثابت بعد الحفظ');
    sku = before.code;
  } else {
    if (!sku) bad('sku', 'أدخل رمز الصنف أو اضغط «توليد رمز»');
    if (sku.length > 60) bad('sku', 'رمز الصنف حتى 60 حرفًا');
    if (CONTROL.test(sku)) bad('sku', 'رمز الصنف لا يحتوي محارف تحكم');
    const { rows: [dup] } = await tx.query('select id from items where company_id = $1 and sku_key = $2', [c.companyId, uniqueKey(sku)]);
    if (dup) fail('رمز الصنف مستخدم لصنف أو خدمة أخرى (ولو موقوفة)', 409, { field: 'sku' });
  }
  const category = await categoryFor(tx, c, input.category_id ?? null, before?.category_id ?? null);
  // model, colour and width may be filled later; once recorded they are not replaced or cleared (a different one is a new item)
  const spec = { model: text(input.model, 'model', 'الموديل', 100), color: text(input.color, 'color', 'اللون', 100), width: width(input.width) };
  if (before) for (const [k, label] of [['model', 'الموديل'], ['color', 'اللون'], ['width', 'العرض']] as const) {
    const stored = k === 'width' ? before.width_cm : before[k];
    const old = stored == null ? null : (k === 'width' ? String(stored).replace(/\.?0+$/, '') : String(stored));
    const now = spec[k] == null ? null : (k === 'width' ? String(spec[k]).replace(/\.?0+$/, '') : String(spec[k]));
    if (old != null && old !== now) bad(k, `${label} مسجل ومحمي؛ لمواصفة مختلفة أنشئ صنفًا مستقلًا`);
  }
  const barcode = text(input.barcode, 'barcode', 'الباركود', 100);
  if (barcode && CONTROL.test(barcode)) bad('barcode', 'الباركود لا يحتوي محارف تحكم');
  const purchasable = input.purchasable ?? before?.purchasable ?? true, sellable = input.sellable ?? before?.sellable ?? true;
  if (!purchasable && !sellable) bad('usage', 'فعّل الشراء أو البيع على الأقل');
  const active = input.active ?? before?.active ?? true;
  const composition = text(input.composition, 'composition', 'الخامة/التركيب', 200);
  const origin = text(input.origin, 'origin', 'بلد المنشأ', 100);
  const description = text(input.description, 'description', 'الوصف', 2000);
  const terms = text(input.terms, 'terms', 'الشروط والملاحظات', 2000);

  // taxes: blank means no default (decided on the document), never exempt
  const taxes = await productTaxes(tx, c);
  const tax = (field: 'purchase_tax_id' | 'sale_tax_id', list: any[]) => {
    const v = input[field] === undefined ? before?.[field] ?? null : input[field];
    if (v === null || v === '' as unknown) return null;
    if (Number(v) === before?.[field]) return Number(v);
    if (!list.some((t) => t.id === Number(v))) bad(field, field === 'purchase_tax_id' ? 'ضريبة الشراء من المعالجات النشطة المتاحة للشراء (دون الاحتساب العكسي للخدمات)' : 'ضريبة البيع من المعالجات النشطة المتاحة للبيع');
    return Number(v);
  };
  const purchaseTax = tax('purchase_tax_id', taxes.purchase), saleTax = tax('sale_tax_id', taxes.sale);

  // accounts: the approved defaults unless another eligible one is chosen; an unchanged one stays even if it lapsed
  const acc = await productAccounts(tx, c);
  const account = (field: 'inventory_account_id' | 'revenue_account_id' | 'cogs_account_id', list: Acc[], fallback: Acc | null, label: string) => {
    const v = Number(input[field] ?? before?.[field] ?? fallback?.id);
    if (!v) bad(field, `يلزم ربط ${label} من الشجرة المعتمدة`);
    if (v === before?.[field]) return v;
    if (!list.some((a) => a.id === v)) bad(field, `اختر حساب حركة نشطًا مؤهلًا لـ${label}`);
    return v;
  };
  const inventoryId = account('inventory_account_id', acc.inventory, acc.defaults.inventory, 'المخزون');
  const revenueId = account('revenue_account_id', acc.revenue, acc.defaults.revenue, 'الإيراد');
  const cogsId = account('cogs_account_id', acc.cogs, acc.defaults.cogs, 'تكلفة المباع');
  const estimate = moneyOrNull(input.estimated_cost, 'estimated_cost', 'التكلفة التقديرية للمتر', { positive: true });

  const values = [name, nameEn, category?.id ?? null, category?.name ?? 'عام', spec.model, spec.color, spec.width, barcode, purchasable, sellable, active,
    composition, origin, description, terms, purchaseTax, saleTax, inventoryId, revenueId, cogsId, c.userId];
  let itemId = id!;
  if (!before) {
    const { rows: [row] } = await tx.query(
      `insert into items(company_id, kind, code, sku_key, base_unit, name_ar, name_en, category_id, category, model, color, width_cm, barcode, purchasable, sellable, active,
         composition, origin, description, terms, purchase_tax_id, sale_tax_id, inventory_account_id, revenue_account_id, cogs_account_id, created_by, updated_at)
       values ($22,$23,$24,$25,'متر',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,now()) returning id`,
      [...values, c.companyId, kind, sku, uniqueKey(sku)]).catch((e: any) => {
        if (e?.code === '23505') fail('رمز الصنف مستخدم لصنف أو خدمة أخرى (ولو موقوفة)', 409, { field: 'sku' });
        throw e;
      });
    itemId = row.id;
    // the older direct sale and purchase invoices read item_units; the card gives them the metre
    await tx.query(`insert into item_units(company_id, item_id, name, factor_milli, is_default) values ($1,$2,'متر',1000,true)`, [c.companyId, itemId]);
  } else {
    await tx.query(
      `update items set name_ar = $1, name_en = $2, category_id = $3, category = $4, model = $5, color = $6, width_cm = $7, barcode = $8, purchasable = $9, sellable = $10, active = $11,
         composition = $12, origin = $13, description = $14, terms = $15, purchase_tax_id = $16, sale_tax_id = $17, inventory_account_id = $18, revenue_account_id = $19,
         cogs_account_id = $20, updated_by = $21, updated_at = now(), version = version + 1 where id = $22`, [...values, itemId]);
  }
  // the unit profile through its own rules (metre required, defaults allowed and active)
  const p = input.unit_profile ?? {};
  const current = await itemUnitProfile(tx, c, itemId);
  const profile = await saveItemUnitProfile(tx, c, itemId, {
    allowed_unit_ids: p.allowed_unit_ids ?? current.allowed_unit_ids, purchase_unit_id: p.purchase_unit_id ?? current.purchase_unit_id,
    wholesale_unit_id: p.wholesale_unit_id ?? current.wholesale_unit_id, retail_unit_id: p.retail_unit_id ?? current.retail_unit_id,
    version: p.version ?? current.version,
  });
  // prices: one row per allowed unit at most; a row for a unit no longer allowed is refused, not dropped silently
  if (input.prices !== undefined) {
    const seen = new Set<number>();
    await tx.query('delete from item_prices where item_id = $1 and company_id = $2', [itemId, c.companyId]);
    for (const [n, r] of (input.prices ?? []).entries()) {
      const unit = Number(r.unit_id);
      if (!profile.allowed_unit_ids.includes(unit)) bad(`prices.${n}`, 'سعر لوحدة غير مسموحة لهذا الصنف؛ راجع الوحدات المسموحة');
      if (seen.has(unit)) bad(`prices.${n}`, 'صف سعر واحد لكل وحدة');
      seen.add(unit);
      const pp = moneyOrNull(r.purchase_price, `prices.${n}`, 'سعر الشراء'), wp = moneyOrNull(r.wholesale_price, `prices.${n}`, 'سعر الجملة'), rp = moneyOrNull(r.retail_price, `prices.${n}`, 'سعر التجزئة');
      if (pp == null && wp == null && rp == null) continue;
      await tx.query(
        `insert into item_prices(company_id, item_id, unit_id, purchase_price, wholesale_price, retail_price, purchase_includes_tax, sale_includes_tax) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [c.companyId, itemId, unit, pp?.toString() ?? null, wp?.toString() ?? null, rp?.toString() ?? null, r.purchase_includes_tax === true, r.sale_includes_tax === true]);
    }
  } else {
    const { rows: stale } = await tx.query('select unit_id from item_prices where item_id = $1 and not (unit_id = any($2::int[]))', [itemId, profile.allowed_unit_ids]);
    if (stale.length) bad('prices', 'يوجد سعر لوحدة أزيلت من المسموح؛ راجع جدول الأسعار قبل الحفظ');
  }
  // the estimate is only an estimate: no layer, average or earlier sale is repriced
  if (estimate != null) {
    const { rows: [v] } = await tx.query(
      `insert into item_valuations(company_id, item_id, estimate, version) values ($1,$2,$3::bigint,1)
       on conflict (company_id, item_id) do update set estimate = excluded.estimate, version = item_valuations.version + 1
       where item_valuations.estimate is distinct from excluded.estimate returning version`, [c.companyId, itemId, estimate.toString()]);
    if (v) await audit(tx, c, 'item.estimate', 'item', itemId, { after: { estimate: halalaText(estimate), version: v.version } });
  }
  await audit(tx, c, before ? 'item.update' : 'item.create', 'item', itemId, {
    before: before ? { name_ar: before.name_ar, name_en: before.name_en, category_id: before.category_id, model: before.model, color: before.color, width: before.width_cm, active: before.active,
      purchasable: before.purchasable, sellable: before.sellable, purchase_tax_id: before.purchase_tax_id, sale_tax_id: before.sale_tax_id } : undefined,
    after: { sku, name_ar: name, name_en: nameEn, category_id: category?.id ?? null, ...spec, active, purchasable, sellable, purchase_tax_id: purchaseTax, sale_tax_id: saleTax,
      inventory_account_id: inventoryId, revenue_account_id: revenueId, cogs_account_id: cogsId } });
  return readProduct(tx, c, itemId);
}

// ---------------------------------------------------------------- for documents

// A new document may only use an active card open to that use; earlier documents stay viewable and returns stay open.
// goods: the line moves metres or stock, which a service never does.
export async function assertUsable(tx: Tx, c: Ctx, itemId: number, use: 'purchase' | 'sale', opts: { goods?: boolean; service?: boolean } = { goods: true }) {
  const { rows: [i] } = await tx.query('select name_ar, kind, active, purchasable, sellable from items where id = $1 and company_id = $2', [itemId, c.companyId]);
  if (!i) fail('الصنف غير موجود');
  if (opts.goods && i.kind === 'service') fail(`«${i.name_ar}» بطاقة خدمة؛ لا تُدخل بندَ بضاعة بأمتار أو كميات مخزون`);
  if (opts.service && i.kind !== 'service') fail(`«${i.name_ar}» ليست بطاقة خدمة`);
  if (!i.active) fail(`الصنف «${i.name_ar}» موقوف للاستخدام الجديد`);
  if (use === 'purchase' && !i.purchasable) fail(`الصنف «${i.name_ar}» غير متاح للشراء`);
  if (use === 'sale' && !i.sellable) fail(`الصنف «${i.name_ar}» غير متاح للبيع`);
}

// What a posted line keeps of its item, so an old document never reads today's name, specs or accounts.
export async function itemSnapshot(tx: Tx, c: Ctx, itemId: number) {
  const { rows: [i] } = await tx.query(
    `select i.kind, i.code as sku, i.name_ar, i.name_en, i.model, i.color, i.width_cm::text as width, i.composition, i.origin, k.name as category,
            i.service_unit, i.service_purchase_price::text as service_purchase_price, i.purchase_tax_id,
            i.inventory_account_id, i.revenue_account_id, i.cogs_account_id, i.expense_account_id, i.cost_treatment, i.service_asset_account_id
     from items i left join item_categories k on k.id = i.category_id where i.id = $1 and i.company_id = $2`, [itemId, c.companyId]);
  return i ?? null;
}

// ---------------------------------------------------------------- the service card (kind 'service')

// The asset account shown on a service card is the company's shipment clearing role: every shipment's invoices, receipts,
// allocation and closing go through it, so it moves for the whole company from today, by a manager, and only while it
// holds nothing — otherwise receipts would relieve the new account for costs booked on the old one.
async function moveShipmentAccount(tx: Tx, c: Ctx, acc: Awaited<ReturnType<typeof productAccounts>>, to: unknown) {
  const id = Number(to);
  if (!to || !id || id === acc.defaults.service_asset?.id) return;
  if (!isManager(c)) bad('asset_account_id', 'تغيير حساب الأصل لمدير الشركة');
  if (!acc.assets.some((a) => a.id === id)) bad('asset_account_id', 'اختر حساب أصل للترحيل خارج المخزون');
  const from = acc.defaults.service_asset;
  if (from) {
    const { rows: [b] } = await tx.query('select coalesce(sum(debit - credit), 0)::text as balance from journal_lines where company_id = $1 and account_id = $2', [c.companyId, from.id]);
    if (Number(b.balance) !== 0) bad('asset_account_id', `على الحساب ${from.code} رصيد شحنات ${b.balance}؛ أكمل استلامها وتوزيعها ثم غيّر الحساب`);
  }
  const { bindRole } = await import('./purchasing.ts');
  await bindRole(tx, c, { role_key: 'clearing', account_id: id, date: today() });
  await audit(tx, c, 'role.bind', 'account', id, { before: { clearing: from?.id ?? null }, after: { clearing: id } });
}

async function readService(tx: Tx, c: Ctx, i: any, opts: Awaited<ReturnType<typeof productOptions>>) {
  const { rows: accRows } = await tx.query(`select a.id, d.code, d.name from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.id = any($1::int[])`,
    [[i.revenue_account_id, i.expense_account_id].filter(Boolean)]);
  const named = (x: number | null) => accRows.find((a) => a.id === x) ?? null;
  return {
    card: {
      id: i.id, kind: 'service', sku: i.code, name_ar: i.name_ar, name_en: i.name_en, category_id: i.category_id, category_name: i.category_name, category_active: i.category_active,
      barcode: i.barcode, service_unit: i.service_unit, purchasable: i.purchasable, sellable: i.sellable, active: i.active, description: i.description, terms: i.terms,
      purchase_tax_id: i.purchase_tax_id, sale_tax_id: i.sale_tax_id, revenue_account_id: i.revenue_account_id, expense_account_id: i.expense_account_id,
      cost_treatment: i.cost_treatment ?? 'expense', service_asset_account_id: i.service_asset_account_id ?? null, purchase_price: halalaText(i.service_purchase_price), sale_price: halalaText(i.service_sale_price), wholesale_price: halalaText(i.service_wholesale_price),
      purchase_includes_tax: i.service_purchase_includes_tax, sale_includes_tax: i.service_sale_includes_tax,
      version: i.version, created_at: i.created_at, updated_at: i.updated_at,
    },
    accounts_state: {
      revenue: { account: named(i.revenue_account_id), ok: opts.accounts.revenue.some((a) => a?.id === i.revenue_account_id) },
      expense: { account: named(i.expense_account_id), ok: opts.accounts.expense.some((a) => a?.id === i.expense_account_id) },
      integration: 'review_only',
    },
    ...opts,
  };
}

export type ServiceInput = ProductInput & {
  service_unit?: string; cost_treatment?: string; asset_account_id?: number; service_asset_account_id?: number; expense_account_id?: number; purchase_price?: unknown; sale_price?: unknown;
  purchase_includes_tax?: boolean; sale_includes_tax?: boolean;
};

// A service card: identity, one price row in SAR, default taxes and its revenue and cost accounts. No metres, rolls,
// stock, inventory account, unit conversion or estimate; no shipment is fixed on the card.
async function saveService(tx: Tx, c: Ctx, input: ServiceInput, before: any) {
  const fabricOnly = ['model', 'color', 'width', 'composition', 'origin', 'estimated_cost', 'unit_profile', 'prices', 'inventory_account_id', 'cogs_account_id'] as const;
  for (const k of fabricOnly) {
    const v = (input as any)[k];
    if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) bad(k, 'حقل خاص بالقماش؛ لا ينطبق على بطاقة الخدمة');
  }
  const name = String(input.name_ar ?? '').trim();
  if (!name) bad('name_ar', 'أدخل اسم الخدمة بالعربية');
  if (name.length > 160) bad('name_ar', 'اسم الخدمة حتى 160 حرفًا');
  const nameEn = text(input.name_en, 'name_en', 'الاسم بالإنجليزية', 160);
  let sku = String(input.sku ?? '').trim();
  if (before) {
    if (input.sku !== undefined && sku !== before.code) bad('sku', 'رمز الصنف ثابت بعد الحفظ');
    sku = before.code;
  } else {
    if (!sku) bad('sku', 'أدخل رمز الصنف أو اضغط «توليد رمز»');
    if (sku.length > 60) bad('sku', 'رمز الصنف حتى 60 حرفًا');
    if (CONTROL.test(sku)) bad('sku', 'رمز الصنف لا يحتوي محارف تحكم');
    const { rows: [dup] } = await tx.query('select id from items where company_id = $1 and sku_key = $2', [c.companyId, uniqueKey(sku)]);
    if (dup) fail('رمز الصنف مستخدم لصنف أو خدمة أخرى (ولو موقوفة)', 409, { field: 'sku' });
  }
  // the unit is required text up to 50 characters, the same rule as the screen; it is never a fabric unit
  const unit = String(input.service_unit ?? before?.service_unit ?? '').trim();
  if (!unit) bad('service_unit', 'أدخل وحدة الخدمة (مثل خدمة أو ساعة أو زيارة)');
  if (unit.length > 50) bad('service_unit', 'وحدة الخدمة حتى 50 حرفًا');
  if (CONTROL.test(unit)) bad('service_unit', 'وحدة الخدمة لا تحتوي محارف تحكم');
  const category = await categoryFor(tx, c, input.category_id ?? null, before?.category_id ?? null);
  const barcode = text(input.barcode, 'barcode', 'الباركود', 100);
  const purchasable = input.purchasable ?? before?.purchasable ?? true, sellable = input.sellable ?? before?.sellable ?? true;
  if (!purchasable && !sellable) bad('usage', 'فعّل الشراء أو البيع على الأقل');
  const active = input.active ?? before?.active ?? true;
  const description = text(input.description, 'description', 'الوصف', 2000);
  const terms = text(input.terms, 'terms', 'الشروط والملاحظات', 2000);
  const purchasePrice = moneyOrNull(input.purchase_price, 'purchase_price', 'سعر الشراء');
  const salePrice = moneyOrNull(input.sale_price, 'sale_price', 'سعر البيع');

  const taxes = await productTaxes(tx, c);
  const tax = (field: 'purchase_tax_id' | 'sale_tax_id', list: any[], msg: string) => {
    const v = input[field] === undefined ? before?.[field] ?? null : input[field];
    if (v === null || v === '' as unknown) return null;
    if (Number(v) === before?.[field]) return Number(v);
    if (!list.some((t) => t.id === Number(v))) bad(field, msg);
    return Number(v);
  };
  const purchaseTax = tax('purchase_tax_id', taxes.service_purchase, 'ضريبة شراء الخدمة من المعالجات النشطة المتاحة للشراء؛ لا افتراضي لاستيراد بضائع (بيان جمركي)');
  const saleTax = tax('sale_tax_id', taxes.sale, 'ضريبة البيع من المعالجات النشطة المتاحة للبيع');

  const acc = await productAccounts(tx, c);
  const account = (field: 'revenue_account_id' | 'expense_account_id', list: Acc[], fallback: Acc | null, label: string) => {
    const v = Number(input[field] ?? before?.[field] ?? fallback?.id);
    if (!v) bad(field, `يلزم ربط ${label} من الشجرة المعتمدة`);
    if (v === before?.[field]) return v;
    if (!list.some((a) => a.id === v)) bad(field, `اختر حساب حركة نشطًا مؤهلًا لـ${label}`);
    return v;
  };
  const revenueId = account('revenue_account_id', acc.revenue, acc.defaults.service_revenue, 'إيراد الخدمة');
  const expenseId = account('expense_account_id', acc.expense, acc.defaults.service_expense, 'مصروف/تكلفة الخدمة');
  const treatment = String(input.cost_treatment ?? before?.cost_treatment ?? 'expense');
  if (!['expense', 'inventory', 'asset'].includes(treatment)) bad('cost_treatment', 'معالجة تكلفة الخدمة: مصروف، أو أصل يُوزع على الأصناف، أو أصل بدون توزيع');
  if (treatment === 'inventory') await moveShipmentAccount(tx, c, acc, input.asset_account_id);
  let ownAsset: number | null = null;
  if (treatment === 'asset') {
    ownAsset = Number(input.service_asset_account_id ?? before?.service_asset_account_id ?? acc.defaults.service_own_asset?.id) || null;
    if (!ownAsset) bad('service_asset_account_id', 'اختر حساب الأصل للخدمة من الشجرة');
    if (ownAsset !== before?.service_asset_account_id && !acc.assets.some((a) => a.id === ownAsset)) bad('service_asset_account_id', 'اختر حساب أصل للترحيل خارج المخزون');
  }

  const values = [name, nameEn, category?.id ?? null, category?.name ?? 'عام', barcode, unit, purchasable, sellable, active, description, terms, purchaseTax, saleTax,
    revenueId, expenseId, purchasePrice?.toString() ?? null, salePrice?.toString() ?? null, input.purchase_includes_tax === true, input.sale_includes_tax === true, c.userId, treatment, ownAsset];
  let itemId: number;
  if (!before) {
    const { rows: [row] } = await tx.query(
      `insert into items(company_id, kind, code, sku_key, base_unit, name_ar, name_en, category_id, category, barcode, service_unit, purchasable, sellable, active, description, terms,
         purchase_tax_id, sale_tax_id, revenue_account_id, expense_account_id, service_purchase_price, service_sale_price, service_purchase_includes_tax, service_sale_includes_tax,
         created_by, cost_treatment, service_asset_account_id, updated_at)
       values ($23,'service',$24,$25,$6,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,now()) returning id`,
      [...values, c.companyId, sku, uniqueKey(sku)]).catch((e: any) => {
        if (e?.code === '23505') fail('رمز الصنف مستخدم لصنف أو خدمة أخرى (ولو موقوفة)', 409, { field: 'sku' });
        throw e;
      });
    itemId = row.id;
  } else {
    itemId = before.id;
    await tx.query(
      `update items set name_ar = $1, name_en = $2, category_id = $3, category = $4, barcode = $5, service_unit = $6, base_unit = $6, purchasable = $7, sellable = $8, active = $9,
         description = $10, terms = $11, purchase_tax_id = $12, sale_tax_id = $13, revenue_account_id = $14, expense_account_id = $15, service_purchase_price = $16,
         service_sale_price = $17, service_purchase_includes_tax = $18, service_sale_includes_tax = $19, updated_by = $20, cost_treatment = $21, service_asset_account_id = $22, updated_at = now(), version = version + 1 where id = $23`,
      [...values, itemId]);
  }
  await audit(tx, c, before ? 'item.update' : 'item.create', 'item', itemId, {
    before: before ? { name_ar: before.name_ar, service_unit: before.service_unit, active: before.active, purchasable: before.purchasable, sellable: before.sellable,
      purchase_price: halalaText(before.service_purchase_price), sale_price: halalaText(before.service_sale_price), revenue_account_id: before.revenue_account_id,
      expense_account_id: before.expense_account_id, cost_treatment: before.cost_treatment, service_asset_account_id: before.service_asset_account_id } : undefined,
    after: { kind: 'service', sku, name_ar: name, service_unit: unit, active, purchasable, sellable, purchase_price: halalaText(purchasePrice), sale_price: halalaText(salePrice),
      purchase_tax_id: purchaseTax, sale_tax_id: saleTax, revenue_account_id: revenueId, expense_account_id: expenseId, cost_treatment: treatment, service_asset_account_id: ownAsset } });
  return readProduct(tx, c, itemId);
}
