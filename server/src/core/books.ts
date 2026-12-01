import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { fail } from './errors.ts';
import { addDays, isDate, today } from './audit.ts';
import { fromDb, toStr } from './money.ts';
import { definitionsAsOf } from './accounts.ts';
import { yearForDate } from './fiscal.ts';
import { resolveBranch } from './command-validation.ts';
import { pageOf, pageRows, type PageQuery } from './paging.ts';

// ---------------------------------------------------------------- report modes (§21.3)
export type Mode = 'raw' | 'before_adjustments' | 'adjustments_only' | 'after_adjustments' | 'after_close';
export const MODE_LABEL: Record<Mode, string> = {
  raw: 'الدفتر الخام', before_adjustments: 'قبل التسويات', adjustments_only: 'التسويات فقط',
  after_adjustments: 'بعد التسويات وقبل الإقفال', after_close: 'بعد الإقفال',
};
export type Range = { from: string; to: string; mode?: Mode; cycle_id?: number | null; branch_id?: number | null; company_level?: boolean; definitions_date?: string };

type Sums = { opening: bigint; debit: bigint; credit: bigint };
// every query binds the same 7 parameters; this keeps unused ones typed for Postgres
const ALL_ARGS = `and $2::date is not null and $3::date is not null and $4::date is not null and $5::date is not null and ($6::int[] is null or cardinality($6::int[]) >= 0)`;

// Resolves the target year and the SQL that decides which lines count, per mode.
async function scope(tx: Tx, c: Ctx, r: Range) {
  if (!isDate(r.from) || !isDate(r.to)) fail('حدد تاريخ البداية والنهاية');
  if (r.from > r.to) fail('تاريخ البداية بعد تاريخ النهاية');
  const mode: Mode = r.mode ?? 'raw';
  if (!Object.hasOwn(MODE_LABEL, mode)) fail('وضع التقرير غير صالح');
  if (r.company_level && c.role === 'employee' && c.branchId) fail('حركات مستوى الشركة خارج نطاق فرعك', 403);
  const branchId = r.company_level ? null : await resolveBranch(tx, c, r.branch_id);
  const branchSql = r.company_level ? 'jl.branch_id is null and $7::int is null' : '($7::int is null or jl.branch_id = $7)';
  let year: any = null;
  if (mode !== 'raw') {
    year = await yearForDate(tx, c.companyId, r.from);
    if (!year || r.to > year.end_date) fail('هذا الوضع يحتاج مدة داخل سنة مالية واحدة');
  } else year = await yearForDate(tx, c.companyId, r.to);
  let batchIds: number[] | null = null;
  if (r.cycle_id) {
    const { rows: [cy] } = await tx.query('select * from review_cycles where id = $1 and company_id = $2', [r.cycle_id, c.companyId]);
    if (!cy) fail('دورة المراجعة غير موجودة في هذه الشركة');
    if (year && cy.year_id !== year.id) fail('دورة المراجعة لا تخص سنة المدة المختارة');
    const { rows } = await tx.query('select id from adjustment_batches where cycle_id = $1', [cy.id]);
    batchIds = rows.map((x) => x.id);
  }
  const ys = year?.start_date ?? '0001-01-01', ye = year?.end_date ?? '0001-01-01';
  // $1 company, $2 from, $3 to, $4 ys, $5 ye, $6 batch ids (or null), $7 branch
  const closingY = `(jl.purpose = 'closing' and jl.date between $4 and $5)`;
  const adjIn = `(jl.purpose = 'adjustment' and jl.date between $2 and $3 and ($6::int[] is null or jl.batch_id = any($6)))`;
  const period: Record<Mode, string> = {
    raw: 'true', after_close: 'true',
    after_adjustments: `not ${closingY}`,
    before_adjustments: `not ${closingY} and not ${adjIn}`,
    adjustments_only: adjIn,
  };
  return { mode, year, branchId, companyLevel: !!r.company_level, branchSql, params: [c.companyId, r.from, r.to, ys, ye, batchIds, branchId], periodSql: period[mode], openingSql: mode === 'adjustments_only' ? 'false' : 'true' };
}

async function signedMap(tx: Tx, params: unknown[], dateSql: string, purposeSql: string, branchSql: string) {
  const { rows } = await tx.query(
    `select jl.account_id, coalesce(sum(jl.debit - jl.credit), 0)::text as v from journal_lines jl
     where jl.company_id = $1 and ${dateSql} and (${purposeSql}) and ${branchSql} ${ALL_ARGS}
     group by jl.account_id`, params);
  return new Map<number, bigint>(rows.map((x) => [x.account_id as number, fromDb(x.v)]));
}

const absStr = (v: bigint) => toStr(v < 0n ? -v : v);
const signedSide = (v: bigint) => (v > 0n ? 'مدين' : v < 0n ? 'دائن' : '');

