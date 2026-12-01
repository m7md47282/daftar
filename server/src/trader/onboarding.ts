// تهيئة الشركة — onboarding a company (2026-11-20), modelled on Qoyod's path (docs/workflows/onboarding.md):
//   · a checklist of what a company needs before it works (profile, chart, fiscal year, taxes, master data, openings)
//   · «تجهيز سريع»: the default chart, the fiscal year and the default taxes in one step, for a business starting fresh
//   · Excel templates and imports for customers, suppliers and products
//   · opening balances on a cut-over date against one equity account the user chooses:
//       accounts (one entry, the offset takes the difference), customers' unpaid invoices (open receivables the receipt
//       screen settles), suppliers' unpaid invoices (open payables), and stock (quantity and average cost per warehouse)
// Every import is checked row by row first (a dry run that writes nothing); the real import is all or nothing, and the
// same file imported twice adds nothing twice (each row carries a key made of the file's kind, row number and content).
import { createHash } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { today } from '../core/audit.ts';
import { readXlsx, writeXlsx, excelDate } from '../core/xlsx.ts';
import { postEntry, postOwnedEntry } from '../core/journal.ts';
import { parseAmount as toHalalas, toStr } from '../core/money.ts';
import * as TP from '../core/templates.ts';
import * as F from '../core/fiscal.ts';
import * as VAT from './vat.ts';
import * as COM from './sales-commercial.ts';
import * as SUP from './suppliers.ts';
import * as P from './products.ts';
import * as PUR from './purchasing.ts';
import { nextNumber, openRow } from './sales.ts';
import { partyControl } from './control.ts';
import { salesAccount } from './sales-common.ts';

const isManagerish = (c: Ctx) => c.role === 'manager' || c.role === 'platform';
const cell = (v: unknown) => String(v ?? '').trim();
const isDate = (s: unknown) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

// ---------------------------------------------------------------- the checklist

export async function status(tx: Tx, c: Ctx) {
  const one = async (sql: string, params: unknown[] = [c.companyId]) => (await tx.query(sql, params)).rows[0];
  const co = await one('select name, vat_number, cr_number, address, chart_state, chart_start_date::text as chart_start from companies where id = $1');
  const n = async (sql: string) => Number((await one(sql)).n);
  const years = await n('select count(*) as n from fiscal_years where company_id = $1');
  const taxes = await n('select count(*) as n from tax_definitions where company_id = $1');
  const branches = await n('select count(*) as n from branches where company_id = $1 and active');
  const warehouses = await n('select count(*) as n from warehouses where company_id = $1');
  const customers = await n(`select count(*) as n from parties where company_id = $1 and kind = 'customer' and name <> 'عميل عام'`);
  const suppliers = await n(`select count(*) as n from parties where company_id = $1 and kind = 'supplier'`);
  const products = await n('select count(*) as n from items where company_id = $1');
  const openingEntry = await one(`select e.number from journal_entries e where e.company_id = $1 and (e.purpose = 'opening' or e.reference like 'onboarding:accounts%') order by e.id limit 1`);
  const openAr = await n(`select count(*) as n from sal_documents where company_id = $1 and kind in ('opening_ar','opening_credit')`);
  const openAp = await n(`select count(*) as n from pur_documents where company_id = $1 and kind = 'opening_payable'`);
  const openStock = await n(`select count(*) as n from pur_documents where company_id = $1 and kind = 'opening_stock'`);
  const chart = co.chart_state !== 'pending_template';
  const steps = [
    { key: 'profile', group: 'setup', title: 'بيانات المنشأة', hint: 'الرقم الضريبي والسجل التجاري والعنوان — تظهر في الفواتير', done: !!(co.vat_number && co.cr_number && co.address), link: '/settings/company' },
    { key: 'chart', group: 'setup', title: 'دليل الحسابات', hint: chart ? `مطبق منذ ${co.chart_start ?? '—'}` : 'لم يُطبق قالب الدليل بعد', done: chart, link: '/accounting/chart-setup' },
    { key: 'year', group: 'setup', title: 'السنة المالية', hint: years ? `${years} سنة` : 'لا سنة مالية — لا يُرحل قيد بدونها', done: years > 0, link: '/accounting/years' },
    { key: 'taxes', group: 'setup', title: 'الضرائب', hint: taxes ? `${taxes} تعريف ضريبي` : 'ضريبة القيمة المضافة 15% والصفرية والمعفاة', done: taxes > 0, link: '/settings/tax' },
    { key: 'structure', group: 'setup', title: 'الفروع والمستودعات', hint: `${branches} فرع · ${warehouses} مستودع`, done: branches > 0 && warehouses > 0, link: '/products/branches' },
    { key: 'customers', group: 'data', title: 'العملاء', hint: `${customers} عميل`, done: customers > 0, import: 'customers' },
    { key: 'suppliers', group: 'data', title: 'الموردون', hint: `${suppliers} مورد`, done: suppliers > 0, import: 'suppliers' },
    { key: 'products', group: 'data', title: 'الأصناف والخدمات', hint: `${products} صنف`, done: products > 0, import: 'products' },
    { key: 'opening_accounts', group: 'opening', title: 'أرصدة الحسابات الافتتاحية', hint: openingEntry ? `قيد ${openingEntry.number}` : 'البنوك والصناديق ورأس المال والقروض…', done: !!openingEntry, import: 'opening_accounts' },
    { key: 'opening_customers', group: 'opening', title: 'أرصدة العملاء الافتتاحية', hint: openAr ? `${openAr} فاتورة مفتوحة` : 'فواتير العملاء غير المحصلة', done: openAr > 0, import: 'opening_customers' },
    { key: 'opening_suppliers', group: 'opening', title: 'أرصدة الموردين الافتتاحية', hint: openAp ? `${openAp} فاتورة مفتوحة` : 'فواتير الموردين غير المسددة', done: openAp > 0, import: 'opening_suppliers' },
    { key: 'opening_stock', group: 'opening', title: 'أرصدة المخزون الافتتاحية', hint: openStock ? `${openStock} رصيد صنف` : 'الكميات ومتوسط التكلفة لكل مستودع', done: openStock > 0, import: 'opening_stock' },
  ];
  return { company: co.name, chart_ready: chart, has_year: years > 0, has_taxes: taxes > 0, chart_start: co.chart_start, steps,
    offsets: chart ? await offsetChoices(tx, c) : [], cutover: co.chart_start ?? null };
}

