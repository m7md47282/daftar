// Qoyod-style financial statements (2026-11-22): the income statement, balance sheet and cash flow drawn on the
// account tree, with «مجموع X» at every group level, a level selector and «مقارنة بفترة سابقة» × N periods.
// A presentation layer only: income-statement and balance-sheet figures are read from the audited core statement
// of the same period (core/statements.ts), so a tree total can never drift from the managerial-profile layout.
// The cash flow is the indirect method, built from the core income statement and the period's account movements.
// Spec: docs/workflows/qoyod-reports-parity-statements.md
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { addDays, isDate } from '../core/audit.ts';
import { fromDb, toStr } from '../core/money.ts';
import { definitionsAsOf, type Presentation } from '../core/accounts.ts';
import { yearForDate } from '../core/fiscal.ts';
import { resolveBranch } from '../core/command-validation.ts';
import { incomeStatement, balanceSheet } from '../core/statements.ts';
import { PROFILE } from '../core/template-fabric.ts';

export type Unit = 'year' | 'quarter' | 'month' | 'week' | 'day';
export const UNITS: Unit[] = ['year', 'quarter', 'month', 'week', 'day'];
export type TreeType = 'income_statement' | 'balance_sheet' | 'cash_flow';
export type TreeOpts = { from?: string; to: string; branch_id?: number | null; depth?: string | number | null; compare?: string | null; periods?: number | null };
type Depth = number | 'type';
type Col = { key: string; from: string | null; to: string; label: string; available: boolean; note: string | null };
export type Row = {
  kind: 'section' | 'head' | 'account' | 'total' | 'result' | 'grand' | 'diff';
  key: string; name: string; code?: string; account_id?: number; is_group?: boolean; indent: number; values: (string | null)[] | null;
};
type Issue = { code: string; message: string; accounts?: { code: string; name: string; amount: string }[] };
type Vec = bigint[];

const MAX_PERIODS = 12;
const lineDir = new Map(PROFILE.map((l) => [l.id, l.dir]));

// ---------------------------------------------------------------- periods
const pad = (n: number) => String(n).padStart(2, '0');
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
function backMonths(date: string, k: number) {
  const [y, m, d] = date.split('-').map(Number);
  const t = y * 12 + (m - 1) - k, ny = Math.floor(t / 12), nm = (t % 12) + 1;
  const nd = d === lastDay(y, m) ? lastDay(ny, nm) : Math.min(d, lastDay(ny, nm)); // a month-end stays a month-end
  return `${ny}-${pad(nm)}-${pad(nd)}`;
}
export function shiftBack(date: string, unit: Unit, k: number) {
  if (unit === 'day') return addDays(date, -k);
  if (unit === 'week') return addDays(date, -7 * k);
  return backMonths(date, (unit === 'year' ? 12 : unit === 'quarter' ? 3 : 1) * k);
}

async function columnsOf(tx: Tx, c: Ctx, r: TreeOpts, ranged: boolean): Promise<Col[]> {
  const unit = r.compare && UNITS.includes(r.compare as Unit) ? r.compare as Unit : null;
  if (r.compare && !unit) fail('نوع المقارنة غير صالح');
  const n = unit ? Math.min(Math.max(Math.trunc(Number(r.periods ?? 1)) || 1, 1), MAX_PERIODS) : 0;
  const cols: Col[] = [{ key: 'p0', from: ranged ? r.from! : null, to: r.to, label: r.to, available: true, note: null }];
  for (let k = 1; k <= n; k++) {
    const to = shiftBack(r.to, unit!, k);
    let from = ranged ? shiftBack(r.from!, unit!, k) : null;
    const y = await yearForDate(tx, c.companyId, to);
    let note: string | null = null, available = true;
    if (!y) { available = false; note = 'لا توجد سنة مالية لهذه الفترة'; }
    else if (from && from < y.start_date) { from = y.start_date; note = 'بدأت الفترة من أول السنة المالية'; }
    cols.push({ key: `p${k}`, from, to, label: to, available, note });
  }
  return cols;
}