// One annual opening for the ledger and the trial balance. At the year start, result
// accounts open at zero and whatever is still unclosed is carried once onto the
// company's result account. It is a report figure, not a journal entry. Raw mode
// keeps the posted history, including closing entries. A start inside the year
// still includes that year's movement before the report.
async function openingOf(tx: Tx, c: Ctx, s: Awaited<ReturnType<typeof scope>>) {
  if (s.mode === 'adjustments_only') return { map: new Map<number, bigint>(), basis: null };
  if (s.mode === 'raw' || !s.year) return { map: await signedMap(tx, s.params, 'jl.date < $2', 'true', s.branchSql), basis: null };
  const pre = await signedMap(tx, s.params, 'jl.date < $4', 'true', s.branchSql);
  const intraPurpose = s.mode === 'before_adjustments'
    ? `not (jl.purpose = 'closing' and jl.date between $4 and $5) and not (jl.purpose = 'adjustment' and jl.date >= $4 and jl.date < $2)`
    : s.mode === 'after_adjustments'
      ? `not (jl.purpose = 'closing' and jl.date between $4 and $5)`
      : 'true';
  const intra = String(s.params[1]) > s.year.start_date
    ? await signedMap(tx, s.params, 'jl.date >= $4 and jl.date < $2', intraPurpose, s.branchSql)
    : new Map<number, bigint>();
  const { rows: accs } = await tx.query('select id, closing from accounts where company_id = $1', [c.companyId]);
  const closingOf = new Map(accs.map((a) => [a.id as number, a.closing as string | null]));
  const { rows: [co] } = await tx.query('select result_account_id, book_version from companies where id = $1', [c.companyId]);
  const resultId = (co.result_account_id ?? null) as number | null;
  let provisional = 0n;
  const map = new Map<number, bigint>();
  for (const id of new Set([...pre.keys(), ...intra.keys()])) {
    const prior = pre.get(id) ?? 0n, sameYear = intra.get(id) ?? 0n;
    if (closingOf.get(id) === 'temporary') { provisional += prior; map.set(id, sameYear); }
    else map.set(id, prior + sameYear);
  }
  const recorded = resultId ? (pre.get(resultId) ?? 0n) + (intra.get(resultId) ?? 0n) : 0n;
  if (resultId) map.set(resultId, recorded + provisional);
  const total = resultId ? map.get(resultId)! : recorded;
  const edition = resultId ? (await definitionsAsOf(tx, c.companyId, s.year.start_date, [resultId])).get(resultId) : undefined;
  return { map, basis: {
    applied: true, source: 'posted', year_start: s.year.start_date, through: addDays(s.year.start_date, -1),
    year_id: s.year.id, book_version: co.book_version as number, result_account_id: resultId,
    result_account: edition ? { id: resultId, code: edition.code, name: edition.name, edition: edition.valid_from } : null,
    recorded: absStr(recorded), recorded_side: signedSide(recorded),
    provisional: absStr(provisional), provisional_signed: toStr(provisional),
    provisional_kind: provisional < 0n ? 'ربح' : provisional > 0n ? 'خسارة' : '',
    total: absStr(total), total_side: signedSide(total),
    unassigned: resultId ? '0.00' : absStr(provisional),
  } };
}

// The same annual opening the ledger and the trial balance use. Statements call this
// for the unclosed prior result so the carry cannot drift from the books.
export async function annualOpening(tx: Tx, c: Ctx, r: Range) {
  return openingOf(tx, c, await scope(tx, c, r));
}

async function sums(tx: Tx, c: Ctx, r: Range, accountId?: number) {
  const s = await scope(tx, c, r);
  const open = await openingOf(tx, c, s);
  const { rows } = await tx.query(
    `select jl.account_id,
       coalesce(sum(jl.debit), 0)::text as debit, coalesce(sum(jl.credit), 0)::text as credit
     from journal_lines jl
     where jl.company_id = $1 and jl.date between $2 and $3 and (${s.periodSql}) and ${s.branchSql} ${ALL_ARGS}
       ${accountId ? `and jl.account_id = ${Number(accountId)}` : ''}
     group by jl.account_id`, s.params);
  const map = new Map<number, Sums>();
  for (const [id, opening] of open.map) map.set(id, { opening, debit: 0n, credit: 0n });
  for (const x of rows) {
    const cur = map.get(x.account_id) ?? { opening: 0n, debit: 0n, credit: 0n };
    cur.debit = fromDb(x.debit); cur.credit = fromDb(x.credit);
    map.set(x.account_id, cur);
  }
  return { ...s, map, basis: open.basis };
}

function finality(mode: Mode, year: any, to: string) {
  if (mode !== 'after_close') return null;
  if (!year) return { final: false, warning: 'لا توجد سنة مالية لتاريخ التقرير' };
  if (to !== year.end_date) return { final: false, warning: 'التقرير لا ينتهي بنهاية السنة — لا يكتسب صفة "بعد إقفال السنة"' };
  if (year.status !== 'final') return { final: false, warning: 'لا يوجد إقفال نهائي ساري لهذه السنة' };
  if (year.needs_dependency_review) return { final: false, warning: 'السنة تحتاج مراجعة لتغير سنة سابقة' };
  return { final: true, warning: null };
}

const side = (v: bigint) => ({ debit: v > 0n ? toStr(v) : '0.00', credit: v < 0n ? toStr(-v) : '0.00' });

export type TbView = 'leaves' | 'upto' | 'level';
// nd/nc: the period's net movement of each posting account on one side (Qoyod «صافي الحركة»), rolled up side by side
type Agg = { od: bigint; oc: bigint; d: bigint; cr: bigint; cd: bigint; cc: bigint; nd: bigint; nc: bigint };
const ZERO_AGG = (): Agg => ({ od: 0n, oc: 0n, d: 0n, cr: 0n, cd: 0n, cc: 0n, nd: 0n, nc: 0n });
const hasAmount = (g: Agg) => !!(g.od || g.oc || g.d || g.cr || g.cd || g.cc);

