import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate, today } from '../core/audit.ts';
import { pageOf } from '../core/paging.ts';
import { postingAccounts, type Acc } from './suppliers.ts';

// Settings → taxes and withholding → VAT settings (handoff v1.0, 2026-10-18). A definition keeps its code, category
// and mechanism for life; name, rate, usage, reason rule and the two accounts live in dated versions that are never
// rewritten. Saving settings posts nothing and recalculates no document. Return settlement (11502/21402) is not here.

export const MECHANISMS = ['domestic', 'import_paid', 'reverse_charge', 'import_return'] as const;
export type Mechanism = typeof MECHANISMS[number];
const CATEGORIES = ['S', 'Z', 'E', 'O'] as const;

const MSG = {
  stale: 'تغيرت إعدادات الضريبة من جلسة أخرى؛ راجعها قبل الحفظ',
  input: 'اختر حساب ضريبة مدخلات مؤهلًا (حساب حركة نشط ضمن ضريبة المدخلات)',
  output: 'اختر حساب ضريبة مخرجات مؤهلًا (حساب حركة نشط ضمن ضريبة المخرجات)',
};
const bad = (field: string, msg: string): never => fail(msg, 400, { field });
const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

// Defining taxes, adding versions, stopping them and recording the approval reference need the chart grant.
const canManage = (c: Ctx) => hasGrant(c, 'chart');
const requireManage = (c: Ctx) => { if (!canManage(c)) fail('لا تملك صلاحية إدارة إعدادات ضريبة القيمة المضافة', 403); };

// "15", "15.5", "١٥٫٢٥" → hundredths as a bigint. No sign, no exponent, at most two places, never rounded.
export function parsePercent(raw: unknown, field: string, label: string): bigint {
  const s = DIGITS(String(raw ?? '').trim()).replace('٫', '.');
  if (s === '') bad(field, `أدخل ${label}`);
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) bad(field, `${label}: رقم موجب حتى منزلتين عشريتين`);
  const [i, f = ''] = s.split('.');
  const v = BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
  if (v > 10000n) bad(field, `${label} لا تتجاوز 100`);
  return v;
}
const pctText = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;

// ---------------------------------------------------------------- accounts

async function packOf(tx: Tx, c: Ctx): Promise<Record<string, number>> {
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  return co?.pack_accounts ?? {};
}
async function roleBound(tx: Tx, c: Ctx, on: string) {
  const { rows } = await tx.query(
    `select role_key, account_id from account_role_bindings where company_id = $1 and effective_from <= $2 and (effective_to is null or effective_to >= $2)`, [c.companyId, on]);
  return rows as { role_key: string; account_id: number }[];
}
const under = (a: Acc, code: string) => a.ancestor_codes.includes(code);

// Input VAT: 11501 or another posting asset under 115 (never 11502, the post-settlement refund); in older charts the
// company's linked input VAT account. Output VAT: 21401 or another posting liability under 214, never 21402
// (post-settlement payable) or 21405 (withholding), nor an account bound to another role.
export async function vatAccounts(tx: Tx, c: Ctx) {
  const on = today();
  const all = await postingAccounts(tx, c, on);
  const pack = await packOf(tx, c);
  const bound = await roleBound(tx, c, on);
  const other = new Set(bound.filter((b) => b.role_key !== 'input_vat').map((b) => b.account_id));
  const input = all.filter((a) => a.classification === 'asset' && a.code !== '11502' && !other.has(a.id) &&
    (a.code === '11501' || under(a, '115') || a.id === pack.input_vat || bound.some((b) => b.role_key === 'input_vat' && b.account_id === a.id)));
  const output = all.filter((a) => a.classification === 'liability' && !['21402', '21405'].includes(a.code) && !other.has(a.id) &&
    (a.code === '21401' || under(a, '214') || a.id === pack.output_vat));
  // Paying VAT at customs: the bank or cash account it was actually paid from.
  const payment = all.filter((a) => a.classification === 'asset' && (under(a, '111') || under(a, '1101') || a.id === pack.bank || a.id === pack.cash));
  const pick = (list: Acc[], ids: (number | undefined)[], code: string) =>
    ids.map((id) => list.find((a) => a.id === id)).find(Boolean) ?? list.find((a) => a.code === code) ?? null;
  return {
    input, output, payment,
    defaults: {
      input: pick(input, [bound.find((b) => b.role_key === 'input_vat')?.account_id, pack.input_vat], '11501'),
      output: pick(output, [pack.output_vat], '21401'),
      payment: payment.find((a) => a.code === '111201') ?? pick(payment, [pack.bank, pack.cash], '111101'),
    },
  };
}
const strip = (a: Acc | null) => (a ? { id: a.id, code: a.code, name: a.name, path: a.path } : null);

