import { createHash } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, isManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, today } from '../core/audit.ts';
import { addAttachment } from '../core/attachments.ts';
import { DEFAULT_PAGE_SIZE, pageOf } from '../core/paging.ts';
import { controlAccounts, postingCode } from './control.ts';
import { canEditParties, createParty } from './masters.ts';

// Purchases → suppliers (handoff «قائمة الموردين وبطاقة إضافة مورد» v1.0). One card per supplier for the company.
// Local/foreign is the supplier's classification, not its currency or branch. The card's currency is only the
// default for new documents; there is no rate, rate source or opening balance here. Saving posts nothing.

const SA = 'SA';
// Countries offered on the card and for bank accounts (ISO 3166 alpha-2).
export const COUNTRIES: [string, string][] = [
  ['SA', 'السعودية'], ['AE', 'الإمارات'], ['KW', 'الكويت'], ['BH', 'البحرين'], ['QA', 'قطر'], ['OM', 'عُمان'], ['YE', 'اليمن'],
  ['JO', 'الأردن'], ['EG', 'مصر'], ['IQ', 'العراق'], ['SY', 'سوريا'], ['LB', 'لبنان'], ['PS', 'فلسطين'], ['SD', 'السودان'],
  ['LY', 'ليبيا'], ['TN', 'تونس'], ['DZ', 'الجزائر'], ['MA', 'المغرب'], ['TR', 'تركيا'], ['IR', 'إيران'], ['PK', 'باكستان'],
  ['IN', 'الهند'], ['BD', 'بنغلاديش'], ['LK', 'سريلانكا'], ['CN', 'الصين'], ['HK', 'هونغ كونغ'], ['TW', 'تايوان'], ['JP', 'اليابان'],
  ['KR', 'كوريا الجنوبية'], ['ID', 'إندونيسيا'], ['MY', 'ماليزيا'], ['TH', 'تايلند'], ['VN', 'فيتنام'], ['PH', 'الفلبين'],
  ['SG', 'سنغافورة'], ['GB', 'المملكة المتحدة'], ['IE', 'أيرلندا'], ['FR', 'فرنسا'], ['DE', 'ألمانيا'], ['IT', 'إيطاليا'],
  ['ES', 'إسبانيا'], ['PT', 'البرتغال'], ['NL', 'هولندا'], ['BE', 'بلجيكا'], ['CH', 'سويسرا'], ['AT', 'النمسا'], ['SE', 'السويد'],
  ['NO', 'النرويج'], ['DK', 'الدنمارك'], ['PL', 'بولندا'], ['CZ', 'التشيك'], ['GR', 'اليونان'], ['RU', 'روسيا'], ['UA', 'أوكرانيا'],
  ['US', 'الولايات المتحدة'], ['CA', 'كندا'], ['MX', 'المكسيك'], ['BR', 'البرازيل'], ['AR', 'الأرجنتين'], ['AU', 'أستراليا'],
  ['NZ', 'نيوزيلندا'], ['ZA', 'جنوب أفريقيا'], ['ET', 'إثيوبيا'], ['KE', 'كينيا'], ['NG', 'نيجيريا'],
];
const COUNTRY = new Map(COUNTRIES);

const MSG = {
  name: 'أدخل اسم عرض المورد',
  reference: 'أدخل الرقم المرجعي',
  refTaken: 'الرقم المرجعي مستخدم لمورد آخر',
  currency: 'فعّل العملة من إعداد العملات أو اختر عملة نشطة',
  account: (side: 'payables' | 'advance') => `اختر حساب حركة نشطًا مؤهلًا لهذا الربط (${side === 'payables' ? 'حساب ذمم المورد' : 'حساب دفعات المورد المقدمة'})`,
  missingDefault: (side: 'payables' | 'advance') => `يلزم مطابقة ${side === 'payables' ? 'حساب ذمم المورد' : 'حساب دفعات المورد المقدمة'} من شجرة الحسابات؛ لا يوجد ربط صالح في هذه المنشأة`,
  reason: 'اكتب سبب تعديل الربط المحاسبي',
  terms: 'أدخل مدة صحيحة من 0 إلى 3650 يومًا؛ الصفر للسداد الفوري',
  branches: 'اختر فرعًا فعالًا واحدًا على الأقل',
  customer: 'اختر عميلًا قائمًا ومتاحًا للربط الجديد',
  stale: 'تغيرت البطاقة بواسطة مستخدم آخر؛ راجع النسخة الأحدث قبل الحفظ',
  partial: 'يمكن حفظ البطاقة واستكمال البيانات قبل استخدام المستند الذي يحتاجها',
};

// Rights. View follows the view grant. Card edits (and attachments, and linking a customer) follow the document-drafting
// rights the person already has. Accounts other than the defaults, and any later account change, are the manager's.
// Stopping or reactivating needs the approval grant.
const canEdit = (c: Ctx) => canEditParties(c);
const canLink = (c: Ctx) => isManager(c);
const canStatus = (c: Ctx) => hasGrant(c, 'approve');
const requireEdit = (c: Ctx) => { if (!canEdit(c)) fail('لا تملك صلاحية إنشاء بطاقات الموردين وتعديلها', 403); };
const can = (c: Ctx) => ({ edit: canEdit(c), link: canLink(c), status: canStatus(c), currencies: hasGrant(c, 'view') });