// ---------------------------------------------------------------- trial balance (§21)
export async function trialBalance(tx: Tx, c: Ctx, r: Range & { include_zero?: boolean | string; max_level?: number | null; group_id?: number | null; view?: TbView | null; level?: number | null }) {
  const s = await sums(tx, c, r);
  const defs = await definitionsAsOf(tx, c.companyId, r.definitions_date ?? r.to);
  const { rows: accs } = await tx.query('select id, parent_id, is_group, classification, stop_date from accounts where company_id = $1 and deleted_at is null', [c.companyId]);
  const agg = new Map<number, Agg>(accs.map((a) => [a.id, ZERO_AGG()]));
  const byId = new Map(accs.map((a) => [a.id, a]));
  for (const [id, v] of s.map) {
    const close = v.opening + v.debit - v.credit;
    const move = v.debit - v.credit;
    const leaf: Agg = { od: v.opening > 0n ? v.opening : 0n, oc: v.opening < 0n ? -v.opening : 0n, d: v.debit, cr: v.credit, cd: close > 0n ? close : 0n, cc: close < 0n ? -close : 0n,
      nd: move > 0n ? move : 0n, nc: move < 0n ? -move : 0n };
    // each posting account's own sides roll up; a parent never nets debit and credit balances of different children (§21.2)
    let a: any = byId.get(id);
    while (a) { const g = agg.get(a.id)!; for (const k of Object.keys(g) as (keyof Agg)[]) g[k] += leaf[k]; a = a.parent_id ? byId.get(a.parent_id) : null; }
  }
  const depth = (a: any): number => (a.parent_id ? 1 + depth(byId.get(a.parent_id)) : 0);
  const treeLevel = (a: any) => depth(a) + 1;
  if (r.group_id != null && !byId.has(r.group_id)) fail('المجموعة غير موجودة في هذه الشركة');
  const inScope = (a: any) => {
    if (!r.group_id) return true;
    let x = a;
    while (x) { if (x.id === r.group_id) return true; x = x.parent_id ? byId.get(x.parent_id) : null; }
    return false;
  };
  const scoped = accs.filter(inScope);
  const group = r.group_id ? byId.get(r.group_id) : null;
  const levelMin = group ? treeLevel(group) : 1;
  const levelMax = scoped.reduce((m, a) => Math.max(m, treeLevel(a)), levelMin);
  const view: TbView = r.view ?? 'upto';
  if (!['leaves', 'upto', 'level'].includes(view)) fail('نمط العرض غير صالح');
  let level = r.level ?? r.max_level ?? levelMax;
  if (view !== 'leaves') {
    if (typeof level !== 'number' || !Number.isInteger(level) || level < 1) fail('المستوى غير صالح');
    if (level < levelMin) level = levelMin;
  }
  const includeZero = r.include_zero === true || r.include_zero === '1';
  const tot = ZERO_AGG();
  for (const a of scoped) {
    if (a.is_group) continue;
    const g = agg.get(a.id)!;
    for (const k of Object.keys(tot) as (keyof Agg)[]) tot[k] += g[k];
  }
  const visible = (a: any, g: Agg) => {
    if (!includeZero && !hasAmount(g)) return false;
    if (view === 'leaves') return !a.is_group;
    const lv = treeLevel(a);
    if (view === 'upto') return lv <= level;
    return lv === level || (!a.is_group && lv < level);
  };
  const rows = scoped.map((a) => ({ a, g: agg.get(a.id)! })).filter(({ a, g }) => visible(a, g))
    .map(({ a, g }) => {
      const net = g.cd - g.cc;
      const lv = treeLevel(a);
      return {
        account_id: a.id, parent_id: a.parent_id ?? null, code: defs.get(a.id)!.code, name: defs.get(a.id)!.name, is_group: a.is_group, level: depth(a), tree_level: lv,
        short_leaf: view === 'level' && !a.is_group && lv < level, classification: a.classification, stopped: !!a.stop_date,
        opening_debit: toStr(g.od), opening_credit: toStr(g.oc), debit: toStr(g.d), credit: toStr(g.cr), closing_debit: toStr(g.cd), closing_credit: toStr(g.cc),
        net: toStr(net < 0n ? -net : net), net_side: net > 0n ? 'مدين' : net < 0n ? 'دائن' : '',
        net_move_debit: toStr(g.nd), net_move_credit: toStr(g.nc),
      };
    })
    .sort((x, y) => x.code.localeCompare(y.code, 'en'));
  const gdef = group ? defs.get(group.id) : null;
  const branch_name = await branchLabel(tx, c.companyId, s.branchId, s.companyLevel);
  const context = await readContext(tx, c, r.cycle_id);
  return {
    from: r.from, to: r.to, mode: s.mode, mode_label: MODE_LABEL[s.mode], year: s.year ? { id: s.year.id, name: s.year.name, status: s.year.status } : null,
    cycle_id: r.cycle_id ?? null, branch_id: s.branchId, branch_name, finality: finality(s.mode, s.year, r.to), currency: 'SAR', rows,
    group_id: r.group_id ?? null, group: gdef ? { id: group.id, code: gdef.code, name: gdef.name, tree_level: treeLevel(group) } : null,
    view, level: view === 'leaves' ? null : level, level_min: levelMin, level_max: levelMax, include_zero: includeZero,
    totals: { opening_debit: toStr(tot.od), opening_credit: toStr(tot.oc), debit: toStr(tot.d), credit: toStr(tot.cr), closing_debit: toStr(tot.cd), closing_credit: toStr(tot.cc),
      net_move_debit: toStr(tot.nd), net_move_credit: toStr(tot.nc) },
    balanced: tot.cd === tot.cc && tot.d === tot.cr,
    opening_basis: s.basis,
    ...context,
  };
}

