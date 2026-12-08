import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, requireManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, today } from '../core/audit.ts';
import { toHalala, toMilli, sar, qty, parseAmount, signedMilli, strictHalala, mulDiv, toStr } from '../core/money.ts';
import { createAccount } from '../core/accounts.ts';
import { partyBalances } from '../core/books.ts';
import { postOwnedEntry } from '../core/journal.ts';
import { receive } from './purchase-math.ts';
import { controlAccounts } from './control.ts';
import { categoryFor, uniqueKey } from './categories.ts';
import { cap } from '../core/paging.ts';

// ---------------------------------------------------------------- company profile & structure
export async function getCompany(tx: Tx, c: Ctx) {
  const { rows: [co] } = await tx.query(
    `select c.id, c.code, c.name, c.name_en, c.currency, c.activity, c.chart_state, c.template_choice, c.template_id, c.chart_start_date, c.seat_limit, c.result_account_id,
       c.book_version, c.vat_number, c.cr_number, c.address, c.phone, c.invoice_footer, c.paper, c.allow_negative_stock, c.ai_enabled, c.is_demo, c.pack_accounts,
       t.name as template_name, t.version as template_version
     from companies c left join chart_templates t on t.id = c.template_id where c.id = $1`, [c.companyId]);
  return co;
}

export async function updateCompany(tx: Tx, c: Ctx, patch: Record<string, unknown>) {
  requireManager(c);
  const allowed = ['name_en', 'vat_number', 'cr_number', 'address', 'phone', 'invoice_footer', 'paper', 'allow_negative_stock'];
  const before = await getCompany(tx, c);
  for (const [k, v] of Object.entries(patch)) {
    if (!allowed.includes(k)) continue;
    if (k === 'vat_number' && v && !/^3\d{13}3$/.test(String(v))) fail('الرقم الضريبي يجب أن يكون 15 رقماً يبدأ وينتهي بـ 3');
    await tx.query(`update companies set ${k} = $2 where id = $1`, [c.companyId, v]);
  }
  await audit(tx, c, 'company.update', 'company', c.companyId, { before, after: patch });
  return getCompany(tx, c);
}

export async function structure(tx: Tx, c: Ctx) {
  const [b, w, cc, r] = await Promise.all([
    tx.query('select * from branches where company_id = $1 order by id', [c.companyId]),
    tx.query('select * from warehouses where company_id = $1 order by id', [c.companyId]),
    tx.query('select * from cost_centers where company_id = $1 order by id', [c.companyId]),
    tx.query('select * from sales_reps where company_id = $1 order by id', [c.companyId]),
  ]);
  return { branches: b.rows, warehouses: w.rows, cost_centers: cc.rows, sales_reps: r.rows };
}

// A new branch gets a warehouse and its own cash box under the cash group (extension D2).
export async function createBranch(tx: Tx, c: Ctx, input: { name: string; address?: string; phone?: string }) {
  requireManager(c);
  if (!input.name?.trim()) fail('اسم الفرع مطلوب');
  const { rows: [b] } = await tx.query('insert into branches(company_id, name, address, phone) values ($1,$2,$3,$4) returning *', [c.companyId, input.name.trim(), input.address ?? null, input.phone ?? null]);
  await tx.query('insert into warehouses(company_id, branch_id, name) values ($1,$2,$3)', [c.companyId, b.id, `مستودع ${b.name}`]);
  const { rows: [co] } = await tx.query('select pack_accounts, chart_start_date from companies where id = $1', [c.companyId]);
  const groupId = co.pack_accounts?.cash_group;
  if (groupId) {
    const { rows: kids } = await tx.query(
      `select d.code from accounts a join account_definitions d on d.account_id = a.id where a.parent_id = $1`, [groupId]);
    const { rows: [g] } = await tx.query(`select code from account_definitions where account_id = $1 order by valid_from desc limit 1`, [groupId]);
    const max = kids.reduce((m: number, k: any) => Math.max(m, Number(k.code.slice(g.code.length)) || 0), 0);
    const acc = await createAccount(tx, c, { parent_id: groupId, code: g.code + String(max + 1).padStart(2, '0'), name: `صندوق ${b.name}`, is_group: false,
      nature: 'debit', closing: 'permanent', presentation: { type: 'fixed', line: 1 }, branch_id: b.id, start_date: co.chart_start_date ?? undefined });
    await tx.query('update branches set cash_account_id = $2 where id = $1', [b.id, acc.id]);
    // the branch cash box is cash by construction: define it explicitly so vouchers and the cash-flow list accept it
    await tx.query(`insert into cash_flow_account_definitions(company_id, account_id, valid_from, kind, rationale, created_by)
      select $1, a.id, a.start_date, 'cash', $3, $4 from accounts a where a.id = $2`, [c.companyId, acc.id, `صندوق نقدية ${b.name} — أنشأه النظام للفرع`, c.userId]);
  }
  await audit(tx, c, 'branch.create', 'branch', b.id, { after: input });
  return b;
}

