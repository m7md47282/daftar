// Shared rules of the sales additions (handoff 2026-10-21, files 01–04): contract quantities, line amounts and the
// header discount, accounts by role, references and replay. Nothing in this file posts.
//
// A contract quantity is kept as typed in its unit (yard, metre, roll count or a service unit) with up to eight places;
// fabric also keeps its exact metres (10 yd = 9.144 m) and the stock engine takes those metres at its own four places.
// Money is integer halalas of the document currency. 1 yd = 0.9144 m exactly; a price is never moved to another unit.

import { createHash } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, isManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { isDate } from '../core/audit.ts';
import { allocate, QTY, qtyText, roundRatio, text } from './purchase-math.ts';
import { itemUnitProfile } from './units.ts';
import { itemSnapshot } from './products.ts';
import { versionFor } from './vat.ts';
import { byCode, ensure, unbilledAccount } from './sales.ts';
import { billingGaps } from './billing.ts';

export const D = 100_000_000n;
export const RATE = 1_000_000n;
export const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace('٫', '.');
export const bad = (field: string, msg: string, code = 'field_invalid'): never => fail(msg, 400, { field, code });
export const blank = (v: unknown) => v == null || String(v).trim() === '';
export { text as moneyText, qtyText as metresText, QTY };

export const canRead = (c: Ctx) => hasGrant(c, 'fabric') || hasGrant(c, 'invoice') || hasGrant(c, 'view');
export function requireRead(c: Ctx) { if (!canRead(c)) fail('لا تملك صلاحية عرض مستندات المبيعات', 403); }
export function requireWrite(c: Ctx) { if (!hasGrant(c, 'fabric') && !hasGrant(c, 'invoice')) fail('لا تملك صلاحية مستندات المبيعات', 403); }
// approving a commercial exception, a price list, a commission plan or impairment needs the approve right
export function requireApprove(c: Ctx, what: string) { if (!isManager(c) && !hasGrant(c, 'approve')) fail(`لا تملك صلاحية اعتماد ${what}`, 403); }

// ---------------------------------------------------------------- numbers as typed