// ---------------------------------------------------------------- ledger (§20)
// Statement filters (Qoyod parity 2026-11-22): debit-only / credit-only lines, an amount range and one party. They only
// choose which lines are shown: the opening, every running balance and the closing are still worked over all lines,
// so a shown line keeps its true balance; total_debit / total_credit become the shown lines' totals. No filter → unchanged.
export type LedgerFilter = { side?: 'debit' | 'credit' | null; min?: string | null; max?: string | null; party_id?: number | null };
// «نوع العملية» of a ledger line, from the entry's source and purpose
export const LINE_KIND: Record<string, string> = { journal: 'قيد يدوي', invoice: 'فاتورة', voucher: 'سند', closing: 'قيد إقفال', import: 'استيراد', item: 'حركة مخزون' };
export const kindLabel = (origin: string | null, purpose: string | null) =>
  purpose === 'opening' ? 'قيد افتتاحي' : purpose === 'adjustment' ? 'قيد تسوية' : purpose === 'closing' ? 'قيد إقفال' : LINE_KIND[origin ?? ''] ?? 'قيد';
function lineFilter(f: LedgerFilter) {
  const side = f.side === 'debit' || f.side === 'credit' ? f.side : null;
  const amt = (v: string | null | undefined, label: string) => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    if (!/^\d+(\.\d{1,2})?$/.test(String(v).trim())) fail(`${label} غير صالح`);
    return fromDb(String(v).trim());
  };
  const min = amt(f.min, 'الحد الأدنى للقيمة'), max = amt(f.max, 'الحد الأعلى للقيمة');
  if (min !== null && max !== null && min > max) fail('الحد الأدنى أكبر من الحد الأعلى');
  const party = f.party_id ? Number(f.party_id) : null;
  if (!side && min === null && max === null && !party) return null;
  return {
    echo: { side, min: min === null ? null : toStr(min), max: max === null ? null : toStr(max), party_id: party },
    keep: (d: bigint, cr: bigint, partyId: number | null) => {
      if (side === 'debit' && d === 0n) return false;
      if (side === 'credit' && cr === 0n) return false;
      const v = d > cr ? d : cr;
      if (min !== null && v < min) return false;
      if (max !== null && v > max) return false;
      return !party || partyId === party;
    },
  };
}

export async function ledger(tx: Tx, c: Ctx, accountId: number, r: Range & LedgerFilter) {
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2', [accountId, c.companyId]);
  if (!a) fail('الحساب غير موجود في هذه الشركة', 404);
  const s = await scope(tx, c, r);
  // A group ledger is the posted lines of its posting descendants. No extra entry is written on the parent.
  const leaves = `(with recursive kids as (
       select id, is_group from accounts where id = ${Number(accountId)} and company_id = $1 and deleted_at is null
       union all select a.id, a.is_group from accounts a join kids k on a.parent_id = k.id where a.company_id = $1 and a.deleted_at is null)
     select id from kids where not is_group)`;
  const open = await openingOf(tx, c, s);
  const { rows: kids } = await tx.query(
    `with recursive kids as (
       select id, is_group from accounts where id = ${Number(accountId)} and company_id = $1 and deleted_at is null
       union all select a.id, a.is_group from accounts a join kids k on a.parent_id = k.id where a.company_id = $1 and a.deleted_at is null)
     select id from kids where not is_group`, [c.companyId]);
  const op = { v: toStr(kids.reduce((sum, k) => sum + (open.map.get(k.id) ?? 0n), 0n)) };
  const { rows } = await tx.query(
    `select jl.date, jl.entry_id, e.number, jl.purpose, e.origin, jl.id as line_id, jl.line_no, jl.account_code, jl.account_name,
       (e.id is not null) as entry_metadata_available, coalesce(jl.description, e.description) as description, jl.debit, jl.credit, p.name as party_name,
       e.reference, jl.party_id
     from journal_lines jl left join journal_entries e on e.id = jl.entry_id and e.company_id = jl.company_id left join parties p on p.id = jl.party_id
     where jl.company_id = $1 and jl.account_id in ${leaves} and jl.date between $2 and $3 and (${s.periodSql}) and ${s.branchSql}
       ${ALL_ARGS}
     order by jl.date, jl.entry_id, jl.line_no`, s.params);
  const filter = lineFilter(r);
  let bal = fromDb(op.v), td = 0n, tc = 0n;
  const opening = bal;
  const lines = rows.flatMap((x) => {
    const d = fromDb(x.debit), cr = fromDb(x.credit);
    bal += d - cr;
    if (filter && !filter.keep(d, cr, x.party_id)) return [];
    td += d; tc += cr;
    return [{ date: x.date, entry_id: x.entry_id, line_id: x.line_id, line_no: x.line_no, number: x.number, purpose: x.purpose, origin: x.origin,
      kind_label: kindLabel(x.origin, x.purpose), reference: x.reference ?? null,
      account_code: x.account_code, account_name: x.account_name,
      entry_metadata_available: x.entry_metadata_available, description: x.description, party_name: x.party_name,
      debit: toStr(d), credit: toStr(cr), balance: toStr(bal < 0n ? -bal : bal), balance_side: bal > 0n ? 'مدين' : bal < 0n ? 'دائن' : '' }];
  });
  const def = (await definitionsAsOf(tx, c.companyId, r.definitions_date ?? r.to)).get(a.id)!;
  // is_group is only present for a group ledger (its children's movements); a leaf ledger keeps its original header
  return { account: { id: a.id, code: def.code, name: def.name, classification: a.classification, ...(a.is_group ? { is_group: true } : {}) }, from: r.from, to: r.to, mode: s.mode, mode_label: MODE_LABEL[s.mode],
    branch_id: s.branchId, branch_name: await branchLabel(tx, c.companyId, s.branchId, s.companyLevel), ...(await readContext(tx, c, r.cycle_id)), year: s.year ? { id: s.year.id, name: s.year.name, status: s.year.status, start_date: s.year.start_date, end_date: s.year.end_date } : null,
    currency: 'SAR', finality: finality(s.mode, s.year, r.to),
    opening: toStr(opening < 0n ? -opening : opening), opening_side: opening > 0n ? 'مدين' : opening < 0n ? 'دائن' : '',
    opening_basis: open.basis?.result_account_id === a.id ? open.basis : null,
    total_debit: toStr(td), total_credit: toStr(tc), closing: toStr(bal < 0n ? -bal : bal), closing_side: bal > 0n ? 'مدين' : bal < 0n ? 'دائن' : '',
    ...(filter ? { filter: filter.echo } : {}), lines };
}