export async function createSimple(tx: Tx, c: Ctx, table: 'cost_centers' | 'sales_reps' | 'warehouses', input: { name: string; branch_id?: number }) {
  requireManager(c);
  if (!input.name?.trim()) fail('الاسم مطلوب');
  if (table === 'warehouses' && !input.branch_id) fail('حدد الفرع');
  const cols = table === 'cost_centers' ? ['company_id', 'name'] : ['company_id', 'name', 'branch_id'];
  const vals = [c.companyId, input.name.trim(), ...(table === 'cost_centers' ? [] : [input.branch_id ?? null])];
  const { rows: [r] } = await tx.query(`insert into ${table}(${cols.join(',')}) values (${cols.map((_, i) => '$' + (i + 1)).join(',')}) returning *`, vals);
  await audit(tx, c, `${table}.create`, table, r.id, { after: input });
  return r;
}

// ---------------------------------------------------------------- customers & suppliers (subsidiary ledger)
export async function listParties(tx: Tx, c: Ctx, kind: 'customer' | 'supplier', q = '') {
  const s = q.trim();
  const all = await partyBalances(tx, c, kind);
  return all.filter((p: any) => !s || p.name.includes(s) || (p.phone ?? '').includes(s));
}

const SCOPES = ['local', 'foreign'];

// Creating or editing a customer or supplier card follows the document-drafting rights the person already has.
export const canEditParties = (c: Ctx) => hasGrant(c, 'draft') || hasGrant(c, 'invoice') || hasGrant(c, 'fabric');
export const requirePartyEdit = (c: Ctx) => { if (!canEditParties(c)) fail('لا تملك صلاحية إنشاء بطاقات العملاء والموردين وتعديلها', 403); };

// One tax number for a card: vat_number (older screens and reports) and billing.taxNumber (the billing profile) are
// written together. A number given on its own fills the profile and marks the buyer VAT-registered; a profile given on
// its own sets vat_number. When both are given they must agree.
export function syncTax(vatNumber: string | null | undefined, billing: Record<string, unknown> | null | undefined) {
  const b: Record<string, unknown> = { ...(billing ?? {}) };
  const given = vatNumber === undefined || vatNumber === null ? null : String(vatNumber).replace(/\s/g, '');
  const inProfile = String(b.taxNumber ?? '').replace(/\s/g, '');
  if (given === '') { delete b.taxNumber; if (b.vatStatus === 'registered') delete b.vatStatus; return { vat: null, billing: b }; }
  if (given && inProfile && given !== inProfile) fail('الرقم الضريبي في البطاقة يختلف عن الرقم الضريبي في بيانات الفوترة');
  const vat = given || inProfile || null;
  if (vat) { b.taxNumber = vat; if (!b.vatStatus) b.vatStatus = 'registered'; }
  return { vat, billing: b };
}

