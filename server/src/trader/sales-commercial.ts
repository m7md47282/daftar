// Sales commercial additions (handoff 2026-10-21, file 01 — COM): the customer card and its credit, price lists with
// versions and quantity tiers, quotes with partial conversion, sales orders with their two remainders (to execute and to
// bill), credit exposure without double counting, commercial exceptions, representatives and commission plans.
// Nothing here posts: no entry, receivable, revenue, VAT or stock moves from saving, approving or converting.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, isManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, today } from '../core/audit.ts';
import { openInvoiceReceivables } from './invoices.ts';
import { roundRatio } from './purchase-math.ts';
import { buyerScheme } from '../core/id-schemes.ts';
import {
  D, RATE, bad, blank, dec8, dec8Text, fromNumeric, money, moneyText, percentBp, bpText, dateOf, dateOrNull, day, textOrNull, rateOf, rateText,
  baseOf, isRoll, lineItem, lineDiscount, lineTotals, headerShares, partOf, saleTax, taxSnap, rateBpOf, nextRef, hashOf, replayed, requestOf,
  salesSettings, customerFor, readiness, branchFor, requireRead, requireWrite, requireApprove, type DiscountType, salesAccount, SALES_ROLE_NAMES,
} from './sales-common.ts';
import { cap } from '../core/paging.ts';

// ================================================================ shared document lines (quote, order, invoice)

export type LineIn = {
  id?: unknown; line_key?: unknown; item_id?: unknown; unit_id?: unknown; qty?: unknown; price?: unknown; price_source?: any;
  discount_type?: unknown; discount_value?: unknown; tax_definition_id?: unknown; tax_inclusive?: unknown; alternative_of?: unknown;
  chosen?: unknown; planned_lengths?: unknown; note?: unknown; need_date?: unknown; warehouse_id?: unknown; quote_line_id?: unknown;
  order_line_id?: unknown;
};
export type Shaped = {
  id: number | null; line_key: number | null; kind: 'fabric' | 'service'; item_id: number; unit_id: number | null; unit: any; item: any; snapshot: any;
  qty: bigint; base: bigint | null; planned: string[] | null; price: bigint; price_source: any; discount_type: DiscountType; discount_value: bigint;
  gross: bigint; discount: bigint; base_amount: bigint; header_share: bigint; net: bigint; vat: bigint; tax: any; tax_definition_id: number;
  inclusive: boolean; alternative_of: number | null; note: string | null; need_date: string | null; warehouse_id: number | null;
  quote_line_id: number | null; order_line_id: number | null; raw: LineIn;
};

// Reads and prices the lines of a commercial or billing document with one engine (COM-04, FIN04): quantity in its
// contract unit, exact metres for fabric, one discount per line, the header discount spread over eligible lines, VAT
// per line by its own treatment. Alternatives stay out of the totals until chosen.
export async function shapeLines(tx: Tx, c: Ctx, linesIn: unknown, opts: { date: string; header: bigint; forUse: boolean; unitDiscount: boolean }) {
  if (!Array.isArray(linesIn) || !linesIn.length) bad('lines', 'أضف بندًا واحدًا على الأقل');
  if ((linesIn as unknown[]).length > 500) bad('lines', 'حتى 500 بند في المستند');
  const out: Shaped[] = [];
  for (const [i, l] of (linesIn as LineIn[]).entries()) {
    const f = `lines.${i}`;
    const { item, kind, unit, snapshot } = await lineItem(tx, c, l.item_id, l.unit_id, f, { forUse: opts.forUse });
    const roll = isRoll(unit);
    const qty = dec8(l.qty, `${f}.qty`, `البند ${i + 1}: الكمية`, { places: roll ? 0 : 8 });
    let base = kind === 'fabric' ? baseOf(qty, unit) : null;
    let planned: string[] | null = null;
    if (kind === 'fabric' && roll) {
      // a roll count is whole and each roll has its own length; nothing assumes a card length (COM-T07)
      const lengths = Array.isArray(l.planned_lengths) ? (l.planned_lengths as unknown[]).filter((x) => !blank(x)) : [];
      if (lengths.length) {
        if (BigInt(lengths.length) * D !== qty) bad(`${f}.planned_lengths`, `البند ${i + 1}: أدخل طول كل لفة من ${dec8Text(qty)} لفات؛ لا يُفترض طول`);
        const each = lengths.map((x, k) => dec8(x, `${f}.planned_lengths.${k}`, `طول اللفة ${k + 1}`));
        base = each.reduce((s, x) => s + x, 0n);
        planned = each.map((x) => dec8Text(x)!);
      }
    } else if (kind === 'service' && !blank(l.planned_lengths)) bad(`${f}.planned_lengths`, `البند ${i + 1}: الخدمة لا تحمل لفات أو أطوال`);
    if (blank(l.price)) bad(`${f}.price`, `البند ${i + 1}: أدخل السعر؛ لا يُعامل السعر المفقود صفرًا`);
    const price = money(l.price, `${f}.price`, `البند ${i + 1}: السعر`);
    const type = (['amount', 'percent', 'unit'].includes(String(l.discount_type)) ? String(l.discount_type) : 'amount') as DiscountType;
    if (type === 'unit' && !opts.unitDiscount) bad(`${f}.discount_type`, 'خصم الوحدة غير مفعّل في إعدادات المبيعات');
    const value = blank(l.discount_value) ? 0n : type === 'percent' ? BigInt(percentBp(l.discount_value, `${f}.discount_value`, 'نسبة الخصم')) : money(l.discount_value, `${f}.discount_value`, 'الخصم');
    const { gross, discount } = lineDiscount(qty, price, type, value);
    if (discount > gross) bad(`${f}.discount_value`, `البند ${i + 1}: الخصم أكبر من قيمة البند`);
    const tax = await saleTax(tx, c, l.tax_definition_id ?? item.sale_tax_id, opts.date, `${f}.tax_definition_id`);
    const inclusive = l.tax_inclusive === true || l.tax_inclusive === 'true';
    out.push({
      id: blank(l.id) ? null : Number(l.id), line_key: blank(l.line_key) ? null : Number(l.line_key), kind, item_id: item.id, unit_id: unit?.id ?? null, unit, item, snapshot,
      qty, base, planned, price, price_source: l.price_source && typeof l.price_source === 'object' ? l.price_source : { type: 'manual' },
      discount_type: type, discount_value: value, gross, discount, base_amount: gross - discount, header_share: 0n, net: 0n, vat: 0n,
      tax: taxSnap(tax), tax_definition_id: tax.definition_id, inclusive,
      alternative_of: blank(l.alternative_of) ? null : Number(l.alternative_of),
      note: textOrNull(l.note, 1000, `${f}.note`, 'وصف البند'), need_date: dateOrNull(l.need_date, `${f}.need_date`, 'الموعد'),
      warehouse_id: blank(l.warehouse_id) ? null : Number(l.warehouse_id),
      quote_line_id: blank(l.quote_line_id) ? null : Number(l.quote_line_id), order_line_id: blank(l.order_line_id) ? null : Number(l.order_line_id), raw: l,
    });
  }
  priceLines(out, opts.header);
  return out;
}
// header share and totals; alternatives (not chosen) carry no share and stay out
export function priceLines(lines: Shaped[], header: bigint) {
  const counted = lines.filter((l) => l.alternative_of == null);
  const shares = headerShares(counted.map((l, k) => ({ key: String(k).padStart(5, '0'), base: l.base_amount })), header);
  counted.forEach((l, k) => {
    l.header_share = shares.get(String(k).padStart(5, '0')) ?? 0n;
    const t = lineTotals(l.base_amount, l.header_share, rateBpOf(l.tax), l.inclusive);
    l.net = t.net; l.vat = t.vat;
  });
  for (const l of lines) if (l.alternative_of != null) {
    const t = lineTotals(l.base_amount, 0n, rateBpOf(l.tax), l.inclusive);
    l.net = t.net; l.vat = t.vat;
  }
}
export function totalsOf(lines: { gross: bigint; discount: bigint; header_share: bigint; net: bigint; vat: bigint; alternative_of?: number | null; tax?: any; kind?: string; qty?: bigint; unit?: any; base?: bigint | null }[]) {
  const counted = lines.filter((l) => l.alternative_of == null);
  const sum = (k: 'gross' | 'discount' | 'header_share' | 'net' | 'vat') => counted.reduce((s, l) => s + l[k], 0n);
  const byTax = new Map<string, { code: string; rate: string; net: bigint; vat: bigint }>();
  for (const l of counted) {
    const k = l.tax?.code ?? '—';
    const row = byTax.get(k) ?? { code: k, rate: l.tax?.rate ?? '0', net: 0n, vat: 0n };
    row.net += l.net; row.vat += l.vat; byTax.set(k, row);
  }
  // quantities per unit, never metres plus yards added as one number
  const byUnit = new Map<string, bigint>();
  for (const l of counted) { const k = l.unit?.name_ar ?? l.unit?.key ?? 'وحدة خدمة'; byUnit.set(k, (byUnit.get(k) ?? 0n) + (l.qty ?? 0n)); }
  return {
    gross: moneyText(sum('gross')), line_discounts: moneyText(sum('discount')), header_discount: moneyText(sum('header_share')),
    net: moneyText(sum('net')), vat: moneyText(sum('vat')), total: moneyText(sum('net') + sum('vat')),
    by_tax: [...byTax.values()].map((r) => ({ code: r.code, rate: r.rate, net: moneyText(r.net), vat: moneyText(r.vat) })),
    quantities: [...byUnit.entries()].map(([unit, q]) => ({ unit, qty: dec8Text(q) })),
    metres: dec8Text(counted.reduce((s, l) => s + (l.base ?? 0n), 0n)),
  };
}
export const lineOut = (l: any) => ({
  ...l, qty: dec8Text(fromNumeric(l.qty)), base_metres: l.base_metres == null ? null : dec8Text(fromNumeric(l.base_metres)),
  price: moneyText(BigInt(l.price)), discount: moneyText(BigInt(l.discount)), header_share: moneyText(BigInt(l.header_share)),
  discount_value: l.discount_type === 'percent' ? bpText(Number(l.discount_value)) : moneyText(BigInt(l.discount_value)),
  net: moneyText(BigInt(l.net)), vat: moneyText(BigInt(l.vat)), total: moneyText(BigInt(l.net) + BigInt(l.vat)),
  cancelled_qty: l.cancelled_qty == null ? undefined : dec8Text(fromNumeric(l.cancelled_qty)),
  item_code: l.item_snapshot?.sku ?? l.item_code, item_name: l.item_snapshot?.name_ar ?? l.item_name,
  unit_name: l.unit_snapshot?.name_ar ?? l.item_snapshot?.service_unit ?? null,
});
const shapedRow = (l: Shaped) => ({
  kind: l.kind, item_id: l.item_id, unit_id: l.unit_id, unit_snapshot: l.unit, item_snapshot: l.snapshot, qty: dec8Text(l.qty), base_metres: dec8Text(l.base),
  price: l.price.toString(), price_source: JSON.stringify(l.price_source), discount_type: l.discount_type, discount_value: l.discount_value.toString(),
  discount: l.discount.toString(), header_share: l.header_share.toString(), tax_definition_id: l.tax_definition_id, tax_snapshot: l.tax, tax_inclusive: l.inclusive,
  net: l.net.toString(), vat: l.vat.toString(), note: l.note, need_date: l.need_date,
});
export const shapedOut = (l: Shaped) => ({
  kind: l.kind, item_id: l.item_id, unit_id: l.unit_id, item_code: l.snapshot?.sku, item_name: l.snapshot?.name_ar, unit_name: l.unit?.name_ar ?? l.snapshot?.service_unit ?? null,
  qty: dec8Text(l.qty), base_metres: dec8Text(l.base), price: moneyText(l.price), discount_type: l.discount_type,
  discount_value: l.discount_type === 'percent' ? bpText(Number(l.discount_value)) : moneyText(l.discount_value), gross: moneyText(l.gross), discount: moneyText(l.discount),
  header_share: moneyText(l.header_share), net: moneyText(l.net), vat: moneyText(l.vat), total: moneyText(l.net + l.vat), tax_code: l.tax.code, tax_rate: l.tax.rate,
  inclusive: l.inclusive, alternative_of: l.alternative_of, price_source: l.price_source,
});

// ================================================================ UI drafts (COM-02)

const DRAFT_KINDS = ['customer', 'price_list', 'quote', 'order', 'reservation', 'dispatch', 'delivery', 'invoice', 'return', 'note', 'receipt', 'advance', 'sample', 'rep', 'plan'];
export async function saveDraft(tx: Tx, c: Ctx, input: { id?: number; kind?: string; title?: string; payload?: unknown }) {
  requireRead(c);
  if (!DRAFT_KINDS.includes(String(input.kind))) bad('kind', 'نوع المسودة غير معروف');
  const payload = JSON.stringify(input.payload ?? {});
  if (payload.length > 1_000_000) bad('payload', 'المسودة أكبر من الحد المسموح');
  if (input.id) {
    const { rows: [d] } = await tx.query('select * from sales_drafts where id = $1 and company_id = $2 and created_by = $3 for update', [input.id, c.companyId, c.userId]);
    if (!d) fail('المسودة غير موجودة', 404);
    if (d.result_id) fail(`اكتملت العملية سابقًا؛ افتح المستند الناتج ${d.result_kind} ${d.result_id}`, 409, { code: 'duplicate', result: { kind: d.result_kind, id: d.result_id } });
    const { rows: [u] } = await tx.query('update sales_drafts set payload = $2, title = $3, updated_at = now() where id = $1 returning id, kind, title, updated_at', [d.id, payload, input.title ?? d.title]);
    return u;
  }
  const { rows: [d] } = await tx.query(
    `insert into sales_drafts(company_id, kind, title, payload, created_by) values ($1,$2,$3,$4,$5) returning id, kind, title, updated_at`,
    [c.companyId, input.kind, input.title ?? null, payload, c.userId]);
  return d;
}
export async function listDrafts(tx: Tx, c: Ctx, kind?: string) {
  requireRead(c);
  const { rows } = await tx.query(
    `select id, kind, title, result_kind, result_id, updated_at from sales_drafts where company_id = $1 and created_by = $2 and ($3::text is null or kind = $3)
     order by updated_at desc limit ${cap(50)}`, [c.companyId, c.userId, kind ?? null]);
  return rows;
}
export async function readDraft(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query('select * from sales_drafts where id = $1 and company_id = $2 and created_by = $3', [id, c.companyId, c.userId]);
  if (!d) fail('المسودة غير موجودة', 404);
  return d;
}
export async function deleteDraft(tx: Tx, c: Ctx, id: number) {
  const { rowCount } = await tx.query('delete from sales_drafts where id = $1 and company_id = $2 and created_by = $3 and result_id is null', [id, c.companyId, c.userId]);
  if (!rowCount) fail('المسودة غير موجودة أو اكتملت عمليتها', 404);
  return { deleted: id };
}
export async function closeDraft(tx: Tx, c: Ctx, draftId: unknown, kind: string, id: number) {
  if (blank(draftId)) return;
  await tx.query('update sales_drafts set result_kind = $3, result_id = $4, updated_at = now() where id = $1 and company_id = $2 and result_id is null', [Number(draftId), c.companyId, kind, id]);
}

// ================================================================ customers (COM-03, COM-13.1, COM-14.1)

const ENTITY = ['individual', 'establishment', 'company', 'government'];
async function suggestCustomerRef(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(`select reference from parties where company_id = $1 and kind = 'customer' and reference ~ '^C-\\d+$'`, [c.companyId]);
  const used = new Set(rows.map((r) => Number(String(r.reference).slice(2))));
  let n = 1;
  while (used.has(n)) n += 1;
  return `C-${String(n).padStart(4, '0')}`;
}

export async function customerOptions(tx: Tx, c: Ctx) {
  requireRead(c);
  const { rows: branches } = await tx.query('select id, name from branches where company_id = $1 and active order by id', [c.companyId]);
  const { rows: currencies } = await tx.query(`select code, name_ar from currencies where company_id = $1 and status = 'active' order by code`, [c.companyId]).catch(() => ({ rows: [] as any[] }));
  const { rows: reps } = await tx.query(`select id, code, name, status from sales_reps where company_id = $1 order by name`, [c.companyId]);
  const { rows: lists } = await tx.query(
    `select distinct on (coalesce(root_id, id)) coalesce(root_id, id) as id, code, name, currency from price_lists where company_id = $1 and status = 'approved'
     order by coalesce(root_id, id), version desc`, [c.companyId]);
  const settings = await salesSettings(tx, c);
  return {
    reference: await suggestCustomerRef(tx, c), branches, currencies: [{ code: 'SAR', name_ar: 'ريال سعودي' }, ...currencies.filter((x) => x.code !== 'SAR')],
    reps, price_lists: lists, settings, can: { credit: isManager(c) || hasGrant(c, 'approve'), edit: hasGrant(c, 'invoice') || hasGrant(c, 'fabric') },
  };
}

// The customer's billing profile as the card stores it. These names are what the AI accountant sees (shapes.generated.ts),
// so it fills the real fields instead of guessing (2026-12-10: it wrote cr_number / vat_number, which were dropped).
export type CustomerBilling = {
  legalName?: string; entityType?: 'individual' | 'establishment' | 'company' | 'government'; dealing?: 'consumer' | 'business';
  country?: string; vatStatus?: 'registered' | 'unregistered'; taxNumber?: string;
  identifierType?: 'NAT' | 'IQA' | 'PAS' | 'GCC' | 'CRN' | 'MOM' | 'MLS' | '700' | 'SAG' | 'OTH'; identifierNumber?: string;
  city?: string; district?: string; street?: string; buildingNumber?: string; postalCode?: string; additional?: string;
  evidence?: string; evidenceDate?: string;
};
export type CustomerAddress = {
  id?: number; label: string; country?: string; city: string; district?: string; street: string; building?: string; postal_code?: string;
  extra?: string; recipient?: string; phone?: string; is_default?: boolean;
};
const BILLING_KEYS = ['legalName', 'entityType', 'dealing', 'country', 'vatStatus', 'taxNumber', 'identifierType', 'identifierNumber', 'city', 'district',
  'street', 'buildingNumber', 'postalCode', 'additional', 'evidence', 'evidenceDate'];
// common names for the same fields (from people, files and the AI accountant), read as the card's own
const BILLING_ALIAS: Record<string, string> = {
  legal_name: 'legalName', legalname: 'legalName', entity_type: 'entityType', legal_form: 'entityType', vat_status: 'vatStatus',
  vat_number: 'taxNumber', vatNumber: 'taxNumber', tax_number: 'taxNumber', vat: 'taxNumber', trn: 'taxNumber',
  identifier_type: 'identifierType', identifier_number: 'identifierNumber', building_number: 'buildingNumber', building: 'buildingNumber',
  postal_code: 'postalCode', zip: 'postalCode', additional_number: 'additional',
};
const ID_ALIAS: Record<string, string> = {
  cr_number: 'CRN', crNumber: 'CRN', cr: 'CRN', commercial_register: 'CRN', commercialRegister: 'CRN', national_id: 'NAT', nationalId: 'NAT',
  iqama: 'IQA', iqama_number: 'IQA', passport: 'PAS', unified_number: '700',
};
const ENTITY_WORDS: Record<string, string> = { 'فرد': 'individual', 'مؤسسة': 'establishment', 'مؤسسة فردية': 'establishment', 'شركة': 'company',
  'جهة حكومية': 'government', 'حكومي': 'government', 'حكومية': 'government', 'establishment': 'establishment', 'company': 'company',
  'individual': 'individual', 'government': 'government', 'llc': 'company' };

function billingIn(b: any, stored: Record<string, unknown> | null = null) {
  const t = (v: unknown) => (blank(v) ? '' : String(v).trim());
  // read the common names into the card's fields; a field the card does not have is refused, not dropped in silence
  if (b && typeof b === 'object' && !Array.isArray(b)) {
    const read: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(b)) {
      if (BILLING_KEYS.includes(k) || k === 'profileVersion') { if (read[k] === undefined || !blank(v)) read[k] = v; }
      else if (BILLING_ALIAS[k]) { if (blank(read[BILLING_ALIAS[k]])) read[BILLING_ALIAS[k]] = v; }
      else if (ID_ALIAS[k]) { if (!blank(v) && blank(read.identifierNumber)) { read.identifierType = ID_ALIAS[k]; read.identifierNumber = v; } }
      else if (stored && k in stored) read[k] = v; // kept from an older card as it was
      else bad(`billing.${k}`, `الحقل «${k}» ليس من حقول فوترة العميل. الحقول: ${BILLING_KEYS.join('، ')} — السجل التجاري: identifierType = CRN مع identifierNumber`);
    }
    b = read;
  }
  const entityWord = t(b?.entityType);
  const entity = ENTITY_WORDS[entityWord] ?? ENTITY_WORDS[entityWord.toLowerCase()] ?? entityWord;
  const idType = t(b?.identifierType);
  const out: Record<string, unknown> = {
    legalName: t(b?.legalName), entityType: entity, dealing: t(b?.dealing), country: t(b?.country).toUpperCase(), vatStatus: t(b?.vatStatus),
    taxNumber: t(b?.taxNumber).replace(/\s/g, ''), identifierType: idType ? (buyerScheme(idType) ?? idType) : '', identifierNumber: t(b?.identifierNumber),
    city: t(b?.city), district: t(b?.district),
    street: t(b?.street), buildingNumber: t(b?.buildingNumber), postalCode: t(b?.postalCode), additional: t(b?.additional),
    evidence: t(b?.evidence), evidenceDate: t(b?.evidenceDate),
  };
  // what a filled card implies, when the field was left empty
  if (!out.vatStatus && out.taxNumber) out.vatStatus = 'registered';
  if (!out.dealing && out.entityType) out.dealing = out.entityType === 'individual' ? 'consumer' : 'business';
  if (!out.country && (out.city || out.taxNumber || out.postalCode)) out.country = 'SA';
  if (out.entityType && !ENTITY.includes(String(out.entityType))) bad('billing.entityType', 'نوع الكيان غير معروف');
  if (out.taxNumber && !/^3\d{13}3$/.test(String(out.taxNumber))) bad('billing.taxNumber', 'الرقم الضريبي 15 رقمًا يبدأ وينتهي بـ 3');
  if (out.postalCode && String(out.country) === 'SA' && !/^\d{5}$/.test(String(out.postalCode))) bad('billing.postalCode', 'الرمز البريدي خمسة أرقام');
  return out;
}