// A decimal at eight places (contract quantities, exact metres). Blank is not zero.
export function dec8(raw: unknown, field: string, label: string, opts: { positive?: boolean; places?: number } = {}) {
  const s = DIGITS(String(raw ?? '').replace(/[\s‎‏]/g, ''));
  if (s === '') bad(field, `أدخل ${label}`);
  if (!/^\d+(\.\d+)?$/.test(s)) bad(field, `${label}: رقم موجب واضح`);
  const [i, f = ''] = s.split('.');
  const places = opts.places ?? 8;
  if (f.length > places) bad(field, places === 0 ? `${label}: عدد صحيح` : `${label}: حتى ${places} منازل عشرية`);
  const v = BigInt(i) * D + BigInt((f + '00000000').slice(0, 8));
  if (opts.positive !== false && v <= 0n) bad(field, `${label} أكبر من صفر`);
  return v;
}
export function dec8Text(v: bigint | null | undefined) {
  if (v == null) return null;
  const neg = v < 0n, a = neg ? -v : v;
  const frac = String(a % D).padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / D}${frac ? '.' + frac : ''}`;
}
// numeric text from the database → eight-place integer
export const fromNumeric = (v: unknown) => {
  if (v == null) return 0n;
  const s = String(v);
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const x = BigInt(i || '0') * D + BigInt((f + '00000000').slice(0, 8));
  return neg ? -x : x;
};
export function money(raw: unknown, field: string, label: string, opts: { positive?: boolean } = {}) {
  const s = DIGITS(String(raw ?? '').replace(/[\s,‎‏]/g, ''));
  if (!/^\d+(\.\d{1,2})?$/.test(s)) bad(field, `${label}: مبلغ موجب حتى منزلتين`);
  const [i, f = ''] = s.split('.');
  const v = BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
  if (opts.positive && v <= 0n) bad(field, `${label} أكبر من صفر`);
  return v;
}
export const moneyOrNull = (raw: unknown, field: string, label: string) => (blank(raw) ? null : money(raw, field, label));
// a percentage with up to two places as basis points (12.5% → 1250)
export function percentBp(raw: unknown, field: string, label: string) {
  const s = DIGITS(String(raw ?? '').trim());
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s) || Number(s) > 100) bad(field, `${label}: نسبة بين 0 و100 حتى منزلتين`);
  const [i, f = ''] = s.split('.');
  return Number(i) * 100 + Number((f + '00').slice(0, 2));
}
export const bpText = (bp: number) => (bp / 100).toFixed(2).replace(/\.?0+$/, '');
export function dateOf(raw: unknown, field: string, label: string) {
  if (!isDate(String(raw ?? ''))) bad(field, `${label}: تاريخ غير صالح`);
  return String(raw);
}
export const dateOrNull = (raw: unknown, field: string, label: string) => (blank(raw) ? null : dateOf(raw, field, label));
export const day = (v: unknown) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
export function textOrNull(raw: unknown, max: number, field: string, label: string) {
  if (blank(raw)) return null;
  const s = String(raw).trim();
  if (s.length > max) bad(field, `${label}: حتى ${max} حرف`);
  return s;
}
// a document rate: SAR per unit of the currency, typed with up to eight places and kept at six; SAR is 1
export function rateOf(raw: unknown, currency: string, required: boolean) {
  if (currency === 'SAR') return RATE;
  if (blank(raw)) { if (required) bad('rate', `أدخل سعر صرف ${currency}؛ لا يُفترض 1 للعملة الأجنبية`); return null; }
  const s = DIGITS(String(raw).trim());
  if (!/^\d+(\.\d{1,8})?$/.test(s) || Number(s) <= 0) bad('rate', 'سعر الصرف موجب حتى 8 منازل');
  const [i, f = ''] = s.split('.');
  return roundRatio(BigInt(i) * 100_000_000n + BigInt((f + '00000000').slice(0, 8)), 100n);
}
export const rateText = (r: bigint | null | undefined) => {
  if (r == null) return null;
  const frac = String(r % RATE).padStart(6, '0').replace(/0+$/, '');
  return `${r / RATE}${frac ? '.' + frac : ''}`;
};

// ---------------------------------------------------------------- units and metres

// Exact metres of a contract quantity in a fixed unit (eight places); null for a roll count or a service.
export function baseOf(qty: bigint, unit: { conversion: string; factor: string | null } | null) {
  if (!unit || unit.conversion === 'variable' || !unit.factor) return null;
  const factor = fromNumeric(unit.factor);
  return roundRatio(qty * factor, D);
}
// exact eight-place metres → the stock engine's ten-thousandths, half up (whole and half yards stay exact)
export const toEngine = (base: bigint) => roundRatio(base, D / QTY);
export const fromEngine = (q: bigint) => q * (D / QTY);
export const isRoll = (u: any) => u?.conversion === 'variable';

// The item a sales line names and the unit it may be sold in. A service has no stock unit; fabric needs an allowed unit.
export async function lineItem(tx: Tx, c: Ctx, itemId: unknown, unitId: unknown, field: string, opts: { forUse: boolean }) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) bad(`${field}.item_id`, 'اختر الصنف أو الخدمة');
  const { rows: [it] } = await tx.query(
    `select id, code, name_ar, kind, active, sellable, sale_tax_id, revenue_account_id, service_unit, service_sale_price::text as service_price
     from items where id = $1 and company_id = $2`, [id, c.companyId]);
  if (!it) bad(`${field}.item_id`, 'الصنف غير موجود');
  if (opts.forUse && !it.active) bad(`${field}.item_id`, `«${it.name_ar}» موقوف للاستخدام الجديد`);
  if (opts.forUse && !it.sellable) bad(`${field}.item_id`, `«${it.name_ar}» غير متاح للبيع`);
  const kind: 'fabric' | 'service' = it.kind === 'service' ? 'service' : 'fabric';
  let unit: any = null;
  if (kind === 'fabric') {
    const u = Number(unitId);
    if (!Number.isInteger(u) || u <= 0) bad(`${field}.unit_id`, `«${it.name_ar}»: اختر وحدة التعاقد`);
    const profile = await itemUnitProfile(tx, c, id);
    const found = profile.units.find((x: any) => x.id === u);
    if (!found) bad(`${field}.unit_id`, 'الوحدة غير موجودة');
    if (!profile.allowed_unit_ids.includes(u)) bad(`${field}.unit_id`, `الوحدة «${found.name_ar}» غير مسموحة لهذا الصنف`);
    if (opts.forUse && !found.active) bad(`${field}.unit_id`, `الوحدة «${found.name_ar}» موقوفة للاستخدام الجديد`);
    unit = { id: found.id, key: found.key, code: found.code, name_ar: found.name_ar, conversion: found.conversion, factor: found.factor, decimals: found.decimals };
  } else if (!blank(unitId)) bad(`${field}.unit_id`, 'الخدمة تُقاس بوحدتها ولا تحمل وحدة قماش');
  return { item: it, kind, unit, snapshot: await itemSnapshot(tx, c, id) };
}

// ---------------------------------------------------------------- line amounts

export type DiscountType = 'amount' | 'percent' | 'unit';
export type Priced = { gross: bigint; discount: bigint; base: bigint; headerShare: bigint; net: bigint; vat: bigint };

// gross = round(qty × price); one discount only: the line amount, a percentage of the gross, or per contract unit.
export function lineDiscount(qty: bigint, price: bigint, type: DiscountType, value: bigint) {
  const gross = roundRatio(qty * price, D);
  const discount = type === 'percent' ? roundRatio(gross * value, 10_000n) : type === 'unit' ? roundRatio(qty * value, D) : value;
  return { gross, discount };
}
// After the header share. Exclusive: VAT on the net. Inclusive: net and VAT are taken out of the discounted gross,
// never a second discount (FIN04.6–7).
export function lineTotals(base: bigint, headerShare: bigint, rateBp: bigint, inclusive: boolean) {
  const after = base - headerShare;
  if (!inclusive) return { net: after, vat: roundRatio(after * rateBp, 10_000n) };
  const net = roundRatio(after * 10_000n, 10_000n + rateBp);
  return { net, vat: after - net };
}
// The header discount: its own declared amount over the eligible lines' base, largest remainder, ties by line identity,
// so reordering lines never moves a halala. No share exceeds its line.
export function headerShares(lines: { key: string; base: bigint }[], header: bigint) {
  const out = new Map(lines.map((l) => [l.key, 0n]));
  if (header === 0n) return out;
  const eligible = lines.filter((l) => l.base > 0n);
  const total = eligible.reduce((s, l) => s + l.base, 0n);
  if (header > total) bad('header_discount', 'خصم المستند أكبر من صافي البنود');
  const sorted = [...eligible].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const r of allocate(header, sorted.map((l) => ({ key: l.key, weight: l.base })))) out.set(r.key, r.amount);
  return out;
}
// A part of a whole taken cumulatively: what quantity `now` after `prior` takes of `total` over `whole`. The last part
// takes the rest, so the parts always add up to the whole to the halala (FUL02, FIN08).
export function partOf(total: bigint, whole: bigint, prior: bigint, now: bigint) {
  if (now <= 0n || whole <= 0n) return 0n;
  if (prior + now >= whole) return total - roundRatio(total * prior, whole);
  return roundRatio(total * (prior + now), whole) - roundRatio(total * prior, whole);
}

// A tax definition in force for a sale on a date, as the line keeps it.
export async function saleTax(tx: Tx, c: Ctx, definitionId: unknown, date: string, field: string) {
  if (blank(definitionId)) bad(field, 'اختر المعالجة الضريبية للبند');
  const v = await versionFor(tx, c, definitionId, date, 'sale');
  return {
    definition_id: v.definition.id as number, code: v.definition.code as string, category: v.definition.category as string,
    version_id: v.version.id as number, rate: String(v.version.rate), rateBp: v.rateH, output_account_id: v.version.output_account_id as number,
    reason_required: !!v.version.reason_required, name: v.version.name_ar as string,
  };
}
export const taxSnap = (t: Awaited<ReturnType<typeof saleTax>>) => ({ code: t.code, category: t.category, version_id: t.version_id, rate: t.rate, output_account_id: t.output_account_id, name: t.name });
export const rateBpOf = (snap: any) => BigInt(Math.round(Number(snap?.rate ?? 0) * 100));

// ---------------------------------------------------------------- accounts by role (FIN02)

const ROLE_CODES: Record<string, string> = {
  sales: '41001', service_revenue: '43001', sales_return: '42001', allowance: '42002', service_return: '43009',
  advance: '21301', credit: '21302', commission_expense: '53002', commission_payable: '21204', card_clearing: '11604',
  card_fees: '53005', ecl_expense: '54015', ecl_allowance: '11209', ecl_recovery: '54015', samples: '53006', output_vat: '21401',
};
export const SALES_ROLE_NAMES: Record<string, string> = {
  sales: 'إيراد الأقمشة', service_revenue: 'إيراد الخدمات', sales_return: 'مردودات المبيعات', allowance: 'خصومات وحسومات المبيعات',
  service_return: 'مردودات وحسومات الخدمات', advance: 'دفعات مقدمة من العملاء', credit: 'مبالغ واجبة الرد للعملاء', unbilled: 'ذمم غير مفوترة غير مشروطة',
  contract_liability: 'مبيعات مفوترة لم تنتقل سيطرتها', commission_expense: 'مصروف العمولة', commission_payable: 'عمولات مستحقة',
  card_clearing: 'مستحقات جهات الدفع', card_fees: 'رسوم البطاقات', ecl_expense: 'خسائر انخفاض الذمم', ecl_allowance: 'مخصص انخفاض الذمم',
  ecl_recovery: 'استرداد خسائر الائتمان', samples: 'عينات مستهلكة', output_vat: 'ضريبة المخرجات',
};
// A sales role's account on a date: a dated binding (role key «sales.<role>») first, then the chart code. The unbilled
// receivable and the contract liability follow the engine's existing accounts so older postings and new ones agree.
export async function salesAccount(tx: Tx, c: Ctx, role: string, date: string): Promise<number> {
  const { rows: [b] } = await tx.query(
    `select account_id from account_role_bindings where company_id = $1 and role_key = $2 and effective_from <= $3
     and (effective_to is null or effective_to >= $3) order by effective_from desc limit 1`, [c.companyId, `sales.${role}`, date]);
  if (b) return b.account_id as number;
  if (role === 'unbilled') return unbilledAccount(tx, c);
  if (role === 'contract_liability') return ensure(tx, c, '21311', 'مبيعات مفوترة لم تنتقل سيطرتها', '21301', 'credit', 'permanent');
  const code = ROLE_CODES[role];
  if (!code) fail(`دور الحساب ${role} غير معروف`);
  try { return await byCode(tx, c, code); }
  catch { return fail(`اربط دور «${SALES_ROLE_NAMES[role] ?? role}» بحساب ترحيل (الرمز المقترح ${code}) من إعدادات المبيعات قبل هذا الترحيل`, 400, { code: 'ineligible_account' }); }
}
// the revenue account of a line: the item card's own, else the role for its kind
export async function revenueAccount(tx: Tx, c: Ctx, item: { kind?: string; revenue_account_id?: number | null }, date: string) {
  if (item.revenue_account_id) return item.revenue_account_id;
  return salesAccount(tx, c, item.kind === 'service' ? 'service_revenue' : 'sales', date);
}

// ---------------------------------------------------------------- references, replay, settings, customers

// A readable reference per kind ("SQ-0001"); the identity is the row id, the reference can be typed before saving.
export async function nextRef(tx: Tx, c: Ctx, prefix: string) {
  const { rows: [n] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2)
     on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`, [c.companyId, `ref_${prefix}`]);
  return `${prefix}-${String(n.n).padStart(4, '0')}`;
}
export const hashOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
// The same request with the same content returns the first result; a different content under the same key is refused.
export async function replayed(tx: Tx, c: Ctx, table: string, requestId: string | null, hash: string) {
  if (!requestId) return null;
  const { rows: [r] } = await tx.query(`select * from ${table} where company_id = $1 and request_id = $2`, [c.companyId, requestId]);
  if (!r) return null;
  if (r.request_hash && r.request_hash !== hash) fail('مفتاح العملية مستخدم لمحتوى مختلف؛ افتح المستند المحفوظ', 409, { code: 'duplicate' });
  return r;
}
export const requestOf = (input: any) => (blank(input?.request_id) ? null : String(input.request_id).trim().slice(0, 200));

