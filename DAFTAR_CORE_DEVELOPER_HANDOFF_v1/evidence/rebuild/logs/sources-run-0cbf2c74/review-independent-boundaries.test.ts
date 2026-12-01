import test, { before, after } from 'node:test';
import { readFileSync } from 'node:fs';
import { newCompany, T, inspect, A, TP, M, INV, SN, MONEY, employee, reauth, post,
  setup, teardown, record, check, capture } from './audit-helpers.ts';

// Independent reviewer: no product implementation edits and no cash/money oracle
// imported from the product. The rational outputs were frozen by Python Fraction.
const CF = await import(process.env.DAFTAR_SOURCE_ROOT! + '/server/src/core/cashflow.ts');
const oracle = JSON.parse(readFileSync(new URL('./review-independent-boundaries-cases.json', import.meta.url), 'utf8'));
record('IR-ORACLE', 'Frozen independent reviewer expectations before fixture creation', { kind:'independent_oracle', oracle });
before(async () => setup('review-independent-boundaries'));
after(async () => teardown());

const POLICY = { valid_from:'2026-01-01',valid_to:'2026-12-31',method:'direct',framework:'ias7_design_basis',entity_basis:'general_no_specified_main_activity',
  interest_paid:'financing',interest_received:'investing',dividends_received:'investing',dividends_paid:'financing',income_taxes:'operating',
  rationale:'سياسة بيانات وهمية لاختبار مستقل؛ IAS 7 أساس تصميم دون شهادة امتثال' };