export type CustomerInput = {
  reference?: string; name?: string; trade_name?: string; scope?: string; phone?: string; email?: string; contact_name?: string; rep_id?: unknown; category?: string;
  currency?: string; allowed_currencies?: string[]; terms_days?: unknown; price_list_id?: unknown; contract_discount?: unknown; credit_limit?: unknown;
  credit_unlimited?: boolean; credit_policy?: string; guarantee?: any; branch_access?: string; branch_ids?: number[]; billing?: CustomerBilling; notes?: string;
  addresses?: CustomerAddress[]; version?: number; duplicate_reason?: string; request_id?: string; draft_id?: unknown;
};

async function normaliseCustomer(tx: Tx, c: Ctx, input: CustomerInput, before: any | null) {
  const reference = textOrNull(input.reference, 30, 'reference', 'رمز العميل') ?? (before ? before.reference : await suggestCustomerRef(tx, c));
  const name = textOrNull(input.name, 200, 'name', 'اسم التعامل');
  if (!name) bad('name', 'أدخل اسم التعامل');
  const currency = String(input.currency ?? before?.currency ?? 'SAR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) bad('currency', 'أدخل العملة الافتراضية');
  const allowed = [...new Set([currency, ...(input.allowed_currencies ?? before?.allowed_currencies ?? []).map((x: unknown) => String(x).toUpperCase())])];
  for (const cur of allowed) {
    if (cur === 'SAR') continue;
    const { rows: [k] } = await tx.query('select status from currencies where company_id = $1 and code = $2', [c.companyId, cur]);
    if (!k || k.status !== 'active') bad('allowed_currencies', `العملة ${cur} غير فعالة في الإعدادات`);
  }
  const access = input.branch_access === 'selected' ? 'selected' : input.branch_access === 'all' ? 'all' : (before?.branch_access ?? (c.role === 'employee' && c.branchId ? 'selected' : 'all'));
  let branchIds = (input.branch_ids ?? []).map(Number).filter((x) => Number.isInteger(x) && x > 0);
  if (access === 'selected') {
    if (!branchIds.length && c.branchId) branchIds = [c.branchId];
    if (!branchIds.length) bad('branch_ids', 'اختر فرعًا واحدًا على الأقل');
    if (c.role === 'employee' && c.branchId && branchIds.some((b) => b !== c.branchId)) fail('لا تضيف فرعًا خارج تفويضك', 403, { code: 'not_permitted', field: 'branch_ids' });
    const { rows } = await tx.query('select id from branches where company_id = $1 and id = any($2::int[])', [c.companyId, branchIds]);
    if (rows.length !== new Set(branchIds).size) bad('branch_ids', 'فرع غير موجود');
  } else if (c.role === 'employee' && c.branchId) fail('إتاحة العميل لكل الفروع للمدير', 403, { code: 'not_permitted', field: 'branch_access' });
  const terms = blank(input.terms_days) ? (before?.terms_days ?? (await salesSettings(tx, c)).payment_days ?? 0) : Number(input.terms_days);
  if (!Number.isInteger(terms) || terms < 0 || terms > 3650) bad('terms_days', 'أيام السداد عدد صحيح من 0 إلى 3650');
  // zero means no uncovered credit; unlimited is a separate authorised choice, never inferred from a blank (COM-08)
  const limit = blank(input.credit_limit) ? (before ? (before.credit_limit == null ? 0n : BigInt(before.credit_limit)) : 0n) : money(input.credit_limit, 'credit_limit', 'حد الائتمان');
  const unlimited = input.credit_unlimited === undefined ? !!before?.credit_unlimited : !!input.credit_unlimited;
  const creditChanged = !before || limit !== BigInt(before.credit_limit ?? 0) || unlimited !== !!before.credit_unlimited
    || (input.credit_policy !== undefined && (input.credit_policy || null) !== (before.credit_policy ?? null));
  if (creditChanged && (unlimited || limit > 0n || input.credit_policy) && !isManager(c) && !hasGrant(c, 'approve')) fail('تعديل حد الائتمان وسياسته لمن يملك الاعتماد', 403, { code: 'not_permitted', field: 'credit_limit' });
  const policy = blank(input.credit_policy) ? (input.credit_policy === undefined ? before?.credit_policy ?? null : null) : String(input.credit_policy);
  if (policy && !['block', 'warn'].includes(policy)) bad('credit_policy', 'سياسة الائتمان: منع أو تنبيه');
  const repId = blank(input.rep_id) ? null : Number(input.rep_id);
  if (repId) {
    const { rows: [r] } = await tx.query(`select status from sales_reps where id = $1 and company_id = $2`, [repId, c.companyId]);
    if (!r) bad('rep_id', 'المندوب غير موجود');
    if (r.status !== 'active' && repId !== before?.rep_id) bad('rep_id', 'المندوب موقوف لإسناد جديد');
  }
  const listId = blank(input.price_list_id) ? null : Number(input.price_list_id);
  if (listId) {
    const { rows: [pl] } = await tx.query(`select currency from price_lists where id = $1 and company_id = $2 and root_id is null`, [listId, c.companyId]);
    if (!pl) bad('price_list_id', 'قائمة السعر غير موجودة');
    if (!allowed.includes(pl.currency)) bad('price_list_id', `قائمة السعر بعملة ${pl.currency} خارج عملات العميل`);
  }
  const discountBp = blank(input.contract_discount) ? null : percentBp(input.contract_discount, 'contract_discount', 'الحسم التعاقدي');
  const scope = input.scope === 'foreign' ? 'foreign' : input.scope === 'local' ? 'local' : (before?.scope ?? 'local');
  const billing = input.billing ? billingIn(input.billing, before?.billing ?? null) : billingIn(before?.billing ?? {}, before?.billing ?? null);
  const addresses = (input.addresses ?? []).map((a: any, i: number) => {
    const label = textOrNull(a.label, 100, `addresses.${i}.label`, 'اسم العنوان');
    if (!label) bad(`addresses.${i}.label`, 'أكمل اسم العنوان وحقوله المطلوبة قبل حفظ البطاقة');
    if (!a.city || !a.street) bad(`addresses.${i}.city`, `العنوان «${label}»: المدينة والشارع مطلوبان`);
    return { id: blank(a.id) ? null : Number(a.id), label, country: String(a.country ?? 'SA').toUpperCase(), city: String(a.city).trim(), district: a.district ?? null,
      street: String(a.street).trim(), building: a.building ?? null, postal_code: a.postal_code ?? null, extra: a.extra ?? null, recipient: a.recipient ?? null, phone: a.phone ?? null,
      is_default: !!a.is_default };
  });
  if (addresses.filter((a) => a.is_default).length > 1) bad('addresses', 'عنوان افتراضي واحد فقط');
  return { reference, name, trade_name: textOrNull(input.trade_name, 200, 'trade_name', 'الاسم التجاري'), scope, phone: textOrNull(input.phone, 40, 'phone', 'الجوال'),
    email: textOrNull(input.email, 200, 'email', 'البريد'), contact_name: textOrNull(input.contact_name, 200, 'contact_name', 'جهة الاتصال'), rep_id: repId,
    category: textOrNull(input.category, 100, 'category', 'التصنيف'), currency, allowed, access, branchIds, terms, limit, unlimited, policy, repIdChanged: repId !== (before?.rep_id ?? null),
    listId, discountBp, billing, addresses, guarantee: input.guarantee ?? before?.guarantee ?? {}, notes: textOrNull(input.notes, 4000, 'notes', 'الملاحظات') };
}

async function customerDuplicates(tx: Tx, c: Ctx, n: { reference: string; name: string | null; billing: any }, exceptId: number | null) {
  const { rows: [ref] } = await tx.query(`select id from parties where company_id = $1 and kind = 'customer' and upper(btrim(reference)) = upper(btrim($2)) and id is distinct from $3`,
    [c.companyId, n.reference, exceptId]);
  if (ref) bad('reference', `رمز العميل ${n.reference} مستخدم`, 'duplicate');
  const tax = String(n.billing.taxNumber ?? ''), alt = String(n.billing.identifierNumber ?? '');
  const { rows: same } = await tx.query(
    `select id, name from parties where company_id = $1 and kind = 'customer' and id is distinct from $2 and (
       ($3 <> '' and billing->>'taxNumber' = $3) or ($4 <> '' and billing->>'identifierNumber' = $4))`, [c.companyId, exceptId, tax, alt]);
  const { rows: similar } = await tx.query(
    `select id, name from parties where company_id = $1 and kind = 'customer' and id is distinct from $2 and lower(btrim(name)) = lower(btrim($3))`, [c.companyId, exceptId, n.name]);
  return { identity: same, similar };
}

async function saveCustomerParts(tx: Tx, c: Ctx, id: number, n: Awaited<ReturnType<typeof normaliseCustomer>>) {
  await tx.query('delete from party_branches where party_id = $1', [id]);
  if (n.access === 'selected') for (const b of new Set(n.branchIds)) await tx.query('insert into party_branches(company_id, party_id, branch_id) values ($1,$2,$3)', [c.companyId, id, b]);
  const keep = n.addresses.filter((a) => a.id).map((a) => a.id);
  // a removed address leaves the card; the documents that used it keep their own copy
  await tx.query('update customer_addresses set active = false where party_id = $1 and not (id = any($2::int[]))', [id, keep]);
  for (const a of n.addresses) {
    if (a.id) {
      await tx.query(`update customer_addresses set label=$3, country=$4, city=$5, district=$6, street=$7, building=$8, postal_code=$9, extra=$10, recipient=$11, phone=$12, is_default=$13, active=true
        where id = $1 and party_id = $2`, [a.id, id, a.label, a.country, a.city, a.district, a.street, a.building, a.postal_code, a.extra, a.recipient, a.phone, a.is_default]);
    } else {
      await tx.query(`insert into customer_addresses(company_id, party_id, label, country, city, district, street, building, postal_code, extra, recipient, phone, is_default)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [c.companyId, id, a.label, a.country, a.city, a.district, a.street, a.building, a.postal_code, a.extra, a.recipient, a.phone, a.is_default]);
    }
  }
}

export async function previewCustomer(tx: Tx, c: Ctx, input: CustomerInput, id?: number) {
  requireRead(c);
  const before = id ? (await tx.query(`select * from parties where id = $1 and company_id = $2 and kind = 'customer'`, [id, c.companyId])).rows[0] : null;
  const n = await normaliseCustomer(tx, c, input, before);
  const dup = await customerDuplicates(tx, c, n, id ?? null).catch((e) => { throw e; });
  return { card: { reference: n.reference, name: n.name, currency: n.currency }, duplicates: dup,
    readiness: { standard: readiness({ billing: n.billing }, 'standard'), simplified: readiness({ billing: n.billing }, 'simplified') } };
}

export async function saveCustomer(tx: Tx, c: Ctx, input: CustomerInput, id?: number) {
  requireWrite(c);
  const requestId = requestOf(input);
  if (!id && requestId) {
    const { rows: [again] } = await tx.query(`select id from parties where company_id = $1 and request_id = $2`, [c.companyId, requestId]);
    if (again) return readCustomer(tx, c, again.id);
  }
  const before = id ? (await tx.query(`select * from parties where id = $1 and company_id = $2 and kind = 'customer' for update`, [id, c.companyId])).rows[0] : null;
  if (id && !before) fail('العميل غير موجود', 404);
  if (before && input.version != null && Number(input.version) !== before.version) fail('تغيرت البطاقة، أعد تحميل أحدث إصدار', 409, { code: 'stale_version' });
  const n = await normaliseCustomer(tx, c, input, before);
  const dup = await customerDuplicates(tx, c, n, id ?? null);
  if (dup.identity.length && !textOrNull(input.duplicate_reason, 500, 'duplicate_reason', 'سبب التكرار'))
    fail(`الهوية مستخدمة لعميل آخر (${dup.identity.map((d) => d.name).join('، ')}); استثناء التكرار يحتاج سببًا`, 409, { code: 'duplicate', field: 'billing.taxNumber' });
  if (dup.identity.length && !isManager(c) && !hasGrant(c, 'approve')) fail('استثناء تكرار الهوية لمن يملك الاعتماد', 403, { code: 'not_permitted' });
  const billing = { ...n.billing, profileVersion: Number(before?.billing?.profileVersion ?? 0) + 1 };
  const args = [n.reference, n.name, n.trade_name, n.scope, n.phone, n.email, n.contact_name, n.rep_id, n.category, n.currency, n.allowed, n.terms,
    n.listId, n.discountBp, n.limit.toString(), n.unlimited, n.policy, JSON.stringify(n.guarantee), n.access, JSON.stringify(billing),
    n.billing.taxNumber || null, n.notes, c.userId];
  let saved: any;
  if (!before) {
    ({ rows: [saved] } = await tx.query(
      `insert into parties(company_id, kind, reference, name, trade_name, scope, phone, email, contact_name, rep_id, category, currency, allowed_currencies, terms_mode, terms_days,
         price_list_id, contract_discount_bp, credit_limit, credit_unlimited, credit_policy, guarantee, branch_access, billing, vat_number, notes, created_by, request_id, branch_id)
       values ($1,'customer',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'custom',$13,$14,$15,$16::bigint,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) returning *`,
      [c.companyId, ...args, requestId, c.role === 'employee' ? c.branchId : null]));
    await audit(tx, c, 'customer.create', 'party', saved.id, { after: { reference: n.reference, name: n.name } });
  } else {
    // a changed scope applies to new documents; balances stay on the account their documents used
    ({ rows: [saved] } = await tx.query(
      `update parties set reference=$2, name=$3, trade_name=$4, scope=$5, phone=$6, email=$7, contact_name=$8, rep_id=$9, category=$10, currency=$11, allowed_currencies=$12,
         terms_mode='custom', terms_days=$13, price_list_id=$14, contract_discount_bp=$15, credit_limit=$16::bigint, credit_unlimited=$17, credit_policy=$18, guarantee=$19,
         branch_access=$20, billing=$21, vat_number=$22, notes=$23, updated_by=$24, updated_at=now(), version = version + 1
       where id = $1 returning *`, [before.id, ...args]));
    await audit(tx, c, 'customer.update', 'party', before.id, { before: { name: before.name, credit_limit: before.credit_limit, credit_unlimited: before.credit_unlimited, billing: before.billing },
      after: { name: n.name, credit_limit: n.limit.toString(), credit_unlimited: n.unlimited }, reason: input.duplicate_reason });
  }
  await saveCustomerParts(tx, c, saved.id, n);
  await closeDraft(tx, c, input.draft_id, 'customer', saved.id);
  return readCustomer(tx, c, saved.id);
}

export async function setCustomerStatus(tx: Tx, c: Ctx, id: number, input: { action?: string; reason?: string; version?: number }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  const { rows: [p] } = await tx.query(`select * from parties where id = $1 and company_id = $2 and kind = 'customer' for update`, [id, c.companyId]);
  if (!p) fail('العميل غير موجود', 404);
  if (input.action === 'stop') {
    if (!reason) bad('reason', 'أدخل سبب إيقاف العميل');
    if (p.stopped) fail('العميل موقوف أصلًا', 409);
    await tx.query('update parties set stopped = true, stop_reason = $2, version = version + 1, updated_at = now(), updated_by = $3 where id = $1', [id, reason, c.userId]);
  } else if (input.action === 'activate') {
    if (!reason) bad('reason', 'أدخل سبب إعادة التفعيل');
    if (!p.stopped) fail('العميل نشط', 409);
    await tx.query('update parties set stopped = false, stop_reason = null, version = version + 1, updated_at = now(), updated_by = $3 where id = $1', [id, reason, c.userId]);
  } else bad('action', 'الإجراء: إيقاف أو إعادة تفعيل');
  await audit(tx, c, `customer.${input.action}`, 'party', id, { reason });
  return readCustomer(tx, c, id);
}

// Deleting a customer card is for a card entered by mistake that nothing ever used. Every table that refers to a party
// (found in the catalogue, so a table added later is covered too) is checked, plus the drafts that keep the customer
// in their JSON. A card with any trace is refused with what uses it; stopping it (إيقاف العميل) is then the way.
const PARTY_OWNED = new Set(['party_branches', 'customer_addresses']);
const USE_LABEL: Record<string, string> = {
  journal_lines: 'قيود يومية', invoices: 'فواتير', voucher_lines: 'سندات', sal_documents: 'فواتير ومستندات مبيعات', sal_open: 'أرصدة مفتوحة',
  sales_quotes: 'عروض أسعار', sales_orders: 'أوامر بيع', sales_reservations: 'حجوزات', sal_reservations: 'حجوزات', sales_dispatches: 'أذونات صرف',
  sales_delivery_parts: 'تسليمات', sales_issue_lines: 'صرف بضاعة', sales_returns: 'مرتجعات', sales_advance_requests: 'طلبات دفعات مقدمة',
  sales_writeoffs: 'شطب ديون', sales_ecl: 'مخصص خسائر ائتمانية', sales_exceptions: 'استثناءات مبيعات', attachments: 'مرفقات', price_lists: 'قوائم أسعار',
  fabric_documents: 'مستندات أقمشة', pur_documents: 'مستندات مشتريات', pur_drafts: 'مسودات مشتريات', purchase_orders: 'أوامر شراء', supplier_open: 'أرصدة موردين',
  settlement_documents: 'تسويات', cargo_shipments: 'شحنات', trade_plans: 'خطط تجارية', unallocated_cost: 'تكاليف غير موزعة', supplier_claims: 'مطالبات',
  party_account_log: 'سجل حسابات الطرف', shipments: 'شحنات', parties: 'بطاقة مورد مرتبطة به', drafts: 'مسودات قيود', sales_drafts: 'مسودات مبيعات',
};
export async function customerUsage(tx: Tx, c: Ctx, id: number) {
  const { rows: refs } = await tx.query(
    `select k.conrelid::regclass::text as tbl, a.attname as col from pg_constraint k
       join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey)
      where k.contype = 'f' and k.confrelid = 'parties'::regclass and a.attname <> 'company_id'`);
  const used = new Set<string>();
  for (const r of refs) {
    if (PARTY_OWNED.has(r.tbl) || !/^[a-z_][a-z0-9_]*$/.test(r.tbl) || !/^[a-z_][a-z0-9_]*$/.test(r.col)) continue;
    const { rows } = await tx.query(`select 1 from ${r.tbl} where ${r.col} = $1 limit 1`, [id]);
    if (rows.length) used.add(USE_LABEL[r.tbl] ?? r.tbl);
  }
  const { rows: [d] } = await tx.query(
    `select exists (select 1 from sales_drafts where company_id = $1 and payload->>'party_id' = $2::text) as sales,
            exists (select 1 from drafts where company_id = $1 and status in ('draft','deferred') and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(lines) = 'array' then lines else '[]'::jsonb end) e where e->>'party_id' = $2::text)) as journal`,
    [c.companyId, id]);
  if (d.sales) used.add(USE_LABEL.sales_drafts);
  if (d.journal) used.add(USE_LABEL.drafts);
  return [...used];
}
export async function deleteCustomer(tx: Tx, c: Ctx, id: number) {
  requireWrite(c);
  const { rows: [p] } = await tx.query(`select * from parties where id = $1 and company_id = $2 and kind = 'customer' for update`, [id, c.companyId]);
  if (!p) fail('العميل غير موجود', 404);
  if (c.role === 'employee' && c.branchId) {
    // a branch accountant removes only a card of his own branch, as he may only create those
    const { rows: br } = await tx.query('select branch_id from party_branches where party_id = $1', [id]);
    if (p.branch_access !== 'selected' || br.some((b) => b.branch_id !== c.branchId)) fail('حذف بطاقة عميل متاحة لفروع أخرى للمدير', 403, { code: 'not_permitted' });
  }
  const used = await customerUsage(tx, c, id);
  if (used.length) fail(`لا يمكن حذف بطاقة العميل «${p.name}» لأنها مستخدمة في: ${used.join('، ')}. الحذف للبطاقة التي لم تُستخدم في أي عملية؛ استخدم «إيقاف العميل» بدلاً منه.`, 409, { code: 'in_use', uses: used });
  await tx.query('delete from party_branches where party_id = $1', [id]);
  await tx.query('delete from customer_addresses where party_id = $1', [id]);
  await tx.query('delete from parties where id = $1 and company_id = $2', [id, c.companyId]);
  await audit(tx, c, 'customer.delete', 'party', id, { before: { reference: p.reference, name: p.name, billing: p.billing, vat_number: p.vat_number } });
  return { ok: true, id, name: p.name, reference: p.reference };
}

// What a customer owes and is owed, read from the sales engine and the older invoices; never a field on the card.
export async function customerBalances(tx: Tx, c: Ctx, partyId: number, asOf = today()) {
  const { rows } = await tx.query(
    `select o.kind, coalesce(sum(o.remaining_base), 0)::text as v, coalesce(sum(case when o.due_date < $3 then o.remaining_base else 0 end), 0)::text as overdue
     from sal_open o where o.company_id = $1 and o.party_id = $2 and o.remaining_base <> 0 group by o.kind`, [c.companyId, partyId, asOf]);
  const of = (k: string) => BigInt(rows.find((r) => r.kind === k)?.v ?? '0');
  const legacy = await openInvoiceReceivables(tx, c, partyId).catch(() => [] as any[]);
  const legacyOpen = legacy.reduce((s: bigint, r: any) => s + money(r.remaining ?? '0', 'r', 'r'), 0n);
  const { rows: [unb] } = await tx.query(
    `select coalesce(sum(l.unbilled_net + l.unbilled_vat), 0)::text as v from sales_delivery_lines l join sales_delivery_parts p on p.id = l.part_id
     where p.company_id = $1 and p.party_id = $2 and not l.billed`, [c.companyId, partyId]);
  const ar = of('ar') + legacyOpen;
  return { ar, overdue: BigInt(rows.find((r) => r.kind === 'ar')?.overdue ?? '0'), unbilled: of('unbilled') + BigInt(unb.v), advance: of('advance'), credit: of('credit'),
    deferred: of('deferred'), legacy: legacyOpen };
}

export async function readCustomer(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [p] } = await tx.query(
    `select p.*, r.name as rep_name, pl.code as price_list_code, pl.name as price_list_name from parties p left join sales_reps r on r.id = p.rep_id
     left join price_lists pl on pl.id = p.price_list_id where p.id = $1 and p.company_id = $2 and p.kind = 'customer'`, [id, c.companyId]);
  if (!p) fail('العميل غير موجود', 404);
  const { rows: branches } = await tx.query('select branch_id from party_branches where party_id = $1 order by branch_id', [id]);
  const { rows: addresses } = await tx.query('select * from customer_addresses where party_id = $1 and active order by is_default desc, id', [id]);
  const bal = await customerBalances(tx, c, id);
  const { rows: docs } = await tx.query(
    `select * from (
       select 'quote' as type, q.id, q.reference as number, q.date, q.status, null::bigint as amount from sales_quotes q where q.company_id = $1 and q.party_id = $2 and q.status <> 'superseded'
       union all select 'order', o.id, o.reference, o.date, o.status, null from sales_orders o where o.company_id = $1 and o.party_id = $2
       union all select 'reservation', r.id, r.reference, r.date, case when r.used + r.released >= r.metres then 'closed' else 'active' end, null from sales_reservations r where r.company_id = $1 and r.party_id = $2
       union all select 'dispatch', d.id, d.reference, d.date, null, null from sales_dispatches d where d.company_id = $1 and d.party_id = $2
       union all select 'delivery', d.id, d.reference, d.date, case when d.invoice_document_id is null then 'unbilled' else 'billed' end, null from sales_delivery_parts d where d.company_id = $1 and d.party_id = $2
       union all select 'return', r.id, r.reference, r.date, null, null from sales_returns r where r.company_id = $1 and r.party_id = $2
       union all select d.kind, d.id, d.number::text, d.date, null, (d.payload->>'gross_h')::bigint from sal_documents d where d.company_id = $1 and d.party_id = $2
     ) x order by date desc, id desc limit ${cap(300)}`, [c.companyId, id]);
  const r = readiness(p, 'standard'), s = readiness(p, 'simplified');
  return {
    card: { id: p.id, reference: p.reference, name: p.name, trade_name: p.trade_name, scope: p.scope, phone: p.phone, email: p.email, contact_name: p.contact_name,
      rep_id: p.rep_id, rep_name: p.rep_name, category: p.category, currency: p.currency ?? 'SAR', allowed_currencies: p.allowed_currencies?.length ? p.allowed_currencies : [p.currency ?? 'SAR'],
      terms_days: p.terms_days ?? p.credit_days ?? 0, price_list_id: p.price_list_id, price_list_code: p.price_list_code, price_list_name: p.price_list_name,
      contract_discount: p.contract_discount_bp == null ? null : bpText(p.contract_discount_bp),
      credit_limit: moneyText(BigInt(p.credit_limit ?? 0)), credit_unlimited: p.credit_unlimited, credit_policy: p.credit_policy, guarantee: p.guarantee,
      branch_access: p.branch_access, branch_ids: branches.map((b) => b.branch_id), billing: p.billing ?? {}, notes: p.notes,
      stopped: p.stopped, stop_reason: p.stop_reason, version: p.version, created_at: p.created_at, updated_at: p.updated_at },
    addresses,
    readiness: { standard: r, simplified: s },
    balances: { ar: moneyText(bal.ar), overdue: moneyText(bal.overdue), unbilled: moneyText(bal.unbilled), advance: moneyText(bal.advance), credit: moneyText(bal.credit), deferred: moneyText(bal.deferred) },
    documents: docs.map((d) => ({ ...d, date: day(d.date), amount: d.amount == null ? null : moneyText(BigInt(d.amount)) })),
  };
}

export async function listCustomers(tx: Tx, c: Ctx, q: { q?: string; status?: string; branch_id?: string; country?: string; currency?: string; category?: string; rep_id?: string; ready?: string; as_of?: string } = {}) {
  requireRead(c);
  const where = [`p.company_id = $1`, `p.kind = 'customer'`];
  const args: unknown[] = [c.companyId];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replaceAll('?', `$${args.length}`)); };
  if (q.q?.trim()) add(`(p.name ilike ? or p.reference ilike ? or p.phone ilike ? or p.billing->>'taxNumber' ilike ? or p.billing->>'identifierNumber' ilike ? or p.billing->>'legalName' ilike ?)`, `%${q.q.trim()}%`);
  if (q.status === 'active') where.push('not p.stopped');
  if (q.status === 'stopped') where.push('p.stopped');
  if (q.branch_id) add(`(p.branch_access = 'all' or exists (select 1 from party_branches x where x.party_id = p.id and x.branch_id = ?))`, Number(q.branch_id));
  if (q.country) add(`upper(p.billing->>'country') = upper(?)`, q.country);
  if (q.currency) add(`coalesce(p.currency, 'SAR') = upper(?)`, q.currency);
  if (q.category) add('p.category = ?', q.category);
  if (q.rep_id) add('p.rep_id = ?', Number(q.rep_id));
  if (c.role === 'employee' && c.branchId) add(`(p.branch_access = 'all' or exists (select 1 from party_branches x where x.party_id = p.id and x.branch_id = ?) or p.branch_id = ?)`, c.branchId);
  const { rows } = await tx.query(
    `select p.id, p.reference, p.name, p.phone, p.scope, p.currency, p.terms_days, p.credit_days, p.credit_limit::text, p.credit_unlimited, p.stopped, p.billing, p.category,
       p.branch_access, r.name as rep_name,
       (select coalesce(json_agg(b.name order by b.id), '[]') from party_branches x join branches b on b.id = x.branch_id where x.party_id = p.id) as branches,
       (select coalesce(sum(remaining_base), 0) from sal_open o where o.party_id = p.id and o.kind = 'ar')::text as ar
     from parties p left join sales_reps r on r.id = p.rep_id where ${where.join(' and ')} order by p.name limit ${cap(500)}`, args);
  // the balance the credit check reads (G01): the engine's open receivables and those of invoices from the older screen;
  // only customers with older invoices need the slower reading
  const { rows: older } = await tx.query(`select distinct party_id from invoices where company_id = $1 and kind = 'sale' and party_id is not null`, [c.companyId]);
  const withOlder = new Set(older.map((r) => r.party_id as number));
  for (const p of rows) if (withOlder.has(p.id)) p.ar = (await customerBalances(tx, c, p.id)).ar.toString();
  const out = rows.map((p) => {
    const gaps = readiness(p, 'standard');
    return { id: p.id, reference: p.reference, name: p.name, phone: p.phone, entity: p.billing?.entityType ?? null, scope: p.scope, currency: p.currency ?? 'SAR',
      terms_days: p.terms_days ?? p.credit_days ?? 0, credit_limit: moneyText(BigInt(p.credit_limit ?? 0)), credit_unlimited: p.credit_unlimited, category: p.category,
      branches: p.branch_access === 'all' ? 'كل الفروع' : (p.branches as string[]).join('، '), rep_name: p.rep_name, balance: moneyText(BigInt(p.ar)),
      ready: gaps.ready, readiness: gaps.ready ? 'ready' : 'gaps', gaps: gaps.gaps.map((g) => g.name), status: p.stopped ? 'stopped' : 'active' };
  });
  return q.ready === '1' ? out.filter((r) => r.ready) : q.ready === '0' ? out.filter((r) => !r.ready) : out;
}

// ================================================================ price lists (COM-04, COM-13.2, COM-14.2)

export type PriceListInput = {
  code?: string; name?: string; currency?: string; branch_id?: unknown; scope?: string; party_id?: unknown; customer_group?: string; valid_from?: string; valid_to?: string;
  tax_inclusive?: boolean; note?: string; reason?: string; lines?: { item_id?: unknown; unit_id?: unknown; price?: unknown; min_qty?: unknown; min_unit_id?: unknown; max_discount?: unknown; min_price?: unknown }[];
  draft_id?: unknown;
};

async function shapePriceList(tx: Tx, c: Ctx, input: PriceListInput, forApproval: boolean) {
  const code = textOrNull(input.code, 40, 'code', 'رمز القائمة');
  if (!code) bad('code', 'أدخل رمز القائمة');
  const name = textOrNull(input.name, 200, 'name', 'اسم القائمة');
  if (!name) bad('name', 'أدخل اسم القائمة');
  const currency = String(input.currency ?? 'SAR').trim().toUpperCase();
  if (currency !== 'SAR') {
    const { rows: [k] } = await tx.query('select status from currencies where company_id = $1 and code = $2', [c.companyId, currency]);
    if (!k || k.status !== 'active') bad('currency', `العملة ${currency} غير فعالة`);
  }
  const scope = ['general', 'group', 'customer'].includes(String(input.scope)) ? String(input.scope) : 'general';
  // switching the scope never keeps the identifiers of the other kind
  const partyId = scope === 'customer' ? Number(input.party_id) : null;
  if (scope === 'customer') await customerFor(tx, c, partyId, { fresh: false, field: 'party_id' });
  const group = scope === 'group' ? textOrNull(input.customer_group, 100, 'customer_group', 'مجموعة العملاء') : null;
  if (scope === 'group' && !group) bad('customer_group', 'حدد مجموعة العملاء');
  const branchId = blank(input.branch_id) ? null : await branchFor(tx, c, input.branch_id);
  const from = dateOf(input.valid_from ?? today(), 'valid_from', 'بداية السريان');
  const to = dateOrNull(input.valid_to, 'valid_to', 'نهاية السريان');
  if (to && to < from) bad('valid_to', 'النهاية لا تسبق البداية');
  const lines: any[] = [];
  for (const [i, l] of (input.lines ?? []).entries()) {
    const f = `lines.${i}`;
    const complete = !blank(l.item_id) && !blank(l.price);
    if (!complete && !forApproval) { lines.push({ item_id: blank(l.item_id) ? null : Number(l.item_id), unit_id: blank(l.unit_id) ? null : Number(l.unit_id), price: blank(l.price) ? null : money(l.price, `${f}.price`, 'السعر'), min_qty: 0n, min_unit_id: null, min_base: 0n, max_discount_bp: null, min_price: null }); continue; }
    if (blank(l.item_id) || blank(l.price)) bad(`${f}.price`, `أكمل سعر البند ${i + 1}`);
    const { item, kind, unit } = await lineItem(tx, c, l.item_id, l.unit_id, f, { forUse: forApproval });
    const price = money(l.price, `${f}.price`, `البند ${i + 1}: السعر`, { positive: true });
    const minQty = blank(l.min_qty) ? 0n : dec8(l.min_qty, `${f}.min_qty`, 'حد الشريحة', { positive: false });
    let minUnit = unit;
    if (!blank(l.min_unit_id) && kind === 'fabric') minUnit = (await lineItem(tx, c, item.id, l.min_unit_id, `${f}.min`, { forUse: false })).unit;
    // the tier is kept in its declared unit and, for fabric in a fixed unit, as exact metres (COM-04)
    const minBase = kind === 'fabric' ? (baseOf(minQty, minUnit) ?? (isRoll(minUnit) ? minQty : 0n)) : minQty;
    lines.push({ item_id: item.id, unit_id: unit?.id ?? null, price, min_qty: minQty, min_unit_id: minUnit?.id ?? null, min_base: minBase,
      max_discount_bp: blank(l.max_discount) ? null : percentBp(l.max_discount, `${f}.max_discount`, 'حد الخصم'), min_price: blank(l.min_price) ? null : money(l.min_price, `${f}.min_price`, 'الحد الأدنى للسعر') });
  }
  if (forApproval) {
    if (!lines.length) bad('lines', 'أضف بندًا للقائمة قبل الاعتماد');
    const seen = new Set<string>();
    for (const l of lines) {
      const k = `${l.item_id}:${l.unit_id}:${l.min_base}`;
      if (seen.has(k)) bad('lines', 'شريحتان متعارضتان بالشروط نفسها للبند ذاته');
      seen.add(k);
    }
  }
  return { code, name, currency, scope, partyId, group, branchId, from, to, inclusive: !!input.tax_inclusive, note: textOrNull(input.note, 2000, 'note', 'الملاحظة'), lines };
}

async function writePriceLines(tx: Tx, c: Ctx, listId: number, lines: any[]) {
  await tx.query('delete from price_list_lines where list_id = $1', [listId]);
  for (const [i, l] of lines.entries()) {
    await tx.query(
      `insert into price_list_lines(company_id, list_id, line_no, item_id, unit_id, price, min_qty, min_unit_id, min_base, max_discount_bp, min_price)
       values ($1,$2,$3,$4,$5,$6::bigint,$7,$8,$9,$10,$11::bigint)`,
      [c.companyId, listId, i + 1, l.item_id, l.unit_id, l.price?.toString() ?? null, dec8Text(l.min_qty), l.min_unit_id, dec8Text(l.min_base), l.max_discount_bp, l.min_price?.toString() ?? null]);
  }
}

export async function savePriceList(tx: Tx, c: Ctx, input: PriceListInput, id?: number) {
  requireWrite(c);
  const n = await shapePriceList(tx, c, input, false);
  let row: any;
  if (id) {
    const { rows: [pl] } = await tx.query('select * from price_lists where id = $1 and company_id = $2 for update', [id, c.companyId]);
    if (!pl) fail('قائمة السعر غير موجودة', 404);
    if (pl.status !== 'draft') fail('لا يمكن تعديل الإصدار المعتمد مباشرة؛ أنشئ إصدارًا جديدًا', 409, { code: 'business_rule' });
    ({ rows: [row] } = await tx.query(
      `update price_lists set code=$2, name=$3, currency=$4, branch_id=$5, scope=$6, party_id=$7, customer_group=$8, valid_from=$9, valid_to=$10, tax_inclusive=$11, note=$12, updated_at=now()
       where id = $1 returning *`, [id, n.code, n.name, n.currency, n.branchId, n.scope, n.partyId, n.group, n.from, n.to, n.inclusive, n.note]));
  } else {
    const { rows: [dup] } = await tx.query('select id from price_lists where company_id = $1 and upper(code) = upper($2) limit 1', [c.companyId, n.code]);
    if (dup) bad('code', `رمز القائمة ${n.code} مستخدم؛ لتغييرها أنشئ إصدارًا جديدًا منها`, 'duplicate');
    ({ rows: [row] } = await tx.query(
      `insert into price_lists(company_id, code, name, currency, branch_id, scope, party_id, customer_group, valid_from, valid_to, tax_inclusive, note, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
      [c.companyId, n.code, n.name, n.currency, n.branchId, n.scope, n.partyId, n.group, n.from, n.to, n.inclusive, n.note, c.userId]));
  }
  await writePriceLines(tx, c, row.id, n.lines);
  await closeDraft(tx, c, input.draft_id, 'price_list', row.id);
  return readPriceList(tx, c, row.id);
}