// ---------------------------------------------------------------- definitions

type VersionInput = {
  name_ar?: string; name_en?: string; rate?: unknown; effective_from?: string;
  for_purchase?: boolean; for_sale?: boolean; reason_required?: boolean;
  input_account_id?: number; output_account_id?: number;
};
type DefinitionInput = VersionInput & { code?: string; category?: string; mechanism?: string; active?: boolean };

async function checkVersion(tx: Tx, c: Ctx, def: { category: string; mechanism: string }, input: VersionInput) {
  const name = String(input.name_ar ?? '').trim();
  if (!name) bad('name_ar', 'أدخل الاسم بالعربية');
  if (name.length > 160) bad('name_ar', 'الاسم بالعربية حتى 160 حرفًا');
  const en = String(input.name_en ?? '').trim();
  if (en.length > 160) bad('name_en', 'الاسم بالإنجليزية حتى 160 حرفًا');
  const rate = parsePercent(input.rate, 'rate', 'النسبة');
  if (def.category === 'S' && rate === 0n) bad('rate', 'التصنيف الأساسي S نسبته أكبر من صفر');
  if (def.category !== 'S' && rate !== 0n) bad('rate', 'التصنيفات الصفرية والمعفاة وخارج النطاق نسبتها صفر');
  // not sent: domestic is for both, import and reverse charge for purchase only
  const forPurchase = input.for_purchase ?? true;
  const forSale = input.for_sale ?? def.mechanism === 'domestic';
  if (!forPurchase && !forSale) bad('usage', 'اختر الشراء أو البيع على الأقل');
  if (def.mechanism !== 'domestic' && forSale) bad('usage', 'الاستيراد والاحتساب العكسي للخدمات للشراء فقط');
  // the reason is compulsory for zero-rated, exempt and out-of-scope, and cannot be switched off
  const reasonRequired = def.category !== 'S' ? true : input.reason_required === true;
  const accounts = await vatAccounts(tx, c);
  const inId = Number(input.input_account_id ?? accounts.defaults.input?.id);
  const outId = Number(input.output_account_id ?? accounts.defaults.output?.id);
  if (!accounts.input.some((a) => a.id === inId)) bad('input_account_id', MSG.input);
  if (!accounts.output.some((a) => a.id === outId)) bad('output_account_id', MSG.output);
  return { name, en: en || null, rate, forPurchase, forSale, reasonRequired, inId, outId };
}

const effective = (alias = 'v') => `(select ${alias}.* from tax_definition_versions ${alias} where ${alias}.definition_id = d.id and ${alias}.effective_from <= $2::date order by ${alias}.effective_from desc limit 1)`;