// the accounts an opening balance may be offset against: posting equity accounts (Qoyod offers only equity)
export async function offsetChoices(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(
    `select a.id, d.code, d.name, a.ref_function from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and a.classification = 'equity' and not a.is_group and a.deleted_at is null and a.closing = 'permanent' order by d.code`, [c.companyId]);
  const pack = (await tx.query('select pack_accounts from companies where id = $1', [c.companyId])).rows[0]?.pack_accounts ?? {};
  return rows.map((r) => ({ ...r, suggested: r.id === pack.capital }));
}

// What the «أرصدة إفتتاحية» screen needs (Qoyod's opening-balance forms): the equity accounts to offset against, the
// sub-ledger accounts that take their balances from their own cards instead, and the cut-over date to suggest.
export async function openingMeta(tx: Tx, c: Ctx) {
  const { rows: [co] } = await tx.query('select chart_start_date::text as cutover, chart_state from companies where id = $1', [c.companyId]);
  const ready = co.chart_state !== 'pending_template';
  return { chart_ready: ready, cutover: co.cutover ?? null, offsets: ready ? await offsetChoices(tx, c) : [],
    subledger_ids: ready ? [...await subledgerAccounts(tx, c)] : [], can_post: isManagerish(c) };
}

// ---------------------------------------------------------------- «تجهيز سريع» for a business starting fresh

export async function quickStart(tx: Tx, c: Ctx, input: { start_date?: string; accept_policy?: boolean }) {
  if (!isManagerish(c)) fail('تجهيز الشركة لمدير المنشأة', 403);
  const start = input.start_date;
  if (!isDate(start)) fail('حدد تاريخ بدء العمل على النظام', 400, { field: 'start_date' });
  const done: string[] = [];
  const { rows: [co] } = await tx.query('select chart_state from companies where id = $1', [c.companyId]);
  if (co.chart_state === 'pending_template') {
    if (input.accept_policy !== true) fail('أقرّ بسياسة عرض القوائم في القالب قبل تطبيقه', 400, { field: 'accept_policy' });
    const { rows: [t] } = await tx.query(`select id from chart_templates where status = 'published' and slug = 'fabric-trading' order by published_at desc limit 1`);
    const tpl = t ?? (await tx.query(`select id from chart_templates where status = 'published' order by published_at desc limit 1`)).rows[0];
    if (!tpl) fail('لا يوجد قالب دليل منشور', 409);
    await TP.applyTemplate(tx, c, tpl.id, start!, true, []);
    done.push('chart');
  }
  const { rows: [y] } = await tx.query('select id from fiscal_years where company_id = $1 and $2::date between start_date and end_date', [c.companyId, start]);
  if (!y) {
    const s = new Date(start + 'T00:00:00Z');
    const yearOfJan = start!.slice(5) === '01-01';
    const end = yearOfJan ? `${start!.slice(0, 4)}-12-31` : new Date(Date.UTC(s.getUTCFullYear() + 1, s.getUTCMonth(), s.getUTCDate() - 1)).toISOString().slice(0, 10);
    await F.createYear(tx, c, { name: yearOfJan ? start!.slice(0, 4) : `${start} — ${end}`, start_date: start!, end_date: end });
    done.push('year');
  }
  const { rows: [{ n }] } = await tx.query('select count(*)::int as n from tax_definitions where company_id = $1', [c.companyId]);
  if (n === 0) { await VAT.seedTaxes(tx, c, { effective_from: start }); done.push('taxes'); }
  return { done, status: await status(tx, c) };
}