// Lists that could compete with this one: same scope target, currency, branch, overlapping dates, approved.
async function priceConflicts(tx: Tx, c: Ctx, pl: any) {
  const { rows } = await tx.query(
    `select o.id, o.code, o.version, l.item_id, l.unit_id, l.min_base::text from price_lists o join price_list_lines l on l.list_id = o.id
     where o.company_id = $1 and o.status = 'approved' and o.id <> $2 and coalesce(o.root_id, o.id) <> $3 and o.currency = $4 and o.scope = $5
       and o.party_id is not distinct from $6 and o.customer_group is not distinct from $7 and o.branch_id is not distinct from $8
       and o.valid_from = $9`,
    [c.companyId, pl.id, pl.root_id ?? pl.id, pl.currency, pl.scope, pl.party_id, pl.customer_group, pl.branch_id, pl.valid_from]);
  const { rows: mine } = await tx.query('select item_id, unit_id, min_base::text from price_list_lines where list_id = $1', [pl.id]);
  return rows.filter((r) => mine.some((m) => m.item_id === r.item_id && m.unit_id === r.unit_id && fromNumeric(m.min_base) === fromNumeric(r.min_base)));
}

export async function approvePriceList(tx: Tx, c: Ctx, id: number) {
  requireApprove(c, 'قائمة السعر');
  const { rows: [pl] } = await tx.query('select * from price_lists where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!pl) fail('قائمة السعر غير موجودة', 404);
  if (pl.status !== 'draft') fail('الإصدار معتمد أو موقوف', 409);
  const { rows: lines } = await tx.query('select * from price_list_lines where list_id = $1 order by line_no', [id]);
  await shapePriceList(tx, c, { ...pl, valid_from: day(pl.valid_from)!, valid_to: day(pl.valid_to) ?? undefined, tax_inclusive: pl.tax_inclusive,
    lines: lines.map((l) => ({ item_id: l.item_id, unit_id: l.unit_id, price: l.price == null ? '' : moneyText(BigInt(l.price)), min_qty: dec8Text(fromNumeric(l.min_qty)), min_unit_id: l.min_unit_id })) }, true);
  const conflicts = await priceConflicts(tx, c, pl);
  if (conflicts.length) fail(`يوجد تعارض غير محسوم مع القائمة ${conflicts[0].code} إصدار ${conflicts[0].version} بالشروط والشريحة نفسها؛ احسم التعارض قبل الاعتماد`, 409, { code: 'conflict', conflicts });
  // the earlier approved version of the same list stops suggesting from now; documents keep the version they used
  await tx.query(`update price_lists set status = 'superseded', updated_at = now() where company_id = $1 and coalesce(root_id, id) = $2 and status = 'approved' and id <> $3`,
    [c.companyId, pl.root_id ?? pl.id, id]);
  await tx.query(`update price_lists set status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() where id = $1`, [id, c.userId]);
  await audit(tx, c, 'price_list.approve', 'price_list', id, { after: { code: pl.code, version: pl.version } });
  return readPriceList(tx, c, id);
}

export async function newPriceVersion(tx: Tx, c: Ctx, id: number, input: { reason?: string }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب الإصدار الجديد');
  const { rows: [pl] } = await tx.query('select * from price_lists where id = $1 and company_id = $2', [id, c.companyId]);
  if (!pl) fail('قائمة السعر غير موجودة', 404);
  const root = pl.root_id ?? pl.id;
  const { rows: [open] } = await tx.query(`select id from price_lists where company_id = $1 and coalesce(root_id, id) = $2 and status = 'draft'`, [c.companyId, root]);
  if (open) fail('يوجد إصدار مسودة مفتوح لهذه القائمة', 409, { code: 'business_rule', draft_id: open.id });
  const { rows: [{ v }] } = await tx.query('select max(version) as v from price_lists where company_id = $1 and coalesce(root_id, id) = $2', [c.companyId, root]);
  const { rows: [made] } = await tx.query(
    `insert into price_lists(company_id, root_id, version, code, name, currency, branch_id, scope, party_id, customer_group, valid_from, valid_to, tax_inclusive, note, reason, created_by)
     select company_id, $2, $3, code, name, currency, branch_id, scope, party_id, customer_group, greatest(valid_from, $4::date), valid_to, tax_inclusive, note, $5, $6 from price_lists where id = $1 returning id`,
    [id, root, Number(v) + 1, today(), reason, c.userId]);
  await tx.query(
    `insert into price_list_lines(company_id, list_id, line_no, item_id, unit_id, price, min_qty, min_unit_id, min_base, max_discount_bp, min_price)
     select company_id, $2, line_no, item_id, unit_id, price, min_qty, min_unit_id, min_base, max_discount_bp, min_price from price_list_lines where list_id = $1`, [id, made.id]);
  return readPriceList(tx, c, made.id);
}

export async function stopPriceList(tx: Tx, c: Ctx, id: number, input: { from?: string; reason?: string }) {
  requireApprove(c, 'إيقاف قائمة السعر');
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب وتاريخ الإيقاف');
  const from = dateOf(input.from ?? today(), 'from', 'تاريخ الإيقاف');
  const { rows: [pl] } = await tx.query('select * from price_lists where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!pl || pl.status !== 'approved') fail('الإيقاف لإصدار معتمد', 409);
  await tx.query(`update price_lists set status = 'stopped', stopped_from = $2, stop_reason = $3, updated_at = now() where id = $1`, [id, from, reason]);
  await audit(tx, c, 'price_list.stop', 'price_list', id, { reason });
  return readPriceList(tx, c, id);
}

export async function readPriceList(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [pl] } = await tx.query(
    `select pl.*, p.name as party_name, b.name as branch_name from price_lists pl left join parties p on p.id = pl.party_id left join branches b on b.id = pl.branch_id
     where pl.id = $1 and pl.company_id = $2`, [id, c.companyId]);
  if (!pl) fail('قائمة السعر غير موجودة', 404);
  const { rows: lines } = await tx.query(
    `select l.*, i.code as item_code, i.name_ar as item_name, i.kind as item_kind, u.name_ar as unit_name, mu.name_ar as min_unit_name
     from price_list_lines l left join items i on i.id = l.item_id left join units u on u.id = l.unit_id left join units mu on mu.id = l.min_unit_id
     where l.list_id = $1 order by l.line_no`, [id]);
  const { rows: versions } = await tx.query(
    `select id, version, status, valid_from, valid_to, reason, approved_at from price_lists where company_id = $1 and coalesce(root_id, id) = $2 order by version`,
    [c.companyId, pl.root_id ?? pl.id]);
  const state = pl.status === 'approved' ? (day(pl.valid_from)! > today() ? 'not_started' : pl.valid_to && day(pl.valid_to)! < today() ? 'expired' : 'effective') : pl.status;
  return {
    list: { ...pl, valid_from: day(pl.valid_from), valid_to: day(pl.valid_to), stopped_from: day(pl.stopped_from), state },
    lines: lines.map((l) => ({ ...l, price: l.price == null ? null : moneyText(BigInt(l.price)), min_qty: dec8Text(fromNumeric(l.min_qty)), min_base: dec8Text(fromNumeric(l.min_base)),
      max_discount: l.max_discount_bp == null ? null : bpText(l.max_discount_bp), min_price: l.min_price == null ? null : moneyText(BigInt(l.min_price)) })),
    versions: versions.map((v) => ({ ...v, valid_from: day(v.valid_from), valid_to: day(v.valid_to) })),
    conflicts: pl.status === 'draft' ? await priceConflicts(tx, c, pl) : [],
    can: { edit: pl.status === 'draft', approve: pl.status === 'draft' && (isManager(c) || hasGrant(c, 'approve')), version: pl.status !== 'draft', stop: pl.status === 'approved' },
  };
}

export async function listPriceLists(tx: Tx, c: Ctx, q: { q?: string; status?: string; scope?: string; currency?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select pl.id, pl.code, pl.name, pl.version, pl.status, pl.currency, pl.scope, pl.valid_from, pl.valid_to, pl.tax_inclusive, p.name as party_name, pl.customer_group,
       b.name as branch_name, (select count(*) from price_list_lines l where l.list_id = pl.id)::int as lines
     from price_lists pl left join parties p on p.id = pl.party_id left join branches b on b.id = pl.branch_id
     where pl.company_id = $1 and ($2::text is null or pl.code ilike $2 or pl.name ilike $2) and ($3::text is null or pl.status = $3)
       and ($4::text is null or pl.scope = $4) and ($5::text is null or pl.currency = $5)
     order by pl.code, pl.version desc limit ${cap(500)}`,
    [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.status || null, q.scope || null, q.currency || null]);
  return rows.map((r) => ({ ...r, valid_from: day(r.valid_from), valid_to: day(r.valid_to) }));
}

// The suggested price (COM-04): the customer's assigned list, then customer lists, then the customer's group, then
// general; inside a level the branch, item, currency and contract unit must match and the date be in force; then the
// highest tier the quantity reaches; then the latest start and version. Two equal candidates with different prices
// are a conflict, never "the last row". No list → the card price for that unit. Nothing found → no price, with why.
export async function suggestPrice(tx: Tx, c: Ctx, q: { party_id?: unknown; branch_id?: unknown; item_id?: unknown; unit_id?: unknown; currency?: string; date?: string; qty?: unknown }) {
  requireRead(c);
  const date = dateOf(q.date ?? today(), 'date', 'التاريخ');
  const currency = String(q.currency ?? 'SAR').toUpperCase();
  const { item, kind, unit } = await lineItem(tx, c, q.item_id, q.unit_id, 'q', { forUse: false });
  const qty = blank(q.qty) ? D : dec8(q.qty, 'qty', 'الكمية');
  const base = kind === 'fabric' ? (baseOf(qty, unit) ?? qty) : qty;
  const party = blank(q.party_id) ? null : (await tx.query(`select id, price_list_id, category from parties where id = $1 and company_id = $2`, [Number(q.party_id), c.companyId])).rows[0];
  const branchId = blank(q.branch_id) ? null : Number(q.branch_id);
  const { rows } = await tx.query(
    `select pl.id, coalesce(pl.root_id, pl.id) as root, pl.code, pl.version, pl.scope, pl.party_id, pl.customer_group, pl.branch_id, pl.valid_from, pl.tax_inclusive,
       l.id as line_id, l.price::text, l.min_qty::text, l.min_base::text, l.unit_id, l.min_unit_id
     from price_lists pl join price_list_lines l on l.list_id = pl.id
     where pl.company_id = $1 and pl.status = 'approved' and l.item_id = $2 and pl.valid_from <= $3 and (pl.valid_to is null or pl.valid_to >= $3)`, [c.companyId, item.id, date]);
  const reasons = new Set<string>();
  const level = (r: any) => {
    if (party?.price_list_id && r.root === party.price_list_id) return 0;
    if (r.scope === 'customer') return party && r.party_id === party.id ? 1 : -1;
    if (r.scope === 'group') return party?.category && r.customer_group === party.category ? 2 : -1;
    return 3;
  };
  const fit = rows.filter((r) => {
    if (level(r) < 0) { reasons.add('قائمة خاصة بعميل أو مجموعة أخرى'); return false; }
    if (r.branch_id && r.branch_id !== branchId) { reasons.add('القائمة لفرع آخر'); return false; }
    if ((r.unit_id ?? null) !== (unit?.id ?? null)) { reasons.add('القائمة بوحدة سعر أخرى؛ لا يحول السعر بين الوحدات صامتًا'); return false; }
    if (rows.length && (r as any).currency) return true;
    return true;
  });
  // currency: read per list (a list in another currency is never translated)
  const { rows: cur } = fit.length ? await tx.query('select id, currency from price_lists where id = any($1::int[])', [fit.map((r) => r.id)]) : { rows: [] as any[] };
  const currencyOf = new Map(cur.map((r) => [r.id as number, r.currency as string]));
  const eligible = fit.filter((r) => {
    if (currencyOf.get(r.id) !== currency) { reasons.add(`القائمة بعملة ${currencyOf.get(r.id)}؛ لا تحويل صامت`); return false; }
    // the tier in metres for fabric (fixed units), in the same unit for rolls and services; nothing rounded early
    const minBase = fromNumeric(r.min_base);
    if (minBase > base) { reasons.add('الكمية تحت حد الشريحة'); return false; }
    return true;
  });
  if (!eligible.length) {
    const { rows: [card] } = kind === 'fabric'
      ? await tx.query('select wholesale_price::text as w, retail_price::text as r, sale_includes_tax from item_prices where item_id = $1 and unit_id = $2', [item.id, unit.id])
      : { rows: [item.service_price != null ? { w: item.service_price, r: null, sale_includes_tax: false } : undefined] };
    const cardPrice = card?.w ?? card?.r ?? null;
    if (cardPrice != null && currency === 'SAR' && BigInt(cardPrice) > 0n) {
      return { price: moneyText(BigInt(cardPrice)), inclusive: !!card.sale_includes_tax, source: { type: 'card', item_id: item.id, unit_id: unit?.id ?? null, date },
        label: 'سعر بطاقة الصنف', reasons: [...reasons] };
    }
    return { price: null, inclusive: false, source: null, label: 'لا سعر مطابق', reasons: reasons.size ? [...reasons] : ['لا قائمة سارية ولا سعر بطاقة لهذه الوحدة'] };
  }
  eligible.sort((a, b) => level(a) - level(b) || (fromNumeric(b.min_base) > fromNumeric(a.min_base) ? 1 : fromNumeric(b.min_base) < fromNumeric(a.min_base) ? -1 : 0)
    || (day(b.valid_from)! > day(a.valid_from)! ? 1 : day(b.valid_from)! < day(a.valid_from)! ? -1 : 0) || b.version - a.version || ((b.branch_id ? 1 : 0) - (a.branch_id ? 1 : 0)));
  const top = eligible[0];
  const tie = eligible.filter((r) => r !== top && level(r) === level(top) && fromNumeric(r.min_base) === fromNumeric(top.min_base) && day(r.valid_from) === day(top.valid_from)
    && r.root !== top.root && (r.branch_id ? 1 : 0) === (top.branch_id ? 1 : 0));
  if (tie.some((r) => r.price !== top.price)) {
    return { price: null, inclusive: false, source: null, label: 'تعارض قوائم', conflict: [top, ...tie].map((r) => ({ code: r.code, version: r.version, price: moneyText(BigInt(r.price)) })),
      reasons: ['قائمتان متساويتان بالشروط بسعرين مختلفين؛ احسم التعارض'] };
  }
  return { price: moneyText(BigInt(top.price)), inclusive: top.tax_inclusive, label: `${top.code} إصدار ${top.version}`,
    source: { type: 'list', list_id: top.id, root_id: top.root, version: top.version, line_id: top.line_id, code: top.code, min_qty: dec8Text(fromNumeric(top.min_qty)), date },
    reasons: [] };
}

// ================================================================ quotes (COM-05, COM-13.3, COM-14.3)

export type QuoteInput = {
  reference?: string; date?: string; valid_until?: string; party_id?: unknown; prospect?: { name?: string; contact?: string } | null; branch_id?: unknown; rep_id?: unknown;
  currency?: string; rate?: unknown; address?: any; terms_days?: unknown; payment_terms?: string; delivery_terms?: string; need_date?: string; notes?: string;
  header_discount?: unknown; lines?: LineIn[]; request_id?: string; draft_id?: unknown; reason?: string;
};

async function quoteHeader(tx: Tx, c: Ctx, input: QuoteInput, before: any | null) {
  const date = dateOf(input.date ?? today(), 'date', 'تاريخ العرض');
  const settings = await salesSettings(tx, c);
  const validUntil = blank(input.valid_until) ? (settings.quote_days ? addDays(date, settings.quote_days) : null) : dateOf(input.valid_until, 'valid_until', 'صالح حتى');
  if (validUntil && validUntil < date) bad('valid_until', 'لا نهاية قبل البداية');
  const branchId = await branchFor(tx, c, input.branch_id);
  let partyId: number | null = null;
  let prospect: any = null;
  if (!blank(input.party_id)) partyId = (await customerFor(tx, c, input.party_id, { fresh: true, branchId })).id;
  else if (input.prospect?.name?.trim()) prospect = { name: input.prospect.name.trim().slice(0, 200), contact: String(input.prospect.contact ?? '').trim().slice(0, 200) };
  else bad('party_id', 'اختر العميل أو أدخل اسم عميل محتمل واتصاله');
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) bad('currency', 'رمز العملة غير صالح');
  const rate = rateOf(input.rate, currency, false);
  const repId = blank(input.rep_id) ? null : Number(input.rep_id);
  if (repId) await repFor(tx, c, repId, true);
  const header = blank(input.header_discount) ? 0n : money(input.header_discount, 'header_discount', 'خصم المستند');
  return { date, validUntil, branchId, partyId, prospect, currency, rate, repId, header, settings, reference: textOrNull(input.reference, 40, 'reference', 'رقم العرض') ?? before?.reference ?? await nextRef(tx, c, 'SQ'),
    terms: blank(input.terms_days) ? null : Number(input.terms_days), address: input.address ?? null, payment_terms: textOrNull(input.payment_terms, 2000, 'payment_terms', 'شروط السداد'),
    delivery_terms: textOrNull(input.delivery_terms, 2000, 'delivery_terms', 'شروط التسليم'), need_date: dateOrNull(input.need_date, 'need_date', 'تاريخ الاحتياج'), notes: textOrNull(input.notes, 4000, 'notes', 'الملاحظات') };
}
const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

async function writeQuoteLines(tx: Tx, c: Ctx, quoteId: number, lines: Shaped[], keys: (number | null)[]) {
  await tx.query('delete from sales_quote_lines where quote_id = $1', [quoteId]);
  const { rows: [{ k }] } = await tx.query('select coalesce(max(line_key), 0) as k from sales_quote_lines where company_id = $1', [c.companyId]);
  let next = Number(k);
  const ids: number[] = [];
  for (const [i, l] of lines.entries()) {
    const key = keys[i] ?? (next += 1);
    const r = shapedRow(l);
    const { rows: [made] } = await tx.query(
      `insert into sales_quote_lines(company_id, quote_id, line_no, line_key, kind, item_id, unit_id, unit_snapshot, item_snapshot, qty, base_metres, planned_lengths, price, price_source,
         discount_type, discount_value, discount, header_share, tax_definition_id, tax_snapshot, tax_inclusive, net, vat, alternative_of, note, need_date)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::bigint,$14,$15,$16::bigint,$17::bigint,$18::bigint,$19,$20,$21,$22::bigint,$23::bigint,$24,$25,$26) returning id`,
      [c.companyId, quoteId, i + 1, key, r.kind, r.item_id, r.unit_id, r.unit_snapshot, r.item_snapshot, r.qty, r.base_metres, l.planned ? JSON.stringify(l.planned) : null, r.price, r.price_source,
        r.discount_type, r.discount_value, r.discount, r.header_share, r.tax_definition_id, r.tax_snapshot, r.tax_inclusive, r.net, r.vat,
        l.alternative_of == null ? null : ids[l.alternative_of] ?? null, r.note, r.need_date]);
    ids.push(made.id);
  }
}

// Pricing lines alone, for the live totals of the quote and invoice pages (2026-11-18): the same line math as saving or
// issuing (discounts, header share, tax, inclusive prices), without any document rule, number, posting or stock.
export async function previewLines(tx: Tx, c: Ctx, input: { date?: string; header_discount?: unknown; lines?: any[] }) {
  requireRead(c);
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const settings = await salesSettings(tx, c);
  const header = blank(input.header_discount) ? 0n : money(input.header_discount, 'header_discount', 'خصم المستند');
  const lines = await shapeLines(tx, c, input.lines ?? [], { date, header, forUse: true, unitDiscount: settings.unit_discount });
  return { lines: lines.map(shapedOut), totals: totalsOf(lines) };
}

export async function previewQuote(tx: Tx, c: Ctx, input: QuoteInput) {
  requireRead(c);
  const h = await quoteHeader(tx, c, input, null);
  const lines = await shapeLines(tx, c, input.lines, { date: h.date, header: h.header, forUse: true, unitDiscount: h.settings.unit_discount });
  return { lines: lines.map(shapedOut), totals: totalsOf(lines), valid_until: h.validUntil, posts: 'لا قيد ولا ذمة ولا حجز من العرض' };
}

export async function saveQuote(tx: Tx, c: Ctx, input: QuoteInput, id?: number) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf({ input, id });
  const again = await replayed(tx, c, 'sales_quotes', requestId, hash);
  if (again) return readQuote(tx, c, again.id);
  let before: any = null;
  if (id) {
    ({ rows: [before] } = await tx.query('select * from sales_quotes where id = $1 and company_id = $2 for update', [id, c.companyId]));
    if (!before) fail('عرض السعر غير موجود', 404);
    if (before.status !== 'saved') fail('أنشئ إصدارًا جديدًا لتعديل عرض مقدم أو مستخدم', 409, { code: 'business_rule' });
    const { rows: [used] } = await tx.query(`select 1 from sales_quote_conversions x join sales_quote_lines l on l.id = x.quote_line_id where l.quote_id = $1 and not x.released limit 1`, [id]);
    if (used) fail('البند استعمله أمر؛ عدل المتبقي بإصدار جديد', 409, { code: 'business_rule' });
  }
  const h = await quoteHeader(tx, c, input, before);
  const lines = await shapeLines(tx, c, input.lines, { date: h.date, header: h.header, forUse: true, unitDiscount: h.settings.unit_discount });
  const values = [h.reference, h.date, h.validUntil, h.partyId, h.prospect ? JSON.stringify(h.prospect) : null, h.branchId, h.repId, h.currency, (h.rate ?? RATE).toString(),
    h.address ? JSON.stringify(h.address) : null, h.terms, h.payment_terms, h.delivery_terms, h.need_date, h.notes, h.header.toString()];
  let quoteId: number;
  if (before) {
    await tx.query(
      `update sales_quotes set reference=$2, date=$3, valid_until=$4, party_id=$5, prospect=$6, branch_id=$7, rep_id=$8, currency=$9, rate=$10::bigint, address=$11, terms_days=$12,
         payment_terms=$13, delivery_terms=$14, need_date=$15, notes=$16, header_discount=$17::bigint, updated_at=now() where id = $1`, [before.id, ...values]);
    quoteId = before.id;
  } else {
    const { rows: [q] } = await tx.query(
      `insert into sales_quotes(company_id, reference, date, valid_until, party_id, prospect, branch_id, rep_id, currency, rate, address, terms_days, payment_terms, delivery_terms,
         need_date, notes, header_discount, request_id, request_hash, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::bigint,$11,$12,$13,$14,$15,$16,$17::bigint,$18,$19,$20) returning id`, [c.companyId, ...values, requestId, hash, c.userId]);
    quoteId = q.id;
    await tx.query('update sales_quotes set root_id = id where id = $1', [quoteId]);
  }
  await writeQuoteLines(tx, c, quoteId, lines, lines.map((l) => l.line_key));
  await closeDraft(tx, c, input.draft_id, 'quote', quoteId);
  await audit(tx, c, before ? 'quote.update' : 'quote.create', 'sales_quote', quoteId, { after: { reference: h.reference } });
  return readQuote(tx, c, quoteId);
}

const expired = (q: any) => q.valid_until && day(q.valid_until)! < today();

async function lockQuote(tx: Tx, c: Ctx, id: number) {
  const { rows: [q] } = await tx.query('select * from sales_quotes where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!q) fail('عرض السعر غير موجود', 404);
  return q;
}

export async function quoteDecision(tx: Tx, c: Ctx, id: number, input: { action?: string; reference?: string; note?: string; reason?: string }) {
  requireWrite(c);
  const q = await lockQuote(tx, c, id);
  const { rows: lines } = await tx.query('select 1 from sales_quote_lines where quote_id = $1 and alternative_of is null', [id]);
  if (input.action === 'submit') {
    if (q.status !== 'saved') fail('التقديم لعرض محفوظ', 409);
    if (expired(q)) fail('جدد صلاحية العرض قبل تقديمه', 409, { code: 'business_rule' });
    if (!lines.length) fail('أكمل العرض قبل تقديمه', 409);
    if (q.currency !== 'SAR' && !q.rate) fail('أدخل سعر الصرف المرجعي قبل التقديم', 409);
    await tx.query(`update sales_quotes set status = 'submitted', submitted_at = now(), updated_at = now() where id = $1`, [id]);
  } else if (input.action === 'accept') {
    if (q.status !== 'submitted') fail('تسجيل القبول لعرض مقدم', 409);
    if (expired(q)) fail('جدد العرض المنتهي قبل تسجيل قبول تجاري جديد', 409, { code: 'business_rule' });
    const ref = textOrNull(input.reference, 200, 'reference', 'مرجع القبول');
    if (!ref) bad('reference', 'أدخل مرجع القبول');
    await tx.query(`update sales_quotes set status = 'accepted', accept_ref = $2, accept_note = $3, decided_by = $4, decided_at = now(), updated_at = now() where id = $1`,
      [id, ref, textOrNull(input.note, 1000, 'note', 'الملاحظة'), c.userId]);
  } else if (input.action === 'reject') {
    if (q.status !== 'submitted') fail('تسجيل الرفض لعرض مقدم', 409);
    const reason = textOrNull(input.reason, 1000, 'reason', 'سبب الرفض');
    if (!reason) bad('reason', 'أدخل سبب الرفض');
    await tx.query(`update sales_quotes set status = 'rejected', reject_reason = $2, decided_by = $3, decided_at = now(), updated_at = now() where id = $1`, [id, reason, c.userId]);
  } else bad('action', 'الإجراء غير معروف');
  await audit(tx, c, `quote.${input.action}`, 'sales_quote', id, { reason: input.reason ?? input.reference });
  return readQuote(tx, c, id);
}

// Quantities per commercial line of a quote family: converted (not released), cancelled, remaining (COM-05).
async function quoteBalances(tx: Tx, c: Ctx, rootId: number) {
  const { rows } = await tx.query(
    `select l.line_key, coalesce(sum(x.qty) filter (where not x.released), 0)::text as converted from sales_quote_lines l join sales_quotes q on q.id = l.quote_id
     left join sales_quote_conversions x on x.quote_line_id = l.id where q.company_id = $1 and q.root_id = $2 group by l.line_key`, [c.companyId, rootId]);
  return new Map(rows.map((r) => [r.line_key as number, fromNumeric(r.converted)]));
}

// A new version: the same commercial lines (identity kept), changed terms, prices or quantities; the earlier version stays
// with its orders. A line already converted cannot drop below what was converted (COM-05, COM-T11).
export async function reviseQuote(tx: Tx, c: Ctx, id: number, input: QuoteInput & { mode?: 'renew' | 'revise' }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب الإصدار الجديد');
  const q = await lockQuote(tx, c, id);
  if (q.status === 'superseded' || q.status === 'cancelled') fail('الإصدار ليس الأحدث؛ افتح أحدث إصدار', 409, { code: 'stale_version' });
  const converted = await quoteBalances(tx, c, q.root_id);
  const { rows: oldLines } = await tx.query('select * from sales_quote_lines where quote_id = $1 order by line_no', [id]);
  const linesIn: LineIn[] = input.lines ?? oldLines.map((l) => ({
    line_key: l.line_key, item_id: l.item_id, unit_id: l.unit_id, qty: dec8Text(fromNumeric(l.qty)), price: moneyText(BigInt(l.price)), price_source: l.price_source,
    discount_type: l.discount_type, discount_value: l.discount_type === 'percent' ? bpText(Number(l.discount_value)) : moneyText(BigInt(l.discount_value)),
    tax_definition_id: l.tax_definition_id, tax_inclusive: l.tax_inclusive, planned_lengths: l.planned_lengths ?? undefined, note: l.note, need_date: day(l.need_date) ?? undefined,
    alternative_of: l.alternative_of == null ? undefined : oldLines.findIndex((x) => x.id === l.alternative_of),
  }));
  const merged = {
    reference: q.reference, date: input.date ?? today(), valid_until: input.valid_until ?? (input.mode === 'renew' ? undefined : day(q.valid_until) ?? undefined),
    party_id: input.party_id ?? q.party_id ?? undefined, prospect: input.prospect ?? q.prospect, branch_id: input.branch_id ?? q.branch_id, rep_id: input.rep_id ?? q.rep_id,
    currency: input.currency ?? q.currency, rate: input.rate ?? rateText(BigInt(q.rate)), address: input.address ?? q.address, terms_days: input.terms_days ?? q.terms_days,
    payment_terms: input.payment_terms ?? q.payment_terms, delivery_terms: input.delivery_terms ?? q.delivery_terms, need_date: input.need_date ?? day(q.need_date) ?? undefined,
    notes: input.notes ?? q.notes, header_discount: input.header_discount ?? moneyText(BigInt(q.header_discount)), lines: linesIn,
  };
  const h = await quoteHeader(tx, c, merged, q);
  const lines = await shapeLines(tx, c, merged.lines, { date: h.date, header: h.header, forUse: true, unitDiscount: h.settings.unit_discount });
  for (const [k, used] of converted) {
    if (used === 0n) continue;
    const now = lines.filter((l) => l.line_key === k).reduce((s, l) => s + l.qty, 0n);
    if (now < used) fail(`لا يمكن تخفيض بند حُوّل منه ${dec8Text(used)} إلى ${dec8Text(now)}؛ عدّل الجزء غير المحول فقط`, 409, { code: 'business_rule' });
  }
  const { rows: [{ v }] } = await tx.query('select max(version) as v from sales_quotes where company_id = $1 and root_id = $2', [c.companyId, q.root_id]);
  const { rows: [made] } = await tx.query(
    `insert into sales_quotes(company_id, root_id, version, reference, date, valid_until, party_id, prospect, branch_id, rep_id, currency, rate, address, terms_days, payment_terms,
       delivery_terms, need_date, notes, header_discount, status, renewed_from, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::bigint,$13,$14,$15,$16,$17,$18,$19::bigint,'saved',$20,$21) returning id`,
    [c.companyId, q.root_id, Number(v) + 1, h.reference, h.date, h.validUntil, h.partyId, h.prospect ? JSON.stringify(h.prospect) : null, h.branchId, h.repId, h.currency,
      (h.rate ?? RATE).toString(), h.address ? JSON.stringify(h.address) : null, h.terms, h.payment_terms, h.delivery_terms, h.need_date, h.notes, h.header.toString(), id, c.userId]);
  await writeQuoteLines(tx, c, made.id, lines, lines.map((l) => l.line_key));
  // the previous accepted state carries to a renewal that only extends validity of an accepted quote with conversions
  const carried = q.status === 'accepted' && input.mode === 'renew' ? 'accepted' : 'saved';
  if (carried === 'accepted') await tx.query(`update sales_quotes set status = 'accepted', accept_ref = $2, accept_note = $3 where id = $1`, [made.id, q.accept_ref, `تجديد: ${reason}`]);
  await tx.query(`update sales_quotes set status = 'superseded', updated_at = now() where id = $1`, [id]);
  await audit(tx, c, input.mode === 'renew' ? 'quote.renew' : 'quote.revise', 'sales_quote', made.id, { reason, before: { version: q.version } });
  return readQuote(tx, c, made.id);
}

export async function cancelQuoteRemainder(tx: Tx, c: Ctx, id: number, input: { reason?: string }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب إلغاء المتبقي');
  const q = await lockQuote(tx, c, id);
  const used = await quoteBalances(tx, c, q.root_id);
  const { rows: lines } = await tx.query('select id, line_key, qty::text, cancelled_qty::text from sales_quote_lines where quote_id = $1 and alternative_of is null', [id]);
  let any = false;
  for (const l of lines) {
    const left = fromNumeric(l.qty) - fromNumeric(l.cancelled_qty) - (used.get(l.line_key) ?? 0n);
    if (left > 0n) { any = true; await tx.query('update sales_quote_lines set cancelled_qty = cancelled_qty + $2::numeric where id = $1', [l.id, dec8Text(left)]); }
  }
  if (!any) fail('كل الكمية محولة؛ صحح الأمر من مصدره', 409, { code: 'insufficient_remaining' });
  await tx.query('update sales_quotes set remainder_reason = $2, updated_at = now() where id = $1', [id, reason]);
  await audit(tx, c, 'quote.cancel_remainder', 'sales_quote', id, { reason });
  return readQuote(tx, c, id);
}

export async function copyQuote(tx: Tx, c: Ctx, id: number) {
  requireWrite(c);
  const { rows: [q] } = await tx.query('select * from sales_quotes where id = $1 and company_id = $2', [id, c.companyId]);
  if (!q) fail('عرض السعر غير موجود', 404);
  const { rows: lines } = await tx.query('select * from sales_quote_lines where quote_id = $1 order by line_no', [id]);
  const made = await saveQuote(tx, c, {
    date: today(), party_id: q.party_id ?? undefined, prospect: q.prospect, branch_id: q.branch_id, rep_id: q.rep_id, currency: q.currency, rate: rateText(BigInt(q.rate)) ?? undefined,
    address: q.address, terms_days: q.terms_days, payment_terms: q.payment_terms, delivery_terms: q.delivery_terms, notes: q.notes, header_discount: moneyText(BigInt(q.header_discount)),
    lines: lines.map((l) => ({ item_id: l.item_id, unit_id: l.unit_id, qty: dec8Text(fromNumeric(l.qty)), price: moneyText(BigInt(l.price)), price_source: l.price_source,
      discount_type: l.discount_type, discount_value: l.discount_type === 'percent' ? bpText(Number(l.discount_value)) : moneyText(BigInt(l.discount_value)),
      tax_definition_id: l.tax_definition_id, tax_inclusive: l.tax_inclusive, planned_lengths: l.planned_lengths ?? undefined, note: l.note,
      alternative_of: l.alternative_of == null ? undefined : lines.findIndex((x) => x.id === l.alternative_of) })),
  });
  await tx.query('update sales_quotes set copied_from = $2 where id = $1', [made.quote.id, id]);
  return readQuote(tx, c, made.quote.id);
}

// a saved document's summary from its own stored lines (C01): before discount, line discounts, document discount, net,
// VAT and total as they were saved — never today's prices
function storedTotals(lines: any[]) {
  return totalsOf(lines.map((l) => ({ gross: roundRatio(fromNumeric(l.qty) * BigInt(l.price), D), discount: BigInt(l.discount), header_share: BigInt(l.header_share),
    net: BigInt(l.net), vat: BigInt(l.vat), alternative_of: l.alternative_of ?? null, tax: l.tax_snapshot, kind: l.kind, qty: fromNumeric(l.qty), unit: l.unit_snapshot,
    base: l.base_metres == null ? null : fromNumeric(l.base_metres) })));
}

export async function readQuote(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [q] } = await tx.query(
    `select q.*, p.name as party_name, b.name as branch_name, r.name as rep_name from sales_quotes q left join parties p on p.id = q.party_id
     left join branches b on b.id = q.branch_id left join sales_reps r on r.id = q.rep_id where q.id = $1 and q.company_id = $2`, [id, c.companyId]);
  if (!q) fail('عرض السعر غير موجود', 404);
  const { rows: lines } = await tx.query('select * from sales_quote_lines where quote_id = $1 order by line_no', [id]);
  const used = await quoteBalances(tx, c, q.root_id);
  const { rows: versions } = await tx.query('select id, version, status, date, valid_until from sales_quotes where company_id = $1 and root_id = $2 order by version', [c.companyId, q.root_id]);
  const { rows: orders } = await tx.query(
    `select distinct o.id, o.reference, o.date, o.status, o.quote_version from sales_orders o where o.company_id = $1 and o.quote_id in (select id from sales_quotes where root_id = $2) order by o.id`,
    [c.companyId, q.root_id]);
  // sales invoices issued from this quote (any version), like the invoices that bill a purchase order (2026-11-18)
  const { rows: invoices } = await tx.query(
    `select d.id, d.number, d.date, d.payload->>'gross_h' as gross from sal_documents d
     where d.company_id = $1 and d.kind = 'invoice' and (d.payload->>'quote_root_id')::int = $2
       and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id) order by d.id`, [c.companyId, q.root_id]);
  const shaped = lines.map((l) => {
    const conv = used.get(l.line_key) ?? 0n, cancelled = fromNumeric(l.cancelled_qty);
    const left = fromNumeric(l.qty) - conv - cancelled;
    return { ...lineOut(l), converted: dec8Text(conv), remaining: dec8Text(left > 0n ? left : 0n) };
  });
  const counted = lines.filter((l) => l.alternative_of == null);
  const net = counted.reduce((s, l) => s + BigInt(l.net), 0n), vat = counted.reduce((s, l) => s + BigInt(l.vat), 0n);
  const isExpired = expired(q) && ['saved', 'submitted', 'accepted'].includes(q.status);
  const remaining = shaped.filter((l) => l.alternative_of == null).some((l) => fromNumeric(l.remaining) > 0n);
  const anyConverted = shaped.some((l) => fromNumeric(l.converted) > 0n);
  const conversion = !anyConverted ? 'none' : remaining ? 'partial' : 'full';
  const why = (ok: boolean, msg: string) => (ok ? null : msg);
  return {
    quote: { ...q, date: day(q.date), valid_until: day(q.valid_until), need_date: day(q.need_date), rate: rateText(BigInt(q.rate)), header_discount: moneyText(BigInt(q.header_discount)),
      net: moneyText(net), vat: moneyText(vat), total: moneyText(net + vat), expired: isExpired, conversion, label: 'عرض سعر — ليس فاتورة ضريبية' },
    lines: shaped, totals: storedTotals(lines), versions: versions.map((v) => ({ ...v, date: day(v.date), valid_until: day(v.valid_until) })), orders,
    invoices: invoices.map((i) => ({ id: i.id, number: i.number, date: day(i.date), gross: i.gross ? moneyText(BigInt(i.gross)) : null })),
    can: {
      invoice: why(['saved', 'submitted', 'accepted'].includes(q.status) && !isExpired && !!q.party_id,
        !q.party_id ? 'اختر العميل في العرض أولًا (العميل المحتمل يحتاج بطاقة)' : isExpired ? 'العرض منتهي؛ جدده أولًا' : q.status === 'rejected' ? 'العرض مرفوض' : 'الإصدار ليس الأحدث'),
      edit: why(q.status === 'saved' && !anyConverted, 'أنشئ إصدارًا جديدًا لتعديل عرض مقدم أو مستخدم'),
      submit: why(q.status === 'saved' && !isExpired, isExpired ? 'جدد صلاحية العرض' : 'التقديم لعرض محفوظ'),
      accept: why(q.status === 'submitted' && !isExpired, isExpired ? 'جدد العرض المنتهي' : 'تسجيل القبول لعرض مقدم'),
      reject: why(q.status === 'submitted', 'تسجيل الرفض لعرض مقدم'),
      convert: why(q.status === 'accepted' && !isExpired && remaining && !!q.party_id,
        !q.party_id ? 'أكمل بطاقة العميل المحتمل' : isExpired ? 'العرض منتهي؛ جدده أولًا' : q.status === 'rejected' ? 'العرض مرفوض' : q.status !== 'accepted' ? 'سجل قبول العميل أولًا' : 'لا متبقي للتحويل'),
      renew: why(!['superseded', 'cancelled'].includes(q.status), 'الإصدار ليس الأحدث'),
      revise: why(!['superseded', 'cancelled'].includes(q.status), 'الإصدار ليس الأحدث'),
      cancel_remainder: why(remaining && !['superseded', 'cancelled'].includes(q.status), 'كل الكمية محولة'),
    },
  };
}

export async function listQuotes(tx: Tx, c: Ctx, q: { q?: string; status?: string; party_id?: string; branch_id?: string; from?: string; to?: string; latest?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select q.id, q.root_id, q.reference, q.version, q.date, q.valid_until, q.status, q.currency, q.party_id, coalesce(p.name, q.prospect->>'name') as party_name, q.prospect is not null as prospect,
       b.name as branch_name, r.name as rep_name,
       (select coalesce(sum(l.net + l.vat), 0) from sales_quote_lines l where l.quote_id = q.id and l.alternative_of is null)::text as total,
       (select json_agg(json_build_object('id', d.id, 'number', d.number) order by d.id) from sal_documents d where d.company_id = q.company_id and d.kind = 'invoice'
          and (d.payload->>'quote_root_id')::int = q.root_id and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)) as invoices
     from sales_quotes q left join parties p on p.id = q.party_id left join branches b on b.id = q.branch_id left join sales_reps r on r.id = q.rep_id
     where q.company_id = $1 and ($2::text is null or q.reference ilike $2 or p.name ilike $2 or q.prospect->>'name' ilike $2)
       and ($3::int is null or q.party_id = $3) and ($4::int is null or q.branch_id = $4) and ($5::date is null or q.date >= $5) and ($6::date is null or q.date <= $6)
       and ($7::text = '0' or q.status <> 'superseded')
     order by q.date desc, q.id desc limit ${cap(300)}`,
    [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.party_id ? Number(q.party_id) : null, q.branch_id ? Number(q.branch_id) : null, q.from || null, q.to || null, q.latest ?? '1']);
  const out = rows.map((r) => ({ ...r, invoices: r.invoices ?? [], invoice_numbers: (r.invoices ?? []).map((i: any) => i.number).join('، ') || null,
    date: day(r.date), valid_until: day(r.valid_until), total: moneyText(BigInt(r.total)),
    state: expired(r) && ['saved', 'submitted', 'accepted'].includes(r.status) ? 'expired' : r.status }));
  return q.status ? out.filter((r) => r.state === q.status) : out;
}

