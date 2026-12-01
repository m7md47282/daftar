import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { requireManager } from './types.ts';
import { fail } from './errors.ts';
import { audit, isDate } from './audit.ts';
import { commandObject, optionalId, resolveBranch } from './command-validation.ts';
import { lockCompanyWrite } from './write-lock.ts';
import { fromDb, toStr, parseAmount, absB } from './money.ts';
import { definitionsAsOf } from './accounts.ts';
import { yearForDate } from './fiscal.ts';
import { balanceSheet } from './statements.ts';

export const CASH_FLOW_VERSION = 1;
const ACTIVITIES = ['operating', 'investing', 'financing'] as const;
export type CashActivity = typeof ACTIVITIES[number];
type Kind = 'cash' | 'cash_equivalent' | 'non_cash';
const SEMANTICS = ['general', 'interest_paid', 'interest_received', 'dividends_received', 'dividends_paid', 'income_taxes'] as const;
type Semantic = typeof SEMANTICS[number];
type Policy = { id: number; valid_from: string; valid_to: string; method: 'direct'; framework: 'ias7_design_basis'; rationale: string;
  entity_basis: 'general_no_specified_main_activity'; annual_period_start: string; regime: 'ias7_before_ifrs18' | 'ias7_ifrs18_general' }
  & Record<Exclude<Semantic, 'general'>, CashActivity>;
type PolicyInput = Omit<Policy,'id' | 'annual_period_start' | 'regime'>;
type Definition = { id: number; account_id: number; valid_from: string; kind: Kind; activity: CashActivity | null; semantic: Semantic; rationale: string };
export type CashAllocation = { cash_line_id: number; counterpart_line_id: number; amount: string; activity: CashActivity | 'internal_transfer' };
type BookLine = { id: number; entry_id: number; line_no: number; account_id: number; date: string; purpose: string; debit: string; credit: string;
  account_code: string; account_name: string; number: number | null; classification: string; closing: string; is_group: boolean };
type Issue = { code: string; message: string; entry_id?: number; line_ids?: number[]; account_ids?: number[] };
type Flow = { entry_id: number; number: number | null; line_id: number; line_no: number; date: string; account_id: number;
  account_code: string; account_name: string; amount: string; activity: CashActivity | 'internal_transfer'; counterpart_line_ids: number[]; classification_id: number | null };