export async function salesSettings(tx: Tx, c: Ctx) {
  const { rows: [s] } = await tx.query('select * from sales_settings where company_id = $1', [c.companyId]);
  return s ?? { credit_policy: 'block', credit_include_orders: true, quote_days: 15, payment_days: 0, allow_negative: false, unit_discount: true, separate_approver: false };
}

// A customer for a sales document: the card exists, is a customer, may deal with this branch, and is not stopped for
// a new dealing (collecting and settling earlier documents stay open to a stopped customer).
export async function customerFor(tx: Tx, c: Ctx, id: unknown, opts: { fresh: boolean; branchId?: number | null; field?: string }) {
  const n = Number(id);
  const field = opts.field ?? 'party_id';
  if (!Number.isInteger(n) || n <= 0) bad(field, 'حدد العميل');
  const { rows: [p] } = await tx.query(`select * from parties where id = $1 and company_id = $2 and kind = 'customer'`, [n, c.companyId]);
  if (!p) bad(field, 'العميل غير موجود');
  if (opts.fresh && (p.stopped || p.active === false)) fail('العميل موقوف لتعامل جديد؛ القبض وتسوية المستندات السابقة ما زالا متاحين', 409, { code: 'business_rule', field });
  if (opts.branchId && p.branch_access === 'selected') {
    const { rows: [ok] } = await tx.query('select 1 from party_branches where party_id = $1 and branch_id = $2', [n, opts.branchId]);
    if (!ok) fail('العميل غير متاح لهذا الفرع', 403, { code: 'not_permitted', field });
  }
  return p;
}
export function readiness(p: any, invoiceType = 'standard', exportInvoice = false) {
  const gaps = billingGaps(p?.billing ?? {}, { invoiceType, exportInvoice });
  return { ready: gaps.length === 0, gaps };
}
// the branch of a document: an employee is held to his own branch; a manager picks an active one
export async function branchFor(tx: Tx, c: Ctx, requested: unknown) {
  if (c.role === 'employee' && c.branchId) {
    if (!blank(requested) && Number(requested) !== c.branchId) fail('لا تملك صلاحية على هذا الفرع', 403, { code: 'not_permitted', field: 'branch_id' });
    return c.branchId;
  }
  if (!blank(requested)) {
    const { rows } = await tx.query('select id from branches where id = $1 and company_id = $2 and active', [Number(requested), c.companyId]);
    if (!rows.length) bad('branch_id', 'الفرع غير موجود أو موقوف');
    return Number(requested);
  }
  const { rows } = await tx.query('select id from branches where company_id = $1 and active order by id limit 2', [c.companyId]);
  if (rows.length === 1) return rows[0].id as number;
  return bad('branch_id', 'حدد الفرع');
}
export async function warehouseFor(tx: Tx, c: Ctx, id: unknown, branchId: number, field = 'warehouse_id') {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) bad(field, 'حدد المستودع');
  const { rows: [w] } = await tx.query('select id, branch_id, name from warehouses where id = $1 and company_id = $2', [n, c.companyId]);
  if (!w) bad(field, 'المستودع غير موجود');
  if (w.branch_id !== branchId) fail('المستودع ليس من فرع المستند', 403, { code: 'not_permitted', field });
  return w as { id: number; branch_id: number; name: string };
}