// Conversion: the chosen quantities of an accepted, unexpired quote become a draft order (never approved, reserved or
// billed here). The quote row is locked, so two people converting the last remainder at once cannot both succeed.
export async function convertQuote(tx: Tx, c: Ctx, id: number, input: { lines?: { quote_line_id?: unknown; qty?: unknown }[]; date?: string; request_id?: string }) {
  requireWrite(c);
  const q = await lockQuote(tx, c, id);
  if (q.status === 'superseded') fail('الإصدار ليس الأحدث؛ افتح أحدث إصدار', 409, { code: 'stale_version' });
  if (q.status === 'rejected') fail('العرض مرفوض؛ لا يحول', 409, { code: 'business_rule' });
  if (q.status !== 'accepted') fail('سجل قبول العميل قبل التحويل', 409, { code: 'business_rule' });
  if (expired(q)) fail('العرض منتهي؛ جدده قبل التحويل', 409, { code: 'business_rule' });
  if (!q.party_id) fail('أكمل بطاقة العميل المحتمل قبل التحويل', 409, { code: 'business_rule' });
  await customerFor(tx, c, q.party_id, { fresh: true, branchId: q.branch_id });
  // every version of the family is locked, so conversions of an older version are counted too
  await tx.query('select id from sales_quotes where root_id = $1 for update', [q.root_id]);
  const used = await quoteBalances(tx, c, q.root_id);
  const { rows: lines } = await tx.query('select * from sales_quote_lines where quote_id = $1 order by line_no', [id]);
  const picks = (input.lines ?? []).filter((x) => !blank(x.qty) && fromNumeric(x.qty) !== 0n);
  if (!picks.length) bad('lines', 'اختر الكمية المطلوبة من البنود');
  const asked = new Map<number, bigint>();
  for (const [i, p] of picks.entries()) {
    const l = lines.find((x) => x.id === Number(p.quote_line_id));
    if (!l) bad(`lines.${i}.quote_line_id`, 'بند العرض غير موجود في هذا الإصدار');
    if (l.alternative_of != null) bad(`lines.${i}.quote_line_id`, 'البديل لا يتحول إلا باختياره في إصدار جديد');
    asked.set(l.id, (asked.get(l.id) ?? 0n) + dec8(p.qty, `lines.${i}.qty`, 'الكمية', { places: isRoll(l.unit_snapshot) ? 0 : 8 }));
  }
  const orderLines: LineIn[] = [];
  const takes: { line: any; qty: bigint }[] = [];
  for (const [lineId, qty] of asked) {
    const l = lines.find((x) => x.id === lineId)!;
    const left = fromNumeric(l.qty) - fromNumeric(l.cancelled_qty) - (used.get(l.line_key) ?? 0n);
    if (qty > left) fail(`الكمية تتجاوز المتبقي في بند ${l.line_no}: المتبقي ${dec8Text(left > 0n ? left : 0n)}`, 409, { code: 'insufficient_remaining' });
    // an amount discount follows the quantity cumulatively, so partial conversions add up to the line discount
    const prior = used.get(l.line_key) ?? 0n;
    const value = l.discount_type === 'amount' ? partOf(BigInt(l.discount_value), fromNumeric(l.qty), prior, qty) : BigInt(l.discount_value);
    orderLines.push({ item_id: l.item_id, unit_id: l.unit_id, qty: dec8Text(qty), price: moneyText(BigInt(l.price)), price_source: { ...l.price_source, quote_id: q.id, quote_version: q.version },
      discount_type: l.discount_type, discount_value: l.discount_type === 'percent' ? bpText(Number(value)) : moneyText(value), tax_definition_id: l.tax_definition_id,
      tax_inclusive: l.tax_inclusive, planned_lengths: l.planned_lengths && fromNumeric(l.qty) === qty ? l.planned_lengths : undefined, note: l.note, need_date: day(l.need_date) ?? undefined,
      quote_line_id: l.id });
    takes.push({ line: l, qty });
  }
  // the header discount follows the share of the quote's eligible base taken now
  let headerNow = 0n;
  if (BigInt(q.header_discount) > 0n) {
    for (const t of takes) {
      const share = BigInt(t.line.header_share);
      headerNow += partOf(share, fromNumeric(t.line.qty), used.get(t.line.line_key) ?? 0n, t.qty);
    }
  }
  const made = await saveOrder(tx, c, {
    date: input.date ?? today(), party_id: q.party_id, branch_id: q.branch_id, rep_id: q.rep_id ?? undefined, currency: q.currency, rate: rateText(BigInt(q.rate)) ?? undefined,
    terms_days: q.terms_days ?? undefined, address: q.address, notes: q.notes, header_discount: moneyText(headerNow), lines: orderLines, quote_id: q.id, quote_version: q.version,
    request_id: input.request_id,
  });
  for (const t of takes) {
    const ol = made.lines.find((x: any) => x.quote_line_id === t.line.id);
    await tx.query('insert into sales_quote_conversions(company_id, quote_line_id, order_id, order_line_id, qty) values ($1,$2,$3,$4,$5)',
      [c.companyId, t.line.id, made.order.id, ol.id, dec8Text(t.qty)]);
  }
  await audit(tx, c, 'quote.convert', 'sales_quote', id, { after: { order_id: made.order.id } });
  return readOrder(tx, c, made.order.id);
}