export async function createParty(tx: Tx, c: Ctx, input: { kind: 'customer' | 'supplier'; scope?: 'local' | 'foreign'; name: string; phone?: string; email?: string; vat_number?: string; address?: string; branch_id?: number | null; billing?: Record<string, unknown>; stopped?: boolean; credit_limit?: string | null; credit_days?: number | null }) {
  requirePartyEdit(c);
  let branchId = input.branch_id ?? null;
  if (c.role === 'employee' && c.branchId) branchId = c.branchId;
  if (!input.name?.trim()) fail('الاسم مطلوب');
  const { vat, billing: synced } = syncTax(input.vat_number, input.billing);
  if (vat && !/^3\d{13}3$/.test(vat)) fail('الرقم الضريبي يجب أن يكون 15 رقماً يبدأ وينتهي بـ 3');
  const scope = input.scope ?? 'local';
  if (!SCOPES.includes(scope)) fail('التصنيف: محلي أو خارجي');
  const { rows: dup } = await tx.query('select id from parties where company_id = $1 and kind = $2 and name = $3', [c.companyId, input.kind, input.name.trim()]);
  if (dup.length) fail(`يوجد ${input.kind === 'customer' ? 'عميل' : 'مورد'} بنفس الاسم (رقم ${dup[0].id})`);
  const billing = { ...(synced ?? {}), profileVersion: 1 };
  const limit = parseAmount(input.credit_limit, 'حد الائتمان')?.toString() ?? null;
  const { rows: [p] } = await tx.query(
    `insert into parties(company_id, kind, name, phone, email, vat_number, address, branch_id, billing, stopped, credit_limit, credit_days, scope)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
    [c.companyId, input.kind, input.name.trim(), input.phone ?? null, input.email ?? null, vat, input.address ?? null, branchId,
      JSON.stringify(billing), !!input.stopped, limit, input.credit_days ?? null, scope]);
  await audit(tx, c, `party.create`, 'party', p.id, { after: input });
  return p;
}

export async function updateParty(tx: Tx, c: Ctx, id: number, patch: { scope?: 'local' | 'foreign'; name?: string; phone?: string; email?: string; vat_number?: string; address?: string; billing?: Record<string, unknown>; stopped?: boolean; credit_limit?: string | null; credit_days?: number | null }) {
  requirePartyEdit(c);
  const { rows: [p] } = await tx.query('select * from parties where id = $1 and company_id = $2', [id, c.companyId]);
  if (!p) fail('الطرف غير موجود', 404);
  // the tax number lives in the billing profile (what the card's billing tab and invoice readiness read) and in vat_number,
  // kept equal on every write: a new vat_number updates the profile, a new profile sets vat_number (or clears it)
  const touched = patch.vat_number !== undefined || patch.billing !== undefined;
  const { vat, billing: synced } = touched ? syncTax(patch.vat_number, patch.billing ?? (patch.vat_number !== undefined ? { ...(p.billing ?? {}), taxNumber: undefined } : p.billing) ?? {}) : { vat: p.vat_number, billing: null };
  if (vat && !/^3\d{13}3$/.test(vat)) fail('الرقم الضريبي يجب أن يكون 15 رقماً يبدأ وينتهي بـ 3');
  const scope = patch.scope ?? p.scope;
  if (!SCOPES.includes(scope)) fail('التصنيف: محلي أو خارجي');
  if (scope !== p.scope) {
    // A new scope applies to new documents only. A balance stays on the account its documents used,
    // so the classification changes once the party's control balances are settled.
    const ids = await controlAccounts(tx, c, p.kind);
    const { rows: open } = await tx.query(
      `select 1 from journal_lines where company_id = $1 and party_id = $2 and account_id = any($3::int[])
       group by account_id having sum(debit - credit) <> 0 limit 1`, [c.companyId, id, ids]);
    if (open.length) fail('للطرف رصيد قائم على حساب الذمم الحالي — سوِّه أولًا؛ تغيير التصنيف لا ينقل الأرصدة ولا يعيد كتابة المستندات السابقة');
  }
  const billing = touched ? { ...synced, profileVersion: Number(p.billing?.profileVersion ?? 0) + 1 } : p.billing;
  const limit = patch.credit_limit === undefined ? p.credit_limit : parseAmount(patch.credit_limit, 'حد الائتمان')?.toString() ?? null;
  const { rows: [u] } = await tx.query(
    `update parties set name = coalesce($2, name), phone = coalesce($3, phone), email = coalesce($4, email), vat_number = $5, address = coalesce($6, address),
       billing = $7, stopped = $8, credit_limit = $9, credit_days = $10, scope = $11, version = version + 1, updated_by = $12, updated_at = now()
     where id = $1 returning *`,
    [id, patch.name ?? null, patch.phone ?? null, patch.email ?? null, vat || null, patch.address ?? null,
      JSON.stringify(billing), patch.stopped ?? p.stopped, limit, patch.credit_days === undefined ? p.credit_days : patch.credit_days, scope, c.userId]);
  await audit(tx, c, 'party.update', 'party', id, { before: p, after: patch });
  return u;
}

// ---------------------------------------------------------------- items
export async function listItems(tx: Tx, c: Ctx, q = '', categoryId?: number) {
  const { rows } = await tx.query(
    `select i.id, i.code, i.name_ar, i.name_en, i.category, i.category_id, k.name as category_name, k.active as category_active, i.base_unit, i.vat_rate_bp,
       coalesce((select sum(qty_milli) from item_stock s where s.item_id = i.id), 0) as qty_milli,
       case when i.total_qty_milli <> 0 then (i.stock_value::numeric / i.total_qty_milli * 1000)::float8 else 0 end as avg_cost_h,
       (select json_agg(json_build_object('id', u.id, 'name', u.name, 'factor', u.factor_milli / 1000.0, 'price', u.price / 100.0, 'barcode', u.barcode, 'is_default', u.is_default) order by u.is_default desc, u.id)
          from item_units u where u.item_id = i.id) as units,
       -- the card's allowed fixed units (the yard), offered by name with the card's price for that unit
       (select json_agg(json_build_object('id', -un.id, 'name', un.name_ar, 'factor', un.factor, 'price', coalesce(p.retail_price, p.wholesale_price) / 100.0, 'from_card', true) order by un.id)
          from item_unit_profiles f join units un on un.id = any(f.allowed_unit_ids) and un.conversion = 'fixed' and un.active
          left join item_prices p on p.item_id = f.item_id and p.unit_id = un.id
          where f.item_id = i.id and not exists (select 1 from item_units x where x.item_id = i.id and x.name = un.name_ar)) as card_units
     from items i left join item_categories k on k.id = i.category_id
     where i.company_id = $1 and i.active and ($3::int is null or i.category_id = $3) and ($2 = '' or i.code = $2 or i.name_ar ilike '%' || $2 || '%' or coalesce(i.name_en,'') ilike '%' || $2 || '%'
       or exists (select 1 from item_units u where u.item_id = i.id and u.barcode = $2))
     order by i.code limit ${cap(300)}`, [c.companyId, q.trim(), Number.isInteger(categoryId) && categoryId! > 0 ? categoryId : null]);
  return rows.map(({ card_units, ...r }) => ({ ...r, units: [...(r.units ?? []), ...(card_units ?? []).map((u: any) => ({ ...u, factor: Number(u.factor) }))],
    vat_rate_pct: r.vat_rate_bp / 100, qty: qty(r.qty_milli), avg_cost: sar(r.avg_cost_h) }));
}

export async function getItem(tx: Tx, c: Ctx, id: number) {
  const { rows: [i] } = await tx.query('select * from items where id = $1 and company_id = $2', [id, c.companyId]);
  if (!i) fail('الصنف غير موجود', 404);
  const { rows: units } = await tx.query('select * from item_units where item_id = $1 order by is_default desc, id', [id]);
  // the card's allowed fixed units (the yard) with the card's price for that unit; sold by name at their exact factor
  const { rows: cardUnits } = await tx.query(
    `select un.id, un.name_ar as name, un.factor::text as factor, coalesce(p.retail_price, p.wholesale_price) as price
     from item_unit_profiles f join units un on un.id = any(f.allowed_unit_ids) and un.conversion = 'fixed' and un.active
     left join item_prices p on p.item_id = f.item_id and p.unit_id = un.id where f.item_id = $1 and f.company_id = $2 order by un.id`, [id, c.companyId]);
  const { rows: stock } = await tx.query(
    `select s.warehouse_id, w.name as warehouse_name, s.qty_milli from item_stock s join warehouses w on w.id = s.warehouse_id where s.item_id = $1 order by w.id`, [id]);
  const { rows: [last] } = await tx.query(
    `select l.price, l.unit_name from invoice_lines l join invoices v on v.id = l.invoice_id where l.item_id = $1 and v.kind = 'sale' order by v.date desc, v.id desc limit 1`, [id]);
  const { rows: [val] } = await tx.query(
    'select estimate::text, version, last_actual::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, id]);
  const shown = (v: string | null | undefined) => v == null ? null : sar(Number(v));
  return {
    id: i.id, code: i.code, name_ar: i.name_ar, name_en: i.name_en, category: i.category, category_id: i.category_id, base_unit: i.base_unit,
    vat_rate_pct: i.vat_rate_bp / 100, reorder_level: i.reorder_level_milli == null ? null : qty(i.reorder_level_milli),
    avg_cost: Number(i.total_qty_milli) !== 0 ? Math.round((Number(i.stock_value) / Number(i.total_qty_milli)) * 1000) / 100 : 0,
    estimate: shown(val?.estimate), estimate_version: val?.version ?? 0, last_actual: shown(val?.last_actual),
    last_sale_price: last ? sar(last.price) : null, last_sale_unit: last?.unit_name ?? null,
    units: [...units.map((u) => ({ id: u.id, name: u.name, factor: u.factor_milli / 1000, price: sar(u.price), barcode: u.barcode, is_default: u.is_default })),
      ...cardUnits.filter((u) => !units.some((x) => x.name === u.name)).map((u) => ({ id: -u.id, name: u.name, factor: Number(u.factor), price: u.price == null ? null : sar(Number(u.price)),
        barcode: null, is_default: false, from_card: true }))],
    stock: stock.map((s) => ({ warehouse_id: s.warehouse_id, warehouse_name: s.warehouse_name, qty: qty(Number(s.qty_milli)) })),
    qty: qty(stock.reduce((s, x) => s + Number(x.qty_milli), 0)),
  };
}

export async function saveItem(tx: Tx, c: Ctx, input: any, id?: number) {
  const units: any[] = input.units ?? [];
  if (!input.name_ar?.trim()) fail('أدخل الوصف العربي للصنف');
  if (!units.length) fail('أدخل وحدة واحدة على الأقل');
  const defaults = units.filter((u) => u.is_default).length;
  if (defaults > 1) fail('وحدة افتراضية واحدة فقط');
  let itemId = id;
  const vatBp = Math.round((input.vat_rate_pct ?? 15) * 100);
  // the category is linked by identity; not sent keeps the card's own, null clears it
  const { rows: [had] } = id ? await tx.query('select category_id, category from items where id = $1 and company_id = $2', [id, c.companyId]) : { rows: [null] };
  const category = input.category_id === undefined
    ? (had?.category_id ? { id: had.category_id as number, name: had.category as string } : null)
    : await categoryFor(tx, c, input.category_id, had?.category_id ?? null);
  const categoryText = input.category_id === undefined && !id ? (input.category ?? 'عام') : (category?.name ?? 'عام');
  const reorder = input.reorder_level == null ? null : toMilli(input.reorder_level);
  if (!itemId) {
    let code = input.code?.trim();
    if (!code) {
      const { rows: [m] } = await tx.query(`select coalesce(max(code::bigint), 1000) + 1 as n from items where company_id = $1 and code ~ '^[0-9]+$'`, [c.companyId]);
      code = String(m.n);
    }
    const { rows: dup } = await tx.query('select 1 from items where company_id = $1 and (code = $2 or sku_key = $3)', [c.companyId, code, uniqueKey(code)]);
    if (dup.length) fail(`رقم الصنف ${code} مستخدم`);
    const { rows: [i] } = await tx.query(
      `insert into items(company_id, code, sku_key, name_ar, name_en, category, category_id, base_unit, vat_rate_bp, reorder_level_milli) values ($1,$2,$10,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [c.companyId, code, input.name_ar.trim(), input.name_en ?? null, categoryText, category?.id ?? null, input.base_unit ?? units[0].name, vatBp, reorder, uniqueKey(code)]);
    itemId = i.id;
  } else {
    const { rowCount } = await tx.query(`update items set name_ar = $2, name_en = $3, category = $4, category_id = $8, vat_rate_bp = $5, reorder_level_milli = $6 where id = $1 and company_id = $7`,
      [itemId, input.name_ar.trim(), input.name_en ?? null, input.category_id === undefined ? (input.category ?? had?.category ?? 'عام') : categoryText, vatBp, reorder, c.companyId, category?.id ?? null]);
    if (!rowCount) fail('الصنف غير موجود', 404);
  }
  const { rows: existing } = await tx.query('select id, factor_milli from item_units where item_id = $1', [itemId]);
  for (const [idx, u] of units.entries()) {
    const isDefault = defaults ? !!u.is_default : idx === 0;
    if (!u.name?.trim() || !(Number(u.factor) > 0)) fail('لكل وحدة اسم وعبوة موجبة');
    const price = toHalala(u.price ?? 0);
    if (u.id) {
      const ex = existing.find((e) => e.id === u.id);
      if (!ex) fail('وحدة غير موجودة');
      if (ex.factor_milli !== toMilli(u.factor)) {
        const { rows: used } = await tx.query('select 1 from invoice_lines where item_id = $1 limit 1', [itemId]);
        if (used.length) fail(`لا يمكن تغيير عبوة الوحدة ${u.name} بعد استخدام الصنف في فواتير`);
      }
      await tx.query('update item_units set name = $2, factor_milli = $3, price = $4, barcode = $5, is_default = $6 where id = $1',
        [u.id, u.name.trim(), toMilli(u.factor), price, u.barcode || null, isDefault]);
    } else {
      await tx.query('insert into item_units(company_id, item_id, name, factor_milli, price, barcode, is_default) values ($1,$2,$3,$4,$5,$6,$7)',
        [c.companyId, itemId, u.name.trim(), toMilli(u.factor), price, u.barcode || null, isDefault]);
    }
  }
  if (input.estimate !== undefined && String(input.estimate).trim() !== '') {
    requireOp(c, 'fabric');
    const reason = String(input.estimate_reason ?? '').trim();
    if (!reason) fail('سبب تعديل التكلفة التقديرية مطلوب');
    const estimate = toHalala(input.estimate);
    if (estimate <= 0) fail('أكمل تكلفة الوحدة في بطاقة الصنف');
    const expected = Number(input.estimate_version ?? 0);
    const { rows } = await tx.query(
      `insert into item_valuations(company_id, item_id, estimate, version) values ($1,$2,$3::bigint,1)
       on conflict (company_id, item_id) do update set estimate = excluded.estimate, version = item_valuations.version + 1
       where item_valuations.version = $4 returning version`,
      [c.companyId, itemId, estimate, expected]);
    if (!rows.length) fail('تغيّرت بطاقة الصنف — أعد التحميل');
    await audit(tx, c, 'item.estimate', 'item', itemId!, { reason, after: { estimate, version: rows[0].version } });
  }
  const sent = (v: unknown) => v !== undefined && v !== null && v !== '';
  if (id && (sent(input.opening_qty) || sent(input.opening_cost))) fail('الكمية والتكلفة تُسجلان عند إضافة الصنف فقط');
  if (!id) await openingStock(tx, c, itemId!, input);
  await audit(tx, c, id ? 'item.update' : 'item.create', 'item', itemId!, { after: { name: input.name_ar } });
  return getItem(tx, c, itemId!);
}

