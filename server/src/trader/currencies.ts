import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, isManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate, today } from '../core/audit.ts';
import { pageOf } from '../core/paging.ts';

// Settings → foreign currencies. A currency row holds the identity of one foreign currency in one company,
// its hand-entered rates (SAR for one unit, never the inverse) and its gain and loss accounts.
// Nothing here posts, revalues, or touches a document: documents keep their own rate snapshot.

export const BASE = 'SAR';

// The supported currencies. A company picks from here; there is no free-typed money code.
// decimals is the minor unit of amounts in that currency, independent of how precise a rate is.
export const CATALOG: { code: string; name_ar: string; name_en: string; symbol: string; decimals: number }[] = [
  { code: 'SAR', name_ar: 'ريال سعودي', name_en: 'Saudi Riyal', symbol: 'ر.س', decimals: 2 },
  { code: 'USD', name_ar: 'دولار أمريكي', name_en: 'US Dollar', symbol: '$', decimals: 2 },
  { code: 'EUR', name_ar: 'يورو', name_en: 'Euro', symbol: '€', decimals: 2 },
  { code: 'GBP', name_ar: 'جنيه إسترليني', name_en: 'Pound Sterling', symbol: '£', decimals: 2 },
  { code: 'CNY', name_ar: 'يوان صيني', name_en: 'Chinese Yuan', symbol: '¥', decimals: 2 },
  { code: 'JPY', name_ar: 'ين ياباني', name_en: 'Japanese Yen', symbol: '¥', decimals: 0 },
  { code: 'INR', name_ar: 'روبية هندية', name_en: 'Indian Rupee', symbol: '₹', decimals: 2 },
  { code: 'PKR', name_ar: 'روبية باكستانية', name_en: 'Pakistani Rupee', symbol: '₨', decimals: 2 },
  { code: 'BDT', name_ar: 'تاكا بنغلاديشية', name_en: 'Bangladeshi Taka', symbol: '৳', decimals: 2 },
  { code: 'TRY', name_ar: 'ليرة تركية', name_en: 'Turkish Lira', symbol: '₺', decimals: 2 },
  { code: 'AED', name_ar: 'درهم إماراتي', name_en: 'UAE Dirham', symbol: 'د.إ', decimals: 2 },
  { code: 'KWD', name_ar: 'دينار كويتي', name_en: 'Kuwaiti Dinar', symbol: 'د.ك', decimals: 3 },
  { code: 'BHD', name_ar: 'دينار بحريني', name_en: 'Bahraini Dinar', symbol: 'د.ب', decimals: 3 },
  { code: 'QAR', name_ar: 'ريال قطري', name_en: 'Qatari Riyal', symbol: 'ر.ق', decimals: 2 },
  { code: 'OMR', name_ar: 'ريال عماني', name_en: 'Omani Rial', symbol: 'ر.ع', decimals: 3 },
  { code: 'JOD', name_ar: 'دينار أردني', name_en: 'Jordanian Dinar', symbol: 'د.أ', decimals: 3 },
  { code: 'EGP', name_ar: 'جنيه مصري', name_en: 'Egyptian Pound', symbol: 'ج.م', decimals: 2 },
  { code: 'IQD', name_ar: 'دينار عراقي', name_en: 'Iraqi Dinar', symbol: 'ع.د', decimals: 3 },
  { code: 'YER', name_ar: 'ريال يمني', name_en: 'Yemeni Rial', symbol: 'ر.ي', decimals: 2 },
  { code: 'SDG', name_ar: 'جنيه سوداني', name_en: 'Sudanese Pound', symbol: 'ج.س', decimals: 2 },
  { code: 'LBP', name_ar: 'ليرة لبنانية', name_en: 'Lebanese Pound', symbol: 'ل.ل', decimals: 2 },
  { code: 'SYP', name_ar: 'ليرة سورية', name_en: 'Syrian Pound', symbol: 'ل.س', decimals: 2 },
  { code: 'MAD', name_ar: 'درهم مغربي', name_en: 'Moroccan Dirham', symbol: 'د.م', decimals: 2 },
  { code: 'TND', name_ar: 'دينار تونسي', name_en: 'Tunisian Dinar', symbol: 'د.ت', decimals: 3 },
  { code: 'DZD', name_ar: 'دينار جزائري', name_en: 'Algerian Dinar', symbol: 'د.ج', decimals: 2 },
  { code: 'LYD', name_ar: 'دينار ليبي', name_en: 'Libyan Dinar', symbol: 'ل.د', decimals: 3 },
  { code: 'CHF', name_ar: 'فرنك سويسري', name_en: 'Swiss Franc', symbol: 'CHF', decimals: 2 },
  { code: 'CAD', name_ar: 'دولار كندي', name_en: 'Canadian Dollar', symbol: '$', decimals: 2 },
  { code: 'AUD', name_ar: 'دولار أسترالي', name_en: 'Australian Dollar', symbol: '$', decimals: 2 },
  { code: 'HKD', name_ar: 'دولار هونغ كونغ', name_en: 'Hong Kong Dollar', symbol: '$', decimals: 2 },
  { code: 'SGD', name_ar: 'دولار سنغافوري', name_en: 'Singapore Dollar', symbol: '$', decimals: 2 },
  { code: 'KRW', name_ar: 'وون كوري جنوبي', name_en: 'South Korean Won', symbol: '₩', decimals: 0 },
  { code: 'IDR', name_ar: 'روبية إندونيسية', name_en: 'Indonesian Rupiah', symbol: 'Rp', decimals: 2 },
  { code: 'MYR', name_ar: 'رينغيت ماليزي', name_en: 'Malaysian Ringgit', symbol: 'RM', decimals: 2 },
  { code: 'THB', name_ar: 'بات تايلندي', name_en: 'Thai Baht', symbol: '฿', decimals: 2 },
  { code: 'VND', name_ar: 'دونغ فيتنامي', name_en: 'Vietnamese Dong', symbol: '₫', decimals: 0 },
  { code: 'PHP', name_ar: 'بيزو فلبيني', name_en: 'Philippine Peso', symbol: '₱', decimals: 2 },
  { code: 'LKR', name_ar: 'روبية سريلانكية', name_en: 'Sri Lankan Rupee', symbol: 'Rs', decimals: 2 },
  { code: 'ETB', name_ar: 'بر إثيوبي', name_en: 'Ethiopian Birr', symbol: 'Br', decimals: 2 },
  { code: 'KES', name_ar: 'شلن كيني', name_en: 'Kenyan Shilling', symbol: 'KSh', decimals: 2 },
  { code: 'ZAR', name_ar: 'راند جنوب أفريقي', name_en: 'South African Rand', symbol: 'R', decimals: 2 },
  { code: 'RUB', name_ar: 'روبل روسي', name_en: 'Russian Ruble', symbol: '₽', decimals: 2 },
  { code: 'SEK', name_ar: 'كرونة سويدية', name_en: 'Swedish Krona', symbol: 'kr', decimals: 2 },
  { code: 'NOK', name_ar: 'كرونة نرويجية', name_en: 'Norwegian Krone', symbol: 'kr', decimals: 2 },
  { code: 'DKK', name_ar: 'كرونة دنماركية', name_en: 'Danish Krone', symbol: 'kr', decimals: 2 },
  { code: 'BRL', name_ar: 'ريال برازيلي', name_en: 'Brazilian Real', symbol: 'R$', decimals: 2 },
  { code: 'MXN', name_ar: 'بيزو مكسيكي', name_en: 'Mexican Peso', symbol: '$', decimals: 2 },
];
const BY_CODE = new Map(CATALOG.map((x) => [x.code, x]));