// A cancelled derived order gives its quantities back to the quote only by an explicit, documented release, and only
// when nothing of it was executed or billed (COM-05).
export async function releaseConversion(tx: Tx, c: Ctx, orderId: number, input: { reason?: string }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب إعادة إتاحة التحويل');
  const o = await lockOrder(tx, c, orderId);
  const prog = await orderProgress(tx, c, [orderId]);
  for (const p of prog.values()) if (p.executed > 0n || p.billed > 0n || p.reserved > 0n) fail('للأمر تنفيذ أو فوترة أو حجز متصل؛ لا يعاد رصيد العرض', 409, { code: 'business_rule' });
  if (o.remainder_status !== 'cancelled') fail('ألغِ متبقي الأمر قبل إعادة إتاحة التحويل', 409, { code: 'business_rule' });
  const { rowCount } = await tx.query('update sales_quote_conversions set released = true, release_reason = $2 where order_id = $1 and not released', [orderId, reason]);
  if (!rowCount) fail('لا تحويل مرتبط للإتاحة', 409);
  await audit(tx, c, 'quote.release_conversion', 'sales_order', orderId, { reason });
  return readOrder(tx, c, orderId);
}

// ================================================================ orders (COM-06/07/08, COM-13.4, COM-14.4)

export type OrderInput = QuoteInput & { recipient?: string; control_terms?: string; warehouse_id?: unknown; quote_id?: unknown; quote_version?: unknown };