const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
const str = (v: unknown, max = 200) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
// Numbers kept as text: Arabic digits become Latin (same value), leading zeros and '+' stay.
const numText = (v: unknown, max = 40) => { const s = str(v, max); return s ? DIGITS(s) : null; };
const bad = (field: string, msg: string): never => fail(msg, 400, { field });

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^\+?[0-9][0-9 ()\-]{2,24}( ?(x|ext\.?|#) ?\d{1,6})?$/i;
const WEBSITE = /^https?:\/\/[^\s/$.?#][^\s]*\.[^\s]{2,}$/i;
const SWIFT = /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

export function ibanOk(iban: string) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  if (iban.startsWith('SA') && iban.length !== 24) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

// ---------------------------------------------------------------- accounts

export type Acc = { id: number; code: string; name: string; path: string | null; classification: string; ancestors: number[]; ancestor_codes: string[] };

// Every live posting account with its parent chain, nearest parent first. A chain with a deleted or stopped parent, a parent of another
// classification, or a loop does not qualify. Judged on identity and the real parent chain, not on code prefixes.
export async function postingAccounts(tx: Tx, c: Ctx, on = today()): Promise<Acc[]> {
  const { rows } = await tx.query(
    `with recursive chain as (
       select a.id as leaf, a.id, a.parent_id, a.classification, a.deleted_at, a.stop_date, 0 as depth, array[a.id] as seen
       from accounts a where a.company_id = $1 and not a.is_group and a.deleted_at is null and (a.stop_date is null or a.stop_date >= $2::date)
       union all
       select ch.leaf, p.id, p.parent_id, p.classification, p.deleted_at, p.stop_date, ch.depth + 1, ch.seen || p.id
       from chain ch join accounts p on p.id = ch.parent_id and p.company_id = $1 where not p.id = any(ch.seen)
     )
     select ch.leaf as id, max(d.code) filter (where ch.depth = 0) as code, max(d.name) filter (where ch.depth = 0) as name,
            max(ch.classification) filter (where ch.depth = 0) as classification,
            coalesce(array_agg(ch.id order by ch.depth) filter (where ch.depth > 0), '{}') as ancestors,
            coalesce(array_agg(d.code order by ch.depth) filter (where ch.depth > 0), '{}') as ancestor_codes,
            string_agg(d.code || ' ' || d.name, ' / ' order by ch.depth desc) filter (where ch.depth > 0) as path,
            bool_and(ch.deleted_at is null and (ch.stop_date is null or ch.stop_date >= $2::date)) as live,
            count(distinct ch.classification) = 1 as same_class
     from chain ch left join account_definitions d on d.account_id = ch.id and d.valid_to is null
     group by ch.leaf`, [c.companyId, on]);
  return rows.filter((r) => r.live && r.same_class).sort((a, b) => String(a.code).localeCompare(String(b.code), 'en'));
}

async function boundAccounts(tx: Tx, c: Ctx, on: string) {
  const { rows } = await tx.query(
    `select role_key, account_id from account_role_bindings where company_id = $1 and effective_from <= $2 and (effective_to is null or effective_to >= $2)`,
    [c.companyId, on]);
  return rows as { role_key: string; account_id: number }[];
}

// Payables: posting liability accounts in the suppliers group (21101 in the approved chart, or the group holding the
// company's linked supplier control accounts), plus those control accounts themselves. GRNI, tax and other
// liabilities bound to another role are never offered.
async function payablesChoices(tx: Tx, c: Ctx, all?: Acc[]) {
  const on = today();
  const accounts = all ?? await postingAccounts(tx, c, on);
  const controls = await controlAccounts(tx, c, 'supplier');
  const bound = await boundAccounts(tx, c, on);
  const { rows: groups } = await tx.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = '21101' and a.is_group`, [c.companyId]);
  const parents = accounts.filter((a) => controls.includes(a.id)).map((a) => a.ancestors[0]).filter(Boolean);
  const group = new Set<number>([...groups.map((g) => g.id), ...parents]);
  const other = new Set(bound.filter((b) => !['payables', 'payables_foreign'].includes(b.role_key)).map((b) => b.account_id));
  return accounts.filter((a) => a.classification === 'liability' && !other.has(a.id) && (controls.includes(a.id) || a.ancestors.some((x) => group.has(x))));
}

// Advances: 11401, the account bound to the advances role, or another posting asset account under the same group (114)
// that the company marked as a supplier advance. 11402 and 11403 keep their own jobs and are never offered here.
async function advanceChoices(tx: Tx, c: Ctx, all?: Acc[]) {
  const on = today();
  const accounts = all ?? await postingAccounts(tx, c, on);
  const bound = (await boundAccounts(tx, c, on)).filter((b) => b.role_key === 'advances').map((b) => b.account_id);
  const { rows: tags } = await tx.query(`select account_id from account_tags where company_id = $1 and tag = 'supplier_advance'`, [c.companyId]);
  const tagged = new Set(tags.map((t) => t.account_id as number));
  const base = accounts.find((a) => a.code === '11401');
  const groups = new Set<number>(base ? [base.ancestors[0]] : []);
  for (const a of accounts) if (a.ancestor_codes.includes('114')) groups.add(a.ancestors[a.ancestor_codes.indexOf('114')]);
  return accounts.filter((a) => a.classification === 'asset' && !['11402', '11403'].includes(a.code) &&
    (a.code === '11401' || bound.includes(a.id) || (tagged.has(a.id) && a.ancestors.some((x) => groups.has(x)))));
}

// Defaults: the company's approved link first (dated role binding, then its linked control account), then the template code.
async function defaultsFor(tx: Tx, c: Ctx, scope: 'local' | 'foreign', payables?: Acc[], advances?: Acc[]) {
  const on = today();
  const pay = payables ?? await payablesChoices(tx, c);
  const adv = advances ?? await advanceChoices(tx, c);
  const bound = await boundAccounts(tx, c, on);
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const pack = co?.pack_accounts ?? {};
  const pick = (list: Acc[], ids: (number | null | undefined)[]) => ids.map((id) => list.find((a) => a.id === id)).find(Boolean) ?? null;
  const payId = [
    bound.find((b) => b.role_key === (scope === 'foreign' ? 'payables_foreign' : 'payables'))?.account_id,
    pack[scope === 'foreign' ? 'suppliers_foreign' : 'suppliers'],
    pay.find((a) => a.code === (scope === 'foreign' ? '2110102' : '2110101'))?.id,
    scope === 'local' ? await postingCode(tx, c, '21101') : null,
  ];
  const advId = [bound.find((b) => b.role_key === 'advances')?.account_id, adv.find((a) => a.code === '11401')?.id];
  return { payables: pick(pay, payId), advance: pick(adv, advId) };
}

// Completes a missing advance link for the whole company: a dated binding of the advances role, the same link
// purchasing already follows. Nothing is created or renumbered, and an existing binding is not replaced from here.
export async function mapAdvances(tx: Tx, c: Ctx, input: { account_id?: number }) {
  if (!canLink(c)) fail('ربط حساب المقدمات لمدير الشركة', 403);
  const on = today();
  if ((await boundAccounts(tx, c, on)).some((b) => b.role_key === 'advances')) fail('للمنشأة ربط مقدمات قائم؛ غيّره من شاشة ربط الحسابات');
  const id = Number(input.account_id);
  const acc = (await postingAccounts(tx, c, on)).find((a) => a.id === id);
  if (!acc || acc.classification !== 'asset' || ['11402', '11403'].includes(acc.code)) bad('advance_account_id', MSG.account('advance'));
  await tx.query(`insert into account_role_bindings(company_id, role_key, account_id, effective_from) values ($1, 'advances', $2, $3)`, [c.companyId, id, on]);
  await audit(tx, c, 'role.bind', 'account', id, { after: { role_key: 'advances', effective_from: on } });
  return { account_id: id, code: acc!.code, name: acc!.name };
}

export async function tagAdvanceAccount(tx: Tx, c: Ctx, input: { account_id?: number; tagged?: boolean }) {
  if (!isManager(c)) fail('وسم حسابات المقدمات لمدير الشركة', 403);
  requireOp(c, 'chart');
  const id = Number(input.account_id);
  const acc = (await postingAccounts(tx, c)).find((a) => a.id === id);
  if (!acc || acc.classification !== 'asset' || ['11402', '11403'].includes(acc.code)) fail('اختر حساب حركة أصول نشطًا تحت مجموعة المقدمات');
  if (input.tagged === false) await tx.query(`delete from account_tags where company_id = $1 and account_id = $2 and tag = 'supplier_advance'`, [c.companyId, id]);
  else await tx.query(`insert into account_tags(company_id, account_id, tag, created_by) values ($1,$2,'supplier_advance',$3) on conflict do nothing`, [c.companyId, id, c.userId]);
  await audit(tx, c, input.tagged === false ? 'account.untag' : 'account.tag', 'account', id, { after: { tag: 'supplier_advance' } });
  return { account_id: id, tagged: input.tagged !== false };
}

// ---------------------------------------------------------------- reference data for the card

async function activeCurrencies(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(`select code, name_ar, status from currencies where company_id = $1 order by code`, [c.companyId]);
  return [{ code: 'SAR', name_ar: 'ريال سعودي', status: 'active' }, ...rows];
}

async function branchesOf(tx: Tx, c: Ctx) {
  const { rows } = await tx.query('select id, name, active from branches where company_id = $1 order by id', [c.companyId]);
  return rows as { id: number; name: string; active: boolean }[];
}

async function termsDefault(tx: Tx, c: Ctx): Promise<number | null> {
  const { rows: [s] } = await tx.query('select payment_days from purchase_settings where company_id = $1', [c.companyId]);
  return s?.payment_days ?? null;
}

export async function suggestReference(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(`select upper(btrim(reference)) as r from parties where company_id = $1 and kind = 'supplier' and reference is not null`, [c.companyId]);
  const used = new Set(rows.map((r) => r.r));
  for (let n = 1; ; n++) { const r = `VND${String(n).padStart(3, '0')}`; if (!used.has(r)) return r; }
}

export async function formOptions(tx: Tx, c: Ctx) {
  requireOp(c, 'view');
  const all = await postingAccounts(tx, c);
  const payables = await payablesChoices(tx, c, all);
  const advances = await advanceChoices(tx, c, all);
  const local = await defaultsFor(tx, c, 'local', payables, advances);
  const foreign = await defaultsFor(tx, c, 'foreign', payables, advances);
  const strip = (a: Acc) => ({ id: a.id, code: a.code, name: a.name, path: a.path });
  // No valid advance link in this company: the manager may pick the company's supplier-advance account here.
  const candidates = !local.advance && canLink(c)
    ? all.filter((a) => a.classification === 'asset' && !['11402', '11403'].includes(a.code)).map(strip) : [];
  return {
    reference: await suggestReference(tx, c),
    advance_candidates: candidates,
    accounts: { payables: payables.map(strip), advances: advances.map(strip) },
    defaults: {
      local: { payables: local.payables && strip(local.payables), advance: local.advance && strip(local.advance) },
      foreign: { payables: foreign.payables && strip(foreign.payables), advance: foreign.advance && strip(foreign.advance) },
    },
    currencies: await activeCurrencies(tx, c),
    branches: await branchesOf(tx, c),
    countries: COUNTRIES.map(([code, name]) => ({ code, name })),
    terms_default: await termsDefault(tx, c),
    user_branch: c.role === 'employee' ? c.branchId : null,
    can: can(c),
  };
}

export async function purchaseSettings(tx: Tx, c: Ctx) {
  requireOp(c, 'view');
  return { payment_days: await termsDefault(tx, c) };
}
export async function savePurchaseSettings(tx: Tx, c: Ctx, input: { payment_days?: unknown }) {
  if (!isManager(c)) fail('إعدادات المشتريات لمدير الشركة', 403);
  const raw = input.payment_days;
  const days = raw === null || raw === '' || raw === undefined ? null : Number(DIGITS(String(raw)));
  if (days !== null && (!Number.isInteger(days) || days < 0 || days > 3650)) bad('payment_days', MSG.terms);
  const before = await termsDefault(tx, c);
  await tx.query(
    `insert into purchase_settings(company_id, payment_days, updated_by) values ($1,$2,$3)
     on conflict (company_id) do update set payment_days = excluded.payment_days, updated_by = excluded.updated_by, updated_at = now()`,
    [c.companyId, days, c.userId]);
  await audit(tx, c, 'purchase_settings.update', 'company', c.companyId, { before: { payment_days: before }, after: { payment_days: days } });
  return { payment_days: days };
}

// ---------------------------------------------------------------- the card

export type SupplierInput = {
  reference?: string; name?: string; legal_name?: string; trade_name?: string; contact_name?: string;
  status?: 'active' | 'stopped'; scope?: 'local' | 'foreign'; currency?: string;
  phone?: string; phone2?: string; email?: string; email2?: string; website?: string;
  payables_account_id?: number | null; advance_account_id?: number | null; account_reason?: string;
  terms_mode?: 'settings' | 'custom'; terms_days?: number | string | null;
  branch_access?: 'all' | 'selected'; branch_ids?: number[];
  vat_status?: 'unknown' | 'registered' | 'unregistered'; tax_number?: string;
  address?: { country?: string; city?: string; district?: string; street?: string; building?: string; postal_code?: string };
  bank?: { name?: string; account_name?: string; country?: string; currency?: string; iban?: string; account_number?: string; swift?: string; address?: string };
  customer?: { mode?: 'none' | 'existing' | 'create'; id?: number; name?: string; legal_name?: string; scope?: 'local' | 'foreign' };
  custom_fields?: { name?: string; value?: string }[]; notes?: string;
  request_id?: string; ack?: string; version?: number;
};

type Card = ReturnType<typeof shape>;

// The stored row → the card as the screen and the rules see it.
function shape(p: any) {
  const b = p.billing ?? {};
  return {
    id: p.id as number, reference: p.reference as string | null, name: p.name as string,
    legal_name: (b.legalName ?? null) as string | null, trade_name: p.trade_name, contact_name: p.contact_name,
    status: p.stopped ? 'stopped' : 'active', scope: (p.scope ?? 'local') as 'local' | 'foreign', currency: p.currency as string | null,
    phone: p.phone, phone2: p.phone2, email: p.email, email2: p.email2, website: p.website,
    payables_account_id: p.payables_account_id as number | null, advance_account_id: p.advance_account_id as number | null,
    terms_mode: (p.terms_mode ?? 'settings') as 'settings' | 'custom', terms_days: p.terms_days as number | null,
    branch_access: p.branch_access as 'all' | 'selected', branch_ids: (p.branch_ids ?? []) as number[],
    vat_status: (b.vatStatus || 'unknown') as string, tax_number: p.vat_number as string | null,
    address: { country: b.country ?? null, city: b.city ?? null, district: b.district ?? null, street: b.street ?? null, building: b.buildingNumber ?? null, postal_code: b.postalCode ?? null },
    bank: p.bank ?? {}, custom_fields: p.custom_fields ?? [], notes: p.notes,
    linked_customer_id: p.linked_customer_id as number | null, version: p.version as number,
  };
}

// What the card still needs before a document that uses it. Missing data does not block saving the card.
export function missing(card: Pick<Card, 'legal_name' | 'vat_status' | 'tax_number' | 'address'>) {
  const out: { field: string; tab: number; label: string }[] = [];
  const add = (field: string, tab: number, label: string) => out.push({ field, tab, label });
  if (!card.legal_name) add('legal_name', 1, 'الاسم القانوني');
  if (!card.vat_status || card.vat_status === 'unknown') add('vat_status', 3, 'حالة التسجيل الضريبي');
  if (card.vat_status === 'registered' && !card.tax_number) add('tax_number', 3, 'الرقم الضريبي');
  const a = card.address ?? {} as Card['address'];
  if (!a.country) add('country', 3, 'دولة المورد');
  if (!a.city) add('city', 3, 'المدينة');
  if (!a.street) add('street', 3, 'اسم الشارع');
  if (a.country === SA && !a.building) add('building', 3, 'رقم المبنى');
  if (a.country === SA && !a.postal_code) add('postal_code', 3, 'الرمز البريدي');
  return out;
}

// What a domestic input-VAT claim needs from the supplier's card (BLOCK-06): a registered supplier with its
// legal name, a valid tax number and the address the tax invoice carries. Checked at the claim, not at saving the card.
export async function deductionGaps(tx: Tx, c: Ctx, supplierId: number) {
  const { rows: [p] } = await tx.query('select * from parties where id = $1 and company_id = $2', [supplierId, c.companyId]);
  if (!p) return ['المورد'];
  const card = shape(p);
  const gaps = missing(card).map((m) => m.label);
  if (card.vat_status !== 'registered') gaps.push('مسجل في ضريبة القيمة المضافة');
  else if (card.address.country === SA && !/^3\d{13}3$/.test(card.tax_number ?? '')) gaps.push('رقم ضريبي سعودي صحيح (15 رقمًا يبدأ وينتهي بـ3)');
  return [...new Set(gaps)];
}

async function load(tx: Tx, c: Ctx, id: number, lock = false) {
  const { rows: [p] } = await tx.query(
    `select p.*, coalesce((select array_agg(branch_id order by branch_id) from party_branches b where b.party_id = p.id), '{}') as branch_ids
     from parties p where p.id = $1 and p.company_id = $2 and p.kind = 'supplier'${lock ? ' for update of p' : ''}`, [id, c.companyId]);
  if (!p) fail('المورد غير موجود', 404);
  return p;
}

// Every value that was typed is checked; values that are only missing are allowed and listed instead.
async function normalize(tx: Tx, c: Ctx, input: SupplierInput, before: Card | null) {
  const pick = <K extends keyof SupplierInput>(k: K, fallback: any) => (input[k] === undefined ? fallback : input[k]);
  const reference = str(numText(pick('reference', before?.reference), 30));
  if (!reference) bad('reference', MSG.reference);
  const name = str(pick('name', before?.name));
  if (!name) bad('name', MSG.name);
  const scope = pick('scope', before?.scope ?? 'local');
  if (!['local', 'foreign'].includes(scope)) bad('scope', 'التصنيف: محلي أو خارجي');
  const status = pick('status', before?.status ?? 'active');
  if (!['active', 'stopped'].includes(status)) bad('status', 'الحالة: نشط أو موقوف للتعامل الجديد');

  // currency: an active one; a suspended or unknown one is kept only when it is the card's existing value
  const currency = String(pick('currency', before?.currency ?? 'SAR') ?? '').trim().toUpperCase();
  const currencies = await activeCurrencies(tx, c);
  const known = currencies.find((x) => x.code === currency);
  if (!currency) bad('currency', MSG.currency);
  if ((!known || known.status !== 'active') && currency !== before?.currency) bad('currency', MSG.currency);

  const phone = numText(pick('phone', before?.phone)), phone2 = numText(pick('phone2', before?.phone2));
  for (const [k, v] of [['phone', phone], ['phone2', phone2]] as const) if (v && !PHONE.test(v)) bad(k, 'رقم الاتصال غير صحيح؛ أرقام مع + أو مسافات أو شرطات فقط');
  const email = str(pick('email', before?.email)), email2 = str(pick('email2', before?.email2));
  for (const [k, v] of [['email', email], ['email2', email2]] as const) if (v && !EMAIL.test(v)) bad(k, 'البريد الإلكتروني غير صحيح');
  const website = str(pick('website', before?.website), 300);
  if (website && !WEBSITE.test(website)) bad('website', 'الموقع يبدأ بـ http:// أو https:// ويكون رابطًا واضحًا');

  const termsMode = pick('terms_mode', before?.terms_mode ?? 'settings');
  if (!['settings', 'custom'].includes(termsMode)) bad('terms_mode', 'شروط السداد: من إعدادات المشتريات أو مدة خاصة');
  let termsDays: number | null = null;
  if (termsMode === 'custom') {
    const raw = pick('terms_days', before?.terms_days);
    const t = raw === null || raw === undefined || String(raw).trim() === '' ? NaN : Number(DIGITS(String(raw).trim()));
    if (!Number.isInteger(t) || t < 0 || t > 3650) bad('terms_days', MSG.terms);
    termsDays = t;
  }

  const branchAccess = pick('branch_access', before?.branch_access ?? 'all');
  if (!['all', 'selected'].includes(branchAccess)) bad('branch_access', 'نطاق الفروع: جميع الفروع أو فروع محددة');
  let branchIds: number[] = [];
  if (branchAccess === 'selected') {
    branchIds = [...new Set((pick('branch_ids', before?.branch_ids) ?? []).map(Number))] as number[];
    const branches = await branchesOf(tx, c);
    const old = new Set(before?.branch_ids ?? []);
    for (const id of branchIds) {
      const br = branches.find((x) => x.id === id);
      // a branch that was already on the card stays even if stopped; a new one must be active and within the person's reach
      if (!br) bad('branch_ids', 'فرع غير موجود في هذه المنشأة');
      if (!old.has(id) && (!br!.active || (c.role === 'employee' && c.branchId && c.branchId !== id))) bad('branch_ids', MSG.branches);
    }
    if (!branchIds.some((id) => branches.find((x) => x.id === id)?.active)) bad('branch_ids', MSG.branches);
  } else if (c.role === 'employee' && c.branchId && before?.branch_access === 'selected') {
    bad('branch_access', 'توسيع نطاق المورد لجميع الفروع لمدير الشركة');
  }

  const vatStatus = pick('vat_status', before?.vat_status ?? 'unknown');
  if (!['unknown', 'registered', 'unregistered'].includes(vatStatus)) bad('vat_status', 'حالة التسجيل: غير محدد أو مسجل أو غير مسجل');
  const addr = { ...(before?.address ?? {}), ...(input.address ?? {}) } as Record<string, unknown>;
  const country = str(addr.country, 2)?.toUpperCase() ?? null;
  if (country && !COUNTRY.has(country)) bad('country', 'اختر دولة من القائمة');
  const taxNumber = str(numText(pick('tax_number', before?.tax_number), 30));
  if (taxNumber && vatStatus === 'unregistered') bad('tax_number', 'حالة التسجيل «غير مسجل» مع رقم تسجيل مدخل؛ صحح الحالة أو الرقم');
  if (taxNumber && (country ?? (scope === 'local' ? SA : null)) === SA && !/^3\d{13}3$/.test(taxNumber)) bad('tax_number', 'الرقم الضريبي السعودي 15 رقمًا يبدأ وينتهي بـ 3 (فحص شكلي فقط)');
  if (taxNumber && !/^[A-Za-z0-9\- ]{3,30}$/.test(taxNumber)) bad('tax_number', 'رقم التسجيل غير صحيح');
  const building = numText(addr.building, 10), postal = numText(addr.postal_code, 10);
  if (country === SA && building && !/^\d{4}$/.test(building)) bad('building', 'رقم المبنى في العنوان السعودي أربعة أرقام');
  if (country === SA && postal && !/^\d{5}$/.test(postal)) bad('postal_code', 'الرمز البريدي السعودي خمسة أرقام');
  const address = { country, city: str(addr.city), district: str(addr.district), street: str(addr.street), building, postal_code: postal };

  const bankIn = { ...(before?.bank ?? {}), ...(input.bank ?? {}) } as Record<string, unknown>;
  const iban = str(bankIn.iban, 50)?.replace(/\s+/g, '').toUpperCase() ?? null;
  if (iban && !ibanOk(DIGITS(iban))) bad('iban', 'رقم الآيبان غير صحيح (الصيغة أو رقم التحقق)');
  const swift = str(bankIn.swift, 20)?.replace(/\s+/g, '').toUpperCase() ?? null;
  if (swift && !SWIFT.test(swift)) bad('swift', 'رمز SWIFT من 8 أو 11 خانة');
  const accountNumber = numText(bankIn.account_number, 40);
  if (accountNumber && !/^[A-Za-z0-9\- ]{4,40}$/.test(accountNumber)) bad('account_number', 'رقم الحساب البنكي حروف وأرقام فقط');
  const bankCountry = str(bankIn.country, 2)?.toUpperCase() ?? null;
  if (bankCountry && !COUNTRY.has(bankCountry)) bad('bank_country', 'اختر دولة الحساب البنكي من القائمة');
  const bankCurrency = str(bankIn.currency, 3)?.toUpperCase() ?? null;
  if (bankCurrency) {
    const k = currencies.find((x) => x.code === bankCurrency);
    if ((!k || k.status !== 'active') && bankCurrency !== before?.bank?.currency) bad('bank_currency', MSG.currency);
  }
  const bank = {
    name: str(bankIn.name), account_name: str(bankIn.account_name), country: bankCountry, currency: bankCurrency,
    iban: iban ? DIGITS(iban) : null, account_number: accountNumber, swift, address: str(bankIn.address, 300),
  };

  // extra fields: names unique after case/space folding, no value without a name, stored as plain text
  const rows = (pick('custom_fields', before?.custom_fields) ?? []) as { name?: string; value?: string }[];
  if (!Array.isArray(rows) || rows.length > 50) bad('custom_fields', 'الحقول الإضافية حتى 50 صفًا');
  const seen = new Set<string>();
  const customFields: { name: string; value: string }[] = [];
  rows.forEach((r, i) => {
    const n = str(r?.name, 100), v = str(r?.value, 500);
    if (!n && !v) return;
    if (!n) bad(`custom_fields.${i}`, 'قيمة بلا اسم حقل؛ أدخل الاسم أو احذف الصف');
    const key = DIGITS(n!).toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) bad(`custom_fields.${i}`, `اسم الحقل «${n}» مكرر`);
    seen.add(key);
    customFields.push({ name: n!, value: v ?? '' });
  });
  const notes = str(pick('notes', before?.notes), 5000);

  return {
    reference: reference!, name: name!, legal_name: str(pick('legal_name', before?.legal_name)), trade_name: str(pick('trade_name', before?.trade_name)),
    contact_name: str(pick('contact_name', before?.contact_name)), status, scope, currency,
    phone, phone2, email, email2, website, terms_mode: termsMode, terms_days: termsDays, branch_access: branchAccess, branch_ids: branchIds,
    vat_status: vatStatus, tax_number: taxNumber, address, bank, custom_fields: customFields, notes,
  };
}

// Same legal/trade name or tax number on another supplier: shown, never blocked or merged. The acknowledgement is
// tied to exactly what matched, so a different match later asks again.
async function duplicates(tx: Tx, c: Ctx, card: { legal_name: string | null; trade_name: string | null; tax_number: string | null }, excludeId: number | null) {
  const fold = (s: string | null) => (s ? DIGITS(s).toLowerCase().replace(/\s+/g, ' ').trim() : null);
  const legal = fold(card.legal_name), trade = fold(card.trade_name), tax = card.tax_number?.replace(/\s+/g, '') ?? null;
  if (!legal && !trade && !tax) return { matches: [], ack: null as string | null };
  const { rows } = await tx.query(
    `select id, reference, name from parties where company_id = $1 and kind = 'supplier' and ($2::int is null or id <> $2) and (
       (coalesce(billing->>'legalName','') <> '' and lower(regexp_replace(btrim(billing->>'legalName'), '\\s+', ' ', 'g')) in (coalesce($3, ''), coalesce($4, ''))) or
       (coalesce(trade_name,'') <> '' and lower(regexp_replace(btrim(trade_name), '\\s+', ' ', 'g')) in (coalesce($3, ''), coalesce($4, ''))) or
       ($5::text is not null and coalesce(vat_number,'') <> '' and replace(vat_number, ' ', '') = $5))
     order by id`, [c.companyId, excludeId, legal, trade, tax]);
  const ack = rows.length ? createHash('sha256').update(JSON.stringify({ legal, trade, tax, ids: rows.map((r) => r.id) })).digest('hex').slice(0, 24) : null;
  return { matches: rows, ack };
}

async function checkAccount(tx: Tx, c: Ctx, side: 'payables' | 'advance', id: unknown, list?: Acc[]) {
  const n = Number(id);
  const choices = list ?? (side === 'payables' ? await payablesChoices(tx, c) : await advanceChoices(tx, c));
  const a = choices.find((x) => x.id === n);
  if (!a) bad(side === 'payables' ? 'payables_account_id' : 'advance_account_id', MSG.account(side));
  return a!;
}

// The customer side of "link a customer": an existing one keeps everything it has; a new one is created once, here,
// in the same save. Nothing is offset or moved between the two ledgers.
async function linkCustomer(tx: Tx, c: Ctx, input: SupplierInput['customer'], current: number | null, card: { name: string; legal_name: string | null }) {
  const mode = input?.mode ?? (current ? 'existing' : 'none');
  if (mode === 'none') return null;
  if (mode === 'existing') {
    const id = Number(input?.id ?? current);
    if (!Number.isInteger(id) || id <= 0) bad('customer', MSG.customer);
    const { rows: [k] } = await tx.query(`select id, stopped from parties where id = $1 and company_id = $2 and kind = 'customer'`, [id, c.companyId]);
    if (!k || (k.stopped && id !== current)) bad('customer', MSG.customer);
    return id;
  }
  if (mode !== 'create') bad('customer', 'طريقة ربط العميل غير معروفة');
  const name = str(input?.name) ?? card.name;
  const scope = input?.scope ?? 'local';
  if (scope === 'foreign') {
    const { rows: [co] } = await tx.query(`select pack_accounts->>'customers_foreign' as f from companies where id = $1`, [c.companyId]);
    if (!co?.f) bad('customer', 'حساب العملاء الخارجيين 1120102 غير مفعل في هذه المنشأة؛ فعّله من ربط الحسابات أو اختر عميلًا محليًا أو «بدون ربط»');
  }
  const created = await createParty(tx, c, { kind: 'customer', scope, name, billing: str(input?.legal_name ?? card.legal_name) ? { legalName: str(input?.legal_name ?? card.legal_name) } : {} });
  return created.id as number;
}

async function saveBranches(tx: Tx, c: Ctx, id: number, ids: number[]) {
  await tx.query('delete from party_branches where party_id = $1 and company_id = $2', [id, c.companyId]);
  for (const b of ids) await tx.query('insert into party_branches(company_id, party_id, branch_id) values ($1,$2,$3)', [c.companyId, id, b]);
}

const billingOf = (old: Record<string, unknown>, n: Awaited<ReturnType<typeof normalize>>) => ({
  ...old, legalName: n.legal_name ?? '', vatStatus: n.vat_status === 'unknown' ? '' : n.vat_status, taxNumber: n.tax_number ?? '',
  country: n.address.country ?? '', city: n.address.city ?? '', district: n.address.district ?? '', street: n.address.street ?? '',
  buildingNumber: n.address.building ?? '', postalCode: n.address.postal_code ?? '',
  profileVersion: Number(old.profileVersion ?? 0) + 1,
});

// The AI accountant's supplier card (2026-12-10): common names are read as the card's fields, and a field the card does
// not have is refused instead of dropped, so the agent corrects itself. The screen's own requests are left as they are.
const SUPPLIER_KEYS = ['reference', 'name', 'legal_name', 'trade_name', 'contact_name', 'status', 'scope', 'currency', 'phone', 'phone2', 'email', 'email2',
  'website', 'payables_account_id', 'advance_account_id', 'account_reason', 'terms_mode', 'terms_days', 'branch_access', 'branch_ids', 'vat_status',
  'tax_number', 'address', 'bank', 'customer', 'custom_fields', 'notes', 'request_id', 'ack', 'version'];
const SUPPLIER_ALIAS: Record<string, string> = { vat_number: 'tax_number', vatNumber: 'tax_number', vat: 'tax_number', taxNumber: 'tax_number',
  legalName: 'legal_name', tradeName: 'trade_name', contact: 'contact_name', mobile: 'phone', iban: 'bank.iban' };
const SUPPLIER_IDS: Record<string, string> = { cr_number: 'السجل التجاري', crNumber: 'السجل التجاري', commercial_register: 'السجل التجاري',
  cr: 'السجل التجاري', unified_number: 'الرقم الموحد 700', national_id: 'الهوية الوطنية' };
function agentSupplier(c: Ctx, input: SupplierInput): SupplierInput {
  if (c.via !== 'ai' || !input || typeof input !== 'object') return input;
  const out: any = {};
  const extra: { name: string; value: string }[] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (SUPPLIER_KEYS.includes(k)) out[k] = v;
    else if (SUPPLIER_ALIAS[k] === 'bank.iban') out.bank = { ...(out.bank ?? (input as any).bank ?? {}), iban: v };
    else if (SUPPLIER_ALIAS[k]) { if (out[SUPPLIER_ALIAS[k]] == null || out[SUPPLIER_ALIAS[k]] === '') out[SUPPLIER_ALIAS[k]] = v; }
    else if (SUPPLIER_IDS[k]) { if (v != null && String(v).trim()) extra.push({ name: SUPPLIER_IDS[k], value: String(v).trim() }); }
    else fail(`الحقل «${k}» ليس من حقول بطاقة المورد. الحقول: ${SUPPLIER_KEYS.join('، ')} — السجل التجاري يُحفظ في custom_fields`, 400, { field: k });
  }
  if (extra.length) {
    const have = Array.isArray(out.custom_fields) ? out.custom_fields : [];
    out.custom_fields = [...have, ...extra.filter((e) => !have.some((h: any) => h?.name === e.name))];
  }
  if (out.tax_number && !out.vat_status) out.vat_status = 'registered';
  return out;
}

export async function createSupplier(tx: Tx, c: Ctx, input: SupplierInput) {
  requireEdit(c);
  input = agentSupplier(c, input);
  const requestId = str(input.request_id, 100);
  if (requestId) {
    const { rows: [seen] } = await tx.query(`select id from parties where company_id = $1 and request_id = $2`, [c.companyId, requestId]);
    if (seen) return { ...(await readSupplier(tx, c, seen.id)), replayed: true };
  }
  const n = await normalize(tx, c, input, null);
  if (n.status === 'stopped' && !canStatus(c)) fail('إنشاء مورد موقوف يحتاج صلاحية الاعتماد', 403);
  const { rows: [taken] } = await tx.query(`select id from parties where company_id = $1 and kind = 'supplier' and upper(btrim(reference)) = upper($2)`, [c.companyId, n.reference]);
  if (taken) fail(MSG.refTaken, 409, { field: 'reference' });
  const dup = await duplicates(tx, c, n, null);
  if (dup.ack && input.ack !== dup.ack) fail('توجد بطاقة مورد مشابهة بالاسم القانوني أو التجاري أو الرقم الضريبي؛ اطلع عليها وأكد إنشاء بطاقة مستقلة', 409, { duplicates: dup.matches, ack: dup.ack });

  const payables = await payablesChoices(tx, c), advances = await advanceChoices(tx, c);
  const def = await defaultsFor(tx, c, n.scope, payables, advances);
  const payId = input.payables_account_id ?? def.payables?.id;
  const advId = input.advance_account_id ?? def.advance?.id;
  if (!payId) bad('payables_account_id', MSG.missingDefault('payables'));
  if (!advId) bad('advance_account_id', MSG.missingDefault('advance'));
  const pay = await checkAccount(tx, c, 'payables', payId, payables);
  const adv = await checkAccount(tx, c, 'advance', advId, advances);
  const custom = pay.id !== def.payables?.id || adv.id !== def.advance?.id;
  const reason = str(input.account_reason, 500);
  if (custom) {
    if (!canLink(c)) fail('اختيار حساب غير الافتراضي يحتاج صلاحية تعديل الربط المحاسبي', 403);
    if (!reason) bad('account_reason', MSG.reason);
  }
  const customer = await linkCustomer(tx, c, input.customer, null, n);
  const { rows: [p] } = await tx.query(
    `insert into parties(company_id, kind, name, scope, phone, email, vat_number, billing, stopped, reference, trade_name, contact_name, phone2, email2, website,
       currency, payables_account_id, advance_account_id, terms_mode, terms_days, branch_access, bank, custom_fields, notes, linked_customer_id, request_id, created_by, updated_by, updated_at)
     values ($1,'supplier',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$26,now()) returning id`,
    [c.companyId, n.name, n.scope, n.phone, n.email, n.tax_number, JSON.stringify(billingOf({}, n)), n.status === 'stopped', n.reference, n.trade_name,
      n.contact_name, n.phone2, n.email2, n.website, n.currency, pay.id, adv.id, n.terms_mode, n.terms_days, n.branch_access,
      JSON.stringify(n.bank), JSON.stringify(n.custom_fields), n.notes, customer, requestId, c.userId]);
  await saveBranches(tx, c, p.id, n.branch_ids);
  if (custom) await tx.query(
    'insert into party_account_log(company_id, party_id, before, after, reason, created_by) values ($1,$2,$3,$4,$5,$6)',
    [c.companyId, p.id, JSON.stringify({ payables_account_id: def.payables?.id ?? null, advance_account_id: def.advance?.id ?? null, scope: n.scope, default: true }),
      JSON.stringify({ payables_account_id: pay.id, advance_account_id: adv.id, scope: n.scope }), reason, c.userId]);
  await audit(tx, c, 'supplier.create', 'party', p.id, { after: { ...n, payables_account_id: pay.id, advance_account_id: adv.id, linked_customer_id: customer } });
  return readSupplier(tx, c, p.id);
}

export async function updateSupplier(tx: Tx, c: Ctx, id: number, input: SupplierInput) {
  requireEdit(c);
  input = agentSupplier(c, input);
  const row = await load(tx, c, id, true);
  if (input.version == null || Number(input.version) !== row.version) fail(MSG.stale, 409);
  const before = shape(row);
  const n = await normalize(tx, c, input, before);
  if (n.status !== before.status && !canStatus(c)) fail('تغيير حالة المورد يحتاج صلاحية الاعتماد', 403);
  if (n.status === 'active' && before.status === 'stopped') await readyToTrade(tx, c, row, n);
  if (upperTrim(n.reference) !== upperTrim(before.reference)) {
    const { rows: [taken] } = await tx.query(`select id from parties where company_id = $1 and kind = 'supplier' and id <> $2 and upper(btrim(reference)) = upper($3)`, [c.companyId, id, n.reference]);
    if (taken) fail(MSG.refTaken, 409, { field: 'reference' });
  }
  // the duplicate warning only returns when the matching data itself changed
  const fold = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
  if (fold(n.legal_name) !== fold(before.legal_name) || fold(n.trade_name) !== fold(before.trade_name) || fold(n.tax_number) !== fold(before.tax_number)) {
    const dup = await duplicates(tx, c, n, id);
    if (dup.ack && input.ack !== dup.ack) fail('توجد بطاقة مورد مشابهة بالاسم القانوني أو التجاري أو الرقم الضريبي؛ اطلع عليها وأكد الحفظ', 409, { duplicates: dup.matches, ack: dup.ack });
  }
  if (n.scope !== before.scope) {
    // a new classification applies to new documents only; a balance on the current control account must be settled first
    const ids = [...new Set([...(await controlAccounts(tx, c, 'supplier')), ...(before.payables_account_id ? [before.payables_account_id] : [])])];
    const { rows: open } = await tx.query(
      `select 1 from journal_lines where company_id = $1 and party_id = $2 and account_id = any($3::int[]) group by account_id having sum(debit - credit) <> 0 limit 1`, [c.companyId, id, ids]);
    if (open.length) bad('scope', 'للمورد رصيد قائم على حساب الذمم الحالي — سوِّه أولًا؛ تغيير التصنيف لا ينقل الأرصدة ولا يعيد كتابة المستندات السابقة');
  }
  // accounts: a change is the manager's, with a reason, and is logged. A card that never had its own accounts
  // may take the defaults it was already posting to without a reason.
  const payables = await payablesChoices(tx, c), advances = await advanceChoices(tx, c);
  const def = await defaultsFor(tx, c, n.scope, payables, advances);
  // not sent: keep the card's account; sent empty: the default for the (possibly new) classification
  const payId = input.payables_account_id === undefined ? (before.payables_account_id ?? def.payables?.id) : (input.payables_account_id ?? def.payables?.id);
  const advId = input.advance_account_id === undefined ? (before.advance_account_id ?? def.advance?.id) : (input.advance_account_id ?? def.advance?.id);
  if (!payId) bad('payables_account_id', MSG.missingDefault('payables'));
  if (!advId) bad('advance_account_id', MSG.missingDefault('advance'));
  const payChanged = payId !== before.payables_account_id && !(before.payables_account_id == null && payId === def.payables?.id);
  const advChanged = advId !== before.advance_account_id && !(before.advance_account_id == null && advId === def.advance?.id);
  const pay = payChanged || payId !== before.payables_account_id ? await checkAccount(tx, c, 'payables', payId, payables) : { id: payId };
  const adv = advChanged || advId !== before.advance_account_id ? await checkAccount(tx, c, 'advance', advId, advances) : { id: advId };
  const reason = str(input.account_reason, 500);
  if (payChanged || advChanged || (n.scope !== before.scope)) {
    if (!canLink(c)) fail('تغيير الربط المحاسبي أو التصنيف المؤثر عليه يحتاج صلاحية تعديل الربط', 403);
    if (!reason) bad('account_reason', MSG.reason);
  }
  const customer = await linkCustomer(tx, c, input.customer, before.linked_customer_id, n);
  await tx.query(
    `update parties set name = $2, scope = $3, phone = $4, email = $5, vat_number = $6, billing = $7, stopped = $8, reference = $9, trade_name = $10,
       contact_name = $11, phone2 = $12, email2 = $13, website = $14, currency = $15, payables_account_id = $16, advance_account_id = $17,
       terms_mode = $18, terms_days = $19, branch_access = $20, bank = $21, custom_fields = $22, notes = $23, linked_customer_id = $24,
       version = version + 1, updated_by = $25, updated_at = now()
     where id = $1`,
    [id, n.name, n.scope, n.phone, n.email, n.tax_number, JSON.stringify(billingOf(row.billing ?? {}, n)), n.status === 'stopped', n.reference, n.trade_name,
      n.contact_name, n.phone2, n.email2, n.website, n.currency, pay.id, adv.id, n.terms_mode, n.terms_days, n.branch_access,
      JSON.stringify(n.bank), JSON.stringify(n.custom_fields), n.notes, customer, c.userId]);
  await saveBranches(tx, c, id, n.branch_ids);
  if (payChanged || advChanged || n.scope !== before.scope) await tx.query(
    'insert into party_account_log(company_id, party_id, before, after, reason, created_by) values ($1,$2,$3,$4,$5,$6)',
    [c.companyId, id, JSON.stringify({ payables_account_id: before.payables_account_id, advance_account_id: before.advance_account_id, scope: before.scope }),
      JSON.stringify({ payables_account_id: pay.id, advance_account_id: adv.id, scope: n.scope }), reason, c.userId]);
  await audit(tx, c, 'supplier.update', 'party', id, { reason: payChanged || advChanged ? reason : null, before, after: { ...n, payables_account_id: pay.id, advance_account_id: adv.id, linked_customer_id: customer } });
  return readSupplier(tx, c, id);
}
const upperTrim = (s: string | null | undefined) => (s ?? '').trim().toUpperCase();

// Before new business again: the card's accounts, currency and branches must still be usable.
async function readyToTrade(tx: Tx, c: Ctx, row: any, n: { currency: string; branch_access: string; branch_ids: number[] }) {
  if (row.payables_account_id) await checkAccount(tx, c, 'payables', row.payables_account_id);
  if (row.advance_account_id) await checkAccount(tx, c, 'advance', row.advance_account_id);
  if (n.currency !== 'SAR') {
    const { rows: [k] } = await tx.query(`select status from currencies where company_id = $1 and code = $2`, [c.companyId, n.currency]);
    if (k?.status !== 'active') bad('currency', MSG.currency);
  }
  if (n.branch_access === 'selected') {
    const branches = await branchesOf(tx, c);
    if (!n.branch_ids.some((id) => branches.find((b) => b.id === id)?.active)) bad('branch_ids', MSG.branches);
  }
}

export async function setSupplierStatus(tx: Tx, c: Ctx, id: number, input: { status?: string; version?: number }) {
  if (!canStatus(c)) fail('تغيير حالة المورد يحتاج صلاحية الاعتماد', 403);
  const row = await load(tx, c, id, true);
  if (input.version == null || Number(input.version) !== row.version) fail(MSG.stale, 409);
  const status = input.status === 'stopped' ? 'stopped' : input.status === 'active' ? 'active' : fail('حالة غير معروفة');
  const card = shape(row);
  if (card.status === status) fail(status === 'active' ? 'المورد نشط بالفعل' : 'المورد موقوف بالفعل');
  if (status === 'active') await readyToTrade(tx, c, row, { currency: card.currency ?? 'SAR', branch_access: card.branch_access, branch_ids: card.branch_ids });
  await tx.query('update parties set stopped = $2, version = version + 1, updated_by = $3, updated_at = now() where id = $1', [id, status === 'stopped', c.userId]);
  await audit(tx, c, status === 'stopped' ? 'supplier.stop' : 'supplier.activate', 'party', id, { before: { status: card.status }, after: { status } });
  return readSupplier(tx, c, id);
}

// ---------------------------------------------------------------- balances (derived from the books, never typed)

// Payables balance: posted lines on liability accounts for this supplier (what we owe, positive). Advances are an asset
// and are shown on their own, never netted. Overdue: open payable lots past their due date. The visible branches follow
// the database's row security for the person, so totals never include another branch's lines.
async function balances(tx: Tx, c: Ctx, ids: number[]) {
  if (!ids.length) return new Map<number, { balance: string; advances: string; overdue: string | null }>();
  const { rows } = await tx.query(
    `select p.id,
       (select coalesce(sum(jl.credit - jl.debit), 0) from journal_lines jl join accounts a on a.id = jl.account_id
         where jl.company_id = $1 and jl.party_id = p.id and a.classification = 'liability')::numeric(20,2)::text as balance,
       (select coalesce(sum(jl.debit - jl.credit), 0) from journal_lines jl join accounts a on a.id = jl.account_id
         where jl.company_id = $1 and jl.party_id = p.id and a.classification = 'asset' and (a.id = p.advance_account_id or exists (
           select 1 from account_role_bindings b where b.company_id = $1 and b.role_key = 'advances' and b.account_id = a.id)
           or exists (select 1 from account_definitions d where d.account_id = a.id and d.valid_to is null and d.code = '11401')))::numeric(20,2)::text as advances,
       (select count(*) from supplier_open s where s.company_id = $1 and s.party_id = p.id and s.kind = 'payable')::int as lots,
       (select (coalesce(sum(s.carrying_base), 0) / 100.0)::numeric(20,2)::text from supplier_open s join pur_documents d on d.id = s.document_id
         where s.company_id = $1 and s.party_id = p.id and s.kind = 'payable' and s.remaining_original > 0 and d.due_date < $3::date) as overdue
     from parties p where p.company_id = $1 and p.id = any($2::int[])`, [c.companyId, ids, today()]);
  // Overdue comes from the purchasing lots, which carry due dates. A balance with no lot behind it has no known due date:
  // it shows as not available, never as zero.
  return new Map(rows.map((r) => [r.id as number, {
    balance: r.balance as string, advances: r.advances as string,
    overdue: r.lots > 0 || r.balance === '0.00' ? r.overdue as string : null,
  }]));
}

const visibleTo = (c: Ctx, p: any) =>
  !(c.role === 'employee' && c.branchId) || p.branch_access === 'all' || (p.branch_ids ?? []).includes(c.branchId);

export async function listSuppliers(tx: Tx, c: Ctx, query: { q?: string; scope?: string; currency?: string; status?: string; completeness?: string; page?: string | number; page_size?: string | number } = {}) {
  requireOp(c, 'view');
  const { rows } = await tx.query(
    `select p.*, coalesce((select array_agg(branch_id) from party_branches b where b.party_id = p.id), '{}') as branch_ids,
            (select json_build_object('code', d.code, 'name', d.name) from account_definitions d where d.account_id = p.payables_account_id and d.valid_to is null) as payables_account
     from parties p where p.company_id = $1 and p.kind = 'supplier' order by coalesce(p.reference, ''), p.name`, [c.companyId]);
  const all = rows.filter((p) => visibleTo(c, p)).map((p) => {
    const card = shape(p);
    return { row: p, card, missing: missing(card) };
  });
  const summary = {
    total: all.length,
    local: all.filter((x) => x.card.scope === 'local').length,
    foreign: all.filter((x) => x.card.scope === 'foreign').length,
    incomplete: all.filter((x) => x.missing.length).length,
  };
  const fold = (s: unknown) => DIGITS(String(s ?? '')).toLowerCase().replace(/\s+/g, ' ').trim();
  const q = fold(query.q);
  const filtered = all.filter(({ row, card, missing: m }) =>
    (!q || [card.reference, card.name, card.legal_name, card.trade_name, card.contact_name, card.phone, card.phone2, card.email, card.email2, card.tax_number]
      .some((v) => fold(v).includes(q) || fold(v).replace(/\s/g, '').includes(q.replace(/\s/g, '')))) &&
    (!['local', 'foreign'].includes(String(query.scope)) || card.scope === query.scope) &&
    (!query.currency || query.currency === 'all' || (card.currency ?? '') === query.currency) &&
    (!['active', 'stopped'].includes(String(query.status)) || card.status === query.status) &&
    (query.completeness !== 'complete' || !m.length) && (query.completeness !== 'incomplete' || m.length > 0) && !!row);
  // the page size the screen asked for (?page_size=, 25 by default); a page past the end gives the last page
  const size = pageOf(query)?.size ?? DEFAULT_PAGE_SIZE;
  const page = Math.min(Math.max(1, Math.floor(Number(query.page) || 1)), Math.max(1, Math.ceil(filtered.length / size)));
  const slice = filtered.slice((page - 1) * size, page * size);
  const money = await balances(tx, c, slice.map((x) => x.card.id));
  const { rows: curRows } = await tx.query(`select distinct currency from parties where company_id = $1 and kind = 'supplier' and currency is not null order by 1`, [c.companyId]);
  // A card without its own account posts to its classification's default; show that account, marked as the default.
  const fallback: Record<string, { code: string; name: string } | null> = {};
  for (const scope of ['local', 'foreign'] as const) {
    if (!slice.some((x) => x.card.scope === scope && !x.row.payables_account)) continue;
    const d = (await defaultsFor(tx, c, scope)).payables;
    fallback[scope] = d ? { code: d.code, name: d.name } : null;
  }
  return {
    summary, total: filtered.length, page, page_size: size,
    currencies: curRows.map((r) => r.currency),
    rows: slice.map(({ row, card, missing: m }) => ({
      id: card.id, reference: card.reference, name: card.name, legal_name: card.legal_name, scope: card.scope,
      country: card.address.country, country_name: card.address.country ? COUNTRY.get(card.address.country) ?? card.address.country : null,
      currency: card.currency, status: card.status, missing: m.length, version: card.version,
      payables_account: row.payables_account ?? (fallback[card.scope] ? { ...fallback[card.scope], default: true } : null), ...money.get(card.id),
    })),
    can: can(c),
  };
}

export async function readSupplier(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'view');
  const row = await load(tx, c, id);
  if (!visibleTo(c, row)) fail('المورد غير متاح لفرعك', 404);
  const card = shape(row);
  const accountOf = async (accId: number | null) => {
    if (!accId) return null;
    const { rows: [a] } = await tx.query(`select a.id, d.code, d.name from accounts a left join account_definitions d on d.account_id = a.id and d.valid_to is null where a.id = $1`, [accId]);
    return a ?? null;
  };
  const [pay, adv] = await Promise.all([accountOf(card.payables_account_id), accountOf(card.advance_account_id)]);
  const payOk = !card.payables_account_id || (await payablesChoices(tx, c)).some((a) => a.id === card.payables_account_id);
  const advOk = !card.advance_account_id || (await advanceChoices(tx, c)).some((a) => a.id === card.advance_account_id);
  const { rows: log } = await tx.query(
    `select l.id, l.before, l.after, l.reason, l.created_at, u.full_name as created_by from party_account_log l left join users u on u.id = l.created_by
     where l.party_id = $1 and l.company_id = $2 order by l.id desc`, [id, c.companyId]);
  const { rows: files } = await tx.query(
    `select a.id, a.filename, a.mime, a.size, a.uploaded_at, u.full_name as uploaded_by from attachments a left join users u on u.id = a.uploaded_by
     where a.party_id = $1 and a.company_id = $2 and a.excluded_at is null order by a.id`, [id, c.companyId]);
  let customer = null;
  if (card.linked_customer_id) {
    const { rows: [k] } = await tx.query(
      `select p.id, p.name, p.scope, p.stopped, (select coalesce(sum(jl.debit - jl.credit), 0) from journal_lines jl join accounts a on a.id = jl.account_id
         where jl.company_id = $2 and jl.party_id = p.id and a.classification = 'asset')::numeric(20,2)::text as balance
       from parties p where p.id = $1 and p.company_id = $2`, [card.linked_customer_id, c.companyId]);
    customer = k ?? null;
  }
  const { rows: cur } = await tx.query(`select code, status from currencies where company_id = $1 and code = $2`, [c.companyId, card.currency]);
  return {
    card, missing: missing(card), money: (await balances(tx, c, [id])).get(id),
    accounts: { payables: pay, advance: adv, payables_ok: payOk, advance_ok: advOk },
    currency_status: card.currency === 'SAR' ? 'active' : cur[0]?.status ?? (card.currency ? 'unknown' : null),
    terms_default: await termsDefault(tx, c), account_log: log, attachments: files, customer,
    can: can(c),
  };
}

export async function addSupplierFile(tx: Tx, c: Ctx, id: number, file: { filename: string; data: Buffer }) {
  requireEdit(c);
  const row = await load(tx, c, id);
  if (!visibleTo(c, row)) fail('المورد غير متاح لفرعك', 404);
  return addAttachment(tx, c, { party_id: id }, file);
}

// ---------------------------------------------------------------- for documents

// The supplier's own accounts, re-checked when a document uses them: a stopped or ineligible account is a setup
// fault the document reports, never silently swapped for another one.
export async function supplierAccount(tx: Tx, c: Ctx, supplierId: number, side: 'payables' | 'advance'): Promise<number | null> {
  const { rows: [p] } = await tx.query(`select payables_account_id, advance_account_id, name from parties where id = $1 and company_id = $2`, [supplierId, c.companyId]);
  const id = side === 'payables' ? p?.payables_account_id : p?.advance_account_id;
  if (!id) return null;
  const ok = (side === 'payables' ? await payablesChoices(tx, c) : await advanceChoices(tx, c)).some((a) => a.id === id);
  if (!ok) fail(`خلل في إعداد المورد «${p.name}»: ${side === 'payables' ? 'حساب ذمم المورد' : 'حساب دفعات المورد المقدمة'} المرتبط لم يعد مؤهلًا؛ حدّث الربط من بطاقة المورد`);
  return id;
}

// The due date a new document gets when it does not set one: the supplier's own days, or the purchasing default.
export async function supplierDueDays(tx: Tx, c: Ctx, supplierId: number): Promise<number | null> {
  const { rows: [p] } = await tx.query(`select terms_mode, terms_days from parties where id = $1 and company_id = $2`, [supplierId, c.companyId]);
  if (p?.terms_mode === 'custom') return p.terms_days;
  return termsDefault(tx, c);
}

// May this supplier start new business in this branch? Old documents (payments, returns, settlements) do not ask.
export async function supplierOpen(tx: Tx, c: Ctx, supplierId: number, branchId: number | null) {
  const { rows: [p] } = await tx.query(
    `select stopped, branch_access, name, coalesce((select array_agg(branch_id) from party_branches b where b.party_id = parties.id), '{}') as branch_ids
     from parties where id = $1 and company_id = $2`, [supplierId, c.companyId]);
  if (!p) return;
  if (p.stopped) fail(`المورد «${p.name}» موقوف للتعامل الجديد؛ يبقى سداد مستنداته السابقة وتسويتها متاحًا`);
  if (branchId && p.branch_access === 'selected' && !p.branch_ids.includes(branchId)) fail(`المورد «${p.name}» غير متاح لهذا الفرع`);
}