// ---------------------------------------------------------------- chart
type Acc = { id: number; parent_id: number | null; is_group: boolean; classification: string; nature: string | null; closing: string | null };
async function chartOf(tx: Tx, c: Ctx, defsDate: string) {
  const { rows } = await tx.query('select id, parent_id, is_group, classification, nature, closing from accounts where company_id = $1', [c.companyId]);
  const byId = new Map<number, Acc>(rows.map((a) => [a.id, a]));
  const defs = await definitionsAsOf(tx, c.companyId, defsDate);
  const lv = new Map<number, number>();
  const level = (id: number): number => {
    if (lv.has(id)) return lv.get(id)!;
    const a = byId.get(id); let n = 1, x = a, guard = 0;
    while (x?.parent_id && byId.has(x.parent_id) && guard++ < 50) { n++; x = byId.get(x.parent_id); }
    lv.set(id, n); return n;
  };
  const maxLevel = rows.reduce((m, a) => Math.max(m, level(a.id)), 1);
  const code = (id: number) => defs.get(id)?.code ?? `#${id}`;
  const name = (id: number) => defs.get(id)?.name ?? '';
  const { rows: [co] } = await tx.query('select name from companies where id = $1', [c.companyId]);
  return { byId, defs, level, maxLevel, code, name, company: co?.name as string };
}
type Chart = Awaited<ReturnType<typeof chartOf>>;

function parseDepth(d: TreeOpts['depth'], max: number): Depth {
  if (d === 'type') return 'type';
  if (d === undefined || d === null || d === '' || d === 'all') return max;
  const n = Number(d);
  if (!Number.isInteger(n) || n < 1) fail('المستوى غير صالح');
  return n;
}

const zeros = (n: number): Vec => Array.from({ length: n }, () => 0n);
const addInto = (m: Map<number, Vec>, id: number, col: number, v: bigint, n: number) => {
  const cur = m.get(id) ?? zeros(n); cur[col] += v; m.set(id, cur);
};
const nonzero = (v: Vec) => v.some((x) => x !== 0n);
const vals = (v: Vec, cols: Col[]) => v.map((x, i) => (cols[i].available ? toStr(x) : null));

// The ancestor shown for an account at the chosen level (the account itself when it is not deeper).
function shownAt(ch: Chart, id: number, depth: number) {
  let a = ch.byId.get(id);
  while (a && ch.level(a.id) > depth && a.parent_id && ch.byId.has(a.parent_id)) a = ch.byId.get(a.parent_id);
  return a?.id ?? id;
}
const byCode = (ch: Chart) => (x: number, y: number) => ch.code(x).localeCompare(ch.code(y), 'en');

// Account rows of one section as a tree: a group with shown children is a head row, its children, then
// «مجموع code - name»; a group cut by the level (or a posting account) is one row with its figures.
// Levels above `minLevel` are left out (the section itself stands for them).
function treeRows(ch: Chart, amounts: Map<number, Vec>, cols: Col[], depth: number, minLevel: number, indent: number, keyPrefix: string): Row[] {
  const n = cols.length;
  const sums = new Map<number, Vec>();
  for (const [id, v] of amounts) {
    if (!nonzero(v)) continue;
    let node: number | null = shownAt(ch, id, depth);
    let first = true;
    while (node != null) {
      const a = ch.byId.get(node);
      if (!first && (!a || ch.level(node) < minLevel)) break;
      const cur = sums.get(node) ?? zeros(n); v.forEach((x, i) => { cur[i] += x; }); sums.set(node, cur);
      first = false;
      node = a?.parent_id && ch.byId.has(a.parent_id) ? a.parent_id : null;
    }
  }
  const kids = new Map<number | null, number[]>();
  for (const id of sums.keys()) {
    const p = ch.byId.get(id)?.parent_id ?? null;
    const parent = p != null && sums.has(p) ? p : null;
    kids.set(parent, [...(kids.get(parent) ?? []), id]);
  }
  const out: Row[] = [];
  const walk = (id: number, ind: number) => {
    const ks = (kids.get(id) ?? []).sort(byCode(ch));
    const label = `${ch.code(id)} - ${ch.name(id)}`;
    const base = { code: ch.code(id), account_id: id, is_group: !!ch.byId.get(id)?.is_group, indent: ind };
    if (!ks.length) { out.push({ kind: 'account', key: `${keyPrefix}:${id}`, name: label, ...base, values: vals(sums.get(id)!, cols) }); return; }
    out.push({ kind: 'head', key: `${keyPrefix}:${id}:h`, name: label, ...base, values: null });
    for (const k of ks) walk(k, ind + 1);
    out.push({ kind: 'total', key: `${keyPrefix}:${id}:t`, name: `مجموع ${label}`, ...base, values: vals(sums.get(id)!, cols) });
  };
  for (const r of (kids.get(null) ?? []).sort(byCode(ch))) walk(r, indent);
  return out;
}