async function lockOrder(tx: Tx, c: Ctx, id: number) {
  const { rows: [o] } = await tx.query('select * from sales_orders where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!o) fail('أمر البيع غير موجود', 404);
  return o;
}

export type LineProgress = {
  ordered: bigint; cancelled: bigint; reserved: bigint; dispatched: bigint; delivered: bigint; billed: bigint; directExecuted: bigint; returned: bigint;
  executed: bigint; deliveredUnbilled: bigint; remainingExec: bigint; remainingBill: bigint; cancellable: bigint; metresPerUnit: bigint | null;
};
// Each order line's two remainders, from the events that consume them (COM-06, FUL04): a direct invoice takes both;
// an invoice before delivery takes billing only and its dispatch takes execution; a dispatch takes execution; a bill of
// a delivery takes billing; returns never reopen the order. Quantities are in the line's contract unit.
export async function orderProgress(tx: Tx, c: Ctx, orderIds: number[]) {
  const out = new Map<number, LineProgress>();
  if (!orderIds.length) return out;
  const { rows: lines } = await tx.query('select id, qty::text, cancelled_qty::text, base_metres::text, unit_snapshot from sales_order_lines where order_id = any($1::int[])', [orderIds]);
  const ids = lines.map((l) => l.id as number);
  const sum = async (sql: string) => new Map((await tx.query(sql, [ids])).rows.map((r) => [r.k as number, fromNumeric(r.q)]));
  const billed = await sum(`select l.order_line_id as k, sum(l.contract_qty)::text as q from sales_invoice_lines l where l.order_line_id = any($1::int[]) group by 1`);
  const direct = await sum(`select l.order_line_id as k, sum(l.contract_qty)::text as q from sales_invoice_lines l where l.order_line_id = any($1::int[]) and l.path = 'direct' group by 1`);
  const dispatched = await sum(`select l.order_line_id as k, sum(l.contract_qty - l.returned_qty)::text as q from sales_dispatch_lines l where l.order_line_id = any($1::int[]) group by 1`);
  const delivered = await sum(`select l.order_line_id as k, sum(l.contract_qty)::text as q from sales_delivery_lines l where l.order_line_id = any($1::int[]) group by 1`);
  const unbilled = await sum(`select l.order_line_id as k, sum(l.contract_qty)::text as q from sales_delivery_lines l where l.order_line_id = any($1::int[]) and l.invoice_line_id is null and not l.billed group by 1`);
  const returned = await sum(`select coalesce(i.order_line_id, d.order_line_id) as k, sum(r.contract_qty)::text as q from sales_return_lines r left join sales_invoice_lines i on i.id = r.invoice_line_id
    left join sales_delivery_lines d on d.id = r.delivery_line_id where coalesce(i.order_line_id, d.order_line_id) = any($1::int[]) group by 1`);
  // returned from a delivery before any invoice: never billed, and nothing left to bill for it (A10)
  const returnedUnbilled = await sum(`select d.order_line_id as k, round(sum(d.contract_qty * r.metres / nullif(d.metres, 0)), 8)::text as q
    from sales_return_lines r join sales_delivery_lines d on d.id = r.delivery_line_id
    where r.invoice_line_id is null and d.order_line_id = any($1::int[]) group by 1`);
  const { rows: res } = await tx.query(
    `select order_line_id as k, sum(metres - used - released)::text as m from sales_reservations where order_line_id = any($1::int[]) group by 1`, [ids]);
  const reservedM = new Map(res.map((r) => [r.k as number, BigInt(r.m)]));
  const { rows: resRolls } = await tx.query(
    `select r.order_line_id as k, count(*)::int as n from sales_reservation_rolls x join sales_reservations r on r.id = x.reservation_id
     where r.order_line_id = any($1::int[]) and x.metres - x.used - x.released > 0 group by 1`, [ids]);
  const reservedRolls = new Map(resRolls.map((r) => [r.k as number, BigInt(r.n)]));
  for (const l of lines) {
    const ordered = fromNumeric(l.qty), cancelled = fromNumeric(l.cancelled_qty);
    const factor = l.unit_snapshot?.factor ? fromNumeric(l.unit_snapshot.factor) : null;
    const m = reservedM.get(l.id) ?? 0n;
    // reserved metres shown in the contract unit; a roll contract counts the real rolls it holds, whatever their length (A08)
    const reserved = factor ? roundRatio(m * 10_000n * D, factor)
      : isRoll(l.unit_snapshot) ? (reservedRolls.get(l.id) ?? 0n) * D
      : (l.base_metres && fromNumeric(l.base_metres) > 0n ? roundRatio(m * 10_000n * ordered, fromNumeric(l.base_metres)) : 0n);
    const b = billed.get(l.id) ?? 0n, dx = direct.get(l.id) ?? 0n, dp = dispatched.get(l.id) ?? 0n;
    const executed = dx + dp;
    const remainingExec = ordered - cancelled - executed, remainingBill = ordered - cancelled - b - (returnedUnbilled.get(l.id) ?? 0n);
    const done = executed > b ? executed : b;
    out.set(l.id, { ordered, cancelled, reserved, dispatched: dp, delivered: (delivered.get(l.id) ?? 0n) + dx, billed: b, directExecuted: dx, returned: returned.get(l.id) ?? 0n,
      executed, deliveredUnbilled: unbilled.get(l.id) ?? 0n, remainingExec: remainingExec > 0n ? remainingExec : 0n, remainingBill: remainingBill > 0n ? remainingBill : 0n,
      cancellable: ordered - cancelled - done > 0n ? ordered - cancelled - done : 0n, metresPerUnit: factor });
  }
  return out;
}

async function orderHeader(tx: Tx, c: Ctx, input: OrderInput, before: any | null) {
  const date = dateOf(input.date ?? today(), 'date', 'تاريخ الأمر');
  const branchId = await branchFor(tx, c, input.branch_id ?? before?.branch_id);
  const party = await customerFor(tx, c, input.party_id ?? before?.party_id, { fresh: true, branchId });
  const currency = String(input.currency ?? before?.currency ?? party.currency ?? 'SAR').toUpperCase();
  const allowed: string[] = party.allowed_currencies?.length ? party.allowed_currencies : [party.currency ?? 'SAR'];
  if (!allowed.includes(currency) && currency !== 'SAR') bad('currency', `العملة ${currency} غير مسموحة لهذا العميل`);
  const rate = rateOf(input.rate, currency, false);
  const repId = blank(input.rep_id) ? null : Number(input.rep_id);
  if (repId) await repFor(tx, c, repId, true);
  const warehouseId = blank(input.warehouse_id) ? null : Number(input.warehouse_id);
  if (warehouseId) {
    const { rows: [w] } = await tx.query('select branch_id from warehouses where id = $1 and company_id = $2', [warehouseId, c.companyId]);
    if (!w || w.branch_id !== branchId) bad('warehouse_id', 'المستودع المقترح ليس من فرع الأمر');
  }
  const header = blank(input.header_discount) ? 0n : money(input.header_discount, 'header_discount', 'خصم المستند');
  return { date, branchId, party, currency, rate, repId, warehouseId, header, settings: await salesSettings(tx, c),
    reference: textOrNull(input.reference, 40, 'reference', 'رقم الأمر') ?? before?.reference ?? await nextRef(tx, c, 'SO'),
    terms: blank(input.terms_days) ? (party.terms_days ?? null) : Number(input.terms_days), address: input.address ?? null, recipient: textOrNull(input.recipient, 200, 'recipient', 'المستلم'),
    control: input.control_terms === 'shipment' ? 'shipment' : 'delivery', need_date: dateOrNull(input.need_date, 'need_date', 'تاريخ الاحتياج'), notes: textOrNull(input.notes, 4000, 'notes', 'الملاحظات') };
}

export async function previewOrder(tx: Tx, c: Ctx, input: OrderInput) {
  requireRead(c);
  const h = await orderHeader(tx, c, input, null);
  const lines = await shapeLines(tx, c, input.lines, { date: h.date, header: h.header, forUse: true, unitDiscount: h.settings.unit_discount });
  const totals = totalsOf(lines);
  const sar = roundRatio((lines.reduce((s, l) => s + l.net + l.vat, 0n)) * (h.rate ?? RATE), RATE);
  return { lines: lines.map(shapedOut), totals, credit: await exposure(tx, c, h.party.id, sar), posts: 'لا قيد ولا ذمة ولا حجز من حفظ الأمر أو اعتماده' };
}

export async function saveOrder(tx: Tx, c: Ctx, input: OrderInput, id?: number) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf({ input, id });
  const again = await replayed(tx, c, 'sales_orders', requestId, hash);
  if (again) return readOrder(tx, c, again.id);
  let before: any = null;
  if (id) {
    before = await lockOrder(tx, c, id);
    if (!['draft', 'rejected', 'revision'].includes(before.status)) fail('الأمر معتمد؛ أنشئ إصدارًا معدلًا لتغييره', 409, { code: 'business_rule' });
  }
  const h = await orderHeader(tx, c, input, before);
  const lines = await shapeLines(tx, c, input.lines, { date: h.date, header: h.header, forUse: true, unitDiscount: h.settings.unit_discount });
  // a line taken from a quote keeps its source; the quote's remainder caps it (counting this order's own conversion)
  for (const [i, l] of lines.entries()) {
    if (!l.quote_line_id) continue;
    const { rows: [ql] } = await tx.query(
      `select l.*, q.root_id, q.party_id from sales_quote_lines l join sales_quotes q on q.id = l.quote_id where l.id = $1 and q.company_id = $2`, [l.quote_line_id, c.companyId]);
    if (!ql) bad(`lines.${i}.quote_line_id`, 'بند العرض غير موجود');
    if (ql.party_id !== h.party.id) bad(`lines.${i}.quote_line_id`, 'بند العرض لعميل آخر');
    if (ql.item_id !== l.item_id || (ql.unit_id ?? null) !== l.unit_id) fail('البند من عرض؛ استخدم مصدره الصحيح ولا تقطع رابطه', 409, { code: 'business_rule', field: `lines.${i}` });
    if (id) {
      const { rows: [cv] } = await tx.query(
        `select coalesce(sum(x.qty) filter (where not x.released and x.order_id <> $3), 0)::text as other from sales_quote_conversions x join sales_quote_lines ql on ql.id = x.quote_line_id
         join sales_quotes q on q.id = ql.quote_id where q.root_id = $1 and ql.line_key = $2`, [ql.root_id, ql.line_key, id]);
      if (l.qty > fromNumeric(ql.qty) - fromNumeric(ql.cancelled_qty) - fromNumeric(cv.other)) fail(`البند ${i + 1} يتجاوز متبقي عرض السعر`, 409, { code: 'insufficient_remaining' });
    }
  }
  // the same item twice is two lines with their own identity; nothing is matched by name (COM-T12)
  if (before) {
    const prog = await orderProgress(tx, c, [before.id]);
    const { rows: oldLines } = await tx.query('select id, item_id, unit_id from sales_order_lines where order_id = $1', [before.id]);
    for (const old of oldLines) {
      const p = prog.get(old.id)!;
      const used = p.executed > p.billed ? p.executed : p.billed;
      const kept = lines.find((l) => l.id === old.id);
      if ((used > 0n || p.reserved > 0n) && !kept) fail('السطر مستهلك؛ صحح المتبقي بإصدار جديد ولا تحذفه', 409, { code: 'business_rule' });
      if (kept && used > 0n && (kept.item_id !== old.item_id || kept.unit_id !== old.unit_id)) fail('لا يغير صنف أو وحدة سطر استهلكته حركة', 409, { code: 'business_rule' });
      if (kept && kept.qty < used + p.cancelled) fail(`الكمية المقترحة أقل من المستهلك (${dec8Text(used)}) في سطر ${kept.snapshot?.name_ar}`, 409, { code: 'business_rule' });
    }
    if (before.status === 'revision' && (before.party_id !== h.party.id || before.currency !== h.currency)) {
      const used = [...prog.values()].some((p) => p.executed > 0n || p.billed > 0n);
      if (used) fail('لا يمكن تغيير العميل أو العملة تحت فاتورة أو تسليم قائم', 409, { code: 'business_rule' });
    }
  }
  const values = [h.reference, h.date, h.party.id, h.branchId, h.repId, blank(input.quote_id) ? before?.quote_id ?? null : Number(input.quote_id),
    blank(input.quote_version) ? before?.quote_version ?? null : Number(input.quote_version), h.currency, (h.rate ?? RATE).toString(), h.terms,
    h.address ? JSON.stringify(h.address) : null, h.recipient, h.control, h.need_date, h.warehouseId, h.notes, h.header.toString()];
  let orderId: number;
  if (before) {
    await tx.query(
      `update sales_orders set reference=$2, date=$3, party_id=$4, branch_id=$5, rep_id=$6, quote_id=$7, quote_version=$8, currency=$9, rate=$10::bigint, terms_days=$11, address=$12,
         recipient=$13, control_terms=$14, need_date=$15, warehouse_id=$16, notes=$17, header_discount=$18::bigint, status = case when status = 'rejected' then 'draft' else status end,
         updated_at=now() where id = $1`, [before.id, ...values]);
    orderId = before.id;
  } else {
    const { rows: [o] } = await tx.query(
      `insert into sales_orders(company_id, reference, date, party_id, branch_id, rep_id, quote_id, quote_version, currency, rate, terms_days, address, recipient, control_terms,
         need_date, warehouse_id, notes, header_discount, request_id, request_hash, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::bigint,$11,$12,$13,$14,$15,$16,$17,$18::bigint,$19,$20,$21) returning id`, [c.companyId, ...values, requestId, hash, c.userId]);
    orderId = o.id;
  }
  // lines keep their identity: existing ids are updated in place, removed draft lines go, new lines are added
  const keep = lines.filter((l) => l.id).map((l) => l.id as number);
  await tx.query('delete from sales_order_lines where order_id = $1 and not (id = any($2::int[]))', [orderId, keep]);
  for (const [i, l] of lines.entries()) {
    const r = shapedRow(l);
    const vals = [r.kind, r.item_id, r.unit_id, r.unit_snapshot, r.item_snapshot, r.qty, r.base_metres, r.price, r.price_source, r.discount_type, r.discount_value, r.discount,
      r.header_share, r.tax_definition_id, r.tax_snapshot, r.tax_inclusive, r.net, r.vat, l.quote_line_id, r.need_date, l.warehouse_id, r.note];
    if (l.id) {
      const { rowCount } = await tx.query(
        `update sales_order_lines set line_no = $3, kind=$4, item_id=$5, unit_id=$6, unit_snapshot=$7, item_snapshot=$8, qty=$9, base_metres=$10, price=$11::bigint, price_source=$12,
           discount_type=$13, discount_value=$14::bigint, discount=$15::bigint, header_share=$16::bigint, tax_definition_id=$17, tax_snapshot=$18, tax_inclusive=$19, net=$20::bigint,
           vat=$21::bigint, quote_line_id=$22, need_date=$23, warehouse_id=$24, note=$25 where id = $1 and order_id = $2`, [l.id, orderId, 1000 + i, ...vals]);
      if (!rowCount) bad(`lines.${i}.id`, 'سطر الأمر غير موجود في هذا الأمر');
    } else {
      await tx.query(
        `insert into sales_order_lines(company_id, order_id, line_no, kind, item_id, unit_id, unit_snapshot, item_snapshot, qty, base_metres, price, price_source, discount_type,
           discount_value, discount, header_share, tax_definition_id, tax_snapshot, tax_inclusive, net, vat, quote_line_id, need_date, warehouse_id, note)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12,$13,$14::bigint,$15::bigint,$16::bigint,$17,$18,$19,$20::bigint,$21::bigint,$22,$23,$24,$25)`,
        [c.companyId, orderId, 1000 + i, ...vals]);
    }
  }
  await tx.query('update sales_order_lines set line_no = line_no - 1000 where order_id = $1 and line_no >= 1000', [orderId]);
  await closeDraft(tx, c, input.draft_id, 'order', orderId);
  await audit(tx, c, before ? 'order.update' : 'order.create', 'sales_order', orderId, { after: { reference: h.reference } });
  return readOrder(tx, c, orderId);
}

// ---- credit exposure (COM-08): receivables + recognised unbilled + approved orders not yet billed or delivered,
// each counted once. A zero limit means no uncovered credit; "unlimited" is a separate authorised flag.
export async function exposure(tx: Tx, c: Ctx, partyId: number, adding = 0n, exceptOrder?: number | null) {
  const { rows: [p] } = await tx.query('select credit_limit::text, credit_unlimited, credit_policy from parties where id = $1 and company_id = $2', [partyId, c.companyId]);
  const settings = await salesSettings(tx, c);
  const bal = await customerBalances(tx, c, partyId);
  let orders = 0n;
  const rows: { id: number; reference: string; remaining: string }[] = [];
  if (settings.credit_include_orders) {
    const { rows: os } = await tx.query(
      `select id, reference, rate::text from sales_orders where company_id = $1 and party_id = $2 and status = 'approved' and remainder_status = 'active' and id is distinct from $3`,
      [c.companyId, partyId, exceptOrder ?? null]);
    const prog = await orderProgress(tx, c, os.map((o) => o.id));
    const { rows: ls } = os.length ? await tx.query('select id, order_id, qty::text, net::text, vat::text from sales_order_lines where order_id = any($1::int[])', [os.map((o) => o.id)]) : { rows: [] as any[] };
    for (const o of os) {
      let left = 0n;
      for (const l of ls.filter((x) => x.order_id === o.id)) {
        const pr = prog.get(l.id)!;
        const open = pr.ordered - pr.cancelled - pr.billed - pr.deliveredUnbilled;
        if (open > 0n) left += roundRatio((BigInt(l.net) + BigInt(l.vat)) * open, pr.ordered);
      }
      const sar = roundRatio(left * BigInt(o.rate), RATE);
      if (sar > 0n) rows.push({ id: o.id, reference: o.reference, remaining: moneyText(sar) });
      orders += sar;
    }
  }
  const limit = BigInt(p?.credit_limit ?? 0);
  const total = bal.ar + bal.unbilled + orders;
  const after = total + adding;
  const over = p?.credit_unlimited ? 0n : after - limit;
  return {
    limit: moneyText(limit), unlimited: !!p?.credit_unlimited, policy: p?.credit_policy ?? settings.credit_policy, include_orders: settings.credit_include_orders,
    ar: moneyText(bal.ar), unbilled: moneyText(bal.unbilled), orders: moneyText(orders), order_rows: rows, overdue: moneyText(bal.overdue),
    advances: moneyText(bal.advance), credits: moneyText(bal.credit), exposure: moneyText(total), adding: moneyText(adding), after: moneyText(after),
    over: moneyText(over > 0n ? over : 0n), within: over <= 0n, read_at: new Date().toISOString(),
    note: 'المقدمات وحقوق الرد تُعرض ولا تُخصم من التعرض آليًا',
  };
}

// The credit decision for an operation that widens exposure; an approved exception lets exactly that much through.
export async function creditGate(tx: Tx, c: Ctx, a: { partyId: number; branchId: number; adding: bigint; orderId?: number | null; orderRevision?: number | null; date: string }) {
  const x = await exposure(tx, c, a.partyId, a.adding, a.orderId);
  if (x.within) return { status: 'accepted' as const, snapshot: x, exception: null };
  const over = money(x.over, 'over', 'over');
  const { rows: [ex] } = await tx.query(
    `select * from sales_exceptions where company_id = $1 and party_id = $2 and branch_id = $3 and kind = 'credit' and status = 'approved' and valid_until >= $4
       and used < uses and amount_limit >= $5::bigint and (order_id is null or (order_id = $6 and order_revision is not distinct from $7)) order by id limit 1 for update`,
    [c.companyId, a.partyId, a.branchId, a.date, over.toString(), a.orderId ?? null, a.orderRevision ?? null]);
  if (ex) {
    await tx.query('update sales_exceptions set used = used + 1 where id = $1', [ex.id]);
    return { status: 'override' as const, snapshot: { ...x, exception_id: ex.id }, exception: ex.id as number };
  }
  if (x.policy === 'warn') return { status: 'warning' as const, snapshot: x, exception: null };
  return fail(`تجاوز حد الائتمان بمبلغ ${x.over} ريال (الحد ${x.unlimited ? 'بلا حد' : x.limit}، التعرض بعد العملية ${x.after}); يلزم استثناء معتمد ساري`, 409, { code: 'business_rule', credit: x });
}