export async function listTaxes(tx: Tx, c: Ctx, query: { q?: string; mechanism?: string; category?: string; usage?: string; status?: string; on?: string; page?: string | number; page_size?: string | number } = {}) {
  requireOp(c, 'view');
  const on = isDate(query.on) ? query.on! : today();
  const { rows } = await tx.query(
    `select d.id, d.code, d.category, d.mechanism, d.active, d.version,
            (select count(*) from tax_definition_versions x where x.definition_id = d.id)::int as versions,
            (select min(effective_from)::text from tax_definition_versions x where x.definition_id = d.id and x.effective_from > $2::date) as next_from,
            row_to_json(v) as current
     from tax_definitions d left join lateral ${effective()} v on true
     where d.company_id = $1 order by d.id`, [c.companyId, on]);
  const accounts = new Map<number, { code: string; name: string }>();
  const ids = [...new Set(rows.flatMap((r) => (r.current ? [r.current.input_account_id, r.current.output_account_id] : [])))];
  if (ids.length) {
    const { rows: acc } = await tx.query(`select account_id, code, name from account_definitions where account_id = any($1::int[]) and valid_to is null`, [ids]);
    for (const a of acc) accounts.set(a.account_id, { code: a.code, name: a.name });
  }
  // Arabic spelling differences are folded for search only: alef forms, taa marbuta, alef maqsura, diacritics.
  const fold = (s: unknown) => DIGITS(String(s ?? '')).toLowerCase().replace(/[ًٌٍَُِّْـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
  const q = fold(query.q);
  const all = rows.map((r) => ({
    id: r.id, code: r.code, category: r.category, mechanism: r.mechanism, active: r.active, version: r.version, versions: r.versions, next_from: r.next_from,
    current: r.current ? {
      id: r.current.id, effective_from: r.current.effective_from, rate: Number(r.current.rate).toFixed(2), name_ar: r.current.name_ar, name_en: r.current.name_en,
      for_purchase: r.current.for_purchase, for_sale: r.current.for_sale, reason_required: r.current.reason_required,
      input_account: accounts.get(r.current.input_account_id) ?? null, output_account: accounts.get(r.current.output_account_id) ?? null,
    } : null,
  }));
  // Names come from the version in force; a definition with no version yet in force is still found by its code.
  const filtered = all.filter((r) =>
    (!q || fold(r.code).includes(q) || fold(r.current?.name_ar).includes(q) || fold(r.current?.name_en).includes(q)) &&
    (!MECHANISMS.includes(query.mechanism as Mechanism) || r.mechanism === query.mechanism) &&
    (!CATEGORIES.includes(query.category as any) || r.category === query.category) &&
    (query.usage !== 'purchase' || r.current?.for_purchase) && (query.usage !== 'sale' || r.current?.for_sale) &&
    (query.status !== 'active' || r.active) && (query.status !== 'stopped' || !r.active));
  // the page size the screen asked for (?page_size=), 10 when none; a page past the end gives the last page
  const size = query.page_size ? pageOf({ page: 1, page_size: query.page_size })!.size : 10;
  const page = Math.min(Math.max(1, Math.floor(Number(query.page) || 1)), Math.max(1, Math.ceil(filtered.length / size)));
  const acc = await vatAccounts(tx, c);
  return {
    on, total: filtered.length, page, page_size: size, rows: filtered.slice((page - 1) * size, page * size),
    stats: { definitions: all.length, active: all.filter((r) => r.active).length },
    defaults: { input: strip(acc.defaults.input), output: strip(acc.defaults.output) },
    authorization: await authorizationAt(tx, c, on),
    can: { manage: canManage(c) },
  };
}

export async function readTax(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'view');
  const { rows: [d] } = await tx.query('select * from tax_definitions where id = $1 and company_id = $2', [id, c.companyId]);
  if (!d) fail('تعريف الضريبة غير موجود', 404);
  const { rows: versions } = await tx.query(
    `select v.id, v.effective_from::text as effective_from, v.rate::text as rate, v.name_ar, v.name_en, v.for_purchase, v.for_sale, v.reason_required,
            v.created_at, u.full_name as created_by,
            json_build_object('id', v.input_account_id, 'code', ia.code, 'name', ia.name) as input_account,
            json_build_object('id', v.output_account_id, 'code', oa.code, 'name', oa.name) as output_account
     from tax_definition_versions v left join users u on u.id = v.created_by
     left join account_definitions ia on ia.account_id = v.input_account_id and ia.valid_to is null
     left join account_definitions oa on oa.account_id = v.output_account_id and oa.valid_to is null
     where v.definition_id = $1 order by v.effective_from desc`, [id]);
  const on = today();
  const current = versions.find((v) => v.effective_from <= on) ?? null;
  const last = versions[0]?.effective_from ?? null;
  const next = last && last >= on ? addOne(last) : on;
  const acc = await vatAccounts(tx, c);
  return {
    definition: { id: d.id, code: d.code, category: d.category, mechanism: d.mechanism, active: d.active, version: d.version, created_at: d.created_at },
    versions, current, suggested_from: next,
    accounts: { input: acc.input.map(strip), output: acc.output.map(strip), defaults: { input: strip(acc.defaults.input), output: strip(acc.defaults.output) } },
    can: { manage: canManage(c) },
  };
}
const addOne = (d: string) => new Date(Date.parse(d + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);

export async function taxOptions(tx: Tx, c: Ctx, on?: string) {
  requireOp(c, 'view');
  const acc = await vatAccounts(tx, c);
  const date = isDate(on) ? on! : today();
  // active definitions with a purchase version in force on the date, for document screens
  const { rows: defs } = await tx.query(
    `select d.id, d.code, d.category, d.mechanism, v.name_ar, v.rate::text as rate, v.reason_required
     from tax_definitions d join lateral ${effective()} v on true
     where d.company_id = $1 and d.active and v.for_purchase order by d.id`, [c.companyId, date]);
  return {
    definitions: defs,
    accounts: { input: acc.input.map(strip), output: acc.output.map(strip), payment: acc.payment.map(strip) },
    defaults: { input: strip(acc.defaults.input), output: strip(acc.defaults.output), payment: strip(acc.defaults.payment) },
    today: today(), can: { manage: canManage(c) },
  };
}

export async function createTax(tx: Tx, c: Ctx, input: DefinitionInput) {
  requireManage(c);
  const code = String(input.code ?? '').trim().toUpperCase();
  if (!code) bad('code', 'أدخل رمز الضريبة الداخلي');
  if (!/^[A-Z0-9][A-Z0-9_-]{0,29}$/.test(code)) bad('code', 'الرمز حتى 30 خانة: أحرف إنجليزية وأرقام و- و_، ويبدأ بحرف أو رقم');
  const category = String(input.category ?? 'S');
  if (!CATEGORIES.includes(category as any)) bad('category', 'التصنيف S أو Z أو E أو O');
  const mechanism = String(input.mechanism ?? 'domestic');
  if (!MECHANISMS.includes(mechanism as Mechanism)) bad('mechanism', 'نوع المعالجة غير معروف');
  if (mechanism !== 'domestic' && category !== 'S') bad('category', 'الاستيراد والاحتساب العكسي للخدمات بتصنيف S فقط');
  const from = String(input.effective_from ?? today()).trim();
  if (!isDate(from)) bad('effective_from', 'حدد تاريخ بداية سريان صحيحًا');
  const { rows: [dup] } = await tx.query('select id from tax_definitions where company_id = $1 and code = $2', [c.companyId, code]);
  if (dup) fail('رمز الضريبة مستخدم في تعريف آخر', 409, { field: 'code', id: dup.id });
  const v = await checkVersion(tx, c, { category, mechanism }, input);
  const { rows: [d] } = await tx.query(
    `insert into tax_definitions(company_id, code, category, mechanism, active, created_by) values ($1,$2,$3,$4,$5,$6) returning id`,
    [c.companyId, code, category, mechanism, input.active !== false, c.userId]);
  await insertVersion(tx, c, d.id, from, v);
  await audit(tx, c, 'tax.create', 'tax_definition', d.id, { after: { code, category, mechanism, effective_from: from, rate: pctText(v.rate) } });
  return readTax(tx, c, d.id);
}

async function insertVersion(tx: Tx, c: Ctx, id: number, from: string, v: Awaited<ReturnType<typeof checkVersion>>) {
  await tx.query(
    `insert into tax_definition_versions(company_id, definition_id, effective_from, rate, name_ar, name_en, for_purchase, for_sale, reason_required,
       input_account_id, output_account_id, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [c.companyId, id, from, pctText(v.rate), v.name, v.en, v.forPurchase, v.forSale, v.reasonRequired, v.inId, v.outId, c.userId]);
}

async function lockDefinition(tx: Tx, c: Ctx, id: number, version: unknown) {
  const { rows: [d] } = await tx.query('select * from tax_definitions where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!d) fail('تعريف الضريبة غير موجود', 404);
  if (version == null || Number(version) !== d.version) fail(MSG.stale, 409);
  return d;
}

// A change of name, rate, usage, reason rule or accounts is a new version from today or later, after the last one.
// Code, category and mechanism never change: a different one is a new definition.
export async function addTaxVersion(tx: Tx, c: Ctx, id: number, input: VersionInput & { version?: number; code?: string; category?: string; mechanism?: string }) {
  requireManage(c);
  const d = await lockDefinition(tx, c, id, input.version);
  for (const k of ['code', 'category', 'mechanism'] as const)
    if (input[k] !== undefined && String(input[k]).toUpperCase() !== String(d[k]).toUpperCase())
      bad(k, 'لا يتغير الرمز أو التصنيف أو نوع المعالجة لتعريف قائم؛ أنشئ تعريفًا مستقلًا');
  const from = String(input.effective_from ?? '').trim();
  if (!isDate(from)) bad('effective_from', 'حدد تاريخ بداية سريان صحيحًا');
  if (from < today()) bad('effective_from', 'النسخة الجديدة لتعريف قائم تسري من اليوم أو بعده');
  const { rows: [last] } = await tx.query('select max(effective_from)::text as d from tax_definition_versions where definition_id = $1', [id]);
  if (last?.d && from <= last.d) bad('effective_from', `آخر نسخة تسري من ${last.d}؛ اختر تاريخًا بعده`);
  const v = await checkVersion(tx, c, d, input);
  await insertVersion(tx, c, id, from, v);
  await tx.query('update tax_definitions set version = version + 1, updated_by = $2, updated_at = now() where id = $1', [id, c.userId]);
  await audit(tx, c, 'tax.version', 'tax_definition', id, { after: { effective_from: from, rate: pctText(v.rate), input_account_id: v.inId, output_account_id: v.outId } });
  return readTax(tx, c, id);
}

// Stopping blocks new use only; documents and versions stay. Reactivating is a status change only.
export async function setTaxActive(tx: Tx, c: Ctx, id: number, input: { active?: boolean; version?: number }) {
  requireManage(c);
  const d = await lockDefinition(tx, c, id, input.version);
  const active = input.active === true;
  if (d.active === active) fail(active ? 'التعريف نشط بالفعل' : 'التعريف موقوف بالفعل');
  await tx.query('update tax_definitions set active = $2, version = version + 1, updated_by = $3, updated_at = now() where id = $1', [id, active, c.userId]);
  await audit(tx, c, active ? 'tax.activate' : 'tax.stop', 'tax_definition', id, { before: { active: d.active }, after: { active } });
  return readTax(tx, c, id);
}

// The approved starting set, added once on request when the company has no definitions. Existing data is never replaced.
export const DEFAULTS: { code: string; name_ar: string; name_en: string; category: string; mechanism: Mechanism; rate: string; sale: boolean; reason: boolean }[] = [
  { code: 'VAT-S', name_ar: 'ضريبة القيمة المضافة المحلية', name_en: 'Domestic VAT', category: 'S', mechanism: 'domestic', rate: '15', sale: true, reason: false },
  { code: 'VAT-Z', name_ar: 'توريدات خاضعة للنسبة الصفرية', name_en: 'Zero-rated supplies', category: 'Z', mechanism: 'domestic', rate: '0', sale: true, reason: true },
  { code: 'VAT-E', name_ar: 'توريدات معفاة من الضريبة', name_en: 'Exempt supplies', category: 'E', mechanism: 'domestic', rate: '0', sale: true, reason: true },
  { code: 'VAT-O', name_ar: 'خارج نطاق الضريبة', name_en: 'Out of scope', category: 'O', mechanism: 'domestic', rate: '0', sale: true, reason: true },
  { code: 'IMP-PAID', name_ar: 'ضريبة استيراد مدفوعة للجمارك', name_en: 'Import VAT paid at customs', category: 'S', mechanism: 'import_paid', rate: '15', sale: false, reason: false },
  { code: 'RCM', name_ar: 'احتساب عكسي لخدمات مستوردة', name_en: 'Reverse charge on imported services', category: 'S', mechanism: 'reverse_charge', rate: '15', sale: false, reason: false },
  { code: 'IMP-RETURN', name_ar: 'استيراد غير مسدد — إفصاح في الإقرار', name_en: 'Unpaid import — disclosed in return', category: 'S', mechanism: 'import_return', rate: '15', sale: false, reason: false },
];

export async function seedTaxes(tx: Tx, c: Ctx, input: { effective_from?: string } = {}) {
  requireManage(c);
  const { rows: [{ n }] } = await tx.query('select count(*)::int as n from tax_definitions where company_id = $1', [c.companyId]);
  if (n > 0) fail('للمنشأة تعريفات ضريبية قائمة؛ لا تُستبدل بالتعريفات الافتراضية');
  const { rows: [co] } = await tx.query('select chart_start_date::text as d from companies where id = $1', [c.companyId]);
  const from = isDate(input.effective_from) ? input.effective_from! : co?.d ?? today();
  const acc = await vatAccounts(tx, c);
  if (!acc.defaults.input) bad('input_account_id', 'يلزم مطابقة حساب ضريبة المدخلات من شجرة الحسابات قبل إضافة التعريفات');
  if (!acc.defaults.output) bad('output_account_id', 'يلزم مطابقة حساب ضريبة المخرجات من شجرة الحسابات قبل إضافة التعريفات');
  for (const t of DEFAULTS) {
    const { rows: [d] } = await tx.query(
      `insert into tax_definitions(company_id, code, category, mechanism, active, created_by) values ($1,$2,$3,$4,true,$5) returning id`,
      [c.companyId, t.code, t.category, t.mechanism, c.userId]);
    await tx.query(
      `insert into tax_definition_versions(company_id, definition_id, effective_from, rate, name_ar, name_en, for_purchase, for_sale, reason_required,
         input_account_id, output_account_id, created_by) values ($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10,$11)`,
      [c.companyId, d.id, from, t.rate, t.name_ar, t.name_en, t.sale, t.reason, acc.defaults.input!.id, acc.defaults.output!.id, c.userId]);
  }
  await audit(tx, c, 'tax.seed', 'company', c.companyId, { after: { codes: DEFAULTS.map((t) => t.code), effective_from: from } });
  return listTaxes(tx, c);
}

// ---------------------------------------------------------------- approval reference for paying import VAT via the return

export async function authorizationAt(tx: Tx, c: Ctx, on: string) {
  const { rows: [a] } = await tx.query(
    `select id, enabled, reference, valid_from::text as valid_from, valid_to::text as valid_to, created_at from tax_import_authorizations
     where company_id = $1 order by id desc limit 1`, [c.companyId]);
  const valid = !!a?.enabled && isDate(on) && a.valid_from <= on && a.valid_to >= on;
  return { record: a ?? null, valid, on };
}

export async function readAuthorization(tx: Tx, c: Ctx) {
  requireOp(c, 'view');
  const { rows: history } = await tx.query(
    `select a.id, a.enabled, a.reference, a.valid_from::text as valid_from, a.valid_to::text as valid_to, a.created_at, u.full_name as created_by
     from tax_import_authorizations a left join users u on u.id = a.created_by where a.company_id = $1 order by a.id desc`, [c.companyId]);
  return { current: history[0] ?? null, history, today: (await authorizationAt(tx, c, today())), can: { manage: canManage(c) } };
}

export async function saveAuthorization(tx: Tx, c: Ctx, input: { enabled?: boolean; reference?: string; valid_from?: string; valid_to?: string }) {
  requireManage(c);
  const enabled = input.enabled === true;
  const reference = String(input.reference ?? '').trim() || null;
  const from = String(input.valid_from ?? '').trim() || null, to = String(input.valid_to ?? '').trim() || null;
  if (reference && reference.length > 160) bad('reference', 'المرجع حتى 160 حرفًا');
  if (from && !isDate(from)) bad('valid_from', 'تاريخ «سارية من» غير صحيح');
  if (to && !isDate(to)) bad('valid_to', 'تاريخ «سارية حتى» غير صحيح');
  if (enabled) {
    if (!reference) bad('reference', 'أدخل مرجع موافقة الهيئة عند تفعيل استخدامه');
    if (!from) bad('valid_from', 'حدد تاريخ «سارية من»');
    if (!to) bad('valid_to', 'حدد تاريخ «سارية حتى»');
  }
  if (from && to && to < from) bad('valid_to', '«سارية حتى» لا يسبق «سارية من»');
  const { rows: [a] } = await tx.query(
    `insert into tax_import_authorizations(company_id, enabled, reference, valid_from, valid_to, created_by) values ($1,$2,$3,$4,$5,$6) returning id`,
    [c.companyId, enabled, reference, from, to, c.userId]);
  await audit(tx, c, 'tax.authorization', 'tax_authorization', a.id, { after: { enabled, reference, valid_from: from, valid_to: to } });
  return readAuthorization(tx, c);
}

// ---------------------------------------------------------------- for documents

// The version a document uses: of an active definition, in force on the document date, open to that use.
export async function versionFor(tx: Tx, c: Ctx, definitionId: unknown, on: string, usage: 'purchase' | 'sale') {
  const id = Number(definitionId);
  if (!Number.isInteger(id) || id <= 0) bad('tax', 'اختر المعالجة الضريبية');
  const { rows: [d] } = await tx.query('select * from tax_definitions where id = $1 and company_id = $2', [id, c.companyId]);
  if (!d) bad('tax', 'تعريف الضريبة غير موجود');
  if (!d.active) bad('tax', `تعريف الضريبة ${d.code} موقوف للاستخدام الجديد`);
  const { rows: [v] } = await tx.query(
    `select * from tax_definition_versions where definition_id = $1 and effective_from <= $2 order by effective_from desc limit 1`, [id, on]);
  if (!v) bad('tax', `لا توجد نسخة سارية من ${d.code} بتاريخ المستند ${on}`);
  if (usage === 'purchase' ? !v.for_purchase : !v.for_sale) bad('tax', `${d.code} غير متاح لهذا الاستخدام`);
  const acc = await vatAccounts(tx, c);
  if (!acc.input.some((a) => a.id === v.input_account_id) || !acc.output.some((a) => a.id === v.output_account_id))
    bad('tax', `خلل في إعداد ${d.code}: حساب مرتبط لم يعد مؤهلًا؛ أضف نسخة بربط صحيح`);
  return { definition: d, version: v, rateH: BigInt(Math.round(Number(v.rate) * 100)) };
}

// One customs declaration per company, whatever the invoice number, date or treatment.
export const customsKey = (ref: string) => DIGITS(ref).toUpperCase().replace(/[\s\-_/.]+/g, '');

// ---------------------------------------------------------------- the unpaid-import disclosure sheet (draft, read only)

export async function importDisclosure(tx: Tx, c: Ctx, query: { from?: string; to?: string } = {}) {
  requireOp(c, 'view');
  const on = today();
  const from = query.from ?? on.slice(0, 8) + '01', to = query.to ?? on;
  if (!isDate(from)) bad('from', 'تاريخ البيان «من» غير صحيح');
  if (!isDate(to)) bad('to', 'تاريخ البيان «إلى» غير صحيح');
  if (from > to) bad('from', 'بداية الفترة بعد نهايتها');
  // Approved purchase invoices only, not reversed, carrying the separate disclosure snapshot. Nothing is recalculated.
  const { rows } = await tx.query(
    `select s.document_id, s.disclosure, d.number, d.date::text as invoice_date, d.reversed_by
     from purchase_tax_snapshots s join pur_documents d on d.id = s.document_id
     where s.company_id = $1 and s.mechanism = 'import_return' and d.kind = 'invoice'`, [c.companyId]);
  const keyCount = new Map<string, number>();
  for (const r of rows) if (!r.reversed_by && r.disclosure?.customsKey) keyCount.set(r.disclosure.customsKey, (keyCount.get(r.disclosure.customsKey) ?? 0) + 1);
  const included: any[] = [], exceptions: any[] = [];
  const t = { tax: 0n, input: 0n, base: 0n, nonDeductible: 0n };
  for (const r of rows) {
    if (r.reversed_by) continue;
    const x = r.disclosure ?? {};
    const date = x.source?.customsDate;
    const amounts = x.amounts ?? {};
    const intOk = (v: unknown) => typeof v === 'string' && /^\d+$/.test(v);
    const row = {
      document_id: r.document_id, invoice_number: r.number, invoice_date: r.invoice_date, supplier: x.source?.supplierName ?? null,
      customs_reference: x.source?.customsReference ?? null, customs_date: date ?? null,
      base: amounts.taxableBaseSAR ?? null, tax: amounts.taxSAR ?? null, input: amounts.inputSAR ?? null, non_deductible: amounts.nonDeductibleSAR ?? null,
      percent: x.deductibility?.percent ?? null, confirmed: x.deductibility?.confirmed ?? null,
      authorization_valid: x.authorizationValid ?? null, warnings: x.warnings ?? [],
    };
    if (!isDate(date) || ![amounts.taxableBaseSAR, amounts.taxSAR, amounts.inputSAR, amounts.nonDeductibleSAR].every(intOk) || x.deductibility?.percent == null) {
      if (!date || (date >= from && date <= to) || !isDate(date)) exceptions.push({ ...row, reason: 'لقطة إفصاح ناقصة (التاريخ أو المبالغ أو أهلية الخصم)؛ تحتاج مراجعة ولا تدخل الإجمالي' });
      continue;
    }
    if (date < from || date > to) continue;
    if ((keyCount.get(x.customsKey) ?? 0) > 1) { exceptions.push({ ...row, reason: 'البيان الجمركي مستخدم في أكثر من مستند؛ استبعدت جميع نسخه حتى المراجعة' }); continue; }
    included.push(row);
    t.tax += BigInt(amounts.taxSAR); t.input += BigInt(amounts.inputSAR); t.base += BigInt(amounts.taxableBaseSAR); t.nonDeductible += BigInt(amounts.nonDeductibleSAR);
  }
  included.sort((a, b) => String(a.customs_date).localeCompare(String(b.customs_date)) || a.document_id - b.document_id);
  return {
    label: 'مسودة إفصاح واردات غير مسددة — للمراجعة فقط', from, to, rows: included, exceptions,
    totals: { tax: t.tax.toString(), input: t.input.toString(), net: (t.tax - t.input).toString(), base: t.base.toString(), non_deductible: t.nonDeductible.toString() },
    authorization: await authorizationAt(tx, c, to),
  };
}

const halalaText = (h: string | null) => (h == null ? '' : `${BigInt(h) / 100n}.${String(BigInt(h) % 100n).padStart(2, '0')}`);
// A cell starting with = + - @ (or a tab/CR) would run as a formula when opened; it is kept as text.
const cell = (v: unknown) => { const s = String(v ?? ''); const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; return `"${safe.replace(/"/g, '""')}"`; };

export async function importDisclosureCsv(tx: Tx, c: Ctx, query: { from?: string; to?: string }) {
  const r = await importDisclosure(tx, c, query);
  const head = ['رقم البيان', 'تاريخ البيان', 'رقم الفاتورة', 'تاريخ الفاتورة', 'المورد', 'الوعاء SAR', 'ضريبة الإفصاح SAR', 'الخصم المحتمل SAR', 'غير القابل للخصم SAR', 'نسبة الخصم', 'الموافقة سارية وقت اللقطة', 'الحالة'];
  const lines = [[r.label], [`الفترة حسب تاريخ البيان: ${r.from} إلى ${r.to}`], head];
  for (const x of r.rows) lines.push([x.customs_reference, x.customs_date, x.invoice_number, x.invoice_date, x.supplier, halalaText(x.base), halalaText(x.tax), halalaText(x.input), halalaText(x.non_deductible), x.percent, x.authorization_valid ? 'نعم' : 'لا', 'داخل الإجمالي']);
  for (const x of r.exceptions) lines.push([x.customs_reference, x.customs_date, x.invoice_number, x.invoice_date, x.supplier, halalaText(x.base), halalaText(x.tax), halalaText(x.input), halalaText(x.non_deductible), x.percent, x.authorization_valid ? 'نعم' : 'لا', `مستبعد: ${x.reason}`]);
  lines.push(['الإجمالي', '', '', '', '', halalaText(r.totals.base), halalaText(r.totals.tax), halalaText(r.totals.input), halalaText(r.totals.non_deductible), '', '', `الصافي المحتمل ${halalaText(r.totals.net)}`]);
  return '﻿' + lines.map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';
}