// Starting quantity on a new item. A minus is a shortage. Cost is per base unit.
// A nonzero value is posted: inventory against capital, owned by the item card.
async function openingStock(tx: Tx, c: Ctx, itemId: number, input: any) {
  const hasQty = sentOpening(input.opening_qty);
  const hasCost = sentOpening(input.opening_cost);
  if (!hasQty && !hasCost) return;
  const milli = hasQty ? signedMilli(input.opening_qty, 'الكمية') : 0;
  const costH = hasCost ? strictHalala(input.opening_cost, 'التكلفة') : 0;
  // the engine keeps metre ten-thousandths: a three-place opening quantity is exact
  const engineQty = milli * 10;
  const ideal = milli === 0 || costH === 0 ? 0 : mulDiv(milli, costH, 1000);
  let quantity = engineQty;
  let value = ideal;
  let average = 0;
  if (engineQty > 0) {
    const next = receive({ quantity: 0n, value: 0n }, BigInt(engineQty), BigInt(ideal));
    quantity = Number(next.quantity);
    value = Number(next.value);
    average = Number(next.average);
  }
  if (costH > 0) {
    await tx.query(
      `insert into item_valuations(company_id, item_id, estimate) values ($1,$2,$3::bigint)
       on conflict (company_id, item_id) do update set estimate = coalesce(item_valuations.estimate, excluded.estimate)`,
      [c.companyId, itemId, costH]);
  }
  if (milli === 0) return;
  const warehouseId = Number(input.warehouse_id);
  if (!Number.isInteger(warehouseId) || warehouseId <= 0) fail('حدد المستودع');
  const { rows: [w] } = await tx.query('select id, branch_id from warehouses where id = $1 and company_id = $2', [warehouseId, c.companyId]);
  if (!w) fail('المستودع غير موجود');
  await tx.query('update items set total_qty_milli = $3::bigint, stock_value = $4::bigint where id = $2 and company_id = $1',
    [c.companyId, itemId, milli, value]);
  await tx.query(
    `insert into item_stock(company_id, item_id, warehouse_id, branch_id, qty_milli) values ($1,$2,$3,$4,$5::bigint)
     on conflict (item_id, warehouse_id) do update set qty_milli = excluded.qty_milli`,
    [c.companyId, itemId, w.id, w.branch_id, milli]);
  const { rows: [had] } = await tx.query('select qty::text from stock_places where company_id = $1 and item_id = $2 and warehouse_id = $3', [c.companyId, itemId, w.id]);
  await tx.query(
    `insert into stock_places(company_id, item_id, warehouse_id, qty) values ($1,$2,$3,$4::bigint)
     on conflict (company_id, item_id, warehouse_id) do update set qty = excluded.qty`,
    [c.companyId, itemId, w.id, quantity]);
  // dated like its opening entry, so «أرصدة المخزون» as of an earlier day leaves it out (0058)
  const placeDelta = BigInt(quantity) - BigInt(had?.qty ?? '0');
  if (placeDelta !== 0n) {
    await tx.query('insert into stock_place_log(company_id, item_id, warehouse_id, qty, date) values ($1,$2,$3,$4::bigint,$5::date)',
      [c.companyId, itemId, w.id, placeDelta.toString(), today()]);
  }
  if (engineQty > 0) {
    await tx.query(
      `insert into stock_events(company_id, item_id, seq, kind, qty, cost, warehouse_id)
       values ($1,$2,1,'receipt',$3::bigint,$4::bigint,$5)`,
      [c.companyId, itemId, quantity, ideal, w.id]);
    await tx.query(
      `insert into item_valuations(company_id, item_id, qty, value, average, last_actual, estimate)
       values ($1,$2,$3::bigint,$4::bigint,$5::bigint,$6::bigint,$7::bigint)
       on conflict (company_id, item_id) do update set qty = excluded.qty, value = excluded.value, average = excluded.average,
         last_actual = excluded.last_actual, estimate = coalesce(item_valuations.estimate, excluded.estimate)`,
      [c.companyId, itemId, quantity, value, average, average > 0 ? average : null, costH > 0 ? costH : null]);
  } else {
    const short = -engineQty;
    const pending = -ideal;
    await tx.query(
      `insert into stock_events(company_id, item_id, seq, kind, qty, cost, warehouse_id, pending_qty, pending_cost)
       values ($1,$2,1,'issue',$3::bigint,0,$4,$3::bigint,$5::bigint)`,
      [c.companyId, itemId, short, w.id, pending]);
    await tx.query(
      `insert into item_valuations(company_id, item_id, qty, value, average, pending_qty, pending_value, estimate)
       values ($1,$2,$3::bigint,$4::bigint,0,$5::bigint,$6::bigint,$7::bigint)
       on conflict (company_id, item_id) do update set qty = excluded.qty, value = excluded.value, average = 0,
         pending_qty = excluded.pending_qty, pending_value = excluded.pending_value,
         estimate = coalesce(item_valuations.estimate, excluded.estimate)`,
      [c.companyId, itemId, quantity, value, short, pending, costH > 0 ? costH : null]);
  }
  await tx.query(
    `insert into stock_event_dates(company_id, event_id, date) select company_id, id, $3::date from stock_events
     where company_id = $1 and item_id = $2 on conflict (event_id) do nothing`, [c.companyId, itemId, today()]);
  if (value === 0) return;
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const pack = co.pack_accounts ?? {};
  if (!pack.inventory || !pack.capital) fail('اربط حساب المخزون وحساب رأس المال قبل تسجيل كمية لها تكلفة');
  const amount = toStr(BigInt(value < 0 ? -value : value));
  const lines = value > 0
    ? [{ account_id: pack.inventory, debit: amount }, { account_id: pack.capital, credit: amount }]
    : [{ account_id: pack.capital, debit: amount }, { account_id: pack.inventory, credit: amount }];
  await postOwnedEntry(tx, c, {
    date: today(), description: `كمية افتتاحية للصنف ${String(input.name_ar).trim()}`.slice(0, 500),
    purpose: 'normal', equity_class: value > 0 ? 'contribution' : 'other', branch_id: w.branch_id, lines,
  }, { origin: 'item' });
}

function sentOpening(v: unknown) {
  return v !== undefined && v !== null && v !== '';
}