async function fixture(code:string) {
  const c=await newCompany({code,template:false}); await T(c,t=>TP.setManualChart(t,c));
  const groups:any={},ids:any={};
  for (const classification of ['asset','liability','equity','revenue']) groups[classification]=(await T(c,t=>A.createAccount(t,c,{code:'G-'+classification,name:'مجموعة وهمية '+classification,classification,is_group:true,start_date:'2026-01-01'}))).id;
  const specs:any[]=[['a','asset',1,'cash',null],['b','asset',1,'cash_equivalent',null],['machine','asset',9,'non_cash','investing'],['loan','liability',19,'non_cash','financing'],['retained','equity',24,'non_cash','financing'],['sales','revenue',27,'non_cash','operating']];
  for (const [key,classification,line,kind,activity] of specs) {
    ids[key]=(await T(c,t=>A.createAccount(t,c,{code:'N-'+key,name:'حساب مستقل '+key,parent_id:groups[classification],classification,is_group:false,nature:classification==='asset'?'debit':'credit',closing:classification==='revenue'?'temporary':'permanent',start_date:'2026-01-01',presentation:{type:'fixed',line}}))).id;
    await T(c,t=>CF.defineCashFlowAccount(t,c,{account_id:ids[key],valid_from:'2026-01-01',kind,activity,rationale:'معنى صريح لحساب اصطناعي؛ لا استنتاج من اسمه أو رمزه'}));
  }
  await T(c,t=>A.setResultAccount(t,c,ids.retained));
  await T(c,t=>CF.configureCashFlowPolicy(t,c,POLICY as any));
  return {c,ids};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function physical(f:Fixture) { return inspect(async t=>({
  entries:(await t.query('select id,number,date,purpose from journal_entries where company_id=$1 order by id',[f.c.companyId])).rows,
  lines:(await t.query('select id,entry_id,line_no,account_id,date,purpose,debit,credit from journal_lines where company_id=$1 order by entry_id,line_no',[f.c.companyId])).rows,
})); }
async function state(f:Fixture) { return inspect(async t=>{
  const out:any={book_version:(await t.query('select book_version from companies where id=$1',[f.c.companyId])).rows[0].book_version};
  for(const name of ['journal_entries','journal_lines','cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications','report_snapshots','audit_log']) out[name]=(await t.query(`select count(*)::int n from ${name} where company_id=$1`,[f.c.companyId])).rows[0].n;
  return out;
}); }
async function denied(id:string,label:string,f:Fixture,fn:()=>Promise<any>) {
  const before=await state(f),result=await capture(fn),after=await state(f);
  record(id,label,{kind:'rejection',before,result,after}); check(id,label+' rejects',true,result.rejected); check(id,label+' preserves committed state',before,after);
}
const rows=(f:Fixture,entryId:number)=>inspect(async t=>(await t.query('select * from journal_lines where company_id=$1 and entry_id=$2 order by line_no',[f.c.companyId,entryId])).rows);
const period={from:'2026-01-01',to:'2026-01-31'};

test('IR-01 independent rational arithmetic at safe boundaries, signs, ties and refusal domain',()=>{
  const vectors=oracle.cases.find((x:any)=>x.id==='IR-01').vectors;
  const mismatches:any[]=[];let exact=0,rejected=0;
  for(const v of vectors) {
    try { const actual=MONEY.mulDiv(v.a,v.b,v.d); if(v.reject || String(actual)!==v.expected) mismatches.push({...v,actual}); else exact++; }
    catch(e:any) { if(!v.reject)mismatches.push({...v,rejected:e.message}); else rejected++; }
  }
  record('IR-01','Independent Fraction vectors actual coverage',{kind:'rational_vectors',vectors:vectors.length,exact,rejected,mismatches});
  check('IR-01','exact accepted results and refusal coverage',[],mismatches);
  const invalid=[[1,1,0],[1,1,-1],[1.5,1,1],[1,1.5,1],[1,1,1.5],[Number.MAX_SAFE_INTEGER+1,1,1],[1,Number.MAX_SAFE_INTEGER+1,1],[NaN,1,1],[1,Infinity,1]];
  const outcomes=invalid.map(v=>{try{MONEY.mulDiv(v[0],v[1],v[2]);return false;}catch{return true;}});
  check('IR-01','noninteger/nonfinite/unsafe inputs and nonpositive divisor refuse',invalid.map(()=>true),outcomes);
});

test('IR-02 ordinary-role SQL polluted allocations fail closed and append-only correction preserves journals',async()=>{
  const f=await fixture('IR02');const e=await post(f.c,{date:'2026-01-03',purpose:'normal',description:'IR02',request_id:'IR02-'+f.c.companyId,lines:[{account_id:f.ids.a,debit:'1.00'},{account_id:f.ids.sales,credit:'1.00'}]});const ls=await rows(f,e.id);
  const sql=(allocation:any)=>T(f.c,t=>t.query('insert into cash_flow_entry_classifications(company_id,entry_id,allocations,reason,created_by) values($1,$2,$3,$4,$5) returning *',[f.c.companyId,e.id,JSON.stringify([allocation]),'بيانات اختبار SQL عادية',f.c.userId]));
  for(const [label,allocation] of [
    ['SQL missing counterpart',{cash_line_id:ls[0].id,amount:'1.00',activity:'operating'}],
    ['SQL non-decimal money',{cash_line_id:ls[0].id,counterpart_line_id:ls[1].id,amount:'NaN',activity:'operating'}],
    ['SQL same cash/counterpart line',{cash_line_id:ls[0].id,counterpart_line_id:ls[0].id,amount:'1.00',activity:'operating'}],
  ] as any[]) await denied('IR-02',label,f,()=>sql(allocation));
  const before=await physical(f);
  // DB guards basic shape and ownership; full report validation must also refuse
  // a normal SQL caller's valid-shape allocation that exceeds the real amount.
  const polluted=await sql({cash_line_id:ls[0].id,counterpart_line_id:ls[1].id,amount:'1.01',activity:'operating'});
  const bad=await T(f.c,t=>CF.cashFlowStatement(t,f.c,period));
  check('IR-02','polluted annotation explicitly invalid',true,bad.issues.some((x:any)=>x.code==='invalid_allocation'));
  check('IR-02','no guessed overflow flow', '0.00',bad.totals.net_cash_flow);
  const token=await reauth(f.c,'snapshot.approve');await denied('IR-02','polluted metadata cannot approve a snapshot',f,()=>T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow',params:period,approve:true,reauth:token})));
  await denied('IR-02','SQL cannot delete bad historical annotation',f,()=>T(f.c,t=>t.query('delete from cash_flow_entry_classifications where id=$1',[polluted.rows[0].id])));
  const corrected=await T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:e.id,allocations:[{cash_line_id:ls[0].id,counterpart_line_id:ls[1].id,amount:'1.00',activity:'operating'}],reason:'تصنيف جديد يصحح الدليل التحليلي دون حذف تاريخ'}));
  const good=await T(f.c,t=>CF.cashFlowStatement(t,f.c,period));
  check('IR-02','valid new annotation restores exact real flow','1.00',good.totals.operating);check('IR-02','good report has no issue',[],good.issues);
  check('IR-02','annotation changes never modify financial journals',before,await physical(f));
  record('IR-02','polluted and corrected metadata evidence',{kind:'defense_and_recovery',bad,good,polluted_id:polluted.rows[0].id,corrected_id:corrected.id,before,after:await physical(f)});
});