// One fixed section: header, tree, «مجموع <section>» — or, at «نوع الحساب فقط», one row with the section's figures.
function sectionRows(ch: Chart, key: string, name: string, amounts: Map<number, Vec>, total: Vec, cols: Col[], depth: Depth, minLevel: number, totalName?: string): Row[] {
  if (depth === 'type') return [{ kind: 'section', key, name, indent: 0, values: vals(total, cols) }];
  return [{ kind: 'section', key: `${key}:h`, name, indent: 0, values: null },
    ...treeRows(ch, amounts, cols, depth, minLevel, 1, key),
    { kind: 'total', key: `${key}:t`, name: totalName ?? `مجموع ${name}`, indent: 0, values: vals(total, cols) }];
}

const head = async (tx: Tx, c: Ctx, type: TreeType, r: TreeOpts) => {
  if (!isDate(r.to)) fail('تاريخ القائمة غير صالح');
  if (type !== 'balance_sheet' && !isDate(r.from)) fail('حدد تاريخ البداية والنهاية');
  return { ...r, branch_id: await resolveBranch(tx, c, r.branch_id) };
};

// ---------------------------------------------------------------- income statement
const IS_PLAN: ({ key: string; name: string; lines: number[] } | { result: 'gross_profit' | 'operating_profit' | 'net_result'; name: string })[] = [
  { key: 'operating_revenue', name: 'الإيرادات التشغيلية', lines: [27] },
  { key: 'direct_costs', name: 'التكاليف المباشرة', lines: [28] },
  { result: 'gross_profit', name: 'إجمالي الربح' },
  { key: 'other_revenue', name: 'الإيرادات الأخرى', lines: [32, 33] },
  { key: 'operating_costs', name: 'التكاليف التشغيلية', lines: [29, 30, 31, 34] },
  { result: 'operating_profit', name: 'صافي الدخل قبل الفوائد والضريبة والزكاة' },
  { key: 'finance_tax', name: 'الفوائد والضريبة والزكاة', lines: [35, 36, 37] },
  { result: 'net_result', name: 'صافي الربح' },
];
export const IS_SECTION_LINES = Object.fromEntries(IS_PLAN.filter((p) => 'key' in p).map((p: any) => [p.key, p.lines])) as Record<string, number[]>;

