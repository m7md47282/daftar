import { createHash } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { requireOp } from './types.ts';
import { fail } from './errors.ts';
import { audit } from './audit.ts';
import { consumeReauth } from './reauth.ts';
import { trialBalance, worksheet, ledger } from './books.ts';
import { incomeStatement, balanceSheet, equityChanges, PROFILE_VERSION } from './statements.ts';
import { yearForDate } from './fiscal.ts';
import { lockCompanyWrite } from './write-lock.ts';
import { resolveBranch } from './command-validation.ts';
import { cashFlowStatement } from './cashflow.ts';
import { cap } from './paging.ts';

export type ReportType = 'trial_balance' | 'income_statement' | 'balance_sheet' | 'equity_changes' | 'cash_flow' | 'worksheet' | 'ledger';
export const REPORT_LABEL: Record<ReportType, string> = {
  trial_balance: 'ميزان المراجعة', income_statement: 'قائمة الدخل', balance_sheet: 'قائمة المركز المالي',
  equity_changes: 'قائمة التغيرات في حقوق الملكية', worksheet: 'ورقة التسويات', ledger: 'دفتر الأستاذ',
  cash_flow: 'قائمة التدفقات النقدية',
};

export async function runReport(tx: Tx, c: Ctx, type: ReportType, p: any): Promise<any> {
  switch (type) {
    case 'trial_balance': return trialBalance(tx, c, p);
    case 'income_statement': return incomeStatement(tx, c, p);
    case 'balance_sheet': return balanceSheet(tx, c, p);
    case 'equity_changes': return equityChanges(tx, c, p);
    case 'cash_flow': return cashFlowStatement(tx,c,p);
    case 'worksheet': return worksheet(tx, c, p);
    case 'ledger': return ledger(tx, c, p.account_id, p);
    default: return fail('نوع تقرير غير معروف');
  }
}

const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
export const contentHash = (x: unknown) => createHash('sha256').update(canon(x)).digest('hex');

// The company lock orders this capture with every financial/definition/fiscal
// write. Content and its recorded revision therefore describe the same state,
// including callers that use a read-committed transaction.
export async function freeze(tx: Tx, c: Ctx, input: { report_type: ReportType; params: any; purpose?: string; approve?: boolean; reauth?: string }, owned: { closingRunId?: number } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('طلب حفظ التقرير غير صالح');
  const fields = new Set(['report_type', 'params', 'purpose', 'approve', 'reauth']);
  if (Object.keys(input).some((k) => !fields.has(k))) fail('طلب حفظ التقرير يحتوي حقولًا غير مسموحة');
  if (!Object.hasOwn(REPORT_LABEL, input.report_type)) fail('نوع تقرير غير معروف');
  if (!input.params || typeof input.params !== 'object' || Array.isArray(input.params)) fail('معلمات التقرير غير صالحة');
  if (input.approve !== undefined && typeof input.approve !== 'boolean') fail('طلب اعتماد التقرير غير صالح');
  if (input.purpose !== undefined && typeof input.purpose !== 'string') fail('غرض حفظ التقرير غير صالح');
  if (!owned.closingRunId) requireOp(c, input.approve ? 'approve' : 'export');
  await lockCompanyWrite(tx, c.companyId);
  // company-level rows only is an extra scope; ordinary reports keep exactly the parameters they always had,
  // so strict report commands (cash flow) and stored snapshot params are unchanged by it
  const { company_level: _cl, ...rest } = input.params;
  const companyLevel = input.params.branch_id === 'company' || input.params.company_level === true;
  const params = companyLevel ? { ...rest, company_level: true, branch_id: null } : { ...rest, branch_id: await resolveBranch(tx, c, input.params.branch_id) };
  const content = await runReport(tx, c, input.report_type, params);
  // A raw ledger/TB may cover several years. Do not label it as only the year
  // containing its last day; year_id is set only for a provably contained range.
  const from = params.from ?? params.to ?? params.date;
  const to = params.to ?? params.date;
  const year = await yearForDate(tx, c.companyId, from);
  const yearId = year && to >= year.start_date && to <= year.end_date ? year.id : null;
  if (input.approve) {
    if (params.branch_id !== null || params.company_level) fail('تقارير الفروع تحليلية جزئية؛ الاعتماد الرسمي لتقرير الشركة الكامل فقط');
    await consumeReauth(tx, input.reauth, c.userId, c.companyId, 'snapshot.approve');
    await assertApprovable(tx, c, content);
  }
  if (owned.closingRunId !== undefined) {
    const { rows: [run] } = await tx.query('select year_id, mode from closing_runs where id = $1 and company_id = $2', [owned.closingRunId, c.companyId]);
    if (!run || run.mode !== 'final' || run.year_id !== yearId) fail('مرجع إقفال التقرير غير صالح');
    await assertApprovable(tx, c, content);
  }
  const { rows: [co] } = await tx.query('select book_version from companies where id = $1', [c.companyId]);
  const { rows: [le] } = await tx.query('select max(id) as id from journal_entries where company_id = $1', [c.companyId]);
  const { rows: [s] } = await tx.query(
    `insert into report_snapshots(company_id, report_type, params, status, year_id, closing_run_id, purpose, book_version, last_entry_id, profile_version, content, content_hash, issued_by, issued_by_name)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id, issued_at`,
    [c.companyId, input.report_type, JSON.stringify(params), input.approve ? 'approved' : 'frozen', yearId, owned.closingRunId ?? null, input.purpose ?? null,
      co.book_version, le.id, content.profile_version ?? PROFILE_VERSION, JSON.stringify(content), contentHash(content), c.userId, c.userName]);
  await audit(tx, c, input.approve ? 'snapshot.approve' : 'snapshot.freeze', 'report_snapshot', s.id, { reason: input.purpose, after: { type: input.report_type, params } });
  return getSnapshot(tx, c, s.id);
}