test('IR-03 mixed internal and external cash traces each line and separately discloses noncash residual',async()=>{
  const f=await fixture('IR03');await post(f.c,{date:'2026-01-01',purpose:'normal',description:'IR03 seed',request_id:'IR03-seed-'+f.c.companyId,lines:[{account_id:f.ids.b,debit:'10.00'},{account_id:f.ids.sales,credit:'10.00'}]});
  const e=await post(f.c,{date:'2026-01-02',purpose:'normal',description:'IR03 mixed',request_id:'IR03-mixed-'+f.c.companyId,lines:[{account_id:f.ids.a,debit:'40.00'},{account_id:f.ids.b,credit:'10.00'},{account_id:f.ids.machine,debit:'10.00'},{account_id:f.ids.loan,credit:'40.00'}]});const ls=await rows(f,e.id),p={from:'2026-01-02',to:'2026-01-31'};
  const prior=await T(f.c,t=>CF.cashFlowStatement(t,f.c,p));check('IR-03','mixed transfer is not inferred from cash net',true,prior.issues.some((x:any)=>x.code==='allocation_required'));
  const financial=await physical(f);
  await T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:e.id,reason:'تحويل داخلي 10 وقبض تمويل 30 وشراء أصل غير نقدي بقرض 10؛ حقائق اصطناعية مستقلة',noncash_note:'شراء أصل بقرض 10.00 دون نقد',allocations:[
    {cash_line_id:ls[0].id,counterpart_line_id:ls[1].id,amount:'10.00',activity:'internal_transfer'},
    {cash_line_id:ls[1].id,counterpart_line_id:ls[0].id,amount:'10.00',activity:'internal_transfer'},
    {cash_line_id:ls[0].id,counterpart_line_id:ls[3].id,amount:'30.00',activity:'financing'}]}));
  const actual=await T(f.c,t=>CF.cashFlowStatement(t,f.c,p));
  check('IR-03','independent whole cash bridge',{opening_cash:'10.00',net_cash_flow:'30.00',closing_cash:'40.00',financing:'30.00'}, {opening_cash:actual.reconciliation.opening_cash,net_cash_flow:actual.totals.net_cash_flow,closing_cash:actual.reconciliation.closing_cash,financing:actual.totals.financing});
  check('IR-03','paired internal transfer excludes external gross sections',['-10.00','10.00'],actual.transfers.map((x:any)=>x.amount).sort());
  check('IR-03','external financing trace uses real cash and loan lines',[{entry_id:e.id,line_id:ls[0].id,line_no:1,amount:'30.00',counterpart_line_ids:[ls[3].id]}],actual.sections.flatMap((s:any)=>s.lines).map((x:any)=>({entry_id:x.entry_id,line_id:x.line_id,line_no:x.line_no,amount:x.amount,counterpart_line_ids:x.counterpart_line_ids})));
  const residual=actual.non_cash.find((x:any)=>x.entry_id===e.id);
  check('IR-03','residual exactly machine and loan, no cash leakage',[{line_id:ls[2].id,line_no:3,account_id:f.ids.machine,amount:'10.00'},{line_id:ls[3].id,line_no:4,account_id:f.ids.loan,amount:'-10.00'}],residual.lines);
  check('IR-03','no unresolved issue after complete allocation',[],actual.issues);check('IR-03','financial journal untouched by classification',financial,await physical(f));
  record('IR-03','complete mixed internal/external bridge',{kind:'mixed_flow',source_lines:ls,prior,actual});
});