// The template's suggested accounts for the two links. The link itself stores the account identity.
const DEFAULT_CODE = { gain: '44002', loss: '57001' } as const;
const CLASS = { gain: 'revenue', loss: 'expense' } as const;
type Side = keyof typeof CLASS;

const MSG = {
  pick: 'اختر العملة',
  dup: 'هذه العملة موجودة بالفعل',
  base: 'الريال السعودي هو العملة الأساسية وموجود بالفعل',
  positive: 'أدخل سعر صرف أكبر من صفر',
  unclear: 'أدخل سعر صرف رقميًا واضحًا',
  places: 'يسمح سعر الصرف بثماني منازل عشرية كحد أقصى',
  date: 'حدد تاريخ سريان صحيحًا',
  gain: 'حدد حساب مكاسب فروق العملة',
  loss: 'حدد حساب خسائر فروق العملة',
  noDefault: (s: Side) => `يلزم تحديد حساب ${s === 'gain' ? 'مكاسب' : 'خسائر'} فروق العملة من شجرة الحسابات`,
  ineligible: 'الحساب المحدد غير متاح لهذا الربط؛ حدّث الاختيار من شجرة الحسابات',
  stale: 'تغيرت البيانات بواسطة مستخدم آخر؛ حدّثها قبل الحفظ',
};