// ---------------------------------------------------------------- ledger summary (Qoyod «ملخص دفتر الأستاذ», 2026-11-22)
// Movement per account in the period, as a tree: a group shows a header row, its children, then its own total row.
// depth cuts the tree (1 = account types only); a group at the cut shows as one row with its descendants' sums.
// ytd: the movement runs from the start of the fiscal year of `to` instead of `from` («صافي الحركة للسنة المالية»).
// Accounts and groups with no movement in the period are left out. Net keeps its side (Qoyod prints it unsigned).
export async function ledgerSummary(tx: Tx, c: Ctx, r: Range & { depth?: number | null; ytd?: boolean | string | null }) {
  const ytd = r.ytd === true || r.ytd === '1' || r.ytd === 'true';
  let from = r.from;
  if (ytd) {
    if (!isDate(r.to)) fail('حدد تاريخ النهاية');
    const y = await yearForDate(tx, c.companyId, r.to);
    from = y?.start_date ?? r.to.slice(0, 4) + '-01-01';
  }
  const s = await sums(tx, c, { ...r, from });
  const defs = await definitionsAsOf(tx, c.companyId, r.definitions_date ?? r.to);
  const { rows: accs } = await tx.query('select id, parent_id, is_group from accounts where company_id = $1 and deleted_at is null', [c.companyId]);
  const byId = new Map<number, any>(accs.map((a) => [a.id, a]));
  const mv = new Map<number, { d: bigint; cr: bigint }>(accs.map((a) => [a.id, { d: 0n, cr: 0n }]));
  let td = 0n, tc = 0n;
  for (const [id, v] of s.map) {
    if (!v.debit && !v.credit) continue;
    td += v.debit; tc += v.credit;
    let a = byId.get(id);
    while (a) { const g = mv.get(a.id)!; g.d += v.debit; g.cr += v.credit; a = a.parent_id ? byId.get(a.parent_id) : null; }
  }
  const kids = new Map<number | null, any[]>();
  for (const a of accs) { const k = a.parent_id ?? null; if (!kids.has(k)) kids.set(k, []); kids.get(k)!.push(a); }
  const code = (a: any) => defs.get(a.id)?.code ?? '';
  for (const list of kids.values()) list.sort((x, y) => code(x).localeCompare(code(y), 'en'));
  const levelMax = (function deep(p: number | null, lv: number): number {
    return (kids.get(p) ?? []).reduce((m, a) => Math.max(m, deep(a.id, lv + 1)), lv - 1);
  })(null, 1);
  const depth = r.depth === null || r.depth === undefined || !Number(r.depth) ? null : Number(r.depth);
  if (depth !== null && (!Number.isInteger(depth) || depth < 1)) fail('المستوى غير صالح');
  const moved = (a: any) => { const g = mv.get(a.id)!; return g.d !== 0n || g.cr !== 0n; };
  const fig = (a: any) => {
    const g = mv.get(a.id)!, net = g.d - g.cr;
    return { debit: toStr(g.d), credit: toStr(g.cr), net: toStr(net < 0n ? -net : net), net_side: net > 0n ? 'مدين' : net < 0n ? 'دائن' : '' };
  };
  const rows: any[] = [];
  const walk = (p: number | null, lv: number) => {
    for (const a of kids.get(p) ?? []) {
      if (!moved(a)) continue;
      const base = { account_id: a.id, code: code(a), name: defs.get(a.id)?.name ?? '', level: lv, is_group: !!a.is_group };
      const open = a.is_group && (depth === null || lv < depth) && (kids.get(a.id) ?? []).some(moved);
      if (!open) { rows.push({ kind: 'account', ...base, rolled: !!a.is_group, ...fig(a) }); continue; }
      rows.push({ kind: 'head', ...base });
      walk(a.id, lv + 1);
      rows.push({ kind: 'total', ...base, ...fig(a) });
    }
  };
  walk(null, 1);
  const net = td - tc;
  return { from, to: r.to, requested_from: r.from, ytd, mode: s.mode, mode_label: MODE_LABEL[s.mode], depth, level_max: levelMax,
    year: s.year ? { id: s.year.id, name: s.year.name, status: s.year.status } : null, finality: finality(s.mode, s.year, r.to),
    branch_id: s.branchId, branch_name: await branchLabel(tx, c.companyId, s.branchId, s.companyLevel), ...(await readContext(tx, c, r.cycle_id)),
    currency: 'SAR', rows,
    totals: { debit: toStr(td), credit: toStr(tc), net: toStr(net < 0n ? -net : net), net_side: net > 0n ? 'مدين' : net < 0n ? 'دائن' : '' },
    balanced: td === tc };
}