export async function incomeStatementTree(tx: Tx, c: Ctx, r0: TreeOpts) {
  const r = await head(tx, c, 'income_statement', r0);
  const ch = await chartOf(tx, c, r.to);
  const depth = parseDepth(r.depth, ch.maxLevel);
  const cols = await columnsOf(tx, c, r, true);
  const n = cols.length;
  const amounts = new Map<string, Map<number, Vec>>(), totals = new Map<string, Vec>(), results = new Map<string, Vec>();
  let issues: Issue[] = [];
  for (const [i, col] of cols.entries()) {
    if (!col.available) continue;
    const st = await incomeStatement(tx, c, { from: col.from!, to: col.to, branch_id: r.branch_id });
    if (i === 0) issues = st.issues;
    for (const p of IS_PLAN) {
      if ('result' in p) { const v = results.get(p.result) ?? zeros(n); v[i] = fromDb(st.totals[p.result]); results.set(p.result, v); continue; }
      const m = amounts.get(p.key) ?? new Map<number, Vec>(); amounts.set(p.key, m);
      const t = totals.get(p.key) ?? zeros(n); totals.set(p.key, t);
      for (const l of st.lines.filter((x) => p.lines.includes(x.id))) {
        t[i] += fromDb(l.amount);
        for (const a of l.accounts) addInto(m, a.account_id, i, fromDb(a.amount), n);
      }
    }
  }
  const rows: Row[] = [];
  for (const p of IS_PLAN) {
    if ('result' in p) { rows.push({ kind: 'result', key: p.result, name: p.name, indent: 0, values: vals(results.get(p.result) ?? zeros(n), cols) }); continue; }
    const m = amounts.get(p.key) ?? new Map(), t = totals.get(p.key) ?? zeros(n);
    if (![...m.values()].some(nonzero) && !nonzero(t)) continue; // Qoyod hides an empty section
    rows.push(...sectionRows(ch, p.key, p.name, m, t, cols, depth, 2));
  }
  return { type: 'income_statement', layout: 'tree', title: 'قائمة الدخل', company_name: ch.company, from: r.from, to: r.to, branch_id: r.branch_id, currency: 'SAR',
    depth, level_min: 2, level_max: ch.maxLevel, columns: cols, rows, issues,
    totals: Object.fromEntries([...results].map(([k, v]) => [k, toStr(v[0])])) };
}

// ---------------------------------------------------------------- balance sheet
const BS_SECTIONS = [['assets', 'الأصول', 'asset'], ['liabilities', 'الالتزامات', 'liability'], ['equity', 'حقوق الملكية', 'equity']] as const;

export async function balanceSheetTree(tx: Tx, c: Ctx, r0: TreeOpts) {
  const r = await head(tx, c, 'balance_sheet', r0);
  const ch = await chartOf(tx, c, r.to);
  const depth = parseDepth(r.depth, ch.maxLevel);
  const cols = await columnsOf(tx, c, r, false);
  const n = cols.length;
  const amounts = new Map<string, Map<number, Vec>>(BS_SECTIONS.map(([k]) => [k, new Map()]));
  const totals = new Map<string, Vec>(BS_SECTIONS.map(([k]) => [k, zeros(n)]));
  const prior = zeros(n), current = zeros(n);
  let issues: Issue[] = [];
  const balanced: (boolean | null)[] = cols.map(() => null);
  for (const [i, col] of cols.entries()) {
    if (!col.available) continue;
    const st = await balanceSheet(tx, c, { to: col.to, branch_id: r.branch_id });
    if (i === 0) issues = st.issues;
    for (const l of [...st.assets, ...st.liabilities, ...st.equity]) {
      if (typeof l.id !== 'number') continue;
      for (const a of l.accounts) {
        // the core shows an account in its line's direction; the tree places it by its own classification
        const signed = lineDir.get(l.id) === 'debit' ? fromDb(a.amount) : -fromDb(a.amount);
        const cls = ch.byId.get(a.account_id)?.classification;
        const sec = cls === 'asset' ? 'assets' : cls === 'liability' ? 'liabilities' : 'equity';
        const shown = sec === 'assets' ? signed : -signed;
        addInto(amounts.get(sec)!, a.account_id, i, shown, n);
        totals.get(sec)![i] += shown;
      }
    }
    for (const l of st.equity) {
      if (l.id === 'prior_unclosed') prior[i] = fromDb(l.amount);
      if (l.id === 'current_unclosed') current[i] = fromDb(l.amount);
    }
    totals.get('equity')![i] += prior[i] + current[i];
    balanced[i] = st.balanced;
  }
  const rows: Row[] = [];
  for (const [key, name] of BS_SECTIONS) {
    const t = totals.get(key)!, m = amounts.get(key)!;
    if (depth === 'type') { rows.push({ kind: 'section', key, name, indent: 0, values: vals(t, cols) }); continue; }
    rows.push({ kind: 'section', key: `${key}:h`, name, indent: 0, values: null });
    rows.push(...treeRows(ch, m, cols, depth, 2, 1, key));
    if (key === 'equity') {
      if (nonzero(prior)) rows.push({ kind: 'account', key: 'prior_unclosed', name: 'نتائج سنوات سابقة غير مقفلة', indent: 1, values: vals(prior, cols) });
      if (nonzero(current)) rows.push({ kind: 'account', key: 'current_unclosed', name: 'صافي ربح (خسارة) السنة الحالية غير المقفل', indent: 1, values: vals(current, cols) });
    }
    rows.push({ kind: 'total', key: `${key}:t`, name: `إجمالي ${name}`, indent: 0, values: vals(t, cols) });
  }
  const le = totals.get('liabilities')!.map((x, i) => x + totals.get('equity')![i]);
  rows.push({ kind: 'grand', key: 'liabilities_and_equity', name: 'إجمالي الالتزامات وحقوق الملكية', indent: 0, values: vals(le, cols) });
  return { type: 'balance_sheet', layout: 'tree', title: 'قائمة المركز المالي', company_name: ch.company, from: null, to: r.to, branch_id: r.branch_id, currency: 'SAR',
    depth, level_min: 2, level_max: ch.maxLevel, columns: cols, rows, issues, balanced,
    totals: { assets: toStr(totals.get('assets')![0]), liabilities: toStr(totals.get('liabilities')![0]), equity: toStr(totals.get('equity')![0]), liabilities_and_equity: toStr(le[0]) } };
}