// Who may do what. View follows the view grant. Adding a currency or a rate and suspending one need the
// chart grant (or the manager). Choosing accounts other than the template's, or changing a link, is the manager's.
const canManage = (c: Ctx) => hasGrant(c, 'chart');
const canLink = (c: Ctx) => isManager(c);
const requireManage = (c: Ctx) => { if (!canManage(c)) fail('لا تملك صلاحية إدارة العملات وأسعار الصرف', 403); };
const requireLink = (c: Ctx) => { if (!canLink(c)) fail('تغيير الربط المحاسبي لفروق العملة لمدير الشركة', 403); };

const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

// A rate as typed → exact text with eight places. Arabic digits and the Arabic decimal mark are read;
// a comma or a thousands mark is refused rather than guessed, and nothing is rounded.
export function parseRate(raw: unknown): string {
  const s = DIGITS(String(raw ?? '').replace(/[\s‎‏]/g, '')).replace('٫', '.');
  if (s === '') fail(MSG.positive, 400, { field: 'rate' });
  if (/^-\d*\.?\d*$/.test(s) && s !== '-') fail(MSG.positive, 400, { field: 'rate' });
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(s)) fail(MSG.unclear, 400, { field: 'rate' });
  const [i, f = ''] = s.split('.');
  if (f.length > 8) fail(MSG.places, 400, { field: 'rate' });
  const whole = (i || '0').replace(/^0+(?=\d)/, '');
  if (whole.length > 12) fail(MSG.unclear, 400, { field: 'rate' });
  if (/^0+$/.test(whole) && /^0*$/.test(f)) fail(MSG.positive, 400, { field: 'rate' });
  return `${whole}.${f.padEnd(8, '0')}`;
}

const dateOf = (v: unknown) => { const d = String(v ?? '').trim(); if (!isDate(d)) fail(MSG.date, 400, { field: 'effective_date' }); return d; };
const codeOf = (v: unknown) => String(v ?? '').trim().toUpperCase();