test('IR-04 partial branch with hidden counterpart is visibly incomplete while full company remains correct',async()=>{
  const f=await fixture('IR04');const one=await T(f.c,t=>M.createBranch(t,f.c,{code:'IR04-A',name:'فرع أول وهمي'})),two=await T(f.c,t=>M.createBranch(t,f.c,{code:'IR04-B',name:'فرع ثان وهمي'}));const emp=await employee(f.c,one.id);
  const e=await post(f.c,{date:'2026-01-03',purpose:'normal',description:'IR04 cross branch',request_id:'IR04-'+f.c.companyId,lines:[{account_id:f.ids.a,debit:'3.33',branch_id:one.id},{account_id:f.ids.sales,credit:'3.33',branch_id:two.id}]});
  const full=await T(f.c,t=>CF.cashFlowStatement(t,f.c,period)),partial=await T(emp,t=>CF.cashFlowStatement(t,emp,period));
  check('IR-04','company report remains correctly sourced', {operating:'3.33',issues:[],partial_scope:false},{operating:full.totals.operating,issues:full.issues,partial_scope:full.partial_scope});
  check('IR-04','partial scope visible and complete allocation not guessed',{branch_id:one.id,partial_scope:true,blocked:true},{branch_id:partial.branch_id,partial_scope:partial.partial_scope,blocked:partial.issues.some((x:any)=>x.code==='allocation_required')});
  check('IR-04','employee cannot receive hidden counterpart details',false,partial.sections.flatMap((x:any)=>x.lines).some((x:any)=>x.entry_id===e.id));
  const token=await reauth(f.c,'snapshot.approve');await denied('IR-04','manager cannot approve partial branch as company',f,()=>T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow',params:{...period,branch_id:one.id},approve:true,reauth:token})));
  record('IR-04','scoped mixed-company report evidence',{kind:'scope_contract',full,partial});
});

test('IR-05 channel refuses unsafe gross sum even when discounted final amount is safe, with positive small control',async()=>{
  const c=await newCompany({code:'IR05'});
  const branch=(await T(c,t=>t.query('select id from branches where company_id=$1 order by id',[c.companyId]))).rows[0].id;
  const supplier=await T(c,t=>M.createParty(t,c,{kind:'supplier',name:'مورد اختبار حد المجاميع'}));
  const item=await T(c,t=>M.saveItem(t,c,{code:'IR05-ITEM',name_ar:'صنف وهمي لحد المجاميع',base_unit:'وحدة',vat_rate_pct:0,units:[{name:'وحدة',factor:1,price:1,is_default:true}]}));
  const command=(price:string,request_id:string)=>({kind:'purchase',branch_id:branch,date:'2026-01-03',party_id:supplier.id,payment_method:'credit',request_id,
    lines:[{item_id:item.id,qty:1,price,discount_pct:50},{item_id:item.id,qty:1,price:'0.02',discount_pct:50}]});
  const financial=()=>inspect(async t=>({
    heads:(await t.query('select id,subtotal,discount,total from invoices where company_id=$1 order by id',[c.companyId])).rows,
    lines:(await t.query('select id,entry_id,line_no,debit,credit from journal_lines where company_id=$1 order by id',[c.companyId])).rows,
    item:(await t.query('select total_qty_milli,stock_value from items where company_id=$1 and id=$2',[c.companyId,item.id])).rows,
    sequences:(await t.query('select kind,next from doc_sequences where company_id=$1 order by kind',[c.companyId])).rows,
    audit:(await t.query('select count(*)::int n from audit_log where company_id=$1',[c.companyId])).rows[0].n,
  }));
  const before=await financial(),bad=await capture(()=>T(c,t=>INV.createInvoice(t,c,command('90071992547409.91','IR05-overflow-'+c.companyId)))),after=await financial();
  record('IR-05','Large gross subtotal with safe discounted final',{kind:'channel_boundary',expected:{gross_halala:'9007199254740993',discount_halala:'4503599627370497',net_halala:'4503599627370496',refuse:true},bad,before,after});
  check('IR-05','unsafe gross sum explicitly refused',true,bad.rejected);check('IR-05','refusal leaves stock/document/journal/sequence/audit unchanged',before,after);
  await T(c,t=>INV.createInvoice(t,c,command('33.33','IR05-positive-'+c.companyId)));
  const saved=await financial();check('IR-05','independently computed small exact gross/discount/net control',{subtotal:3335,discount:1668,total:1667},Object.fromEntries(['subtotal','discount','total'].map(k=>[k,saved.heads[0][k]])));
  const sum=await T(c,t=>t.query('select sum(debit)::text debit,sum(credit)::text credit from journal_lines where company_id=$1',[c.companyId]));
  check('IR-05','positive exact purchase reaches actual journal once',{debit:'16.67',credit:'16.67'},sum.rows[0]);
  record('IR-05','positive purchase remains normally postable',{kind:'positive_control',saved,journal_totals:sum.rows});
});