export async function creditCheck(tx: Tx, c: Ctx, q: { order_id?: unknown; party_id?: unknown; amount?: unknown }) {
  requireRead(c);
  if (!blank(q.order_id)) {
    const { rows: [o] } = await tx.query('select * from sales_orders where id = $1 and company_id = $2', [Number(q.order_id), c.companyId]);
    if (!o) fail('أمر البيع غير موجود', 404);
    const own = o.status === 'approved' ? 0n : await orderValueSar(tx, o);
    return exposure(tx, c, o.party_id, own, o.status === 'approved' ? null : o.id);
  }
  return exposure(tx, c, Number(q.party_id), blank(q.amount) ? 0n : money(q.amount, 'amount', 'المبلغ'));
}
async function orderValueSar(tx: Tx, o: any) {
  const { rows: [t] } = await tx.query('select coalesce(sum(net + vat), 0)::text as v from sales_order_lines where order_id = $1', [o.id]);
  return roundRatio(BigInt(t.v) * BigInt(o.rate), RATE);
}

export async function submitOrder(tx: Tx, c: Ctx, id: number) {
  requireWrite(c);
  const o = await lockOrder(tx, c, id);
  if (!['draft', 'revision'].includes(o.status)) fail('الإرسال للاعتماد لأمر مسودة', 409);
  const { rows: lines } = await tx.query('select 1 from sales_order_lines where order_id = $1', [id]);
  if (!lines.length) fail('أكمل البنود قبل الإرسال', 409);
  await tx.query(`update sales_orders set status = 'pending', updated_at = now() where id = $1`, [id]);
  await audit(tx, c, 'order.submit', 'sales_order', id, {});
  return readOrder(tx, c, id);
}

export async function approveOrder(tx: Tx, c: Ctx, id: number, input: { revision?: number } = {}) {
  requireWrite(c);
  const o = await lockOrder(tx, c, id);
  if (!['draft', 'pending', 'revision'].includes(o.status)) fail('الأمر معتمد أو مرفوض', 409, { code: 'business_rule' });
  if (input.revision != null && Number(input.revision) !== o.revision) fail('تغير الأمر، أعد المراجعة', 409, { code: 'stale_version' });
  const settings = await salesSettings(tx, c);
  if (settings.separate_approver && o.created_by === c.userId && !isManager(c)) fail('فصل المهام: يعتمد الأمر مستخدم غير منشئه', 403, { code: 'not_permitted' });
  if (settings.separate_approver && o.status !== 'pending') fail('أرسل الأمر للاعتماد أولًا', 409);
  const party = await customerFor(tx, c, o.party_id, { fresh: true, branchId: o.branch_id });
  if (o.currency !== 'SAR' && !o.rate) fail('أمر بعملة أجنبية بلا سعر صرف مرجعي يبقى ناقصًا', 409);
  const { rows: lines } = await tx.query('select * from sales_order_lines where order_id = $1 order by line_no', [id]);
  if (!lines.length) fail('أكمل بنود الأمر', 409);
  for (const l of lines) await saleTax(tx, c, l.tax_definition_id, day(o.date)!, 'lines');
  // a revised order adds only what it adds; an unchanged approval reads the whole commitment
  const value = await orderValueSar(tx, o);
  const gate = await creditGate(tx, c, { partyId: party.id, branchId: o.branch_id, adding: value, orderId: o.id, orderRevision: o.revision, date: day(o.date)! });
  const snapshot = { party: { id: party.id, name: party.name, reference: party.reference, terms_days: party.terms_days, billing: party.billing, currency: party.currency },
    lines: lines.map((l) => ({ id: l.id, price: l.price, discount: l.discount, net: l.net, vat: l.vat, price_source: l.price_source })) };
  await tx.query(`update sales_orders set status = 'approved', credit_status = $2, credit_snapshot = $3, approved_by = $4, approved_at = now(), snapshot = $5, updated_at = now() where id = $1`,
    [id, gate.status, JSON.stringify(gate.snapshot), c.userId, JSON.stringify(snapshot)]);
  await audit(tx, c, 'order.approve', 'sales_order', id, { after: { credit: gate.status, revision: o.revision } });
  return readOrder(tx, c, id);
}

export async function rejectOrder(tx: Tx, c: Ctx, id: number, input: { reason?: string }) {
  requireApprove(c, 'أمر البيع');
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب الرفض');
  const o = await lockOrder(tx, c, id);
  if (o.status !== 'pending') fail('الرفض لأمر بانتظار الاعتماد', 409);
  await tx.query(`update sales_orders set status = 'rejected', updated_at = now() where id = $1`, [id]);
  await audit(tx, c, 'order.reject', 'sales_order', id, { reason });
  return readOrder(tx, c, id);
}

// An approved order is changed by a new revision: the before image is kept, the revision is edited and re-approved.
export async function reviseOrder(tx: Tx, c: Ctx, id: number, input: { reason?: string }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 1000, 'reason', 'سبب التعديل');
  if (!reason) bad('reason', 'أدخل سبب التعديل');
  const o = await lockOrder(tx, c, id);
  if (o.status !== 'approved') fail('الإصدار المعدل لأمر معتمد', 409);
  if (o.remainder_status !== 'active') fail('أُلغي متبقي الأمر أو أُغلق', 409);
  const { rows: lines } = await tx.query('select * from sales_order_lines where order_id = $1', [id]);
  await tx.query('insert into sales_order_revisions(company_id, order_id, revision, before, reason, created_by) values ($1,$2,$3,$4,$5,$6)',
    [c.companyId, id, o.revision, JSON.stringify({ order: o, lines }), reason, c.userId]);
  await tx.query(`update sales_orders set status = 'revision', revision = revision + 1, updated_at = now() where id = $1`, [id]);
  await audit(tx, c, 'order.revise', 'sales_order', id, { reason, before: { revision: o.revision } });
  return readOrder(tx, c, id);
}

// Cancels what was neither executed nor billed, line by line, and frees the reservations of those lines. Never a
// reversal of an invoice, receipt, delivery or cost (COM-07).
export async function cancelOrderRemainder(tx: Tx, c: Ctx, id: number, input: { reason?: string; lines?: { order_line_id?: unknown; qty?: unknown }[] }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب إلغاء المتبقي');
  const o = await lockOrder(tx, c, id);
  if (o.status !== 'approved') fail('إلغاء المتبقي لأمر معتمد', 409);
  const prog = await orderProgress(tx, c, [id]);
  const chosen = input.lines?.length ? new Map(input.lines.map((l) => [Number(l.order_line_id), blank(l.qty) ? null : dec8(l.qty, 'qty', 'الكمية')])) : null;
  let any = false;
  const freed: number[] = [];
  for (const [lineId, p] of prog) {
    if (chosen && !chosen.has(lineId)) continue;
    const want = chosen?.get(lineId) ?? p.cancellable;
    if (want > p.cancellable) fail(`المتبقي القابل للإلغاء ${dec8Text(p.cancellable)} فقط`, 409, { code: 'insufficient_remaining' });
    if (want <= 0n) continue;
    any = true;
    await tx.query('update sales_order_lines set cancelled_qty = cancelled_qty + $2::numeric where id = $1', [lineId, dec8Text(want)]);
    const { rows: res } = await tx.query(`select id, metres - used - released as left from sales_reservations where order_line_id = $1 and metres - used - released > 0 for update`, [lineId]);
    for (const r of res) {
      await releaseReservationRows(tx, c, r.id, BigInt(r.left), `إلغاء متبقي الأمر: ${reason}`);
      freed.push(r.id);
    }
  }
  if (!any) fail('لا متبقي قابل للإلغاء؛ الجزء المنفذ أو المفوتر يصحح بمرتجع أو إشعار', 409, { code: 'insufficient_remaining' });
  const after = await orderProgress(tx, c, [id]);
  const closed = [...after.values()].every((p) => p.cancellable === 0n && p.remainingExec === 0n);
  await tx.query(`update sales_orders set remainder_status = $2, remainder_reason = $3, updated_at = now() where id = $1`, [id, closed ? 'cancelled' : 'active', reason]);
  await audit(tx, c, 'order.cancel_remainder', 'sales_order', id, { reason, after: { reservations: freed } });
  return { ...(await readOrder(tx, c, id)), released_reservations: freed };
}

// frees what a reservation still holds, on its rolls first-recorded first (used by order cancel and expiry)
export async function releaseReservationRows(tx: Tx, c: Ctx, reservationId: number, metres: bigint, reason: string) {
  const { rows } = await tx.query('select id, metres - used - released as left from sales_reservation_rolls where reservation_id = $1 and metres - used - released > 0 order by id for update', [reservationId]);
  let left = metres;
  for (const r of rows) {
    if (left <= 0n) break;
    const x = BigInt(r.left) < left ? BigInt(r.left) : left;
    await tx.query('update sales_reservation_rolls set released = released + $2::bigint where id = $1', [r.id, x.toString()]);
    left -= x;
  }
  await tx.query('update sales_reservations set released = released + $2::bigint where id = $1', [reservationId, (metres - left).toString()]);
  await tx.query(`insert into sales_reservation_events(company_id, reservation_id, kind, metres, reason, created_by) values ($1,$2,'release',$3::bigint,$4,$5)`,
    [c.companyId, reservationId, (metres - left).toString(), reason, c.userId]);
}

export async function readOrder(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [o] } = await tx.query(
    `select o.*, p.name as party_name, p.reference as party_reference, b.name as branch_name, r.name as rep_name, w.name as warehouse_name, q.reference as quote_reference
     from sales_orders o left join parties p on p.id = o.party_id left join branches b on b.id = o.branch_id left join sales_reps r on r.id = o.rep_id
     left join warehouses w on w.id = o.warehouse_id left join sales_quotes q on q.id = o.quote_id where o.id = $1 and o.company_id = $2`, [id, c.companyId]);
  if (!o) fail('أمر البيع غير موجود', 404);
  const { rows: lines } = await tx.query('select * from sales_order_lines where order_id = $1 order by line_no', [id]);
  const prog = await orderProgress(tx, c, [id]);
  const shaped = lines.map((l) => {
    const p = prog.get(l.id)!;
    return { ...lineOut(l), progress: { ordered: dec8Text(p.ordered), reserved: dec8Text(p.reserved), dispatched: dec8Text(p.dispatched), delivered: dec8Text(p.delivered),
      billed: dec8Text(p.billed), returned: dec8Text(p.returned), cancelled: dec8Text(p.cancelled), remaining_exec: dec8Text(p.remainingExec), remaining_bill: dec8Text(p.remainingBill),
      cancellable: dec8Text(p.cancellable), delivered_unbilled: dec8Text(p.deliveredUnbilled) } };
  });
  const ps = [...prog.values()];
  const all = (f: (p: LineProgress) => boolean) => ps.length > 0 && ps.every(f);
  const some = (f: (p: LineProgress) => boolean) => ps.some(f);
  const execution = some((p) => p.delivered > 0n) ? (all((p) => p.remainingExec === 0n && p.delivered + p.cancelled >= p.ordered) ? 'delivered' : 'partially_delivered')
    : some((p) => p.executed > 0n) ? (all((p) => p.remainingExec === 0n) ? 'dispatched' : 'partially_dispatched') : some((p) => p.reserved > 0n) ? 'reserved' : 'none';
  const billing = some((p) => p.billed > 0n) ? (all((p) => p.remainingBill === 0n) ? 'billed' : 'partial') : 'none';
  const { rows: docs } = await tx.query(
    `select * from (
       select 'reservation' as type, id, reference as number, date from sales_reservations where order_id = $1
       union all select 'dispatch', id, reference, date from sales_dispatches where order_id = $1 or id in (select dispatch_id from sales_dispatch_lines where order_line_id in (select id from sales_order_lines where order_id = $1))
       union all select 'delivery', p.id, p.reference, p.date from sales_delivery_parts p where p.id in (select part_id from sales_delivery_lines where order_line_id in (select id from sales_order_lines where order_id = $1))
       union all select 'invoice', d.id, d.number::text, d.date from sal_documents d where d.id in (select document_id from sales_invoice_lines where order_line_id in (select id from sales_order_lines where order_id = $1))
       union all select 'return', r.id, r.reference, r.date from sales_returns r where r.id in (select return_id from sales_return_lines x left join sales_invoice_lines i on i.id = x.invoice_line_id
         left join sales_delivery_lines dl on dl.id = x.delivery_line_id where coalesce(i.order_line_id, dl.order_line_id) in (select id from sales_order_lines where order_id = $1))
     ) x order by date, id`, [id]);
  const { rows: exceptions } = await tx.query('select * from sales_exceptions where order_id = $1 order by id', [id]);
  const { rows: revisions } = await tx.query('select revision, reason, created_at from sales_order_revisions where order_id = $1 order by revision', [id]);
  const net = lines.reduce((s, l) => s + BigInt(l.net), 0n), vat = lines.reduce((s, l) => s + BigInt(l.vat), 0n);
  const approved = o.status === 'approved' && o.remainder_status === 'active';
  const fabricExec = shaped.some((l) => l.kind === 'fabric' && fromNumeric(l.progress.remaining_exec) > 0n);
  const why = (ok: boolean, msg: string) => (ok ? null : msg);
  return {
    order: { ...o, date: day(o.date), need_date: day(o.need_date), rate: rateText(BigInt(o.rate)), header_discount: moneyText(BigInt(o.header_discount)),
      net: moneyText(net), vat: moneyText(vat), total: moneyText(net + vat), execution, billing, label: 'أمر بيع — ليس فاتورة ضريبية' },
    lines: shaped, totals: storedTotals(lines), documents: docs.map((d) => ({ ...d, date: day(d.date) })), exceptions: exceptions.map((e) => ({ ...e, amount_limit: moneyText(BigInt(e.amount_limit)), valid_until: day(e.valid_until) })),
    revisions,
    can: {
      edit: why(['draft', 'rejected', 'revision'].includes(o.status), 'الأمر معتمد؛ أنشئ إصدارًا معدلًا'),
      submit: why(['draft', 'revision'].includes(o.status), 'الأمر ليس مسودة'),
      approve: why(['draft', 'pending', 'revision'].includes(o.status), 'الأمر معتمد أو مرفوض'),
      revise: why(approved, 'الإصدار المعدل لأمر معتمد نشط'),
      reserve: why(approved && fabricExec, !approved ? 'الأمر غير معتمد' : 'لا قماش قابل للحجز'),
      dispatch: why(approved && fabricExec, !approved ? 'الأمر غير معتمد' : 'لا رصيد تنفيذ'),
      invoice: why(approved && shaped.some((l) => fromNumeric(l.progress.remaining_bill) > 0n), !approved ? 'الأمر غير معتمد' : 'الأمر مفوتر بالكامل'),
      cancel_remainder: why(approved && ps.some((p) => p.cancellable > 0n), 'لا متبقي قابل للإلغاء'),
    },
  };
}

export async function listOrders(tx: Tx, c: Ctx, q: { q?: string; status?: string; party_id?: string; branch_id?: string; from?: string; to?: string; billing?: string; execution?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select o.id, o.reference, o.revision, o.date, o.status, o.credit_status, o.remainder_status, o.currency, o.party_id, p.name as party_name, b.name as branch_name, r.name as rep_name,
       (select coalesce(sum(l.net + l.vat), 0) from sales_order_lines l where l.order_id = o.id)::text as total
     from sales_orders o left join parties p on p.id = o.party_id left join branches b on b.id = o.branch_id left join sales_reps r on r.id = o.rep_id
     where o.company_id = $1 and ($2::text is null or o.reference ilike $2 or p.name ilike $2) and ($3::text is null or o.status = $3)
       and ($4::int is null or o.party_id = $4) and ($5::int is null or o.branch_id = $5) and ($6::date is null or o.date >= $6) and ($7::date is null or o.date <= $7)
     order by o.date desc, o.id desc limit ${cap(300)}`,
    [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.status || null, q.party_id ? Number(q.party_id) : null, q.branch_id ? Number(q.branch_id) : null, q.from || null, q.to || null]);
  const prog = await orderProgress(tx, c, rows.map((r) => r.id));
  const { rows: ls } = rows.length ? await tx.query('select id, order_id from sales_order_lines where order_id = any($1::int[])', [rows.map((r) => r.id)]) : { rows: [] as any[] };
  const out = rows.map((r) => {
    const ps = ls.filter((l) => l.order_id === r.id).map((l) => prog.get(l.id)!);
    const billing = ps.some((p) => p.billed > 0n) ? (ps.every((p) => p.remainingBill === 0n) ? 'billed' : 'partial') : 'none';
    const execution = ps.some((p) => p.executed > 0n) ? (ps.every((p) => p.remainingExec === 0n) ? 'done' : 'partial') : ps.some((p) => p.reserved > 0n) ? 'reserved' : 'none';
    return { ...r, date: day(r.date), total: moneyText(BigInt(r.total)), billing, execution };
  });
  return out.filter((r) => (!q.billing || r.billing === q.billing) && (!q.execution || r.execution === q.execution));
}

// ---- commercial exceptions (COM-08, COM-14.4)
export async function requestException(tx: Tx, c: Ctx, input: { order_id?: unknown; party_id?: unknown; branch_id?: unknown; kind?: string; amount_limit?: unknown; valid_until?: string; uses?: unknown; reason?: string }) {
  requireWrite(c);
  const kind = ['credit', 'price', 'discount'].includes(String(input.kind)) ? String(input.kind) : bad('kind', 'نوع الاستثناء: ائتمان أو سعر أو خصم');
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سببًا وحدًا ومدة');
  const limit = money(input.amount_limit, 'amount_limit', 'المبلغ الأقصى', { positive: true });
  const until = dateOf(input.valid_until, 'valid_until', 'صالح حتى');
  if (until < today()) bad('valid_until', 'المدة منتهية');
  const uses = blank(input.uses) ? 1 : Number(input.uses);
  if (!Number.isInteger(uses) || uses < 1 || uses > 100) bad('uses', 'عدد مرات الاستخدام من 1 إلى 100');
  let order: any = null;
  if (!blank(input.order_id)) order = await lockOrder(tx, c, Number(input.order_id));
  const partyId = order?.party_id ?? (await customerFor(tx, c, input.party_id, { fresh: false })).id;
  const branchId = order?.branch_id ?? await branchFor(tx, c, input.branch_id);
  const { rows: [e] } = await tx.query(
    `insert into sales_exceptions(company_id, party_id, branch_id, order_id, order_revision, kind, amount_limit, valid_until, uses, reason, requested_by)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$8,$9,$10,$11) returning *`,
    [c.companyId, partyId, branchId, order?.id ?? null, order?.revision ?? null, kind, limit.toString(), until, uses, reason, c.userId]);
  await audit(tx, c, 'exception.request', 'sales_exception', e.id, { reason });
  return { ...e, amount_limit: moneyText(BigInt(e.amount_limit)), valid_until: day(e.valid_until) };
}
export async function decideException(tx: Tx, c: Ctx, id: number, input: { approve?: boolean; reason?: string }) {
  requireApprove(c, 'الاستثناء التجاري');
  const { rows: [e] } = await tx.query('select * from sales_exceptions where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!e) fail('الطلب غير موجود', 404);
  if (e.status !== 'requested') fail('سبق البت في الطلب', 409);
  const settings = await salesSettings(tx, c);
  if (settings.separate_approver && e.requested_by === c.userId) fail('فصل المهام: يعتمد الطلب مستخدم غير طالبه', 403, { code: 'not_permitted' });
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!input.approve && !reason) bad('reason', 'أدخل سبب رفض الاستثناء');
  await tx.query('update sales_exceptions set status = $2, decision_reason = $3, decided_by = $4, decided_at = now() where id = $1', [id, input.approve ? 'approved' : 'rejected', reason, c.userId]);
  await audit(tx, c, input.approve ? 'exception.approve' : 'exception.reject', 'sales_exception', id, { reason });
  const { rows: [out] } = await tx.query('select * from sales_exceptions where id = $1', [id]);
  return { ...out, amount_limit: moneyText(BigInt(out.amount_limit)), valid_until: day(out.valid_until) };
}
export async function listExceptions(tx: Tx, c: Ctx, q: { status?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select e.*, p.name as party_name, o.reference as order_reference, b.name as branch_name, u.full_name as requested_by_name, d.full_name as decided_by_name
     from sales_exceptions e join parties p on p.id = e.party_id left join sales_orders o on o.id = e.order_id left join branches b on b.id = e.branch_id
     left join users u on u.id = e.requested_by left join users d on d.id = e.decided_by
     where e.company_id = $1 and ($2::text is null or e.status = $2) order by e.id desc limit ${cap(300)}`, [c.companyId, q.status || null]);
  return rows.map((e) => ({ ...e, amount_limit: moneyText(BigInt(e.amount_limit)), valid_until: day(e.valid_until), expired: day(e.valid_until)! < today() }));
}

// ================================================================ representatives and commission plans (COM-09, COM-13.5)

export async function repFor(tx: Tx, c: Ctx, id: number, fresh: boolean) {
  const { rows: [r] } = await tx.query('select * from sales_reps where id = $1 and company_id = $2', [id, c.companyId]);
  if (!r) bad('rep_id', 'المندوب غير موجود');
  if (fresh && r.status !== 'active') bad('rep_id', 'المندوب موقوف لإسناد تعاملات جديدة');
  return r;
}