// Posting accounts of the company that may carry one side of the link: active, not a group, not deleted,
// and of the right classification all the way up the parent chain (not judged by a code prefix or a name).
async function eligible(tx: Tx, c: Ctx, side: Side, only?: number) {
  const { rows } = await tx.query(
    `with recursive chain as (
       select a.id as leaf, a.id, a.parent_id, a.classification, a.deleted_at, 0 as depth
       from accounts a
       where a.company_id = $1 and not a.is_group and a.deleted_at is null
         and (a.stop_date is null or a.stop_date >= $3::date) and ($4::int is null or a.id = $4)
       union all
       select ch.leaf, p.id, p.parent_id, p.classification, p.deleted_at, ch.depth + 1
       from chain ch join accounts p on p.id = ch.parent_id and p.company_id = $1
     )
     select ch.leaf as id, max(d.code) filter (where ch.depth = 0) as code, max(d.name) filter (where ch.depth = 0) as name,
            string_agg(d.code || ' ' || d.name, ' / ' order by ch.depth desc) filter (where ch.depth > 0) as path
     from chain ch left join account_definitions d on d.account_id = ch.id and d.valid_to is null
     group by ch.leaf
     having bool_and(ch.classification = $2 and ch.deleted_at is null)
     order by max(d.code) filter (where ch.depth = 0)`,
    [c.companyId, CLASS[side], today(), only ?? null]);
  return rows as { id: number; code: string; name: string; path: string | null }[];
}

async function checkAccount(tx: Tx, c: Ctx, side: Side, id: unknown) {
  if (id == null || id === '') fail(side === 'gain' ? MSG.gain : MSG.loss, 400, { field: `${side}_account_id` });
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail(MSG.ineligible, 400, { field: `${side}_account_id` });
  const [a] = await eligible(tx, c, side, n);
  if (!a) fail(MSG.ineligible, 400, { field: `${side}_account_id` });
  return a;
}