// ---------------------------------------------------------------- cash flow (indirect method)
type Cat = { key: string; name: string };
const CF_PLAN: { key: 'operating' | 'investing' | 'financing'; name: string; total: string; groups: { key: string; name: string | null; total: string | null; cats: Cat[] }[] }[] = [
  { key: 'operating', name: 'التدفقات النقدية من الأنشطة التشغيلية', total: 'صافي النقد من الأنشطة التشغيلية', groups: [
    { key: 'adjustments', name: 'تعديلات البنود غير النقدية', total: 'مجموع تعديلات البنود غير النقدية', cats: [
      { key: 'depreciation', name: 'استهلاك وإطفاء وانخفاض الأصول' },
      { key: 'provisions', name: 'مخصص مكافأة نهاية الخدمة ومنافع الموظفين' }] },
    { key: 'working_capital', name: 'تغيرات في رأس المال العامل', total: 'مجموع التغير في رأس المال العامل', cats: [
      { key: 'receivables', name: 'التغير في المدينين (العملاء) والذمم المدينة الأخرى' },
      { key: 'inventory', name: 'التغير في المخزون' },
      { key: 'prepayments', name: 'التغير في المصروفات المقدمة والدفعات المقدمة' },
      { key: 'payables', name: 'التغير في الدائنين (الموردين)' },
      { key: 'accruals', name: 'التغير في المصروفات المستحقة والالتزامات الأخرى' },
      { key: 'customer_advances', name: 'التغير في دفعات العملاء والإيرادات المؤجلة' },
      { key: 'taxes', name: 'التغير في ضريبة القيمة المضافة والضرائب والزكاة المستحقة' },
      { key: 'interest', name: 'المسدد من الفوائد وتكاليف التمويل' },
      { key: 'zakat_tax', name: 'المسدد من الزكاة وضريبة الدخل' },
      { key: 'unmapped', name: 'حسابات بلا قاعدة عرض' },
      { key: 'unmapped_result', name: 'نتيجة حسابات مؤقتة بلا قاعدة عرض' }] }] },
  { key: 'investing', name: 'التدفقات النقدية من الأنشطة الاستثمارية', total: 'صافي النقد من الأنشطة الاستثمارية', groups: [
    { key: 'investing', name: null, total: null, cats: [
      { key: 'purchases', name: 'شراء أصول ثابتة وغير ملموسة' },
      { key: 'disposals', name: 'بيع واستبعاد أصول' }] }] },
  { key: 'financing', name: 'التدفقات النقدية من الأنشطة التمويلية', total: 'صافي النقد من الأنشطة التمويلية', groups: [
    { key: 'financing', name: null, total: null, cats: [
      { key: 'capital', name: 'الزيادة في رأس المال والمساهمات' },
      { key: 'borrowings', name: 'القروض والتمويل' },
      { key: 'related', name: 'مستحق من / إلى أطراف ذات علاقة' },
      { key: 'distributions', name: 'المسحوبات والتوزيعات' },
      { key: 'other_equity', name: 'حركات أخرى على حقوق الملكية' }] }] },
];
// profile line → working-capital / financing category (lines 9–12 and 20 are handled apart)
const CF_LINE: Record<number, string> = {
  2: 'receivables', 3: 'receivables', 4: 'inventory', 5: 'prepayments', 6: 'prepayments', 7: 'taxes', 8: 'related',
  13: 'payables', 14: 'accruals', 15: 'taxes', 16: 'borrowings', 17: 'customer_advances', 18: 'related', 19: 'borrowings',
  21: 'accruals', 22: 'capital', 23: 'other_equity', 24: 'other_equity', 25: 'distributions', 26: 'other_equity',
};
const lineOf = (p: Presentation, balance: bigint, cls: string): number | null => {
  if (!p) return null;
  if (p.type === 'fixed') return p.line;
  if (balance > 0n) return p.debit_line;
  if (balance < 0n) return p.credit_line;
  return cls === 'asset' ? p.debit_line : p.credit_line;
};