// ---------------------------------------------------------------- account summary (Qoyod «ملخص الحساب», 2026-11-22)
// One row per calendar month from `from` to `to` (YYYY-MM or a date inside the month): opening, debit, credit, net and
// closing. It is the line ledger bucketed by month, so the first opening and the last closing are the ledger's own.
const signedOf = (v: string, sideLabel: string) => (sideLabel === 'دائن' ? -fromDb(v) : fromDb(v));
const sideOf = (v: bigint) => (v > 0n ? 'مدين' : v < 0n ? 'دائن' : '');
const monthEnd = (ym: string) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
export const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

export async function accountSummary(tx: Tx, c: Ctx, accountId: number, r: Range) {
  const ym = (v: string, label: string) => {
    const m = /^(\d{4})-(\d{2})(-\d{2})?$/.exec(String(v ?? ''));
    if (!m || +m[2] < 1 || +m[2] > 12) fail(`${label} غير صالح`);
    return `${m![1]}-${m![2]}`;
  };
  const fm = ym(r.from, 'شهر البداية'), tm = ym(r.to, 'شهر النهاية');
  if (fm > tm) fail('شهر البداية بعد شهر النهاية');
  const months: string[] = [];
  for (let [y, m] = fm.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= tm; m === 12 ? (y++, m = 1) : m++) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    if (months.length > 120) fail('المدة أطول من عشر سنوات');
  }
  const led = await ledger(tx, c, accountId, { ...r, from: `${fm}-01`, to: monthEnd(tm) });
  const by = new Map<string, { d: bigint; cr: bigint }>(months.map((x) => [x, { d: 0n, cr: 0n }]));
  for (const l of led.lines) { const g = by.get(String(l.date).slice(0, 7))!; g.d += fromDb(l.debit); g.cr += fromDb(l.credit); }
  let bal = signedOf(led.opening, led.opening_side);
  const abs = (v: bigint) => toStr(v < 0n ? -v : v);
  const rows = months.map((x) => {
    const g = by.get(x)!, open = bal, net = g.d - g.cr;
    bal += net;
    return { month: x, label: `${MONTHS_AR[+x.slice(5) - 1]} ${x.slice(0, 4)}`, from: `${x}-01`, to: monthEnd(x),
      opening: abs(open), opening_side: sideOf(open), debit: toStr(g.d), credit: toStr(g.cr), net: abs(net), net_side: sideOf(net),
      closing: abs(bal), closing_side: sideOf(bal) };
  });
  const { lines: _lines, ...head } = led;
  return { ...head, from_month: fm, to_month: tm, rows };
}