// Final internal approval: no issues, and every earlier year final without pending dependency review (§24.4).
export async function assertApprovable(tx: Tx, c: Ctx, content: any) {
  if (content.branch_id !== undefined && content.branch_id !== null) fail('تقارير الفروع تحليلية جزئية؛ الاعتماد الرسمي لتقرير الشركة الكامل فقط');
  if (content.balanced === false) fail('لا يُعتمد تقرير معلوم عدم التوازن');
  // Worksheets expose their numerical checks as three paired totals instead
  // of a single balanced flag. A known mismatch still blocks approval.
  if (['before', 'adjustments', 'after'].some((k) => content.totals?.[k]
    && content.totals[k].debit !== content.totals[k].credit)) fail('لا تُعتمد ورقة تسويات معلوم عدم توازن أحد أعمدتها');
  if (content.issues?.length) fail('لا يُعتمد تقرير فيه مشكلات: ' + content.issues.map((i: any) => i.message).join('؛ '));
  if (content.finality && !content.finality.final) fail(content.finality.warning);
  const start = content.year?.start_date ?? content.from ?? content.to;
  const { rows } = await tx.query(`select name from fiscal_years where company_id = $1 and end_date < $2 and (status <> 'final' or needs_dependency_review)`, [c.companyId, start]);
  if (rows.length) fail(`لا تُعتمد نهائيًا قبل اعتماد السنة السابقة (${rows.map((r) => r.name).join('، ')}) — يمكن تجميد نسخة مؤقتة`);
}

// Why a stored snapshot may no longer represent the latest books (kept intact; §24.4).
async function staleReasons(tx: Tx, c: Ctx, s: any) {
  const reasons: string[] = [];
  const { rows: [co] } = await tx.query('select book_version from companies where id = $1', [c.companyId]);
  // now()/posted_at are transaction-start times, not commit ordering. A writer
  // that began before this capture but commits afterwards advances this version.
  // This is deliberately conservative company-wide invalidation: it does not
  // claim that a changed revision proves a movement within this report's range.
  if (co.book_version !== s.book_version) reasons.push('تغير مرجع دفتر الشركة بعد الالتقاط؛ يلزم إعادة التحقق من التقرير في نطاقه');
  return reasons;
}

export async function getSnapshot(tx: Tx, c: Ctx, id: number) {
  const { rows: [s] } = await tx.query('select * from report_snapshots where id = $1 and company_id = $2', [id, c.companyId]);
  if (!s) return fail('النسخة غير موجودة', 404);
  const intact = contentHash(s.content) === s.content_hash;
  return { ...s, scope: { company_id: s.company_id, branch_id: s.params.branch_id ?? null, year_id: s.year_id, from: s.params.from ?? null, to: s.params.to ?? s.params.date ?? null },
    label: REPORT_LABEL[s.report_type as ReportType], integrity_ok: intact, stale_reasons: await staleReasons(tx, c, s) };
}

export async function listSnapshots(tx: Tx, c: Ctx, f: { report_type?: string; year_id?: number } = {}) {
  const { rows } = await tx.query(
    `select id, report_type, params, status, year_id, closing_run_id, purpose, book_version, issued_by_name, issued_at, content_hash
     from report_snapshots where company_id = $1 and ($2::text is null or report_type = $2) and ($3::int is null or year_id = $3) order by id desc limit ${cap(300)}`,
    [c.companyId, f.report_type ?? null, f.year_id ?? null]);
  return rows.map((r) => ({ ...r, label: REPORT_LABEL[r.report_type as ReportType] }));
}

// §24.1 comparisons
export async function withComparison(tx: Tx, c: Ctx, type: ReportType, params: any, compare?: any) {
  const current = await runReport(tx, c, type, params);
  if (!compare) return { current, comparison: null };
  if (compare.type === 'as_issued') {
    const s = await getSnapshot(tx, c, Number(compare.snapshot_id));
    if (s.report_type !== type) fail('النسخة المحفوظة من نوع قائمة مختلف');
    return { current, comparison: { type: 'as_issued', label: 'كما صدرت', snapshot_id: s.id, issued_at: s.issued_at, profile_version: s.profile_version, stale_reasons: s.stale_reasons, data: s.content } };
  }
  const cp = { ...params, from: compare.from, to: compare.to };
  if (compare.type === 'restated') {
    const data = await runReport(tx, c, type, { ...cp, definitions_date: params.to });
    return { current, comparison: { type: 'restated', label: 'معاد عرضها بتعريفات حديثة', definitions_date: params.to, profile_version: data.profile_version ?? PROFILE_VERSION, data } };
  }
  const data = await runReport(tx, c, type, cp);
  return { current, comparison: { type: 'historical', label: 'مقارنة تاريخية', profile_version: data.profile_version ?? PROFILE_VERSION, data } };
}