// ---------------------------------------------------------------- the templates

type Kind = 'customers' | 'suppliers' | 'products' | 'opening_accounts' | 'opening_customers' | 'opening_suppliers' | 'opening_stock';
const KINDS: Record<Kind, { title: string; headers: string[]; widths: number[]; notes: string[] }> = {
  customers: { title: 'العملاء', widths: [12, 30, 30, 22, 18, 16, 24, 14, 16, 18, 12, 12, 14, 14],
    headers: ['الرمز', 'الاسم *', 'الاسم القانوني', 'نوع الكيان (فرد / مؤسسة / شركة / جهة حكومية)', 'الرقم الضريبي', 'الجوال', 'البريد الإلكتروني', 'المدينة', 'الحي', 'الشارع', 'رقم المبنى', 'الرمز البريدي', 'مدة السداد بالأيام', 'حد الائتمان'],
    notes: ['الرمز اختياري: يُولَّد تلقائيًا (C-0001) إن تُرك فارغًا.', 'عميل برمز أو اسم موجود يُتخطى ولا يُكرر.', 'الرقم الضريبي 15 رقمًا يبدأ وينتهي بـ 3؛ الرمز البريدي خمسة أرقام.'] },
  suppliers: { title: 'الموردون', widths: [12, 30, 30, 18, 16, 24, 14, 16, 18, 12, 12, 28, 14],
    headers: ['الرمز *', 'الاسم *', 'الاسم القانوني', 'الرقم الضريبي', 'الجوال', 'البريد الإلكتروني', 'المدينة', 'الحي', 'الشارع', 'رقم المبنى', 'الرمز البريدي', 'الآيبان IBAN', 'مدة السداد بالأيام'],
    notes: ['الرمز مطلوب وفريد؛ مورد برمز موجود يُتخطى.', 'مورد يشبه اسمه أو رقمه الضريبي موردًا قائمًا يُنشأ مستقلًا مع تنبيه.'] },
  products: { title: 'الأصناف', widths: [14, 16, 32, 26, 16, 12, 14, 18],
    headers: ['النوع (قماش / خدمة)', 'الرمز *', 'الاسم العربي *', 'الاسم الإنجليزي', 'سعر البيع للوحدة', 'الضريبة (S / Z / E)', 'وحدة الخدمة', 'الباركود'],
    notes: ['القماش يُقاس بالمتر وسعره للمتر؛ الخدمة تحتاج وحدتها (مثل: خدمة، ساعة).', 'الضريبة: S = 15%، Z = صفرية، E = معفاة؛ فارغ = بلا ضريبة على الصنف.', 'صنف برمز موجود يُتخطى.'] },
  opening_accounts: { title: 'أرصدة الحسابات', widths: [14, 36, 16, 16],
    headers: ['رمز الحساب *', 'اسم الحساب (للعرض فقط)', 'مدين', 'دائن'],
    notes: ['الأرصدة في تاريخ بدء العمل؛ حساب الأرصدة الافتتاحية الذي تختاره يأخذ الفرق فلا يلزم أن يتوازن الملف.', 'العملاء والموردون والمخزون لها ملفاتها: لا تُدخل حساباتها هنا.', 'الصفوف الفارغة تُتجاهل.'] },
  opening_customers: { title: 'أرصدة العملاء', widths: [24, 30, 18, 16, 16, 16],
    headers: ['رمز العميل أو اسمه *', 'اسم العميل (للعرض فقط)', 'رقم الفاتورة / المرجع', 'تاريخ الفاتورة', 'تاريخ الاستحقاق', 'المبلغ المتبقي *'],
    notes: ['سطر لكل فاتورة غير محصلة (أفضل لأعمار الذمم وللتحصيل)، أو سطر واحد بإجمالي رصيد العميل.', 'المبلغ السالب = رصيد دائن للعميل (حق له يُرد أو يُخصص على فاتورة).', 'التاريخ بصيغة YYYY-MM-DD أو DD/MM/YYYY؛ فارغ = تاريخ بدء العمل.'] },
  opening_suppliers: { title: 'أرصدة الموردين', widths: [24, 30, 18, 16, 16, 16],
    headers: ['رمز المورد أو اسمه *', 'اسم المورد (للعرض فقط)', 'رقم فاتورة المورد', 'تاريخ الفاتورة', 'تاريخ الاستحقاق', 'المبلغ المتبقي *'],
    notes: ['سطر لكل فاتورة غير مسددة أو سطر بإجمالي رصيد المورد؛ المبلغ موجب.', 'رصيد مدين لمورد (دفعة مقدمة) يُسجل من شاشة دفعات الموردين.'] },
  opening_stock: { title: 'أرصدة المخزون', widths: [16, 32, 22, 16, 18],
    headers: ['رمز الصنف *', 'اسم الصنف (للعرض فقط)', 'المستودع', 'الكمية (بالمتر) *', 'متوسط تكلفة المتر *'],
    notes: ['المستودع بالاسم كما في الإعدادات؛ فارغ = المستودع الأول.', 'التكلفة قبل الضريبة. الكمية تدخل مخزونًا بلا لفات حتى تُجرد على لفات.'] },
};
export const KIND_KEYS = Object.keys(KINDS) as Kind[];
const kindOf = (k: unknown): Kind => { if (!KIND_KEYS.includes(k as Kind)) fail('نوع الاستيراد غير معروف', 400, { field: 'kind' }); return k as Kind; };