// The default for a side: the company's own dated fx binding when it has one (an existing company's approved link),
// otherwise the template's account by code. Either way only when it is an eligible posting account today.
async function defaultAccount(tx: Tx, c: Ctx, side: Side) {
  const { rows: [bound] } = await tx.query(
    `select account_id from account_role_bindings where company_id = $1 and role_key = $2
       and effective_from <= $3 and (effective_to is null or effective_to >= $3) order by effective_from desc limit 1`,
    [c.companyId, side === 'gain' ? 'fx_gain' : 'fx_loss', today()]);
  if (bound) return (await eligible(tx, c, side, bound.account_id))[0] ?? null;
  const { rows: [r] } = await tx.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null and not a.is_group`, [c.companyId, DEFAULT_CODE[side]]);
  if (!r) return null;
  return (await eligible(tx, c, side, r.id))[0] ?? null;
}

export async function accountChoices(tx: Tx, c: Ctx) {
  requireOp(c, 'view');
  const [gain, loss, gainDefault, lossDefault] = await Promise.all([
    eligible(tx, c, 'gain'), eligible(tx, c, 'loss'), defaultAccount(tx, c, 'gain'), defaultAccount(tx, c, 'loss')]);
  return { gain, loss, defaults: { gain: gainDefault, loss: lossDefault }, can: { manage: canManage(c), link: canLink(c) } };
}

export function catalog() {
  return CATALOG.map((x) => ({ ...x, base: x.code === BASE }));
}

const ACCOUNT_SQL = (alias: string, col: string) =>
  `(select json_build_object('id', a.id, 'code', d.code, 'name', d.name) from accounts a
     left join account_definitions d on d.account_id = a.id and d.valid_to is null where a.id = ${alias}.${col})`;

const pageSize = 25;

export async function listCurrencies(tx: Tx, c: Ctx, query: { q?: string; status?: string; page?: string | number; page_size?: string | number } = {}): Promise<any> {
  requireOp(c, 'view');
  const on = today();
  const q = DIGITS(String(query.q ?? '').trim()).toLowerCase();
  const status = ['active', 'suspended'].includes(String(query.status)) ? String(query.status) : 'all';
  const page = Math.max(1, Math.floor(Number(query.page) || 1));
  // the page size the screen asked for (?page_size=, 25 by default)
  const size = pageOf(query)?.size ?? pageSize;
  const { rows } = await tx.query(
    `select cu.id, cu.code, cu.name_ar, cu.name_en, cu.symbol, cu.decimals, cu.status, cu.version,
            r.rate::text as rate, r.effective_date::text as rate_date,
            (select min(effective_date)::text from currency_rates s where s.currency_id = cu.id and s.effective_date > $2::date) as scheduled_date,
            ${ACCOUNT_SQL('l', 'gain_account_id')} as gain_account, ${ACCOUNT_SQL('l', 'loss_account_id')} as loss_account,
            count(*) over () as total
     from currencies cu
     left join lateral (select rate, effective_date from currency_rates x where x.currency_id = cu.id and x.effective_date <= $2::date
                        order by x.effective_date desc, x.id desc limit 1) r on true
     left join lateral (select gain_account_id, loss_account_id from currency_links k
                        where k.currency_id = cu.id and coalesce(k.effective_from, '-infinity'::date) <= $2::date
                        order by coalesce(k.effective_from, '-infinity'::date) desc limit 1) l on true
     where cu.company_id = $1
       and ($3 = '' or lower(cu.code) like '%' || $3 || '%' or cu.name_ar like '%' || $3 || '%' or lower(cu.name_en) like '%' || $3 || '%')
       and ($4 = 'all' or cu.status = $4)
     order by cu.code
     limit ${size} offset $5`,
    [c.companyId, on, q, status, (page - 1) * size]);
  // a page past the end (a remembered page after a filter or a removal) gives the first page
  if (!rows.length && page > 1) return listCurrencies(tx, c, { ...query, page: 1 });
  const gainOk = new Set((await eligible(tx, c, 'gain')).map((a) => a.id));
  const lossOk = new Set((await eligible(tx, c, 'loss')).map((a) => a.id));
  const base = BY_CODE.get(BASE)!;
  const baseShown = status !== 'suspended' && (q === '' || base.code.toLowerCase().includes(q) || base.name_ar.includes(q) || base.name_en.toLowerCase().includes(q));
  const total = (rows.length ? Number(rows[0].total) : 0);
  return {
    base: { code: base.code, name_ar: base.name_ar },
    rows: [
      ...(baseShown && page === 1 ? [{ ...base, base: true, status: 'active', rate: '1.00000000', rate_date: null, gain_account: null, loss_account: null }] : []),
      ...rows.map(({ total: _t, ...r }) => ({
        ...r, base: false,
        setup_issue: !r.gain_account || !r.loss_account || !gainOk.has(r.gain_account.id) || !lossOk.has(r.loss_account.id),
      })),
    ],
    total: total + (baseShown ? 1 : 0), page, page_size: size,
    can: { manage: canManage(c), link: canLink(c) },
  };
}

async function find(tx: Tx, c: Ctx, code: string, lock = false) {
  const { rows: [r] } = await tx.query(`select * from currencies where company_id = $1 and code = $2${lock ? ' for update' : ''}`, [c.companyId, codeOf(code)]);
  if (!r) fail('العملة غير موجودة', 404);
  return r;
}

// Every change to a currency moves its version, so two people editing the same record cannot overwrite each other.
async function bump(tx: Tx, c: Ctx, id: number, version: unknown, patch: { status?: string } = {}) {
  if (version == null || !Number.isInteger(Number(version))) fail(MSG.stale, 409);
  const { rows: [r] } = await tx.query(
    `update currencies set version = version + 1, updated_by = $3, updated_at = now(), status = coalesce($4, status)
     where id = $1 and version = $2 returning *`, [id, Number(version), c.userId, patch.status ?? null]);
  if (!r) fail(MSG.stale, 409);
  return r;
}

export async function readCurrency(tx: Tx, c: Ctx, code: string) {
  requireOp(c, 'view');
  const cc = codeOf(code);
  if (cc === BASE) {
    const b = BY_CODE.get(BASE)!;
    return { currency: { ...b, base: true, status: 'active' }, current: { rate: '1.00000000', effective_date: null }, rates: [], links: [], usage: null, can: { manage: false, link: false } };
  }
  const cu = await find(tx, c, cc);
  const on = today();
  const { rows: rates } = await tx.query(
    `select r.id, r.rate::text as rate, r.effective_date::text as effective_date, r.created_at, u.full_name as created_by,
            r.id = (select max(id) from currency_rates s where s.currency_id = r.currency_id and s.effective_date = r.effective_date) as current_version,
            (select count(*) from currency_rates s where s.currency_id = r.currency_id and s.effective_date = r.effective_date) > 1 as corrected
     from currency_rates r left join users u on u.id = r.created_by
     where r.currency_id = $1 order by r.effective_date desc, r.id desc`, [cu.id]);
  const current = rates.find((r) => r.current_version && r.effective_date <= on) ?? null;
  const scheduled = rates.filter((r) => r.current_version && r.effective_date > on).at(-1) ?? null;
  const { rows: links } = await tx.query(
    `select k.id, k.effective_from::text as effective_from, k.reason, k.created_at, u.full_name as created_by,
            ${ACCOUNT_SQL('k', 'gain_account_id')} as gain_account, ${ACCOUNT_SQL('k', 'loss_account_id')} as loss_account
     from currency_links k left join users u on u.id = k.created_by
     where k.currency_id = $1 order by coalesce(k.effective_from, '-infinity'::date) desc`, [cu.id]);
  const link = links.find((k) => (k.effective_from ?? '') <= on) ?? null;
  const ok = link ? {
    gain: (await eligible(tx, c, 'gain', link.gain_account.id)).length > 0,
    loss: (await eligible(tx, c, 'loss', link.loss_account.id)).length > 0,
  } : { gain: false, loss: false };
  // What actually uses this currency: documents, drafts, open balances, settlements and cash positions.
  const { rows: [usage] } = await tx.query(
    `select (select count(*) from pur_documents where company_id = $1 and currency = $2)::int as documents,
            (select count(*) from pur_drafts where company_id = $1 and currency = $2)::int as drafts,
            (select count(*) from supplier_open where company_id = $1 and currency = $2 and remaining_original <> 0)::int as open_balances,
            (select count(*) from settlement_documents where company_id = $1 and currency = $2)::int as settlements,
            (select count(*) from cash_positions where company_id = $1 and currency = $2)::int as cash_positions`,
    [c.companyId, cu.code]);
  const { created_by: _c, updated_by: _u, request_id: _r, company_id: _co, ...currency } = cu;
  return {
    currency: { ...currency, base: false }, current, scheduled, rates, links, link,
    link_ok: ok, usage, can: { manage: canManage(c), link: canLink(c) },
  };
}

export type CreateInput = {
  code?: string; status?: string; rate?: unknown; effective_date?: string;
  gain_account_id?: number | null; loss_account_id?: number | null; request_id?: string;
};

// The currency, its first rate and its link are one save: any failure leaves none of them.
export async function createCurrency(tx: Tx, c: Ctx, input: CreateInput) {
  requireManage(c);
  const requestId = input.request_id ? String(input.request_id).slice(0, 100) : null;
  if (requestId) {
    const { rows: [seen] } = await tx.query('select code from currencies where company_id = $1 and request_id = $2', [c.companyId, requestId]);
    if (seen) return { ...(await readCurrency(tx, c, seen.code)), replayed: true };
  }
  const code = codeOf(input.code);
  if (!code) fail(MSG.pick, 400, { field: 'code' });
  if (code === BASE) fail(MSG.base, 400, { field: 'code' });
  const def = BY_CODE.get(code);
  if (!def) fail(MSG.pick, 400, { field: 'code' });
  const { rows: [exists] } = await tx.query('select code from currencies where company_id = $1 and code = $2', [c.companyId, code]);
  if (exists) fail(MSG.dup, 409, { field: 'code', code });
  const status = input.status === 'suspended' ? 'suspended' : 'active';
  const rate = parseRate(input.rate);
  const date = dateOf(input.effective_date);
  const accounts = {} as Record<Side, { id: number }>;
  for (const side of ['gain', 'loss'] as Side[]) {
    const fallback = await defaultAccount(tx, c, side);
    const given = input[`${side}_account_id`];
    if (given == null || given === ('' as unknown)) {
      if (!fallback) fail(MSG.noDefault(side), 400, { field: `${side}_account_id` });
      accounts[side] = fallback;
    } else {
      accounts[side] = await checkAccount(tx, c, side, given);
      if (accounts[side].id !== fallback?.id) requireLink(c);
    }
  }
  const { rows: [cu] } = await tx.query(
    `insert into currencies(company_id, code, name_ar, name_en, symbol, decimals, status, request_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (company_id, request_id) do nothing returning id`,
    [c.companyId, code, def.name_ar, def.name_en, def.symbol, def.decimals, status, requestId, c.userId]);
  if (!cu) return { ...(await readCurrency(tx, c, code)), replayed: true };
  await tx.query('insert into currency_rates(company_id, currency_id, rate, effective_date, created_by) values ($1,$2,$3,$4,$5)',
    [c.companyId, cu.id, rate, date, c.userId]);
  await tx.query('insert into currency_links(company_id, currency_id, gain_account_id, loss_account_id, effective_from, created_by) values ($1,$2,$3,$4,null,$5)',
    [c.companyId, cu.id, accounts.gain.id, accounts.loss.id, c.userId]);
  await audit(tx, c, 'currency.create', 'currency', cu.id, {
    after: { code, status, rate, effective_date: date, gain_account_id: accounts.gain.id, loss_account_id: accounts.loss.id } });
  return readCurrency(tx, c, code);
}

// A new rate for a date. A date that already has a rate gets a newer version; the older one stays in the history.
export async function addRate(tx: Tx, c: Ctx, code: string, input: { rate?: unknown; effective_date?: string; version?: number }) {
  requireManage(c);
  if (codeOf(code) === BASE) fail('سعر الريال السعودي مقابل نفسه 1 ولا يتغير');
  const cu = await find(tx, c, code, true);
  const rate = parseRate(input.rate);
  const date = dateOf(input.effective_date);
  const { rows: [prior] } = await tx.query(
    'select id, rate::text as rate from currency_rates where currency_id = $1 and effective_date = $2 order by id desc limit 1', [cu.id, date]);
  await bump(tx, c, cu.id, input.version);
  const { rows: [r] } = await tx.query(
    'insert into currency_rates(company_id, currency_id, rate, effective_date, created_by) values ($1,$2,$3,$4,$5) returning id',
    [c.companyId, cu.id, rate, date, c.userId]);
  await audit(tx, c, prior ? 'currency.rate.correct' : 'currency.rate.add', 'currency', cu.id, {
    before: prior ? { rate_id: prior.id, rate: prior.rate, effective_date: date } : undefined, after: { rate_id: r.id, rate, effective_date: date } });
  return { ...(await readCurrency(tx, c, cu.code)), corrected: !!prior };
}

// A new link from a date onward. Posted entries keep the accounts they were posted to.
export async function changeLink(tx: Tx, c: Ctx, code: string, input: {
  gain_account_id?: number; loss_account_id?: number; effective_from?: string; reason?: string; version?: number;
}) {
  requireLink(c);
  if (codeOf(code) === BASE) fail('لا ينطبق ربط فروق العملة على العملة الأساسية');
  const cu = await find(tx, c, code, true);
  const from = String(input.effective_from ?? '').trim();
  if (!isDate(from)) fail('حدد تاريخ نفاذ صحيحًا للربط', 400, { field: 'effective_from' });
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب تغيير الربط المحاسبي', 400, { field: 'reason' });
  const gain = await checkAccount(tx, c, 'gain', input.gain_account_id);
  const loss = await checkAccount(tx, c, 'loss', input.loss_account_id);
  const { rows: [last] } = await tx.query(
    `select gain_account_id, loss_account_id, effective_from::text as effective_from from currency_links where currency_id = $1
     order by coalesce(effective_from, '-infinity'::date) desc limit 1`, [cu.id]);
  if (last?.effective_from && from <= last.effective_from) fail(`يبدأ آخر ربط في ${last.effective_from}؛ اختر تاريخ نفاذ بعده`, 400, { field: 'effective_from' });
  if (last && last.gain_account_id === gain.id && last.loss_account_id === loss.id) fail('الحسابان المحددان هما الربط النافذ نفسه');
  await bump(tx, c, cu.id, input.version);
  await tx.query(
    'insert into currency_links(company_id, currency_id, gain_account_id, loss_account_id, effective_from, reason, created_by) values ($1,$2,$3,$4,$5,$6,$7)',
    [c.companyId, cu.id, gain.id, loss.id, from, reason, c.userId]);
  await audit(tx, c, 'currency.link', 'currency', cu.id, {
    reason, before: last ? { gain_account_id: last.gain_account_id, loss_account_id: last.loss_account_id } : undefined,
    after: { gain_account_id: gain.id, loss_account_id: loss.id, effective_from: from } });
  return readCurrency(tx, c, cu.code);
}

// Suspension stops new use only. History, open balances and their settlement are untouched.
export async function setStatus(tx: Tx, c: Ctx, code: string, input: { status?: string; version?: number }) {
  requireManage(c);
  if (codeOf(code) === BASE) fail('العملة الأساسية لا تقبل الإيقاف');
  const status = input.status === 'suspended' ? 'suspended' : input.status === 'active' ? 'active' : fail('حالة غير معروفة');
  const cu = await find(tx, c, code, true);
  if (cu.status === status) fail(status === 'active' ? 'العملة نشطة بالفعل' : 'العملة موقوفة بالفعل');
  if (status === 'active') {
    const link = await linkFor(tx, c, cu.code, today());
    if (!link) fail(MSG.ineligible);
    await checkAccount(tx, c, 'gain', link.gain_account_id);
    await checkAccount(tx, c, 'loss', link.loss_account_id);
  }
  await bump(tx, c, cu.id, input.version, { status });
  await audit(tx, c, status === 'active' ? 'currency.activate' : 'currency.suspend', 'currency', cu.id, { before: { status: cu.status }, after: { status } });
  return readCurrency(tx, c, cu.code);
}

// For the documents that will use a currency (§7.1): the newest rate dated on or before the document,
// never a future one and never a default of 1. exact says whether it is the document's own day.
export async function suggestRate(tx: Tx, c: Ctx, code: string, on: string) {
  requireOp(c, 'view');
  if (!isDate(on)) fail(MSG.date);
  if (codeOf(code) === BASE) return { rate: '1.00000000', effective_date: on, exact: true, rate_id: null };
  const cu = await find(tx, c, code);
  const { rows: [r] } = await tx.query(
    `select id, rate::text as rate, effective_date::text as effective_date from currency_rates
     where currency_id = $1 and effective_date <= $2 order by effective_date desc, id desc limit 1`, [cu.id, on]);
  return r ? { rate: r.rate, effective_date: r.effective_date, exact: r.effective_date === on, rate_id: r.id, status: cu.status } : null;
}

// The link in force on a date, for postings that settle or revalue in this currency.
export async function linkFor(tx: Tx, c: Ctx, code: string, on: string) {
  const { rows: [k] } = await tx.query(
    `select k.gain_account_id, k.loss_account_id from currency_links k join currencies cu on cu.id = k.currency_id
     where cu.company_id = $1 and cu.code = $2 and coalesce(k.effective_from, '-infinity'::date) <= $3::date
     order by coalesce(k.effective_from, '-infinity'::date) desc limit 1`, [c.companyId, codeOf(code), on]);
  return k ? { gain_account_id: k.gain_account_id as number, loss_account_id: k.loss_account_id as number } : null;
}