// The cash accounts: declared cash / cash-equivalent in the cash-flow definitions, otherwise presented on line 1.
async function cashAccounts(tx: Tx, c: Ctx, ch: Chart, to: string) {
  const { rows } = await tx.query(`select distinct on (account_id) account_id, kind from cash_flow_account_definitions
    where company_id = $1 and valid_from <= $2 order by account_id, valid_from desc, id desc`, [c.companyId, to]);
  const declared = new Map(rows.map((x) => [x.account_id as number, x.kind as string]));
  const out = new Set<number>();
  for (const a of ch.byId.values()) {
    if (a.is_group || a.classification !== 'asset' || a.closing !== 'permanent') continue;
    const kind = declared.get(a.id);
    const p = ch.defs.get(a.id)?.presentation as Presentation | undefined;
    const onLine1 = !!p && (p.type === 'fixed' ? p.line === 1 : p.debit_line === 1);
    if (kind ? kind === 'cash' || kind === 'cash_equivalent' : onLine1) out.add(a.id);
  }
  return out;
}

export async function cashFlowTree(tx: Tx, c: Ctx, r0: TreeOpts) {
  const r = await head(tx, c, 'cash_flow', r0);
  const ch = await chartOf(tx, c, r.to);
  const depth = parseDepth(r.depth, ch.maxLevel);
  const cols = await columnsOf(tx, c, r, true);
  const n = cols.length;
  const cash = await cashAccounts(tx, c, ch, r.to);
  const cat = new Map<string, Map<number, Vec>>(); // category → account → per column
  const catOnly = new Map<string, Vec>();          // category figures with no account (unmapped result)
  const put = (k: string, id: number, i: number, v: bigint) => { if (v === 0n) return; const m = cat.get(k) ?? new Map(); cat.set(k, m); addInto(m, id, i, v, n); };
  const start = zeros(n), openCash = zeros(n), closeCash = zeros(n);
  let issues: Issue[] = [];
  const unmappedAccounts = new Map<number, bigint>();
  for (const [i, col] of cols.entries()) {
    if (!col.available) continue;
    const from = col.from!, to = col.to;
    const st = await incomeStatement(tx, c, { from, to, branch_id: r.branch_id });
    if (i === 0) issues = [...st.issues];
    start[i] = fromDb(st.totals.operating_profit);
    for (const l of st.lines) {
      const k = l.id === 35 ? 'interest' : l.id === 36 || l.id === 37 ? 'zakat_tax' : null;
      if (k) for (const a of l.accounts) put(k, a.account_id, i, -fromDb(a.amount));
    }
    const residue = fromDb(st.totals.book_result) - fromDb(st.totals.net_result);
    if (residue) { const v = catOnly.get('unmapped_result') ?? zeros(n); v[i] = residue; catOnly.set('unmapped_result', v); }
    // movement of the period: opening entries belong to the opening position and closing entries move results only
    const { rows: mv } = await tx.query(
      `select account_id, coalesce(sum(debit), 0)::text as d, coalesce(sum(credit), 0)::text as cr from journal_lines
       where company_id = $1 and date between $2 and $3 and purpose not in ('opening', 'closing') and ($4::int is null or branch_id = $4)
       group by account_id`, [c.companyId, from, to, r.branch_id ?? null]);
    const { rows: bal } = await tx.query(
      `select account_id, coalesce(sum(debit - credit), 0)::text as v,
         coalesce(sum(debit - credit) filter (where date < $2 or purpose = 'opening'), 0)::text as o from journal_lines
       where company_id = $1 and date <= $3 and ($4::int is null or branch_id = $4) group by account_id`, [c.companyId, from, to, r.branch_id ?? null]);
    const balance = new Map(bal.map((x) => [x.account_id as number, fromDb(x.v)]));
    for (const x of bal) if (cash.has(x.account_id)) { openCash[i] += fromDb(x.o); closeCash[i] += fromDb(x.v); }
    for (const x of mv) {
      const a = ch.byId.get(x.account_id);
      if (!a || a.closing !== 'permanent' || cash.has(a.id)) continue;
      const d = fromDb(x.d), cr = fromDb(x.cr), v = d - cr;
      const line = lineOf(ch.defs.get(a.id)?.presentation as Presentation, balance.get(a.id) ?? 0n, a.classification);
      if (line != null && line >= 9 && line <= 12) {
        if (a.nature === 'credit') { put('depreciation', a.id, i, cr); put('disposals', a.id, i, -d); } // contra: accumulated depreciation / impairment
        else { put('purchases', a.id, i, -d); put('disposals', a.id, i, cr); }
        continue;
      }
      if (line === 20) { put('provisions', a.id, i, -v); continue; }
      const k = line != null ? CF_LINE[line] : undefined;
      if (k) { put(k, a.id, i, -v); continue; }
      put('unmapped', a.id, i, -v);
      if (i === 0 && v) unmappedAccounts.set(a.id, -v);
    }
  }
  if (unmappedAccounts.size) issues.push({ code: 'cf_unmapped', message: 'حسابات دائمة بلا قاعدة عرض صالحة — ظهرت ضمن التشغيل حتى تُصنف',
    accounts: [...unmappedAccounts].map(([id, v]) => ({ code: ch.code(id), name: ch.name(id), amount: toStr(v) })) });

  const sumCat = (k: string) => { const v = zeros(n); for (const x of cat.get(k)?.values() ?? []) x.forEach((y, i) => { v[i] += y; }); (catOnly.get(k) ?? zeros(n)).forEach((y, i) => { v[i] += y; }); return v; };
  const add = (a: Vec, b: Vec) => a.map((x, i) => x + b[i]);
  const rows: Row[] = [];
  const sectionTotals: Record<string, Vec> = {};
  for (const s of CF_PLAN) {
    rows.push({ kind: 'section', key: `${s.key}:h`, name: s.name, indent: 0, values: null });
    let sTotal = s.key === 'operating' ? [...start] : zeros(n);
    if (s.key === 'operating') rows.push({ kind: 'result', key: 'operating_profit', name: 'صافي الدخل قبل الفوائد والضريبة والزكاة', indent: 1, values: vals(start, cols) });
    for (const g of s.groups) {
      let gTotal = zeros(n);
      const inner: Row[] = [];
      for (const k of g.cats) {
        const t = sumCat(k.key); gTotal = add(gTotal, t);
        const m = cat.get(k.key) ?? new Map<number, Vec>();
        if (![...m.values()].some(nonzero) && !nonzero(t)) continue;
        const ind = g.name ? 2 : 1;
        if (depth === 'type' || !m.size) { inner.push({ kind: 'account', key: `cf:${k.key}`, name: k.name, indent: ind, values: vals(t, cols) }); continue; }
        inner.push({ kind: 'head', key: `cf:${k.key}:h`, name: k.name, indent: ind, values: null });
        // accounts rolled to the chosen level, listed flat under their category as Qoyod does
        const rolled = new Map<number, Vec>();
        for (const [id, v] of m) { const node = shownAt(ch, id, depth); const cur = rolled.get(node) ?? zeros(n); v.forEach((x, i) => { cur[i] += x; }); rolled.set(node, cur); }
        for (const id of [...rolled.keys()].sort(byCode(ch))) {
          if (!nonzero(rolled.get(id)!)) continue;
          inner.push({ kind: 'account', key: `cf:${k.key}:${id}`, name: `${ch.code(id)} - ${ch.name(id)}`, code: ch.code(id), account_id: id, is_group: !!ch.byId.get(id)?.is_group, indent: ind + 1, values: vals(rolled.get(id)!, cols) });
        }
      }
      sTotal = add(sTotal, gTotal);
      if (g.name) {
        rows.push({ kind: 'head', key: `cf:${g.key}:h`, name: g.name, indent: 1, values: null }, ...inner);
        rows.push({ kind: 'total', key: `cf:${g.key}:t`, name: g.total!, indent: 1, values: vals(gTotal, cols) });
      } else rows.push(...inner);
    }
    sectionTotals[s.key] = sTotal;
    rows.push({ kind: 'total', key: `${s.key}:t`, name: s.total, indent: 0, values: vals(sTotal, cols) });
  }
  const net = add(add(sectionTotals.operating, sectionTotals.investing), sectionTotals.financing);
  const diff = closeCash.map((x, i) => x - openCash[i] - net[i]);
  rows.push({ kind: 'grand', key: 'net_change', name: 'صافي التغير في النقد وما في حكمه', indent: 0, values: vals(net, cols) });
  rows.push({ kind: 'result', key: 'opening_cash', name: 'النقد وما في حكمه أول المدة', indent: 0, values: vals(openCash, cols) });
  if (nonzero(diff)) {
    rows.push({ kind: 'diff', key: 'difference', name: 'فرق غير مفسر', indent: 0, values: vals(diff, cols) });
    issues.push({ code: 'cf_unreconciled', message: `التدفقات لا تفسر التغير في النقد بفرق ${toStr(diff[0])} — راجع قيودًا غير متوازنة على مستوى الفرع أو حسابات نقدية في قيود إقفال` });
  }
  rows.push({ kind: 'grand', key: 'closing_cash', name: 'النقد وما في حكمه آخر المدة', indent: 0, values: vals(closeCash, cols) });
  if (!cash.size) issues.push({ code: 'cf_no_cash', message: 'لا توجد حسابات نقدية: اربط حسابات الصندوق والبنوك ببند «النقدية والأرصدة البنكية»' });
  return { type: 'cash_flow', layout: 'tree', method: 'indirect', title: 'قائمة التدفقات النقدية', company_name: ch.company, from: r.from, to: r.to, branch_id: r.branch_id, currency: 'SAR',
    depth, level_min: 2, level_max: ch.maxLevel, columns: cols, rows, issues,
    cash_accounts: [...cash].map((id) => ({ account_id: id, code: ch.code(id), name: ch.name(id) })),
    totals: { operating_profit: toStr(start[0]), operating: toStr(sectionTotals.operating[0]), investing: toStr(sectionTotals.investing[0]), financing: toStr(sectionTotals.financing[0]),
      net_change: toStr(net[0]), opening_cash: toStr(openCash[0]), closing_cash: toStr(closeCash[0]), difference: toStr(diff[0]) } };
}

export function treeStatement(tx: Tx, c: Ctx, type: TreeType, r: TreeOpts) {
  if (type === 'income_statement') return incomeStatementTree(tx, c, r);
  if (type === 'balance_sheet') return balanceSheetTree(tx, c, r);
  return cashFlowTree(tx, c, r);
}