// The document behind each statement line (Qoyod «كشف حساب عميل / مورد», 2026-11-22): its kind as «النوع», its number
// as «المرجع», and the group the statement's «نوع العملية» filter picks (invoices, returns and notes, receipts and
// payments, manual journal, opening). Read after the lines, by entry, so the statement query itself is unchanged.
const DOC_LABEL: Record<string, string> = {
  'sal:invoice': 'فاتورة مبيعات', 'sal:credit_note': 'إشعار دائن', 'sal:debit_note': 'إشعار مدين للمبيعات', 'sal:return': 'مرتجع مبيعات',
  'sal:receipt': 'سند قبض', 'sal:collection': 'سند قبض', 'sal:advance': 'دفعة مقدمة', 'sal:allocation': 'تخصيص', 'sal:refund': 'رد مبلغ',
  'sal:receipt_reversal': 'إلغاء سند قبض', 'sal:opening_ar': 'رصيد افتتاحي', 'sal:writeoff': 'إعدام دين', 'sal:card_settlement': 'تسوية بطاقات',
  'pur:invoice': 'فاتورة مشتريات', 'pur:payment': 'سند صرف', 'pur:supplier_advance': 'دفعة مقدمة لمورد', 'pur:apply_advance': 'تطبيق دفعة مقدمة',
  'pur:supplier_return': 'مرتجع مشتريات', 'pur:credit_note': 'إشعار دائن من المورد', 'pur:debit_note': 'إشعار مدين للمورد', 'pur:settlement': 'تسوية',
  'pur:offset': 'مقاصة', 'pur:claim': 'مطالبة', 'pur:revalue': 'إعادة تقييم',
  'inv:sale': 'فاتورة مبيعات', 'inv:sale_return': 'مرتجع مبيعات', 'inv:purchase': 'فاتورة مشتريات', 'inv:purchase_return': 'مرتجع مشتريات',
  'vch:receipt': 'سند قبض', 'vch:payment': 'سند صرف',
};
const DOC_GROUP: Record<string, string> = {
  'sal:invoice': 'invoices', 'pur:invoice': 'invoices', 'inv:sale': 'invoices', 'inv:purchase': 'invoices',
  'sal:credit_note': 'notes', 'sal:debit_note': 'notes', 'sal:return': 'notes', 'pur:supplier_return': 'notes', 'pur:credit_note': 'notes', 'pur:debit_note': 'notes',
  'inv:sale_return': 'notes', 'inv:purchase_return': 'notes',
  'sal:receipt': 'payments', 'sal:collection': 'payments', 'sal:advance': 'payments', 'sal:refund': 'payments', 'sal:receipt_reversal': 'payments', 'sal:allocation': 'payments',
  'pur:payment': 'payments', 'pur:supplier_advance': 'payments', 'pur:apply_advance': 'payments', 'vch:receipt': 'payments', 'vch:payment': 'payments',
};
export const STATEMENT_TYPES = ['invoices', 'notes', 'payments', 'journal', 'opening', 'other'] as const;
async function statementDocs(tx: Tx, c: Ctx, entryIds: number[]) {
  const map = new Map<number, { src: string; kind: string; ref: string }>();
  if (!entryIds.length) return map;
  const { rows } = await tx.query(
    `select 'sal' as src, kind, number::text as ref, entry_id from sal_documents where company_id = $1 and entry_id = any($2::int[])
     union all select 'pur', kind, coalesce(external_ref, number::text), entry_id from pur_documents where company_id = $1 and entry_id = any($2::int[])
     union all select 'inv', kind, number::text, entry_id from invoices where company_id = $1 and entry_id = any($2::int[])
     union all select 'vch', kind, number::text, entry_id from vouchers where company_id = $1 and entry_id = any($2::int[])`, [c.companyId, entryIds]);
  for (const x of rows) if (!map.has(x.entry_id)) map.set(x.entry_id, { src: x.src, kind: x.kind, ref: x.ref });
  return map;
}

// subsidiary ledger by party (trader extension). `type` (optional, one of STATEMENT_TYPES) keeps only that kind of
// line; the running balance stays the whole statement's, the totals are of the lines shown.
export async function partyStatement(tx: Tx, c: Ctx, partyId: number, r: Range & { type?: string | null }) {
  const s = await scope(tx, c, r);
  const { rows: [p] } = await tx.query('select * from parties where id = $1 and company_id = $2', [partyId, c.companyId]);
  if (!p) fail('الطرف غير موجود', 404);
  const { rows: [op] } = await tx.query(`select coalesce(sum(jl.debit - jl.credit),0)::text as v from journal_lines jl
    where jl.company_id = $1 and jl.party_id = $8 and jl.date < $2 and (${s.openingSql}) and ${s.branchSql}
      and $3::date is not null ${ALL_ARGS}`, [...s.params, partyId]);
  const { rows } = await tx.query(
    `select jl.date, jl.entry_id, jl.id as line_id, jl.line_no, jl.purpose, e.number, e.origin, (e.id is not null) as entry_metadata_available,
       coalesce(jl.description, e.description) as description, jl.debit, jl.credit, jl.account_id, jl.account_code, jl.account_name
     from journal_lines jl left join journal_entries e on e.id = jl.entry_id and e.company_id = jl.company_id
     where jl.company_id = $1 and jl.party_id = $8 and jl.date between $2 and $3 and (${s.periodSql}) and ${s.branchSql}
       ${ALL_ARGS} order by jl.date, jl.entry_id, jl.line_no`, [...s.params, partyId]);
  let bal = fromDb(op.v), td = 0n, tc = 0n;
  const opening = bal;
  const docs = await statementDocs(tx, c, [...new Set(rows.map((x) => x.entry_id).filter((x) => x != null))] as number[]);
  const type = r.type && (STATEMENT_TYPES as readonly string[]).includes(r.type) ? r.type : null;
  const lines = rows.map((x) => {
    const d = fromDb(x.debit), cr = fromDb(x.credit); bal += d - cr;
    const doc = docs.get(x.entry_id), key = doc ? `${doc.src}:${doc.kind}` : '';
    const group = x.purpose === 'opening' || doc?.kind === 'opening_ar' ? 'opening' : doc ? (DOC_GROUP[key] ?? 'other') : x.origin === 'journal' ? 'journal' : 'other';
    const label = doc ? (DOC_LABEL[key] ?? doc.kind) : group === 'opening' ? 'رصيد افتتاحي' : group === 'journal' ? 'قيد يدوي' : 'قيد';
    return { ...x, debit: toStr(d), credit: toStr(cr), balance: toStr(bal), doc_type: group, doc_label: label, reference: doc?.ref ?? null };
  }).filter((l) => !type || l.doc_type === type);
  for (const l of lines) { td += fromDb(l.debit); tc += fromDb(l.credit); }
  return { party: { id: p.id, name: p.name, kind: p.kind }, from: r.from, to: r.to, mode: s.mode, branch_id: s.branchId, ...(type ? { type } : {}),
    opening: toStr(opening), total_debit: toStr(td), total_credit: toStr(tc), closing: toStr(bal), lines };
}