const SUBLEDGER_KEYS = ['customers', 'customers_foreign', 'suppliers', 'suppliers_foreign', 'inventory'];
async function subledgerAccounts(tx: Tx, c: Ctx) {
  const pack = (await tx.query('select pack_accounts from companies where id = $1', [c.companyId])).rows[0]?.pack_accounts ?? {};
  const ids = new Set<number>(SUBLEDGER_KEYS.map((k) => Number(pack[k])).filter(Boolean));
  const { rows } = await tx.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and (d.code like '11301%' or d.code like '11201%' or d.code like '21101%')`, [c.companyId]);
  for (const r of rows) ids.add(r.id);
  return ids;
}

export async function template(tx: Tx, c: Ctx, k: unknown) {
  const kind = kindOf(k);
  const def = KINDS[kind];
  const rows: (string | number)[][] = [def.headers];
  const { rows: whs } = await tx.query('select w.name, b.name as branch from warehouses w join branches b on b.id = w.branch_id where w.company_id = $1 order by w.id', [c.companyId]);
  // the opening files come filled with what the company already has, like Qoyod's customer opening template
  if (kind === 'opening_customers' || kind === 'opening_suppliers') {
    const { rows: ps } = await tx.query(`select reference, name from parties where company_id = $1 and kind = $2 and name <> 'عميل عام' and active order by reference nulls last, name`,
      [c.companyId, kind === 'opening_customers' ? 'customer' : 'supplier']);
    for (const p of ps) rows.push([p.reference || p.name, p.name, '', '', '', '']);
  } else if (kind === 'opening_stock') {
    const { rows: its } = await tx.query(`select i.code, i.name_ar from items i where i.company_id = $1 and i.active and coalesce(i.kind, 'fabric') <> 'service' order by i.code`, [c.companyId]);
    for (const i of its) rows.push([i.code, i.name_ar, whs[0]?.name ?? '', '', '']);
  } else if (kind === 'opening_accounts') {
    const skip = await subledgerAccounts(tx, c);
    const { rows: acs } = await tx.query(
      `select a.id, d.code, d.name from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.company_id = $1 and not a.is_group and a.deleted_at is null and a.closing = 'permanent' order by d.code`, [c.companyId]);
    for (const a of acs) if (!skip.has(a.id)) rows.push([a.code, a.name, '', '']);
  }
  const lists: (string | number)[][] = [['المستودعات', 'الفرع']];
  for (const w of whs) lists.push([w.name, w.branch]);
  const sheets = [
    { name: def.title, rows, widths: def.widths },
    { name: 'تعليمات', rows: [['تعليمات'], ...def.notes.map((n) => [n]), [''], ['لا تغيّر ترتيب الأعمدة ولا عناوينها؛ الورقة الأولى هي التي تُقرأ.'], [''], ...lists], widths: [90, 24] },
  ];
  const buf = writeXlsx(sheets);
  return { filename: `قالب-${def.title}.xlsx`, data: buf.toString('base64') };
}

// ---------------------------------------------------------------- the import

type RowResult = { row: number; status: 'ok' | 'skipped' | 'error'; key: string; message?: string; warning?: string; amount?: string };

function parseAmount(v: string, label: string, signed = false): bigint {
  const s = v.replace(/[,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!s) return 0n;
  if (!(signed ? /^-?\d+(\.\d{1,2})?$/ : /^\d+(\.\d{1,2})?$/).test(s)) fail(`${label}: رقم بمنزلتين عشريتين على الأكثر`);
  const neg = s.startsWith('-');
  const m = toHalalas(neg ? s.slice(1) : s, label) ?? 0n;
  return neg ? -m : m;
}
const halalas = (v: bigint) => toStr(v);
function rowKey(kind: string, n: number, row: string[]) {
  return `onb:${kind}:${createHash('sha256').update(JSON.stringify([kind, n, row])).digest('hex').slice(0, 20)}`;
}

async function findParty(tx: Tx, c: Ctx, kind: 'customer' | 'supplier', key: string) {
  const { rows } = await tx.query(
    `select id, name from parties where company_id = $1 and kind = $2 and (upper(btrim(coalesce(reference, ''))) = upper($3) or btrim(name) = $3) order by (upper(btrim(coalesce(reference, ''))) = upper($3)) desc, id limit 2`,
    [c.companyId, kind, key]);
  if (!rows.length) fail(`${kind === 'customer' ? 'العميل' : 'المورد'} «${key}» غير موجود — استورد ${kind === 'customer' ? 'العملاء' : 'الموردين'} أولًا`);
  return rows[0] as { id: number; name: string };
}

// The screen form (Qoyod's typed opening balance) becomes the same workbook the Excel path reads, so both journeys post identically.
export async function importRows(tx: Tx, c: Ctx, input: { kind?: string; rows?: unknown; date?: string; offset_account_id?: unknown; description?: string; dry_run?: boolean }) {
  const kind = kindOf(input.kind);
  const def = KINDS[kind];
  if (!Array.isArray(input.rows) || !input.rows.length) fail('أدخل صفًا واحدًا على الأقل', 400, { field: 'rows' });
  if (input.rows.length > 5000) fail('الحد 5000 صف');
  const body = input.rows.map((r) => def.headers.map((_, i) => cell(Array.isArray(r) ? r[i] : '')));
  const file = writeXlsx([{ name: def.title, rows: [def.headers, ...body], widths: def.widths }]).toString('base64');
  return importFile(tx, c, { ...input, file });
}

export async function importFile(tx: Tx, c: Ctx, input: { kind?: string; file?: string; date?: string; offset_account_id?: unknown; description?: string; dry_run?: boolean }) {
  if (!isManagerish(c)) fail('الاستيراد والأرصدة الافتتاحية لمدير المنشأة', 403);
  const kind = kindOf(input.kind);
  const def = KINDS[kind];
  if (!input.file) fail('اختر ملف Excel', 400, { field: 'file' });
  const buf = Buffer.from(String(input.file), 'base64');
  if (buf.length > 8 * 1024 * 1024) fail('حجم الملف أكبر من 8 ميجابايت');
  let sheet: string[][];
  try { sheet = readXlsx(buf); } catch (e) { return fail((e as Error).message || 'تعذر قراءة الملف', 400, { field: 'file' }); }
  const head = (sheet[0] ?? []).map(cell);
  if (head[0] !== def.headers[0] || head[1] !== def.headers[1]) fail(`الملف ليس قالب «${def.title}» — نزّل القالب من الشاشة نفسها واملأه دون تغيير العناوين`, 400, { field: 'file' });
  const opening = kind.startsWith('opening_');
  const { rows: [co] } = await tx.query('select chart_start_date::text as d, chart_state from companies where id = $1', [c.companyId]);
  if (co.chart_state === 'pending_template') fail('طبّق دليل الحسابات أولًا (التجهيز السريع)', 409);
  const date = opening ? (isDate(input.date) ? input.date! : fail('حدد تاريخ الأرصدة الافتتاحية (تاريخ بدء العمل)', 400, { field: 'date' })) : today();
  let offset = 0;
  if (opening) {
    offset = Number(input.offset_account_id);
    const ok = (await offsetChoices(tx, c)).some((a) => a.id === offset);
    if (!ok) fail('اختر حساب الأرصدة الافتتاحية من حسابات حقوق الملكية', 400, { field: 'offset_account_id' });
  }
  const { rows: [branch] } = await tx.query('select id from branches where company_id = $1 and active order by id limit 1', [c.companyId]);
  const { rows: [mark] } = await tx.query('select coalesce(max(id), 0) as id from journal_entries where company_id = $1', [c.companyId]);

  const data = sheet.slice(1).map((r, i) => ({ n: i + 2, r: def.headers.map((_, k) => cell(r[k])) })).filter((x) => x.r.some(Boolean));
  if (!data.length) fail('الملف لا يحوي صفوفًا', 400, { field: 'file' });
  if (data.length > 5000) fail('الحد 5000 صف في الملف الواحد');
  const results: RowResult[] = [];
  const each = async (n: number, keyText: string, fn: () => Promise<Partial<Omit<RowResult, 'row' | 'key'>> | void>) => {
    await tx.query('savepoint onb_row');
    try {
      const out = await fn();
      await tx.query('release savepoint onb_row');
      results.push({ row: n, key: keyText, ...(out ?? {}), status: out?.status ?? 'ok' });
    } catch (e: any) {
      await tx.query('rollback to savepoint onb_row');
      results.push({ row: n, key: keyText, status: 'error', message: e?.message ?? String(e) });
    }
  };

  if (kind === 'customers') {
    const ENT: Record<string, string> = { 'فرد': 'individual', 'مؤسسة': 'establishment', 'شركة': 'company', 'جهة حكومية': 'government', 'حكومي': 'government' };
    for (const { n, r } of data) {
      const [ref, name, legal, ent, tax, phone, email, city, district, street, building, postal, terms, limit] = r;
      await each(n, name || ref, async () => {
        if (!name) fail('الاسم مطلوب');
        const { rows: seen } = await tx.query(`select id from parties where company_id = $1 and kind = 'customer' and ((btrim($2) <> '' and upper(btrim(coalesce(reference,''))) = upper(btrim($2))) or btrim(name) = btrim($3)) limit 1`, [c.companyId, ref, name]);
        if (seen.length) return { status: 'skipped', message: 'موجود سابقًا' };
        const entity = ent ? ENT[ent] ?? (['individual', 'establishment', 'company', 'government'].includes(ent) ? ent : fail(`نوع الكيان «${ent}» غير معروف`)) : (tax ? 'company' : 'individual');
        const out: any = await COM.saveCustomer(tx, c, {
          reference: ref || undefined, name, phone: phone || undefined, email: email || undefined, request_id: rowKey(kind, n, r),
          terms_days: terms || undefined, credit_limit: limit ? toStr(parseAmount(limit, 'حد الائتمان')) : undefined,
          billing: { legalName: legal || name, entityType: entity, dealing: entity === 'individual' ? 'consumer' : 'business', country: 'SA',
            vatStatus: tax ? 'registered' : 'unregistered', taxNumber: tax, city, district, street, buildingNumber: building, postalCode: postal },
        } as any);
        return { message: out?.card?.reference ? `الرمز ${out.card.reference}` : '' };
      });
    }
  } else if (kind === 'suppliers') {
    for (const { n, r } of data) {
      const [ref, name, legal, tax, phone, email, city, district, street, building, postal, iban, terms] = r;
      await each(n, ref || name, async () => {
        if (!ref) fail('رمز المورد مطلوب');
        if (!name) fail('الاسم مطلوب');
        const { rows: seen } = await tx.query(`select id from parties where company_id = $1 and kind = 'supplier' and upper(btrim(coalesce(reference,''))) = upper(btrim($2)) limit 1`, [c.companyId, ref]);
        if (seen.length) return { status: 'skipped', message: 'موجود سابقًا' };
        const body: any = { reference: ref, name, legal_name: legal || name, tax_number: tax || undefined, vat_status: tax ? 'registered' : 'unknown',
          phone: phone || undefined, email: email || undefined, terms_mode: terms ? 'custom' : 'settings', terms_days: terms || undefined,
          address: (city || street) ? { country: 'SA', city, district, street, building, postal_code: postal } : undefined,
          bank: iban ? { iban: iban.replace(/\s/g, '') } : undefined, request_id: rowKey(kind, n, r) };
        try { await SUP.createSupplier(tx, c, body); return; }
        catch (e: any) {
          const ack = e?.details?.ack;
          if (!ack) throw e;
          await SUP.createSupplier(tx, c, { ...body, ack });
          return { warning: 'يشبه موردًا قائمًا بالاسم أو الرقم الضريبي — يُنشأ مستقلًا' };
        }
      });
    }
  } else if (kind === 'products') {
    const { rows: taxes } = await tx.query(`select id, code from tax_definitions where company_id = $1`, [c.companyId]);
    const tax = (code: string) => {
      if (!code) return null;
      const t = taxes.find((x) => String(x.code).toUpperCase() === `VAT-${code.toUpperCase()}` || String(x.code).toUpperCase() === code.toUpperCase());
      return t ? t.id as number : fail(`الضريبة «${code}» غير معرّفة — استخدم S أو Z أو E`);
    };
    const units = ((await (await import('./units.ts')).listUnits(tx, c)) as any).rows as any[];
    const metre = units.find((u) => u.key === 'metre');
    for (const { n, r } of data) {
      const [type, sku, nameAr, nameEn, price, taxCode, serviceUnit, barcode] = r;
      await each(n, sku || nameAr, async () => {
        if (!sku) fail('رمز الصنف مطلوب');
        if (!nameAr) fail('الاسم العربي مطلوب');
        const { rows: seen } = await tx.query('select id from items where company_id = $1 and upper(btrim(code)) = upper(btrim($2)) limit 1', [c.companyId, sku]);
        if (seen.length) return { status: 'skipped', message: 'موجود سابقًا' };
        const service = /خدم|service/i.test(type);
        const t = tax(taxCode);
        const priced = price ? toStr(parseAmount(price, 'سعر البيع')) : null;
        if (service) {
          await P.saveProduct(tx, c, { kind: 'service', sku, name_ar: nameAr, name_en: nameEn || undefined, service_unit: serviceUnit || 'خدمة', sale_tax_id: t,
            ...(priced ? { sale_price: priced } : {}) } as any);
        } else {
          await P.saveProduct(tx, c, { sku, name_ar: nameAr, name_en: nameEn || undefined, barcode: barcode || undefined, purchase_tax_id: t, sale_tax_id: t,
            ...(priced && metre ? { prices: [{ unit_id: metre.id, retail_price: priced }] } : {}) });
        }
      });
    }
  } else if (kind === 'opening_accounts') {
    const skip = await subledgerAccounts(tx, c);
    const lines: { account_id: number; debit: bigint }[] = [];
    for (const { n, r } of data) {
      const [code, , dr, cr] = r;
      await each(n, code, async () => {
        const debit = parseAmount(dr, 'مدين'), credit = parseAmount(cr, 'دائن');
        if (debit === 0n && credit === 0n) return { status: 'skipped', message: 'بلا رصيد' };
        const { rows: [a] } = await tx.query(
          `select a.id, a.is_group from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2 and a.deleted_at is null`, [c.companyId, code]);
        if (!a) fail(`الحساب ${code} غير موجود في الدليل`);
        if (a.is_group) fail(`الحساب ${code} حساب تجميعي — أدخل الرصيد على حساباته الفرعية`);
        if (skip.has(a.id)) fail(`الحساب ${code} حساب عملاء أو موردين أو مخزون — أدخل رصيده من ملفه الخاص`);
        if (a.id === offset) fail('هذا هو حساب الأرصدة الافتتاحية نفسه — يأخذ الفرق تلقائيًا');
        lines.push({ account_id: a.id, debit: debit - credit });
        return { amount: halalas(debit - credit) };
      });
    }
    if (!results.some((x) => x.status === 'error') && lines.length) {
      const net = lines.reduce((s, l) => s + l.debit, 0n);
      const all = [...lines, ...(net !== 0n ? [{ account_id: offset, debit: -net }] : [])];
      const { rows: [had] } = await tx.query(`select 1 from journal_entries where company_id = $1 and purpose = 'opening' limit 1`, [c.companyId]);
      const { rows: [dup] } = await tx.query(`select number from journal_entries where company_id = $1 and request_id = $2`, [c.companyId, rowKey(kind, 0, data.map((x) => x.r.join('|')))]);
      if (dup) results.forEach((x) => { if (x.status === 'ok') { x.status = 'skipped'; x.message = `مستورد سابقًا في القيد ${dup.number}`; } });
      else {
        try {
          await postEntry(tx, c, {
            date, description: (cell(input.description) ? `أرصدة إفتتاحية : ${cell(input.description)}` : 'أرصدة إفتتاحية').slice(0, 500), purpose: had ? 'normal' : 'opening', equity_class: 'other',
            reference: 'onboarding:accounts', request_id: rowKey(kind, 0, data.map((x) => x.r.join('|'))), branch_id: branch.id,
            lines: all.map((l) => (l.debit >= 0n ? { account_id: l.account_id, debit: toStr(l.debit), credit: null } : { account_id: l.account_id, debit: null, credit: toStr(-l.debit) })),
          } as any);
        } catch (e: any) { results.push({ row: 0, key: 'القيد', status: 'error', message: e?.message ?? String(e) }); }
      }
    }
  } else if (kind === 'opening_customers') {
    for (const { n, r } of data) {
      const [who, , ref, invDate, dueDate, amount] = r;
      await each(n, who, async () => {
        if (!who) fail('رمز العميل أو اسمه مطلوب');
        const value = parseAmount(amount, 'المبلغ', true);
        if (value === 0n) return { status: 'skipped', message: 'بلا رصيد' };
        const party = await findParty(tx, c, 'customer', who);
        const key = rowKey(kind, n, r);
        const { rows: [seen] } = await tx.query('select number from sal_documents where company_id = $1 and request_id = $2', [c.companyId, key]);
        if (seen) return { status: 'skipped', message: `مستورد سابقًا (${seen.number})` };
        const docDate = invDate ? excelDate(invDate) ?? fail(`تاريخ الفاتورة «${invDate}» غير مفهوم`) : date;
        const due = dueDate ? excelDate(dueDate) ?? fail(`تاريخ الاستحقاق «${dueDate}» غير مفهوم`) : docDate;
        if (docDate > date) fail('تاريخ الفاتورة بعد تاريخ الأرصدة الافتتاحية — سجّلها فاتورة عادية');
        const credit = value < 0n;
        const abs = credit ? -value : value;
        const docKind = credit ? 'opening_credit' : 'opening_ar';
        const acc = credit ? await salesAccount(tx, c, 'credit', date) : await partyControl(tx, c, party.id);
        const number = await nextNumber(tx, c, docKind);
        const entry = await postOwnedEntry(tx, c, {
          date, description: `رصيد افتتاحي للعميل ${party.name}${ref ? ` — فاتورة ${ref}` : ''}`.slice(0, 500), purpose: 'normal', branch_id: branch.id,
          request_id: `sal:${key}`, reference: `${docKind}:${number}`,
          lines: credit
            ? [{ account_id: offset, debit: toStr(abs), credit: null }, { account_id: acc, debit: null, credit: toStr(abs), party_id: party.id }]
            : [{ account_id: acc, debit: toStr(abs), credit: null, party_id: party.id }, { account_id: offset, debit: null, credit: toStr(abs) }],
        }, { origin: 'invoice' });
        const { rows: [doc] } = await tx.query(
          `insert into sal_documents(company_id, kind, number, date, branch_id, party_id, entry_id, request_id, payload, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
          [c.companyId, docKind, number, docDate, branch.id, party.id, entry.id, key,
            JSON.stringify({ opening: true, ref: ref || null, amount: toStr(abs), cutover: date, due_date: due }), c.userId]);
        await openRow(tx, c, { documentId: doc.id, partyId: party.id, kind: credit ? 'credit' : 'ar', base: abs, accountId: acc });
        await tx.query('update sal_open set due_date = $2::date where document_id = $1', [doc.id, due]);
        return { amount: toStr(value), message: party.name };
      });
    }
  } else if (kind === 'opening_suppliers') {
    for (const { n, r } of data) {
      const [who, , ref, invDate, dueDate, amount] = r;
      await each(n, who, async () => {
        if (!who) fail('رمز المورد أو اسمه مطلوب');
        const value = parseAmount(amount, 'المبلغ', true);
        if (value === 0n) return { status: 'skipped', message: 'بلا رصيد' };
        if (value < 0n) fail('رصيد المورد الافتتاحي موجب؛ الرصيد المدين يُسجل دفعة مقدمة من شاشة الموردين');
        const party = await findParty(tx, c, 'supplier', who);
        const docDate = invDate ? excelDate(invDate) ?? fail(`تاريخ الفاتورة «${invDate}» غير مفهوم`) : date;
        const due = dueDate ? excelDate(dueDate) ?? fail(`تاريخ الاستحقاق «${dueDate}» غير مفهوم`) : docDate;
        if (docDate > date) fail('تاريخ الفاتورة بعد تاريخ الأرصدة الافتتاحية — سجّلها فاتورة مشتريات عادية');
        const out: any = await PUR.postOpeningPayable(tx, c, { date, invoice_date: docDate, due_date: due, party_id: party.id, amount: toStr(value),
          ref: ref || null, branch_id: branch.id, offset_account_id: offset, request_id: rowKey(kind, n, r) });
        if (out.replayed) return { status: 'skipped', message: `مستورد سابقًا (${out.number})` };
        return { amount: toStr(value), message: party.name };
      });
    }
  } else if (kind === 'opening_stock') {
    const { rows: whs } = await tx.query('select id, name from warehouses where company_id = $1 order by id', [c.companyId]);
    for (const { n, r } of data) {
      const [sku, , whName, qty, cost] = r;
      await each(n, sku, async () => {
        if (!sku) fail('رمز الصنف مطلوب');
        if (!qty && !cost) return { status: 'skipped', message: 'بلا رصيد' };
        const { rows: [item] } = await tx.query(`select id, coalesce(kind, 'fabric') as kind from items where company_id = $1 and upper(btrim(code)) = upper(btrim($2))`, [c.companyId, sku]);
        if (!item) fail(`الصنف ${sku} غير موجود — استورد الأصناف أولًا`);
        if (item.kind === 'service') fail('الخدمة لا رصيد مخزون لها');
        const w = whName ? whs.find((x) => x.name.trim() === whName) ?? fail(`المستودع «${whName}» غير موجود`) : whs[0];
        if (!w) fail('لا مستودع في الشركة');
        const out: any = await PUR.postOpeningStock(tx, c, { date, item_id: item.id, warehouse_id: w.id, metres: qty.replace(/,/g, ''), unit_cost: cost.replace(/,/g, ''),
          offset_account_id: offset, request_id: rowKey(kind, n, r) });
        if (out.replayed) return { status: 'skipped', message: `مستورد سابقًا (${out.number})` };
        return { amount: out.cost, message: w.name };
      });
    }
  }

  const errors = results.filter((x) => x.status === 'error').length;
  const summary = { rows: results.length, ok: results.filter((x) => x.status === 'ok').length, skipped: results.filter((x) => x.status === 'skipped').length, errors,
    warnings: results.filter((x) => x.warning).length };
  // what the import posts, account by account (the dry run shows it before anything is written)
  const { rows: posted } = await tx.query(
    `select d.code, d.name, sum(l.debit)::text as debit, sum(l.credit)::text as credit from journal_lines l join journal_entries e on e.id = l.entry_id
       join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where e.company_id = $1 and e.id > $2 group by d.code, d.name order by d.code`, [c.companyId, mark.id]);
  const { rows: made } = await tx.query('select number from journal_entries where company_id = $1 and id > $2 order by id', [c.companyId, mark.id]);
  const out = { kind, title: def.title, date: opening ? date : null, summary, results: results.sort((a, b) => a.row - b.row), journal: posted, entries: made.length,
    entry_numbers: made.map((m) => m.number), dry_run: !!input.dry_run };
  if (!input.dry_run && errors) fail(`لم يُستورد شيء: ${errors} صف فيه خطأ — صححه وأعد الرفع`, 422, { code: 'import_rows', import: out });
  return out;
}