export async function saveRep(tx: Tx, c: Ctx, input: { code?: string; name?: string; kind?: string; branch_access?: string; branch_ids?: number[]; valid_from?: string; custody_account_id?: unknown;
  plan_root_id?: unknown; phone?: string; email?: string; notes?: string; version?: number; draft_id?: unknown }, id?: number) {
  requireWrite(c);
  const name = textOrNull(input.name, 200, 'name', 'اسم المندوب');
  if (!name) bad('name', 'أكمل اسم المندوب');
  const kind = input.kind === 'external' ? 'external' : 'employee';
  const code = textOrNull(input.code, 30, 'code', 'رمز المندوب') ?? await nextRef(tx, c, 'REP');
  const { rows: [dup] } = await tx.query('select id from sales_reps where company_id = $1 and upper(btrim(code)) = upper(btrim($2)) and id is distinct from $3', [c.companyId, code, id ?? null]);
  if (dup) bad('code', 'رمز المندوب مستخدم', 'duplicate');
  const access = input.branch_access === 'selected' ? 'selected' : 'all';
  const branches = (input.branch_ids ?? []).map(Number);
  if (access === 'selected' && !branches.length) bad('branch_ids', 'اختر فرعًا واحدًا على الأقل');
  // the custody pot is a real posting account the rep holds company cash in; none is invented (COM-13.5)
  const custody = blank(input.custody_account_id) ? null : Number(input.custody_account_id);
  if (custody) {
    const { rows: [a] } = await tx.query('select id from accounts where id = $1 and company_id = $2 and not is_group and deleted_at is null', [custody, c.companyId]);
    if (!a) bad('custody_account_id', 'وعاء العهدة ليس حساب ترحيل');
  }
  const plan = blank(input.plan_root_id) ? null : Number(input.plan_root_id);
  if (plan) {
    const { rows: [p] } = await tx.query(`select id from commission_plans where company_id = $1 and coalesce(root_id, id) = $2 and status = 'approved'`, [c.companyId, plan]);
    if (!p) bad('plan_root_id', 'خطة العمولة غير معتمدة');
  }
  let row: any;
  const vals = [code, name, kind, access, dateOrNull(input.valid_from, 'valid_from', 'السريان') ?? today(), custody, plan, textOrNull(input.phone, 40, 'phone', 'الجوال'),
    textOrNull(input.email, 200, 'email', 'البريد'), textOrNull(input.notes, 2000, 'notes', 'الملاحظات')];
  if (id) {
    const { rows: [r] } = await tx.query('select * from sales_reps where id = $1 and company_id = $2 for update', [id, c.companyId]);
    if (!r) fail('المندوب غير موجود', 404);
    if (input.version != null && Number(input.version) !== r.version) fail('تغيرت بطاقة المندوب، أعد تحميلها', 409, { code: 'stale_version' });
    ({ rows: [row] } = await tx.query(
      `update sales_reps set code=$2, name=$3, kind=$4, branch_access=$5, valid_from=$6, custody_account_id=$7, plan_root_id=$8, phone=$9, email=$10, notes=$11, version = version + 1, updated_at = now()
       where id = $1 returning *`, [id, ...vals]));
  } else {
    ({ rows: [row] } = await tx.query(
      `insert into sales_reps(company_id, code, name, kind, branch_access, valid_from, custody_account_id, plan_root_id, phone, email, notes, created_by, branch_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`, [c.companyId, ...vals, c.userId, access === 'selected' ? branches[0] : null]));
  }
  await tx.query('delete from sales_rep_branches where rep_id = $1', [row.id]);
  if (access === 'selected') for (const b of new Set(branches)) await tx.query('insert into sales_rep_branches(company_id, rep_id, branch_id) values ($1,$2,$3)', [c.companyId, row.id, b]);
  await closeDraft(tx, c, input.draft_id, 'rep', row.id);
  await audit(tx, c, id ? 'rep.update' : 'rep.create', 'sales_rep', row.id, { after: { code, name } });
  return readRep(tx, c, row.id);
}

export async function setRepStatus(tx: Tx, c: Ctx, id: number, input: { action?: string; reason?: string }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', input.action === 'stop' ? 'أدخل سبب إيقاف المندوب' : 'أدخل سبب إعادة التفعيل');
  const status = input.action === 'stop' ? 'stopped' : 'active';
  const { rowCount } = await tx.query('update sales_reps set status = $3, stop_reason = $4, version = version + 1, updated_at = now() where id = $1 and company_id = $2', [id, c.companyId, status, status === 'stopped' ? reason : null]);
  if (!rowCount) fail('المندوب غير موجود', 404);
  await audit(tx, c, `rep.${input.action}`, 'sales_rep', id, { reason });
  return readRep(tx, c, id);
}

export async function readRep(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [r] } = await tx.query(
    `select r.*, d.code as custody_code, d.name as custody_name from sales_reps r left join account_definitions d on d.account_id = r.custody_account_id and d.valid_to is null
     where r.id = $1 and r.company_id = $2`, [id, c.companyId]);
  if (!r) fail('المندوب غير موجود', 404);
  const { rows: branches } = await tx.query('select branch_id from sales_rep_branches where rep_id = $1', [id]);
  const { rows: [custody] } = await tx.query(
    `select coalesce(sum(amount) filter (where kind in ('receipt','transfer_in')), 0)::text as received, coalesce(-sum(amount) filter (where kind in ('deposit','transfer_out')), 0)::text as deposited,
       coalesce(sum(amount), 0)::text as held from sales_custody where rep_id = $1`, [id]);
  const { rows: [sales] } = await tx.query(
    `select coalesce(sum((payload->>'net_h')::bigint) filter (where kind = 'invoice'), 0)::text as revenue, count(*) filter (where kind = 'invoice')::int as invoices
     from sal_documents where company_id = $1 and (payload->>'rep_id')::int = $2`, [c.companyId, id]);
  const { rows: [com] } = await tx.query(
    `select coalesce(sum(amount), 0)::text as accrued, coalesce(sum(paid), 0)::text as paid from commission_accruals where rep_id = $1`, [id]);
  const { rows: quotes } = await tx.query(`select count(*)::int as n from sales_quotes where rep_id = $1 and status <> 'superseded'`, [id]);
  const { rows: orders } = await tx.query(`select count(*)::int as n from sales_orders where rep_id = $1`, [id]);
  return {
    rep: { ...r, valid_from: day(r.valid_from), branch_ids: branches.map((b) => b.branch_id) },
    dashboard: { quotes: quotes[0].n, orders: orders[0].n, invoices: sales.invoices, revenue: moneyText(BigInt(sales.revenue)),
      custody_received: moneyText(BigInt(custody.received)), custody_deposited: moneyText(BigInt(custody.deposited)), custody_held: moneyText(BigInt(custody.held)),
      commission_accrued: moneyText(BigInt(com.accrued)), commission_paid: moneyText(BigInt(com.paid)), commission_open: moneyText(BigInt(com.accrued) - BigInt(com.paid)) },
  };
}

export async function listReps(tx: Tx, c: Ctx, q: { q?: string; status?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select r.id, r.code, r.name, r.kind, r.status, r.branch_access, r.custody_account_id, r.plan_root_id, p.code as plan_code,
       (select coalesce(sum(amount), 0) from sales_custody x where x.rep_id = r.id)::text as custody,
       (select coalesce(sum(amount - paid), 0) from commission_accruals a where a.rep_id = r.id)::text as commission
     from sales_reps r left join commission_plans p on p.id = r.plan_root_id
     where r.company_id = $1 and ($2::text is null or r.name ilike $2 or r.code ilike $2) and ($3::text is null or r.status = $3) order by r.name`,
    [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.status || null]);
  return rows.map((r) => ({ ...r, custody: moneyText(BigInt(r.custody)), commission: moneyText(BigInt(r.commission)) }));
}

export async function savePlan(tx: Tx, c: Ctx, input: { code?: string; name?: string; basis?: string; rate?: unknown; tiers?: any[]; valid_from?: string; valid_to?: string;
  include_services?: boolean; clawback?: boolean; draft_id?: unknown }, id?: number) {
  requireWrite(c);
  const code = textOrNull(input.code, 40, 'code', 'رمز الخطة') ?? await nextRef(tx, c, 'CP');
  const name = textOrNull(input.name, 200, 'name', 'اسم الخطة');
  if (!name) bad('name', 'أدخل اسم الخطة');
  const basis = blank(input.basis) ? null : ['revenue', 'collection', 'margin'].includes(String(input.basis)) ? String(input.basis) : bad('basis', 'أساس العمولة: إيراد محقق أو تحصيل أو هامش');
  const rate = blank(input.rate) ? null : percentBp(input.rate, 'rate', 'نسبة العمولة');
  const tiers = (input.tiers ?? []).map((t: any, i: number) => ({ from: money(t.from ?? '0', `tiers.${i}.from`, 'بداية الشريحة').toString(), rate_bp: percentBp(t.rate, `tiers.${i}.rate`, 'نسبة الشريحة') }));
  const from = dateOrNull(input.valid_from, 'valid_from', 'بداية السريان'), to = dateOrNull(input.valid_to, 'valid_to', 'نهاية السريان');
  if (from && to && to < from) bad('valid_to', 'النهاية لا تسبق البداية');
  const vals = [code, name, basis, rate, JSON.stringify(tiers), from, to, input.include_services !== false, input.clawback !== false];
  let row: any;
  if (id) {
    const { rows: [p] } = await tx.query('select * from commission_plans where id = $1 and company_id = $2 for update', [id, c.companyId]);
    if (!p) fail('الخطة غير موجودة', 404);
    if (p.status !== 'draft') fail('لا تعدل خطة معتمدة؛ أنشئ إصدارًا جديدًا', 409);
    ({ rows: [row] } = await tx.query(
      `update commission_plans set code=$2, name=$3, basis=$4, rate_bp=$5, tiers=$6, valid_from=$7, valid_to=$8, include_services=$9, clawback=$10 where id = $1 returning *`, [id, ...vals]));
  } else {
    ({ rows: [row] } = await tx.query(
      `insert into commission_plans(company_id, code, name, basis, rate_bp, tiers, valid_from, valid_to, include_services, clawback, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`, [c.companyId, ...vals, c.userId]));
  }
  await closeDraft(tx, c, input.draft_id, 'plan', row.id);
  return planOut(row);
}
const planOut = (p: any) => ({ ...p, rate: p.rate_bp == null ? null : bpText(p.rate_bp), valid_from: day(p.valid_from), valid_to: day(p.valid_to),
  tiers: (p.tiers ?? []).map((t: any) => ({ from: moneyText(BigInt(t.from)), rate: bpText(t.rate_bp) })) });

export async function approvePlan(tx: Tx, c: Ctx, id: number) {
  requireApprove(c, 'خطة العمولة');
  const { rows: [p] } = await tx.query('select * from commission_plans where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!p) fail('الخطة غير موجودة', 404);
  if (p.status !== 'draft') fail('الخطة معتمدة أو موقوفة', 409);
  if (!p.basis || (p.rate_bp == null && !(p.tiers ?? []).length) || !p.valid_from) fail('أكمل شروط الخطة: الأساس والنسبة والسريان', 409, { code: 'business_rule' });
  await tx.query(`update commission_plans set status = 'stopped' where company_id = $1 and coalesce(root_id, id) = $2 and status = 'approved'`, [c.companyId, p.root_id ?? p.id]);
  await tx.query(`update commission_plans set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [id, c.userId]);
  const { rows: [out] } = await tx.query('select * from commission_plans where id = $1', [id]);
  return planOut(out);
}
export async function newPlanVersion(tx: Tx, c: Ctx, id: number, input: { reason?: string }) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب الإصدار الجديد');
  const { rows: [p] } = await tx.query('select * from commission_plans where id = $1 and company_id = $2', [id, c.companyId]);
  if (!p) fail('الخطة غير موجودة', 404);
  const root = p.root_id ?? p.id;
  const { rows: [{ v }] } = await tx.query('select max(version) as v from commission_plans where company_id = $1 and coalesce(root_id, id) = $2', [c.companyId, root]);
  const { rows: [made] } = await tx.query(
    `insert into commission_plans(company_id, root_id, version, code, name, basis, rate_bp, tiers, valid_from, valid_to, include_services, clawback, reason, created_by)
     select company_id, $2, $3, code, name, basis, rate_bp, tiers, valid_from, valid_to, include_services, clawback, $4, $5 from commission_plans where id = $1 returning *`,
    [id, root, Number(v) + 1, reason, c.userId]);
  return planOut(made);
}
export async function listPlans(tx: Tx, c: Ctx) {
  requireRead(c);
  const { rows } = await tx.query('select * from commission_plans where company_id = $1 order by code, version desc', [c.companyId]);
  return rows.map(planOut);
}
// the rate a plan gives a basis amount: its flat rate, or the highest tier the amount reaches
export function planRate(plan: any, basis: bigint) {
  const tiers = (plan.tiers ?? []).map((t: any) => ({ from: BigInt(t.from), bp: BigInt(t.rate_bp) })).sort((a: any, b: any) => (a.from < b.from ? -1 : 1));
  let bp = plan.rate_bp == null ? 0n : BigInt(plan.rate_bp);
  for (const t of tiers) if (basis >= t.from) bp = t.bp;
  return bp;
}
export const commissionOf = (plan: any, basis: bigint) => roundRatio(basis * planRate(plan, basis), 10_000n);

// ================================================================ sales settings and account roles

export async function readSalesSettings(tx: Tx, c: Ctx) {
  requireRead(c);
  const s = await salesSettings(tx, c);
  const { rows: bound } = await tx.query(
    `select b.role_key, b.account_id, b.effective_from, d.code, d.name from account_role_bindings b left join account_definitions d on d.account_id = b.account_id and d.valid_to is null
     where b.company_id = $1 and b.role_key like 'sales.%' and b.effective_to is null order by b.role_key, b.effective_from desc`, [c.companyId]);
  const roles = [];
  for (const [key, name] of Object.entries(SALES_ROLE_NAMES)) {
    const b = bound.find((r) => r.role_key === `sales.${key}`);
    let resolved: { id: number; code: string; name: string } | null = null;
    try {
      const id = await salesAccount(tx, c, key, today());
      const { rows: [d] } = await tx.query('select code, name from account_definitions where account_id = $1 and valid_to is null', [id]);
      resolved = { id, code: d?.code, name: d?.name };
    } catch { resolved = null; }
    roles.push({ key, name, bound: b ? { account_id: b.account_id, code: b.code, name: b.name, from: day(b.effective_from) } : null, resolved, ready: !!resolved });
  }
  return { settings: s, roles, can: { manage: isManager(c) } };
}

export async function saveSalesSettings(tx: Tx, c: Ctx, input: any) {
  if (!isManager(c)) fail('إعدادات المبيعات لمدير الشركة', 403);
  const s = await salesSettings(tx, c);
  const policy = input.credit_policy === 'warn' ? 'warn' : input.credit_policy === 'block' ? 'block' : s.credit_policy;
  const n = (v: unknown, d: number, field: string) => { if (blank(v)) return d; const x = Number(v); if (!Number.isInteger(x) || x < 0 || x > 3650) bad(field, 'عدد أيام من 0 إلى 3650'); return x; };
  const b = (v: unknown, d: boolean) => (v === undefined ? d : !!v);
  await tx.query(
    `insert into sales_settings(company_id, credit_policy, credit_include_orders, quote_days, payment_days, allow_negative, unit_discount, separate_approver, updated_by, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) on conflict (company_id) do update set credit_policy = excluded.credit_policy, credit_include_orders = excluded.credit_include_orders,
       quote_days = excluded.quote_days, payment_days = excluded.payment_days, allow_negative = excluded.allow_negative, unit_discount = excluded.unit_discount,
       separate_approver = excluded.separate_approver, updated_by = excluded.updated_by, updated_at = now()`,
    [c.companyId, policy, b(input.credit_include_orders, s.credit_include_orders), n(input.quote_days, s.quote_days, 'quote_days'), n(input.payment_days, s.payment_days, 'payment_days'),
      b(input.allow_negative, s.allow_negative), b(input.unit_discount, s.unit_discount), b(input.separate_approver, s.separate_approver), c.userId]);
  await audit(tx, c, 'sales.settings', 'company', c.companyId, { before: s, after: input });
  return readSalesSettings(tx, c);
}

// a dated binding of a sales role to a posting account; history keeps its account
export async function bindSalesRole(tx: Tx, c: Ctx, input: { role_key?: string; account_id?: unknown; date?: string }) {
  if (!isManager(c)) fail('ربط الحسابات لمدير الشركة', 403);
  const key = String(input.role_key ?? '');
  if (!SALES_ROLE_NAMES[key]) bad('role_key', 'دور الحساب غير معروف');
  const id = Number(input.account_id);
  const { rows: [a] } = await tx.query('select id from accounts where id = $1 and company_id = $2 and not is_group and deleted_at is null', [id, c.companyId]);
  if (!a) bad('account_id', 'الحساب ليس حساب ترحيل في هذه الشركة');
  const from = dateOf(input.date ?? today(), 'date', 'تاريخ السريان');
  await tx.query(`update account_role_bindings set effective_to = ($3::date - 1) where company_id = $1 and role_key = $2 and effective_to is null and effective_from < $3`, [c.companyId, `sales.${key}`, from]);
  await tx.query(`insert into account_role_bindings(company_id, role_key, account_id, effective_from) values ($1,$2,$3,$4)
    on conflict (company_id, role_key, effective_from) do update set account_id = excluded.account_id`, [c.companyId, `sales.${key}`, id, from]);
  await audit(tx, c, 'sales.role_bind', 'account', id, { after: { role: key, from } });
  return readSalesSettings(tx, c);
}

// What the sales screens choose from: sale treatments in force, sellable cards, customers, reps, payment accounts.
export async function salesOptions(tx: Tx, c: Ctx, on?: string) {
  requireRead(c);
  const date = on && /^\d{4}-\d{2}-\d{2}$/.test(on) ? on : today();
  const { rows: taxes } = await tx.query(
    `select d.id, d.code, d.category, v.name_ar, v.rate::text as rate, v.reason_required from tax_definitions d
     join lateral (select * from tax_definition_versions v where v.definition_id = d.id and v.effective_from <= $2::date order by v.effective_from desc limit 1) v on true
     where d.company_id = $1 and d.active and v.for_sale order by d.id`, [c.companyId, date]);
  const { rows: items } = await tx.query(
    `select i.id, i.kind, i.code as sku, i.name_ar, i.sale_tax_id, i.service_unit, i.service_sale_price::text as service_price,
       (select json_agg(json_build_object('id', u.id, 'key', u.key, 'name_ar', u.name_ar, 'conversion', u.conversion, 'factor', u.factor::text, 'decimals', u.decimals) order by u.id)
        from item_unit_profiles p join units u on u.id = any(p.allowed_unit_ids) where p.item_id = i.id) as units
     from items i where i.company_id = $1 and i.active and i.sellable order by i.code`, [c.companyId]);
  const { rows: units } = await tx.query(`select id, key, name_ar, conversion, factor::text, decimals from units where company_id = $1 and active order by id`, [c.companyId]);
  const fallback = units.filter((u) => ['metre', 'yard', 'roll'].includes(u.key));
  const { rows: customers } = await tx.query(
    `select id, reference, name, currency, stopped, rep_id, terms_days, price_list_id from parties where company_id = $1 and kind = 'customer' order by name`, [c.companyId]);
  const { rows: reps } = await tx.query(`select id, code, name, status, custody_account_id from sales_reps where company_id = $1 order by name`, [c.companyId]);
  const { rows: payment } = await tx.query(
    `select a.id, d.code, d.name, a.branch_id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and not a.is_group and a.deleted_at is null and (d.code like '111%' or d.code like '1101%') order by d.code`, [c.companyId]);
  const { rows: currencies } = await tx.query(`select code from currencies where company_id = $1 and status = 'active' order by code`, [c.companyId]).catch(() => ({ rows: [] as any[] }));
  return { date, taxes, items: items.map((i) => ({ ...i, units: i.kind === 'service' ? [] : (i.units ?? fallback) })), customers, reps, payment,
    currencies: ['SAR', ...currencies.map((x) => x.code).filter((x) => x !== 'SAR')], settings: await salesSettings(tx, c) };
}

// The quote in the printed layout (PDF): company, customer or prospect, lines with their tax, totals, validity and terms.
export async function quotePrint(tx: Tx, c: Ctx, id: number) {
  const r: any = await readQuote(tx, c, id);
  const q = r.quote;
  const n = (v: unknown) => Number(v ?? 0) || 0;
  const lines = r.lines.filter((l: any) => l.alternative_of == null).map((l: any) => ({ item_name: l.item_name, item_code: l.item_code, unit_name: l.unit_name, qty: n(l.qty),
    price: n(l.price), discount: n(l.discount) + n(l.header_share), net: n(l.net), vat_rate_pct: n(l.tax_snapshot?.rate), vat: n(l.vat) }));
  return { reference: q.reference, version: q.version, date: q.date, valid_until: q.valid_until, currency: q.currency, party_name: q.party_name ?? q.prospect?.name ?? '—',
    contact: q.prospect?.contact ?? null, rep_name: q.rep_name, payment_terms: q.payment_terms, delivery_terms: q.delivery_terms, notes: q.notes, terms_days: q.terms_days,
    lines, discount: lines.reduce((s: number, l: any) => s + l.discount, 0), net: n(q.net), vat: n(q.vat), total: n(q.total) };
}