function date(value: unknown, label: string): asserts value is string {
  if (!isDate(value) || value < '0001-01-01' || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) fail(`${label}: تاريخ غير صالح`);
}
function text(value: unknown, label: string, max = 2000): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label}: نص غير فارغ حتى ${max} حرف`);
}
const isCash = (d?: Definition) => d?.kind === 'cash' || d?.kind === 'cash_equivalent';
const signed = (l: BookLine) => fromDb(l.debit) - fromDb(l.credit);
const positiveId = (value: unknown, label: string) => { optionalId(value, label); if (value === undefined || value === null) fail(`${label}: معرف مطلوب`); };
const activity = (d: Definition, p: Policy): CashActivity | null => d.semantic === 'general' ? d.activity : p[d.semantic];

async function definitions(tx: Tx, c: Ctx, to: string): Promise<Map<number, Definition[]>> {
  const { rows } = await tx.query('select * from cash_flow_account_definitions where company_id=$1 and valid_from<=$2 order by account_id,valid_from,id', [c.companyId, to]);
  const out = new Map<number, Definition[]>();
  for (const row of rows) { const list = out.get(row.account_id) ?? []; list.push(row); out.set(row.account_id, list); }
  return out;
}
const definitionAt = (defs: Map<number, Definition[]>, accountId: number, asOf: string): Definition | undefined =>
  defs.get(accountId)?.findLast((d) => d.valid_from <= asOf);

export async function explicitCashAccountKind(tx: Tx, c: Ctx, accountId: number, asOf: string): Promise<Kind | null> {
  positiveId(accountId, 'الحساب'); date(asOf, 'التاريخ');
  const { rows: [d] } = await tx.query(`select kind from cash_flow_account_definitions
    where company_id=$1 and account_id=$2 and valid_from<=$3 order by valid_from desc,id desc limit 1`,[c.companyId,accountId,asOf]);
  return d?.kind ?? null;
}
export async function isExplicitCashAccount(tx: Tx, c: Ctx, accountId: number, asOf: string): Promise<boolean> {
  const kind=await explicitCashAccountKind(tx,c,accountId,asOf);
  if (kind !== 'cash' && kind !== 'cash_equivalent') return false;
  const {rows:[a]}=await tx.query(`select id from accounts where company_id=$1 and id=$2 and classification='asset' and closing='permanent'
    and not is_group and deleted_at is null and start_date<=$3 and (stop_date is null or stop_date>=$3)`,[c.companyId,accountId,asOf]);
  return !!a;
}

// Policy intervals are explicit and finite. Historical reports never borrow a
// newer policy, and no financial data is inferred or rewritten on installation.
export async function configureCashFlowPolicy(tx: Tx, c: Ctx, input: PolicyInput) {
  requireManager(c);
  commandObject(input, ['valid_from','valid_to','method','framework','entity_basis',...SEMANTICS.filter((s) => s !== 'general'),'rationale'], 'سياسة التدفقات');
  date(input.valid_from, 'بداية السياسة'); date(input.valid_to, 'نهاية السياسة');
  if (input.valid_from > input.valid_to) fail('نهاية السياسة تسبق بدايتها');
  if (input.method !== 'direct' || input.framework !== 'ias7_design_basis') fail('النطاق المنفذ هو الطريقة المباشرة مع IAS 7 أساس تصميم');
  if (input.entity_basis !== 'general_no_specified_main_activity') fail('يلزم إقرار نطاق منشأة عامة دون أنشطة رئيسية مالية محددة؛ الحالات القطاعية الخاصة غير منفذة');
  text(input.rationale, 'مبرر السياسة');
  for (const key of SEMANTICS.filter((s) => s !== 'general')) if (!ACTIVITIES.includes(input[key] as CashActivity)) fail(`حدد سياسة ${key} صراحة`);
  if (input.interest_paid === 'investing' || input.dividends_paid === 'investing' || input.interest_received === 'financing' || input.dividends_received === 'financing')
    fail('سياسة الفوائد والتوزيعات خارج خيارات IAS 7 للفترات المدعومة');
  if (input.income_taxes !== 'operating') fail('النطاق المدعوم يعرض ضرائب الدخل تشغيلية؛ ربط الضريبة بعملية استثمار/تمويل يحتاج امتداد دليل غير منفذ');
  await lockCompanyWrite(tx, c.companyId);
  const year=await yearForDate(tx,c.companyId,input.valid_from);
  if (!year || input.valid_to>year.end_date) fail('سياسة التدفقات تغطي مدة داخل سنة مالية واحدة معرفة');
  const regime=year.start_date<'2027-01-01'?'ias7_before_ifrs18':'ias7_ifrs18_general';
  if (regime==='ias7_ifrs18_general' && (input.interest_paid!=='financing' || input.dividends_paid!=='financing' || input.interest_received!=='investing' || input.dividends_received!=='investing'))
    fail('السياسة العامة لفترة سنوية تبدأ في 2027 أو بعدها: الفوائد والتوزيعات المقبوضة استثمارية والمدفوعة تمويلية');
  const { rows: overlap } = await tx.query('select id from cash_flow_policies where company_id=$1 and valid_from<=$3 and valid_to>=$2', [c.companyId,input.valid_from,input.valid_to]);
  if (overlap.length) fail('توجد سياسة تدفقات تغطي جزءًا من هذه المدة؛ لا تستبدل السياسة التاريخية ضمنيًا');
  const { rows: [saved] } = await tx.query(`insert into cash_flow_policies(company_id,valid_from,valid_to,method,framework,interest_paid,interest_received,dividends_received,dividends_paid,income_taxes,rationale,created_by,entity_basis,annual_period_start,regime)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning *`, [c.companyId,input.valid_from,input.valid_to,input.method,input.framework,input.interest_paid,input.interest_received,input.dividends_received,input.dividends_paid,input.income_taxes,input.rationale,c.userId,input.entity_basis,year.start_date,regime]);
  await audit(tx,c,'cash_flow.policy','cash_flow_policy',saved.id,{ after: input });
  return saved;
}

export async function defineCashFlowAccount(tx: Tx, c: Ctx, input: { account_id: number; valid_from: string; kind: Kind; activity?: CashActivity | null; semantic?: Semantic; rationale: string }) {
  requireManager(c); commandObject(input,['account_id','valid_from','kind','activity','semantic','rationale'],'تعريف التدفقات');
  positiveId(input.account_id,'الحساب'); date(input.valid_from,'بداية التعريف'); text(input.rationale,'معنى الحساب');
  if (!['cash','cash_equivalent','non_cash'].includes(input.kind)) fail('حدد معنى الحساب نقدًا أو معادل نقد أو غير نقد');
  const semantic = input.semantic ?? 'general', act = input.activity ?? null;
  if (!SEMANTICS.includes(semantic) || act !== null && !ACTIVITIES.includes(act)) fail('التصنيف التحليلي غير صالح');
  if (input.kind !== 'non_cash' && (act !== null || semantic !== 'general')) fail('حساب النقد لا يحمل تصنيف نشاط مقابل');
  await lockCompanyWrite(tx,c.companyId);
  const { rows: [a] } = await tx.query('select * from accounts where id=$1 and company_id=$2 and deleted_at is null',[input.account_id,c.companyId]);
  if (!a || a.is_group) fail('التعريف لحساب قابل للترحيل من الشركة نفسها');
  if (input.valid_from < a.start_date) fail('تعريف الحساب لا يسبق بداية استخدامه');
  if (a.stop_date && input.valid_from > a.stop_date) fail('تعريف الحساب لا يبدأ بعد إيقافه');
  if (input.kind !== 'non_cash' && (a.classification !== 'asset' || a.closing !== 'permanent')) fail('النقد وما في حكمه حساب أصل دائم قابل للترحيل');
  const { rows: [saved] } = await tx.query(`insert into cash_flow_account_definitions(company_id,account_id,valid_from,kind,activity,semantic,rationale,created_by)
    values($1,$2,$3,$4,$5,$6,$7,$8) returning *`,[c.companyId,input.account_id,input.valid_from,input.kind,act,semantic,input.rationale,c.userId]);
  await audit(tx,c,'cash_flow.account_definition','account',input.account_id,{after:{...input,semantic,activity:act,definition_id:saved.id}});
  return saved;
}

async function policyAt(tx: Tx,c: Ctx,from: string,to: string): Promise<Policy | undefined> {
  const { rows: [p] } = await tx.query('select * from cash_flow_policies where company_id=$1 and valid_from<=$2 and valid_to>=$3',[c.companyId,from,to]);
  return p;
}
async function bookLines(tx: Tx,c: Ctx,to: string,branchId: number | null,entryId?: number): Promise<BookLine[]> {
  const { rows } = await tx.query(`select jl.*,e.number,a.classification,a.closing,a.is_group from journal_lines jl
    join accounts a on a.id=jl.account_id and a.company_id=jl.company_id
    left join journal_entries e on e.id=jl.entry_id and e.company_id=jl.company_id
    where jl.company_id=$1 and jl.date<=$2 and ($3::int is null or jl.branch_id=$3)
      and ($4::int is null or jl.entry_id=$4) order by jl.date,jl.entry_id,jl.line_no`,[c.companyId,to,branchId,entryId ?? null]);
  return rows;
}

// Both the write and read paths validate an allocation against immutable real
// journal lines. An old annotation cannot silently survive a changed meaning.
function validateAllocations(lines: BookLine[],defs: Map<number,Definition[]>,p: Policy,allocations: unknown): CashAllocation[] {
  if (!Array.isArray(allocations)) fail('تخصيص التدفقات مصفوفة مطلوبة');
  const byId = new Map(lines.map((l) => [l.id,l]));
  const cash = lines.filter((l) => isCash(definitionAt(defs,l.account_id,l.date)));
  const sums = new Map<number,bigint>(), counterpartUsed = new Map<number,bigint>(), unique = new Set<string>();
  const out: CashAllocation[] = [];
  for (const raw of allocations) {
    commandObject(raw,['cash_line_id','counterpart_line_id','amount','activity'],'تخصيص السطر');
    positiveId(raw.cash_line_id,'سطر النقد'); positiveId(raw.counterpart_line_id,'السطر المقابل');
    if (typeof raw.amount !== 'string') fail('مبلغ التخصيص نص عشري');
    const amount = parseAmount(raw.amount,'مبلغ التخصيص') ?? 0n;
    if (amount <= 0n || ![...ACTIVITIES,'internal_transfer'].includes(raw.activity as any)) fail('مبلغ أو نشاط التخصيص غير صالح');
    const l = byId.get(raw.cash_line_id as number), other = byId.get(raw.counterpart_line_id as number);
    if (!l || !other || l.id === other.id || !isCash(definitionAt(defs,l.account_id,l.date))) fail('التخصيص لأسطر النقد والقيد نفسه');
    if (signed(l) * signed(other) >= 0n) fail('اتجاه السطر المقابل يجب أن يعاكس اتجاه النقد');
    const od = definitionAt(defs,other.account_id,other.date);
    if (!od) fail('السطر المقابل يفتقد تعريف المعنى المؤرخ');
    if (isCash(od) !== (raw.activity === 'internal_transfer')) fail('التحويل الداخلي بين نقدين؛ والنشاط الخارجي يقابل سطرًا غير نقدي');
    if (!isCash(od) && activity(od,p) !== null && activity(od,p) !== raw.activity) fail('التخصيص يخالف نشاط الحساب الصريح أو سياسة الفوائد أو التوزيعات أو الضرائب');
    const key = `${l.id}:${other.id}:${raw.activity}`;
    if (unique.has(key)) fail('تخصيص السطر مكرر'); unique.add(key);
    sums.set(l.id,(sums.get(l.id) ?? 0n)+amount);
    counterpartUsed.set(other.id,(counterpartUsed.get(other.id) ?? 0n)+amount);
    out.push({cash_line_id:l.id,counterpart_line_id:other.id,amount:toStr(amount),activity:raw.activity as CashAllocation['activity']});
  }
  if (cash.some((l) => (sums.get(l.id) ?? 0n) !== absB(signed(l)))) fail('يجب تغطية كل سطر نقدي كاملًا دون زيادة أو نقص');
  for (const [id,amount] of counterpartUsed) if (amount > absB(signed(byId.get(id)!))) fail('التخصيص يتجاوز سعة السطر المقابل');
  for (const a of out.filter((x) => x.activity === 'internal_transfer')) {
    if (!out.some((b) => b.activity === 'internal_transfer' && b.cash_line_id === a.counterpart_line_id && b.counterpart_line_id === a.cash_line_id && b.amount === a.amount)) fail('التحويل الداخلي يحتاج تخصيصًا متعاكسًا متطابقًا لكل طرف');
  }
  return out;
}

export async function classifyCashFlowEntry(tx: Tx,c: Ctx,input: { entry_id: number; allocations: CashAllocation[]; noncash_note?: string; reason: string }) {
  requireManager(c); commandObject(input,['entry_id','allocations','noncash_note','reason'],'تصنيف القيد');
  positiveId(input.entry_id,'القيد'); text(input.reason,'سبب التصنيف');
  if (input.noncash_note !== undefined) text(input.noncash_note,'إيضاح غير نقدي',4000);
  await lockCompanyWrite(tx,c.companyId);
  const { rows: [e] } = await tx.query('select id,date,purpose from journal_entries where id=$1 and company_id=$2',[input.entry_id,c.companyId]);
  if (!e) fail('القيد غير موجود في الشركة',404);
  if (e.purpose === 'opening' || e.purpose === 'closing') fail('أرصدة الافتتاح والإقفال ليست أنشطة تدفق');
  const p = await policyAt(tx,c,e.date,e.date); if (!p) fail('لا توجد سياسة مؤرخة لتاريخ القيد');
  const defs = await definitions(tx,c,e.date), lines = await bookLines(tx,c,e.date,null,e.id);
  if (lines.some((l) => !definitionAt(defs,l.account_id,l.date))) fail('عرّف معنى جميع حسابات القيد قبل تخصيصه');
  const allocations = validateAllocations(lines,defs,p,input.allocations);
  const { rows: [saved] } = await tx.query(`insert into cash_flow_entry_classifications(company_id,entry_id,allocations,noncash_note,reason,created_by)
    values($1,$2,$3,$4,$5,$6) returning *`,[c.companyId,e.id,JSON.stringify(allocations),input.noncash_note ?? null,input.reason,c.userId]);
  await audit(tx,c,'cash_flow.entry_classification','journal_entry',e.id,{after:{...input,allocations,classification_id:saved.id}});
  return saved;
}

export async function cashFlowStatement(tx: Tx,c: Ctx,r: { from: string; to: string; branch_id?: number | null; definitions_date?: string }) {
  commandObject(r,['from','to','branch_id','definitions_date'],'مدة التدفقات');
  date(r.from,'بداية المدة'); date(r.to,'نهاية المدة');
  if (r.from > r.to) fail('بداية المدة بعد نهايتها');
  if (r.definitions_date !== undefined) date(r.definitions_date,'تاريخ الأسماء');
  const branchId = await resolveBranch(tx,c,r.branch_id), year = await yearForDate(tx,c.companyId,r.from);
  if (!year || r.to > year.end_date) fail('قائمة التدفقات تخص مدة داخل سنة مالية واحدة');
  const p = await policyAt(tx,c,r.from,r.to), defs = await definitions(tx,c,r.to), lines = await bookLines(tx,c,r.to,branchId);
  const issues: Issue[] = [];
  if (!p) issues.push({code:'missing_policy',message:'لا توجد سياسة صريحة تغطي الفترة كاملة — يمنع الاعتماد'});
  if (p && p.annual_period_start!==year.start_date) issues.push({code:'policy_year_mismatch',message:'مرجع بداية السنة في السياسة لا يطابق السنة المالية الحالية — يلزم تحقق صريح'});
  if (branchId !== null) issues.push({code:'partial_scope',message:'قائمة الفرع تحليلية جزئية؛ الاعتماد الرسمي لقائمة الشركة الكاملة فقط'});
  const unknown = [...new Set(lines.filter((l) => !definitionAt(defs,l.account_id,l.date)).map((l) => l.account_id))];
  if (unknown.length) issues.push({code:'missing_account_definition',message:'حسابات مؤثرة بلا تعريف معنى مؤرخ؛ لا يستنتج النقد من الاسم أو الرمز',account_ids:unknown});
  const cashIds = new Set<number>();
  for (const [id,ds] of defs) {
    if (isCash(definitionAt(defs,id,r.to))) cashIds.add(id);
    // Opening cash is immediately before the first report date. A definition
    // effective exactly on that date is a period change, not the opening basis.
    // An initial definition with no earlier history is valid; older lines with
    // no definition remain blocked by missing_account_definition above.
    let previous = ds.findLast((d) => d.valid_from < r.from);
    let changed = false;
    for (const current of ds.filter((d) => d.valid_from >= r.from && d.valid_from <= r.to)) {
      if (previous && current.kind !== previous.kind) changed = true;
      previous = current;
    }
    if (changed) issues.push({code:'cash_composition_change',message:'تغير معنى النقد داخل الفترة يحتاج معالجة موثقة غير مدعومة تلقائيًا',account_ids:[id]});
  }
  const {rows:cashMeta}=await tx.query('select id,classification,closing,is_group from accounts where company_id=$1 and id=any($2::int[])',[c.companyId,[...cashIds]]);
  const invalidCash=cashMeta.filter((a) => a.is_group || a.classification!=='asset' || a.closing!=='permanent').map((a) => a.id);
  if (invalidCash.length) issues.push({code:'invalid_cash_account',message:'تعريف نقد يشير إلى حساب لم يعد أصلًا دائمًا قابلًا للترحيل',account_ids:invalidCash});
  let opening = 0n, closing = 0n, foundational = 0n, closingEntries = 0n;
  const cashBalances = new Map<number,{opening:bigint;closing:bigint}>();
  for (const id of cashIds) cashBalances.set(id,{opening:0n,closing:0n});
  for (const l of lines) if (cashIds.has(l.account_id)) {
    const b = cashBalances.get(l.account_id)!, v = signed(l);
    b.closing += v; closing += v;
    if (l.date < r.from) { b.opening += v; opening += v; }
    else if (l.purpose === 'opening') foundational += v;
    else if (l.purpose === 'closing') closingEntries += v;
  }
  if (closingEntries !== 0n || lines.some((l) => l.date >= r.from && l.purpose === 'closing' && cashIds.has(l.account_id))) issues.push({code:'cash_in_closing',message:'قيد إقفال نظامي يمس حساب نقد؛ لا يعرض كتدفق ولا يعتمد دون تصحيح',line_ids:lines.filter((l) => l.date>=r.from && l.purpose==='closing' && cashIds.has(l.account_id)).map((l) => l.id)});
  const { rows: annotations } = await tx.query(`select distinct on(entry_id) * from cash_flow_entry_classifications
    where company_id=$1 order by entry_id,id desc`,[c.companyId]);
  const annotation = new Map(annotations.map((a) => [a.entry_id,a]));
  const entries = new Map<number,BookLine[]>();
  for (const l of lines.filter((l) => l.date>=r.from && l.purpose!=='opening' && l.purpose!=='closing')) { const ls=entries.get(l.entry_id) ?? []; ls.push(l); entries.set(l.entry_id,ls); }
  const flows: Flow[] = [], transfers: Flow[] = [];
  const nonCash: {entry_id:number;number:number|null;date:string;classification_id:number|null;note:string|null;lines:{line_id:number;line_no:number;account_id:number;amount:string}[]}[] = [];
  const makeFlow = (l:BookLine,value:bigint,act:Flow['activity'],others:number[],classificationId:number|null):Flow => ({entry_id:l.entry_id,number:l.number,line_id:l.id,line_no:l.line_no,date:l.date,account_id:l.account_id,account_code:l.account_code,account_name:l.account_name,amount:toStr(value),activity:act,counterpart_line_ids:others,classification_id:classificationId});
  for (const [entryId,ls] of entries) {
    const cash = ls.filter((l) => isCash(definitionAt(defs,l.account_id,l.date))), other = ls.filter((l) => !isCash(definitionAt(defs,l.account_id,l.date)));
    const ann=annotation.get(entryId), used=new Map<number,bigint>();
    if (!cash.length) {
      nonCash.push({entry_id:entryId,number:ls[0].number,date:ls[0].date,classification_id:ann?.id ?? null,note:ann?.noncash_note ?? null,lines:ls.map((l) => ({line_id:l.id,line_no:l.line_no,account_id:l.account_id,amount:toStr(signed(l))}))});
      continue;
    }
    if (ls.some((l) => !definitionAt(defs,l.account_id,l.date)) || !p) continue;
    if (ann) {
      let allocations:CashAllocation[];
      try { allocations=validateAllocations(ls,defs,p,ann.allocations); }
      catch (e) { issues.push({code:'invalid_allocation',message:`تخصيص القيد ${entryId} لا يطابق الأسطر/السياسة الحالية: ${(e as Error).message}`,entry_id:entryId,line_ids:cash.map((l) => l.id)}); continue; }
      const byId=new Map(ls.map((l) => [l.id,l]));
      for (const a of allocations) {
        const l=byId.get(a.cash_line_id)!, amount=fromDb(a.amount)*(signed(l)>0n?1n:-1n);
        const f=makeFlow(l,amount,a.activity,[a.counterpart_line_id],ann.id);
        if (a.activity==='internal_transfer') transfers.push(f); else { flows.push(f); used.set(a.counterpart_line_id,(used.get(a.counterpart_line_id) ?? 0n)+absB(amount)); }
      }
    } else if (!other.length && cash.reduce((s,l) => s+signed(l),0n)===0n) {
      for (const l of cash) transfers.push(makeFlow(l,signed(l),'internal_transfer',cash.filter((o) => o.id!==l.id && signed(o)*signed(l)<0n).map((o) => o.id),null));
    } else {
      const acts=new Set(other.map((l) => activity(definitionAt(defs,l.account_id,l.date)!,p)));
      const direction=new Set(cash.map((l) => signed(l)>0n?'in':'out'));
      // One declared activity is enough to classify the cash total; no guessed
      // cash-line/counterpart allocation is made for repeated account lines.
      if (direction.size===1 && acts.size===1 && !acts.has(null) && other.every((l) => signed(l)*signed(cash[0])<0n)) {
        const act=[...acts][0]!;
        for (const l of cash) flows.push(makeFlow(l,signed(l),act,other.map((o) => o.id),null));
        // Full noncash counterpart totals represent that one activity. They do
        // not require an artificial pair-by-pair allocation or noncash residue.
        for (const l of other) used.set(l.id,absB(signed(l)));
      } else { issues.push({code:'allocation_required',message:'قيد مختلط أو ذو نشاط غير محدد يحتاج تخصيصًا صريحًا كاملًا؛ لا توزيع تخميني',entry_id:entryId,line_ids:cash.map((l) => l.id)}); continue; }
    }
    const residual = other.map((l) => {const left=absB(signed(l))-(used.get(l.id) ?? 0n);return {line_id:l.id,line_no:l.line_no,account_id:l.account_id,amount:toStr(left*(signed(l)>0n?1n:-1n))};}).filter((l) => l.amount!=='0.00');
    if (residual.length) nonCash.push({entry_id:entryId,number:ls[0].number,date:ls[0].date,classification_id:ann?.id ?? null,note:ann?.noncash_note ?? null,lines:residual});
  }
  const sections=ACTIVITIES.map((act) => {
    const ls=flows.filter((l) => l.activity===act), receipts=ls.reduce((s,l) => s+(fromDb(l.amount)>0n?fromDb(l.amount):0n),0n), payments=ls.reduce((s,l) => s+(fromDb(l.amount)<0n?-fromDb(l.amount):0n),0n);
    return {id:act,name:({operating:'أنشطة التشغيل',investing:'أنشطة الاستثمار',financing:'أنشطة التمويل'})[act],receipts:toStr(receipts),payments:toStr(payments),net:toStr(receipts-payments),lines:ls};
  });
  const net=flows.reduce((s,l) => s+fromDb(l.amount),0n), expected=opening+foundational+net, difference=closing-expected;
  if (difference!==0n) issues.push({code:'cash_unreconciled',message:`الختامي ${toStr(closing)} لا يساوي الافتتاح والتدفقات والأرصدة التأسيسية ${toStr(expected)}؛ لا بند فرق`});
  const bs=await balanceSheet(tx,c,{to:r.to,branch_id:branchId,definitions_date:r.definitions_date}), names=await definitionsAsOf(tx,c.companyId,r.definitions_date ?? r.to);
  const cashAccounts=[...cashBalances].map(([id,b]) => {
    const def=definitionAt(defs,id,r.to)!, name=names.get(id);
    const member=bs.assets.flatMap((l) => l.accounts.map((a) => ({...a,line_id:l.id}))).find((a) => a.account_id===id);
    const bsAmount=member?.amount ?? '0.00';
    if (bsAmount!==toStr(b.closing)) issues.push({code:'cash_balance_sheet_mismatch',message:'رصيد النقد لا يطابق عضوية الحساب في المركز المالي',account_ids:[id]});
    if (b.closing<0n) issues.push({code:'cash_overdraft_unsupported',message:'رصيد نقد سالب يحتاج سياسة سحب على المكشوف غير مدعومة في هذا النطاق',account_ids:[id]});
    return {account_id:id,code:name?.code,name:name?.name,kind:def.kind,definition_id:def.id,definition_valid_from:def.valid_from,rationale:def.rationale,opening:toStr(b.opening),closing:toStr(b.closing),balance_sheet_line_id:member?.line_id ?? null,balance_sheet_amount:bsAmount};
  });
  for (const i of bs.issues) issues.push({code:`balance_sheet_${i.code}`,message:i.message});
  return {type:'cash_flow',from:r.from,to:r.to,branch_id:branchId,partial_scope:branchId!==null,year:{id:year.id,name:year.name,status:year.status,start_date:year.start_date},currency:'SAR',profile_version:CASH_FLOW_VERSION,method:'direct',framework:'ias7_design_basis',compliance_claim:false,
    policy:p ?? null,cash_accounts:cashAccounts,sections,totals:{operating:sections[0].net,investing:sections[1].net,financing:sections[2].net,net_cash_flow:toStr(net)},
    reconciliation:{opening_cash:toStr(opening),foundational_opening:toStr(foundational),cash_closing_entries:toStr(closingEntries),net_cash_flow:toStr(net),expected_closing:toStr(expected),closing_cash:toStr(closing),difference:toStr(difference),balanced:difference===0n},
    transfers,non_cash:nonCash,issues};
}