// A ledger or statement read a page at a time (2026-11-20): the opening, every running balance and the totals are
// worked over all the lines first; only then are the page's lines cut out, with the balance carried into the page
// («رصيد منقول»: the opening on the first page, the last balance of the page before on the others). Unpaged → unchanged.
export function pageLines<T extends { lines: any[]; opening: string; opening_side?: string }>(out: T, q: PageQuery | null | undefined) {
  if (!pageOf(q)) return out;
  const pg = pageRows(out.lines, q);
  const prev = pg.page > 1 ? out.lines[(pg.page - 1) * pg.page_size - 1] : null;
  return { ...out, lines: pg.rows, total: pg.total, page: pg.page, page_size: pg.page_size,
    carried: prev ? { balance: prev.balance as string, side: (prev.balance_side ?? '') as string } : { balance: out.opening, side: out.opening_side ?? '' } };
}

export async function partyBalances(tx: Tx, c: Ctx, kind: 'customer' | 'supplier') {
  const { rows } = await tx.query(
    `select p.id, p.name, p.scope, p.phone, p.email, p.vat_number, p.address, p.branch_id, p.billing, p.stopped, p.credit_limit::text as credit_limit,
       coalesce(sum(jl.debit - jl.credit), 0)::text as balance
     from parties p left join journal_lines jl on jl.party_id = p.id where p.company_id = $1 and p.kind = $2 group by p.id order by p.name`, [c.companyId, kind]);
  return rows.map((r) => ({ ...r, balance: toStr(fromDb(r.balance)) }));
}

// ---------------------------------------------------------------- adjustment worksheet (§22.3–22.4)
export async function worksheet(tx: Tx, c: Ctx, r: { from: string; to: string; cycle_id?: number | null; branch_id?: number | null }) {
  const before = await sums(tx, c, { ...r, mode: 'before_adjustments' });
  const adj = await sums(tx, c, { ...r, mode: 'adjustments_only' });
  const defs = await definitionsAsOf(tx, c.companyId, r.to);
  const ids = new Set([...before.map.keys(), ...adj.map.keys()]);
  let t = { bd: 0n, bc: 0n, ad: 0n, ac: 0n, fd: 0n, fc: 0n };
  const rows = [...ids].map((id) => {
    const b = before.map.get(id), a = adj.map.get(id);
    const bv = b ? b.opening + b.debit - b.credit : 0n;
    const ad = a?.debit ?? 0n, ac = a?.credit ?? 0n;
    const after = bv + ad - ac; // signed math: the side may flip (§22.3)
    t = { bd: t.bd + (bv > 0n ? bv : 0n), bc: t.bc + (bv < 0n ? -bv : 0n), ad: t.ad + ad, ac: t.ac + ac, fd: t.fd + (after > 0n ? after : 0n), fc: t.fc + (after < 0n ? -after : 0n) };
    const d = defs.get(id)!;
    return { account_id: id, code: d.code, name: d.name, before: side(bv), adjustments: { debit: toStr(ad), credit: toStr(ac) }, after: side(after), changed: ad !== 0n || ac !== 0n };
  }).filter((x) => x.before.debit !== '0.00' || x.before.credit !== '0.00' || x.changed).sort((x, y) => x.code.localeCompare(y.code, 'en'));
  return { from: r.from, to: r.to, cycle_id: r.cycle_id ?? null, ...(await readContext(tx, c, r.cycle_id)), branch_name: await branchLabel(tx, c.companyId, before.branchId, before.companyLevel), year: before.year ? { id: before.year.id, name: before.year.name } : null, rows,
    totals: { before: { debit: toStr(t.bd), credit: toStr(t.bc) }, adjustments: { debit: toStr(t.ad), credit: toStr(t.ac) }, after: { debit: toStr(t.fd), credit: toStr(t.fc) } } };
}

async function readContext(tx: Tx, c: Ctx, cycleId?: number | null) {
  const { rows: [co] } = await tx.query('select name, book_version from companies where id = $1', [c.companyId]);
  let cycle_name: string | null = null;
  if (cycleId) {
    const { rows: [cy] } = await tx.query('select name from review_cycles where id = $1 and company_id = $2', [cycleId, c.companyId]);
    cycle_name = cy?.name ?? null;
  }
  // No read time here: report content must be deterministic so frozen copies and comparisons hash the same.
  // The HTTP layer stamps issued_at on live reads (see withIssuedAt in http/app.ts).
  return { company_name: co.name as string, book_version: co.book_version as number, cycle_name };
}

async function branchLabel(tx: Tx, companyId: number, branchId: number | null, companyLevel = false) {
  if (companyLevel) return 'على مستوى الشركة';
  if (!branchId) return 'جميع الفروع';
  const { rows: [b] } = await tx.query('select name from branches where id = $1 and company_id = $2', [branchId, companyId]);
  return b?.name ?? 'فرع غير معروف';
}

export const defaultRange = async (tx: Tx, c: Ctx) => {
  const y = await yearForDate(tx, c.companyId, today());
  return { from: y?.start_date ?? today().slice(0, 4) + '-01-01', to: today() };
};
