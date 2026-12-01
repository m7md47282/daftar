import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { newCompany, T, inspect, A, TP, J, F, RV, CL, B, S, SN, M, employee, reauth,
  post, setup, teardown, record, check, capture, buildApp, http } from './audit-helpers.ts';

// This oracle was written by the tests reviewer, who does not implement cashflow.ts.
// No product money/classification function calculates any expected amount.
const CF = await import(process.env.DAFTAR_SOURCE_ROOT! + '/server/src/core/cashflow.ts');
before(async () => setup('cash-flow-independent'));
after(async () => teardown());
const cents = (v: string): bigint => {
  if (!/^-?\d+\.\d{2}$/.test(v)) throw new Error('Oracle requires literal two-decimal input');
  const negative = v.startsWith('-'), [whole, fraction] = (negative ? v.slice(1) : v).split('.');
  return (BigInt(whole) * 100n + BigInt(fraction)) * (negative ? -1n : 1n);
};
const decimal = (v: bigint) => `${v < 0n ? '-' : ''}${(v < 0n ? -v : v) / 100n}.${String((v < 0n ? -v : v) % 100n).padStart(2, '0')}`;
const sorted = (xs: any[]) => [...xs].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const activities = ['operating', 'investing', 'financing'] as const;
type Activity = typeof activities[number];
type Key = 'bank' | 'equivalent' | 'ar' | 'machine' | 'payable' | 'loan' | 'capital' | 'retained' | 'distribution' | 'sales' | 'expense' | 'gain' | 'interest_paid' | 'interest_received' | 'dividends_received' | 'tax';
type Line = { key: Key; debit?: string; credit?: string; flow?: Activity | 'internal' | 'foundational'; branch_id?: number };
type Event = { reference: string; date: string; purpose?: 'normal' | 'opening'; equity_class?: 'contribution' | 'distribution'; lines: Line[] };
const GROUPS = [
  {key:'asset', code:'G-A', classification:'asset'}, {key:'liability',code:'G-L',classification:'liability'},
  {key:'equity',code:'G-Q',classification:'equity'}, {key:'revenue',code:'G-R',classification:'revenue'},
  {key:'expense',code:'G-X',classification:'expense'},
];
// Deliberately nonnumeric codes and cash names that do not identify their meaning.
const CHART: {key: Key; code:string; classification:string; line:number; kind:'cash'|'cash_equivalent'|'non_cash'; activity?:Activity; semantic?:string}[] = [
  {key:'bank',code:'Z91',classification:'asset',line:1,kind:'cash'},
  {key:'equivalent',code:'K43',classification:'asset',line:1,kind:'cash_equivalent'},
  {key:'ar',code:'A65',classification:'asset',line:3,kind:'non_cash',activity:'operating'},
  {key:'machine',code:'M2',classification:'asset',line:9,kind:'non_cash',activity:'investing'},
  {key:'payable',code:'P44',classification:'liability',line:14,kind:'non_cash',activity:'operating'},
  {key:'loan',code:'L73',classification:'liability',line:19,kind:'non_cash',activity:'financing'},
  {key:'capital',code:'Q81',classification:'equity',line:22,kind:'non_cash',activity:'financing'},
  {key:'retained',code:'Q82',classification:'equity',line:24,kind:'non_cash',activity:'financing'},
  {key:'distribution',code:'Q83',classification:'equity',line:26,kind:'non_cash',activity:'financing',semantic:'dividends_paid'},
  {key:'sales',code:'S4',classification:'revenue',line:27,kind:'non_cash',activity:'operating'},
  {key:'expense',code:'E9',classification:'expense',line:30,kind:'non_cash',activity:'operating'},
  {key:'gain',code:'G1',classification:'revenue',line:32,kind:'non_cash',activity:'investing'},
  {key:'interest_paid',code:'I1',classification:'expense',line:35,kind:'non_cash',activity:'financing',semantic:'interest_paid'},
  {key:'interest_received',code:'R77',classification:'revenue',line:32,kind:'non_cash',activity:'investing',semantic:'interest_received'},
  {key:'dividends_received',code:'R78',classification:'revenue',line:32,kind:'non_cash',activity:'investing',semantic:'dividends_received'},
  {key:'tax',code:'E11',classification:'expense',line:36,kind:'non_cash',activity:'operating',semantic:'income_taxes'},
];
const POLICY = { valid_from:'2026-01-01', valid_to:'2026-12-31', method:'direct', framework:'ias7_design_basis', entity_basis:'general_no_specified_main_activity',
  interest_paid:'financing', interest_received:'investing', dividends_received:'investing', dividends_paid:'financing', income_taxes:'operating',
  rationale:'سياسة حسابية اصطناعية معلنة وفق أساس IAS 7 التصميمي؛ ليست شهادة IFRS' };
const EVENTS: Event[] = [
  {reference:'CF-OPEN',date:'2026-01-01',purpose:'opening',equity_class:'contribution',lines:[{key:'bank',debit:'1000.00',flow:'foundational'},{key:'capital',credit:'1000.00'}]},
  {reference:'CF-OPERATING-RECEIPT',date:'2026-01-02',lines:[{key:'bank',debit:'120.00',flow:'operating'},{key:'sales',credit:'120.00'}]},
  {reference:'CF-OPERATING-PAYMENT',date:'2026-01-03',lines:[{key:'expense',debit:'30.00'},{key:'bank',credit:'30.00',flow:'operating'}]},
  {reference:'CF-ASSET-PURCHASE',date:'2026-01-04',lines:[{key:'machine',debit:'200.00'},{key:'bank',credit:'200.00',flow:'investing'}]},
  {reference:'CF-ASSET-SALE',date:'2026-01-05',lines:[{key:'bank',debit:'70.00',flow:'investing'},{key:'machine',credit:'60.00'},{key:'gain',credit:'10.00'}]},
  {reference:'CF-LOAN-RECEIPT',date:'2026-01-06',lines:[{key:'bank',debit:'300.00',flow:'financing'},{key:'loan',credit:'300.00'}]},
  {reference:'CF-LOAN-PAYMENT',date:'2026-01-07',lines:[{key:'loan',debit:'40.00'},{key:'bank',credit:'40.00',flow:'financing'}]},
  {reference:'CF-CONTRIBUTION',date:'2026-01-08',equity_class:'contribution',lines:[{key:'bank',debit:'80.00',flow:'financing'},{key:'capital',credit:'80.00'}]},
  {reference:'CF-DISTRIBUTION',date:'2026-01-09',equity_class:'distribution',lines:[{key:'distribution',debit:'25.00'},{key:'bank',credit:'25.00',flow:'financing'}]},
  {reference:'CF-CASH-INTERNAL',date:'2026-01-10',lines:[{key:'equivalent',debit:'60.00',flow:'internal'},{key:'bank',credit:'60.00',flow:'internal'}]},
  {reference:'CF-NONCASH-ASSET-LOAN',date:'2026-01-11',lines:[{key:'machine',debit:'50.00'},{key:'loan',credit:'50.00'}]},
  {reference:'CF-EXPENSE-ACCRUAL',date:'2026-01-12',lines:[{key:'expense',debit:'35.00'},{key:'payable',credit:'35.00'}]},
  {reference:'CF-REVENUE-ACCRUAL',date:'2026-01-13',lines:[{key:'ar',debit:'90.00'},{key:'sales',credit:'90.00'}]},
  {reference:'CF-REFUND-ORIGINAL',date:'2026-01-14',lines:[{key:'bank',debit:'10.00',flow:'operating'},{key:'sales',credit:'10.00'}]},
  {reference:'CF-REFUND-REVERSE',date:'2026-01-15',lines:[{key:'bank',credit:'10.00',flow:'operating'},{key:'sales',debit:'10.00'}]},
  {reference:'CF-REPEATED-CASH',date:'2026-01-16',lines:[{key:'bank',debit:'7.00',flow:'operating'},{key:'bank',debit:'3.00',flow:'operating'},{key:'sales',credit:'10.00'}]},
  {reference:'CF-INTEREST-PAID',date:'2026-01-17',lines:[{key:'interest_paid',debit:'4.00'},{key:'bank',credit:'4.00',flow:'financing'}]},
  {reference:'CF-INTEREST-RECEIVED',date:'2026-01-18',lines:[{key:'bank',debit:'3.00',flow:'investing'},{key:'interest_received',credit:'3.00'}]},
  {reference:'CF-DIVIDENDS-RECEIVED',date:'2026-01-19',lines:[{key:'bank',debit:'2.00',flow:'investing'},{key:'dividends_received',credit:'2.00'}]},
  {reference:'CF-INCOME-TAX',date:'2026-01-20',lines:[{key:'tax',debit:'6.00'},{key:'bank',credit:'6.00',flow:'operating'}]},
  {reference:'CF-LATER-REVENUE-SETTLEMENT',date:'2026-02-01',lines:[{key:'bank',debit:'90.00',flow:'operating'},{key:'ar',credit:'90.00'}]},
  {reference:'CF-LATER-EXPENSE-SETTLEMENT',date:'2026-02-02',lines:[{key:'payable',debit:'35.00'},{key:'bank',credit:'35.00',flow:'operating'}]},
  {reference:'CF-FEB-CONTRIBUTION',date:'2026-02-03',equity_class:'contribution',lines:[{key:'bank',debit:'50.00',flow:'financing'},{key:'capital',credit:'50.00'}]},
  {reference:'CF-FEB-MIXED-EXPLICIT',date:'2026-02-04',equity_class:'contribution',lines:[{key:'bank',debit:'12.00'},{key:'bank',debit:'8.00'},{key:'capital',credit:'15.00'},{key:'sales',credit:'5.00'}]},
];
const LITERALS = {
  january:{from:'2026-01-01',to:'2026-01-31',operating:'94.00',investing:'-125.00',financing:'311.00',net_cash_flow:'280.00',opening_cash:'0.00',foundational_opening:'1000.00',closing_cash:'1280.00',bank:'1220.00',equivalent:'60.00',assets:'1560.00',liabilities:'345.00',equity:'1215.00',income:'160.00'},
  february:{from:'2026-02-01',to:'2026-02-28',operating:'60.00',investing:'0.00',financing:'65.00',net_cash_flow:'125.00',opening_cash:'1280.00',foundational_opening:'0.00',closing_cash:'1405.00',bank:'1345.00',equivalent:'60.00',assets:'1595.00',liabilities:'310.00',equity:'1285.00',income:'5.00'},
  march:{from:'2026-03-01',to:'2026-03-31',operating:'0.00',investing:'0.00',financing:'0.00',net_cash_flow:'0.00',opening_cash:'1405.00',foundational_opening:'0.00',closing_cash:'1405.00',bank:'1345.00',equivalent:'60.00',assets:'1595.00',liabilities:'310.00',equity:'1285.00',income:'0.00'},
};
// Freeze expectations as a recorded literal before creating any company or posting a line.
record('CF-ORACLE','Pre-execution independent input events and literal financial totals',{kind:'independent_oracle',events:EVENTS,expected:LITERALS,
  source:'Cash flow tests reviewer; integer decimal parser above, no imports from product money/classification for oracle',
  february_mixed_allocations:[{cash_line_no:1,counterpart_line_no:3,amount:'12.00',activity:'financing'},{cash_line_no:2,counterpart_line_no:3,amount:'3.00',activity:'financing'},{cash_line_no:2,counterpart_line_no:4,amount:'5.00',activity:'operating'}]});

async function fixture(code: string, options: {definitions?:boolean; policy?:boolean; year?:boolean; exclude?:Key[]}={}) {
  const c=await newCompany({code,template:false,year:options.year});await T(c,t=>TP.setManualChart(t,c));
  const groups=new Map<string,number>(), ids=new Map<Key,number>();
  for(const g of GROUPS) groups.set(g.key,(await T(c,t=>A.createAccount(t,c,{code:g.code,name:`مجموعة ${g.key}`,classification:g.classification,is_group:true,start_date:'2026-01-01'}))).id);
  for(const a of CHART){const temporary=['revenue','expense'].includes(a.classification);const made=await T(c,t=>A.createAccount(t,c,{code:a.code,name:`تعريف محاسبي مستقل ${a.key}`,parent_id:groups.get(a.classification),classification:a.classification,is_group:false,
    nature:['asset','expense'].includes(a.classification)||a.key==='distribution'?'debit':'credit',closing:temporary?'temporary':'permanent',start_date:'2026-01-01',presentation:{type:'fixed',line:a.line}}));ids.set(a.key,made.id);}
  await T(c,t=>A.setResultAccount(t,c,ids.get('retained')!));
  if(options.policy!==false)await T(c,t=>CF.configureCashFlowPolicy(t,c,POLICY as any));
  if(options.definitions!==false)for(const a of CHART)if(!options.exclude?.includes(a.key))await T(c,t=>CF.defineCashFlowAccount(t,c,{account_id:ids.get(a.key)!,valid_from:'2026-01-01',kind:a.kind,activity:a.activity,semantic:a.semantic??'general',rationale:'معنى صريح مؤرخ في بيانات التدقيق الوهمية'} as any));
  const year=(await T(c,t=>t.query('select id from fiscal_years where company_id=$1 order by start_date limit 1',[c.companyId]))).rows[0]?.id;
  return {c,ids,year};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function sourceEntry(f:Fixture,id:number){return inspect(async t=>{
  const head=(await t.query('select id,company_id,number,date,purpose,reference,equity_class,reverses_entry_id from journal_entries where id=$1 and company_id=$2',[id,f.c.companyId])).rows[0];
  const lines=(await t.query('select id,entry_id,line_no,account_id,date,purpose,debit,credit,account_code,account_name,branch_id from journal_lines where entry_id=$1 and company_id=$2 order by line_no',[id,f.c.companyId])).rows;
  return {head,lines};
});}
async function postEvent(f:Fixture,e:Event){const made=await post(f.c,{date:e.date,purpose:e.purpose??'normal',description:e.reference,reference:e.reference,equity_class:e.equity_class,
  request_id:`${e.reference}-${f.c.companyId}`,lines:e.lines.map(l=>({account_id:f.ids.get(l.key),debit:l.debit??'0.00',credit:l.credit??'0.00',branch_id:l.branch_id}))});
  return {event:e,source:await sourceEntry(f,made.id)};}
async function state(f:Fixture){return inspect(async t=>{
  const co=(await t.query('select book_version from companies where id=$1',[f.c.companyId])).rows[0];
  const counts:any={book_version:co.book_version};for(const table of ['journal_entries','journal_lines','cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications','report_snapshots','audit_log'])
    counts[table]=(await t.query(`select count(*)::int as n from ${table} where company_id=$1`,[f.c.companyId])).rows[0].n;
  return counts;
});}
async function rejectWithoutEffect(id:string,label:string,f:Fixture,fn:()=>Promise<any>){const before=await state(f),outcome=await capture(fn),after=await state(f);record(id,label,{kind:'rejection',outcome,before,after});check(id,label+' rejected',true,outcome.rejected);check(id,label+' complete state unchanged',before,after);return outcome;}
async function approvalRejected(id:string,f:Fixture,params:any,label:string){const token=await reauth(f.c,'snapshot.approve');return rejectWithoutEffect(id,label,f,()=>T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow' as any,params,approve:true,reauth:token})));}
const totals=(r:any)=>Object.fromEntries(activities.concat('net_cash_flow' as any).map(k=>[k,r.totals[k]]));
function expectedAllocationCashRows(sources:any[],from:string,to:string){
  const expected:any[]=[];
  for(const s of sources)if(s.event.date>=from&&s.event.date<=to)for(const [i,line] of s.event.lines.entries())if(activities.includes(line.flow as Activity)){
    const raw=s.source.lines[i];expected.push({entry_id:s.source.head.id,number:s.source.head.number,line_id:raw.id,line_no:i+1,date:s.event.date,account_id:raw.account_id,amount:decimal(cents(line.debit??'0.00')-cents(line.credit??'0.00')),activity:line.flow,
      counterpart_line_ids:s.event.lines.flatMap((other:Line,j:number)=>!['bank','equivalent'].includes(other.key)?[s.source.lines[j].id]:[]).sort((a:number,b:number)=>a-b)});
  }
  const mixed=sources.find(s=>s.event.reference==='CF-FEB-MIXED-EXPLICIT');
  if(mixed&&mixed.event.date>=from&&mixed.event.date<=to)for(const [i,j,amount,activity] of [[0,2,'12.00','financing'],[1,2,'3.00','financing'],[1,3,'5.00','operating']] as const){const l=mixed.source.lines[i];expected.push({entry_id:mixed.source.head.id,number:mixed.source.head.number,line_id:l.id,line_no:i+1,date:mixed.event.date,account_id:l.account_id,amount,activity,counterpart_line_ids:[mixed.source.lines[j].id]});}
  return sorted(expected);
}
function actualCashRows(r:any){return sorted(r.sections.flatMap((s:any)=>s.lines).map((l:any)=>({entry_id:l.entry_id,number:l.number,line_id:l.line_id,line_no:l.line_no,date:l.date,account_id:l.account_id,amount:l.amount,activity:l.activity,counterpart_line_ids:[...l.counterpart_line_ids].sort((a:number,b:number)=>a-b)})));}

test('CF-T01 independent literal cash cycle, accrual settlements, repeated lines, reversal and three periods',async()=>{
  const f=await fixture('CFT01'),sources:any[]=[];
  for(const e of EVENTS){
    if(e.reference==='CF-REFUND-REVERSE'){
      const original=sources.find(s=>s.event.reference==='CF-REFUND-ORIGINAL');const draft=await T(f.c,t=>J.reverseEntry(t,f.c,original.source.head.id,e.date));
      const made=await T(f.c,t=>J.postDraft(t,f.c,draft.id,draft.version));const source=await sourceEntry(f,made.id);
      check('CF-T01','refund is an actual linked reversal',original.source.head.id,source.head.reverses_entry_id);
      sources.push({event:e,source});
    }else sources.push(await postEvent(f,e));
  }
  const mixed=sources.find(s=>s.event.reference==='CF-FEB-MIXED-EXPLICIT'),ml=mixed.source.lines;
  await T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:mixed.source.head.id,reason:'تخصيص كامل مبني على حقائق القيد الاصطناعي؛ لا توزيع نسبي',allocations:[
    {cash_line_id:ml[0].id,counterpart_line_id:ml[2].id,amount:'12.00',activity:'financing'},
    {cash_line_id:ml[1].id,counterpart_line_id:ml[2].id,amount:'3.00',activity:'financing'},
    {cash_line_id:ml[1].id,counterpart_line_id:ml[3].id,amount:'5.00',activity:'operating'}]}));
  for(const [index,s] of sources.entries()){
    check('CF-T01',s.event.reference+' independent entry sequence/date/purpose/company',
      {number:index+1,date:s.event.date,purpose:s.event.purpose??'normal',company_id:f.c.companyId},
      {number:s.source.head.number,date:s.source.head.date,purpose:s.source.head.purpose,company_id:s.source.head.company_id});
    check('CF-T01',s.event.reference+' complete independent raw journal lines',
      s.event.lines.map((l:Line,i:number)=>({line_no:i+1,account_id:f.ids.get(l.key),date:s.event.date,purpose:s.event.purpose??'normal',debit:l.debit??'0.00',credit:l.credit??'0.00'})),
      s.source.lines.map((l:any)=>({line_no:l.line_no,account_id:l.account_id,date:l.date,purpose:l.purpose,debit:l.debit,credit:l.credit})));
  }
  for(const [period,w] of Object.entries(LITERALS)){
    const r=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:w.from,to:w.to}));const bs=await T(f.c,t=>S.balanceSheet(t,f.c,{to:w.to}));
    const income=await T(f.c,t=>S.incomeStatement(t,f.c,{from:w.from,to:w.to}));const tb=await T(f.c,t=>B.trialBalance(t,f.c,{from:w.from,to:w.to,include_zero:true,mode:'raw'}));
    const expectedTotals=Object.fromEntries(['operating','investing','financing','net_cash_flow'].map(k=>[k,(w as any)[k]]));
    record('CF-T01',period+' full report and independent cross-report evidence',{kind:'financial_period',scope:{company_id:f.c.companyId,from:w.from,to:w.to,branch:'all'},expected:w,actual:{cash_flow:r,bs,income,tb},source:sources});
    check('CF-T01',period+' activity totals independently precomputed',expectedTotals,totals(r));
    const rec=r.reconciliation;
    check('CF-T01',period+' exact cash reconciliation',{opening_cash:w.opening_cash,foundational_opening:w.foundational_opening,cash_closing_entries:'0.00',net_cash_flow:w.net_cash_flow,expected_closing:w.closing_cash,closing_cash:w.closing_cash,difference:'0.00',balanced:true},rec);
    check('CF-T01',period+' no blocking issues',[],r.issues);
    check('CF-T01',period+' every flow allocation traced exactly once',expectedAllocationCashRows(sources,w.from,w.to),actualCashRows(r));
    for(const flow of r.sections.flatMap((section:any)=>section.lines)){
      const source=sources.find(s=>s.source.head.id===flow.entry_id)!;
      let expectedCounterparts:number[];
      if(source.event.reference==='CF-FEB-MIXED-EXPLICIT')expectedCounterparts=[flow.activity==='operating'?source.source.lines[3].id:source.source.lines[2].id];
      else expectedCounterparts=source.event.lines.flatMap((l:Line,i:number)=>!['bank','equivalent'].includes(l.key)?[source.source.lines[i].id]:[]);
      check('CF-T01',`${period} line ${flow.line_id} declared counterpart trace`,expectedCounterparts,flow.counterpart_line_ids);
    }
    check('CF-T01',period+' BS independent totals',{assets:w.assets,liabilities:w.liabilities,equity:w.equity},{assets:bs.totals.assets,liabilities:bs.totals.liabilities,equity:bs.totals.equity});
    check('CF-T01',period+' independent period result',w.income,income.totals.net_result);
    const bsCash=bs.assets.flatMap((l:any)=>l.accounts).filter((a:any)=>[f.ids.get('bank'),f.ids.get('equivalent')].includes(a.account_id));
    check('CF-T01',period+' exact source cash accounts in BS',sorted([{account_id:f.ids.get('bank'),amount:w.bank},{account_id:f.ids.get('equivalent'),amount:w.equivalent}]),sorted(bsCash.map((a:any)=>({account_id:a.account_id,amount:a.amount}))));
    check('CF-T01',period+' cash components equal CF reconciliation',w.closing_cash,decimal(bsCash.reduce((sum:bigint,a:any)=>sum+cents(a.amount),0n)));
    for(const key of ['bank','equivalent'] as const){const ledger=await T(f.c,t=>B.ledger(t,f.c,f.ids.get(key)!,{from:w.from,to:w.to,mode:'raw'}));
      const expectedMoves=sources.filter(s=>s.event.date>=w.from&&s.event.date<=w.to).flatMap(s=>s.event.lines.flatMap((l:Line,i:number)=>l.key===key?[{entry_id:s.source.head.id,line_id:s.source.lines[i].id,line_no:i+1,date:s.event.date,debit:l.debit??'0.00',credit:l.credit??'0.00'}]:[]));
      check('CF-T01',period+` journal cash ${key} to ledger by immutable line identity`,sorted(expectedMoves),sorted(ledger.lines.map((l:any)=>({entry_id:l.entry_id,line_id:l.line_id,line_no:l.line_no,date:l.date,debit:l.debit,credit:l.credit}))));
      const closing=ledger.closing_side==='credit'?'-'+ledger.closing:ledger.closing;check('CF-T01',period+` cash ${key} ledger closing`,w[key],closing);
      const row=tb.rows.find((l:any)=>l.account_id===f.ids.get(key));check('CF-T01',period+` cash ${key} TB closing`,w[key],decimal(cents(row.closing_debit)-cents(row.closing_credit)));
    }
    const approvalToken=await reauth(f.c,'snapshot.approve');
    const freeze=await T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow' as any,params:{from:w.from,to:w.to},approve:true,reauth:approvalToken}));
    check('CF-T01',period+' complete company list can be formally approved','approved',freeze.status);
  }
  const jan=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:'2026-01-01',to:'2026-01-31'}));
  const transferSource=sources.find(s=>s.event.reference==='CF-CASH-INTERNAL');
  check('CF-T01','pure cash transfer disclosed without external-flow lines',true,jan.transfers.some((x:any)=>x.entry_id===transferSource.source.head.id));
  check('CF-T01','both internal transfer source lines and exact amounts remain visible',sorted(transferSource.source.lines.map((l:any)=>({line_id:l.id,line_no:l.line_no,amount:decimal(cents(l.debit)-cents(l.credit)),counterpart_line_ids:transferSource.source.lines.filter((o:any)=>o.id!==l.id).map((o:any)=>o.id)}))),
    sorted(jan.transfers.filter((x:any)=>x.entry_id===transferSource.source.head.id).map((x:any)=>({line_id:x.line_id,line_no:x.line_no,amount:x.amount,counterpart_line_ids:x.counterpart_line_ids}))));
  for(const reference of ['CF-NONCASH-ASSET-LOAN','CF-EXPENSE-ACCRUAL','CF-REVENUE-ACCRUAL']){
    const source=sources.find(s=>s.event.reference===reference);check('CF-T01',reference+' is separately disclosed as noncash',true,jan.non_cash.some((x:any)=>x.entry_id===source.source.head.id));
    const noncash=jan.non_cash.find((x:any)=>x.entry_id===source.source.head.id);
    check('CF-T01',reference+' each exact noncash line remains traceable',source.event.lines.map((l:Line,i:number)=>({line_id:source.source.lines[i].id,line_no:i+1,account_id:f.ids.get(l.key),amount:decimal(cents(l.debit??'0.00')-cents(l.credit??'0.00'))})),noncash.lines);
    check('CF-T01',reference+' absent from cash flow lines',false,jan.sections.some((s:any)=>s.lines.some((l:any)=>l.entry_id===source.source.head.id)));
  }
});

test('CF-T02 net-zero mixed cash is not an internal transfer; full allocations validate directions, capacities and pairs',async()=>{
  const f=await fixture('CFT02');await postEvent(f,{reference:'CF02-OPEN',date:'2026-01-01',purpose:'opening',equity_class:'contribution',lines:[{key:'bank',debit:'100.00'},{key:'capital',credit:'100.00'}]});
  const mixed=await postEvent(f,{reference:'CF02-MIXED-ZERO',date:'2026-01-03',lines:[{key:'bank',debit:'30.00'},{key:'bank',credit:'30.00'},{key:'machine',debit:'30.00'},{key:'loan',credit:'30.00'}]});
  const params={from:'2026-01-01',to:'2026-01-31'},unallocated=await T(f.c,t=>CF.cashFlowStatement(t,f.c,params));
  record('CF-T02','unallocated mixed zero-net report',{kind:'report',actual:unallocated});check('CF-T02','balanced net cash does not excuse missing mixed classification',true,unallocated.issues.length>0);
  check('CF-T02','mixed zero-net entry not guessed internal',false,unallocated.transfers.some((x:any)=>x.entry_id===mixed.source.head.id));
  await approvalRejected('CF-T02',f,params,'incomplete mixed zero-net statement approval');
  const l=mixed.source.lines,valid=[{cash_line_id:l[0].id,counterpart_line_id:l[3].id,amount:'30.00',activity:'financing'}, {cash_line_id:l[1].id,counterpart_line_id:l[2].id,amount:'30.00',activity:'investing'}];
  for(const [label,allocations] of [
    ['incomplete cash coverage',[{...valid[0],amount:'20.00'},valid[1]]],
    ['wrong counterpart direction',[{...valid[0],counterpart_line_id:l[2].id},valid[1]]],
    ['wrong policy/activity',[{...valid[0],activity:'operating'},valid[1]]],
    ['zero allocation',[{...valid[0],amount:'0.00'},valid[1]]],
    ['extra duplicate allocation',[...valid,valid[0]]],
  ] as any[])await rejectWithoutEffect('CF-T02',label,f,()=>T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:mixed.source.head.id,allocations,reason:'اختبار رفض مستقل'})));
  await T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:mixed.source.head.id,allocations:valid as any,reason:'حقائق التمويل وشراء الأصل مثبتة مستقلًا'}));
  const fixed=await T(f.c,t=>CF.cashFlowStatement(t,f.c,params));
  check('CF-T02','explicitly allocated zero-net activities',{operating:'0.00',investing:'-30.00',financing:'30.00',net_cash_flow:'0.00'},totals(fixed));check('CF-T02','classified mixed entry no issues',[],fixed.issues);
  const capacity=await postEvent(f,{reference:'CF02-CAPACITY',date:'2026-01-04',equity_class:'contribution',lines:[{key:'bank',debit:'40.00'},{key:'bank',debit:'20.00'},{key:'loan',credit:'30.00'},{key:'capital',credit:'30.00'}]});const cl=capacity.source.lines;
  await rejectWithoutEffect('CF-T02','counterpart total cannot exceed its 30.00 capacity',f,()=>T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:capacity.source.head.id,reason:'محاولة توزيع غير ممكن',allocations:[
    {cash_line_id:cl[0].id,counterpart_line_id:cl[2].id,amount:'40.00',activity:'financing'},
    {cash_line_id:cl[1].id,counterpart_line_id:cl[3].id,amount:'20.00',activity:'financing'}]})));
  const internal=await postEvent(f,{reference:'CF02-INTERNAL-PAIR',date:'2026-01-05',lines:[{key:'equivalent',debit:'5.00'},{key:'bank',credit:'5.00'}]});const il=internal.source.lines;
  const pair=[{cash_line_id:il[0].id,counterpart_line_id:il[1].id,amount:'5.00',activity:'internal_transfer'}, {cash_line_id:il[1].id,counterpart_line_id:il[0].id,amount:'5.00',activity:'internal_transfer'}];
  await rejectWithoutEffect('CF-T02','one-sided internal transfer pair',f,()=>T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:internal.source.head.id,allocations:[pair[0]] as any,reason:'زوج ناقص'})));
  await T(f.c,t=>CF.classifyCashFlowEntry(t,f.c,{entry_id:internal.source.head.id,allocations:pair as any,reason:'تحويل نقدي داخلي بزوجين كاملين'}));
  const complete=await T(f.c,t=>CF.cashFlowStatement(t,f.c,params));check('CF-T02','internal paired allocations contribute zero externally',{operating:'0.00',investing:'-30.00',financing:'90.00',net_cash_flow:'60.00'},totals(complete));
  check('CF-T02','internal paired allocations appear as transfer',true,complete.transfers.some((x:any)=>x.entry_id===internal.source.head.id));
});

test('CF-T03 actual year close and next-year carry preserve cash; closing and foundational opening are separate',async()=>{
  const f=await fixture('CFT03');await postEvent(f,{reference:'CF03-OPEN',date:'2026-01-01',purpose:'opening',equity_class:'contribution',lines:[{key:'bank',debit:'1000.00'},{key:'capital',credit:'1000.00'}]});
  await postEvent(f,{reference:'CF03-SALE',date:'2026-02-01',lines:[{key:'bank',debit:'12.00'},{key:'sales',credit:'12.00'}]});
  await postEvent(f,{reference:'CF03-EXPENSE',date:'2026-02-02',lines:[{key:'expense',debit:'2.00'},{key:'bank',credit:'2.00'}]});
  const before=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:'2026-01-01',to:'2026-12-31'}));
  await T(f.c,t=>F.startReview(t,f.c,f.year));const closeToken=await reauth(f.c,'year.close');const close=await T(f.c,t=>CL.closeYear(t,f.c,{year_id:f.year,mode:'final',reason:'إقفال اختبار التدفقات المستقل',reauth:closeToken,request_id:'CF03-CLOSE'}),{serializable:true});
  const after=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:'2026-01-01',to:'2026-12-31'}));
  check('CF-T03','actual closing preserves all cash flow totals',totals(before),totals(after));check('CF-T03','actual closing independent net movement','10.00',after.totals.operating);
  check('CF-T03','foundational opening is not external financing','1000.00',after.reconciliation.foundational_opening);check('CF-T03','noncash closing creates no cash adjustment','0.00',after.reconciliation.cash_closing_entries);
  check('CF-T03','cash1010 after close','1010.00',after.reconciliation.closing_cash);
  const closeSource=await sourceEntry(f,close.entry.id);check('CF-T03','actual generated closing touches no cash accounts',false,closeSource.lines.some((l:any)=>[f.ids.get('bank'),f.ids.get('equivalent')].includes(l.account_id)));
  const beforeNext=await state(f);await T(f.c,t=>F.createYear(t,f.c,{start_date:'2027-01-01',end_date:'2027-12-31'}));
  const nextParams={from:'2027-01-01',to:'2027-01-31'};
  const expired=await T(f.c,t=>CF.cashFlowStatement(t,f.c,nextParams));
  check('CF-T03','ended2026 policy is not inherited into next fiscal year',true,expired.issues.some((i:any)=>i.code==='missing_policy'));
  await approvalRejected('CF-T03',f,nextParams,'following year without explicit policy cannot be formally approved');
  await T(f.c,t=>CF.configureCashFlowPolicy(t,f.c,{...POLICY,valid_from:'2027-01-01',valid_to:'2027-12-31',
    rationale:'سياسة مستقلة للسنة المالية التي تبدأ2027؛ منشأة عامة بلا نشاط رئيسي محدد؛ فوائد وتوزيعات مقبوضة استثمار ومدفوعة تمويل وضرائب تشغيل'} as any));
  const next=await T(f.c,t=>CF.cashFlowStatement(t,f.c,nextParams)),afterNext=await state(f);
  check('CF-T03','following year inherits no duplicated posting',beforeNext.journal_entries,afterNext.journal_entries);check('CF-T03','following year inherits no duplicated lines',beforeNext.journal_lines,afterNext.journal_lines);
  check('CF-T03','following year cash carry without new opening',{opening_cash:'1010.00',foundational_opening:'0.00',cash_closing_entries:'0.00',net_cash_flow:'0.00',expected_closing:'1010.00',closing_cash:'1010.00',difference:'0.00',balanced:true},next.reconciliation);
  check('CF-T03','explicit later policy leaves complete cash carry without issues',[],next.issues);
  const approvalToken=await reauth(f.c,'snapshot.approve');
  const approved=await T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow' as any,params:nextParams,approve:true,reauth:approvalToken}));
  check('CF-T03','complete later-year company list approves with its own policy','approved',approved.status);
  record('CF-T03','actual close and following-year independent committed evidence',{kind:'fiscal_cash_bridge',before,after,expired,next,approved,close_source:closeSource,counts:{beforeNext,afterNext}});
});

test('CF-T04 dated analytical meaning never leaks future policy backwards; membership changes block approval',async()=>{
  const f=await fixture('CFT04');const jan=await postEvent(f,{reference:'CF04-JAN',date:'2026-01-10',lines:[{key:'bank',debit:'11.00'},{key:'sales',credit:'11.00'}]});
  const snap=await T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow' as any,params:{from:'2026-01-01',to:'2026-01-31'}}));
  await T(f.c,t=>CF.defineCashFlowAccount(t,f.c,{account_id:f.ids.get('sales')!,valid_from:'2026-02-01',kind:'non_cash',activity:'investing',semantic:'general',rationale:'تغير معنى معلن للاختبار يبدأ في فبراير ولا يعيد كتابة يناير'}));
  await postEvent(f,{reference:'CF04-FEB',date:'2026-02-10',lines:[{key:'bank',debit:'7.00'},{key:'sales',credit:'7.00'}]});
  const rJan=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:'2026-01-01',to:'2026-01-31'})),rFeb=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:'2026-02-01',to:'2026-02-28'}));
  check('CF-T04','historical activity stays operating11',{operating:'11.00',investing:'0.00',financing:'0.00',net_cash_flow:'11.00'},totals(rJan));
  check('CF-T04','later activity reflects effective investing7',{operating:'0.00',investing:'7.00',financing:'0.00',net_cash_flow:'7.00'},totals(rFeb));
  const preserved=await T(f.c,t=>SN.getSnapshot(t,f.c,snap.id));check('CF-T04','original frozen report stays byte equivalent',snap.content,preserved.content);check('CF-T04','analytical revision visibly stales old snapshot',true,preserved.stale_reasons.length>0);
  await T(f.c,t=>CF.defineCashFlowAccount(t,f.c,{account_id:f.ids.get('bank')!,valid_from:'2026-03-01',kind:'non_cash',activity:'operating',semantic:'general',rationale:'مثال تغير عضوية النقد غير المدعوم تلقائيًا'}));
  const spanning={from:'2026-01-01',to:'2026-03-31'},mixed=await T(f.c,t=>CF.cashFlowStatement(t,f.c,spanning));check('CF-T04','cash membership change blocks spanning statement',true,mixed.issues.length>0);await approvalRejected('CF-T04',f,spanning,'cash membership change has no guessed bridge');
  const future=await fixture('CFT04-FUTURE',{exclude:['sales'],policy:false});await postEvent(future,{reference:'CF04-PAST',date:'2026-01-10',lines:[{key:'bank',debit:'9.00'},{key:'sales',credit:'9.00'}]});
  await T(future.c,t=>CF.defineCashFlowAccount(t,future.c,{account_id:future.ids.get('sales')!,valid_from:'2026-02-01',kind:'non_cash',activity:'operating',semantic:'general',rationale:'تعريف مستقبلي لا يشمل الحركة السابقة'}));
  await T(future.c,t=>CF.configureCashFlowPolicy(t,future.c,{...POLICY,valid_from:'2026-02-01'} as any));
  const past=await T(future.c,t=>CF.cashFlowStatement(t,future.c,{from:'2026-01-01',to:'2026-01-31'}));check('CF-T04','future meaning and policy cannot approve past',true,past.issues.length>0);await approvalRejected('CF-T04',future,{from:'2026-01-01',to:'2026-01-31'},'future-only definition/policy does not cover history');
  record('CF-T04','dated meaning and frozen history',{kind:'dated_definition',original_entry:jan.source,rJan,rFeb,mixed,past,preserved_snapshot:preserved});
});

test('CF-T05 ownership at company and line level; manager-only writes and company-only approval',async()=>{
  const a=await fixture('CFT05-A'),b=await fixture('CFT05-B');
  await rejectWithoutEffect('CF-T05','foreign account definition',a,()=>T(a.c,t=>CF.defineCashFlowAccount(t,a.c,{account_id:b.ids.get('bank')!,valid_from:'2026-01-01',kind:'cash',rationale:'foreign'})));
  const own=await postEvent(a,{reference:'CF05-OWN',date:'2026-01-02',lines:[{key:'bank',debit:'8.00'},{key:'sales',credit:'8.00'}]}),other=await postEvent(b,{reference:'CF05-FOREIGN',date:'2026-01-02',lines:[{key:'bank',debit:'99.00'},{key:'sales',credit:'99.00'}]});
  await rejectWithoutEffect('CF-T05','foreign entry classification',a,()=>T(a.c,t=>CF.classifyCashFlowEntry(t,a.c,{entry_id:other.source.head.id,allocations:[],reason:'foreign'})));
  for(const [label,allocation] of [['foreign cash line',{cash_line_id:other.source.lines[0].id,counterpart_line_id:own.source.lines[1].id,amount:'8.00',activity:'operating'}],['foreign counterpart line',{cash_line_id:own.source.lines[0].id,counterpart_line_id:other.source.lines[1].id,amount:'8.00',activity:'operating'}]] as any[])
    await rejectWithoutEffect('CF-T05',label,a,()=>T(a.c,t=>CF.classifyCashFlowEntry(t,a.c,{entry_id:own.source.head.id,allocations:[allocation],reason:'foreign line'})));
  const branch=await T(a.c,t=>M.createBranch(t,a.c,{code:'CF-OWN-BR',name:'فرع وهمي'})),foreignBranch=await T(b.c,t=>M.createBranch(t,b.c,{code:'CF-FOREIGN-BR',name:'فرع شركة أخرى'}));const emp=await employee(a.c,branch.id);
  const denied=await capture(()=>T(emp,t=>CF.configureCashFlowPolicy(t,emp,{...POLICY,valid_from:'2027-01-01',valid_to:'2027-12-31'} as any)));check('CF-T05','employee writes are rejected403',{rejected:true,status:403},{rejected:denied.rejected,status:(denied as any).status});
  await rejectWithoutEffect('CF-T05','foreign branch report',a,()=>T(a.c,t=>CF.cashFlowStatement(t,a.c,{from:'2026-01-01',to:'2026-01-31',branch_id:foreignBranch.id})));
  await postEvent(a,{reference:'CF05-BRANCH',date:'2026-01-03',lines:[{key:'bank',debit:'5.00',branch_id:branch.id},{key:'sales',credit:'5.00',branch_id:branch.id}]});
  const params={from:'2026-01-01',to:'2026-01-31',branch_id:branch.id};const branchReport=await T(a.c,t=>CF.cashFlowStatement(t,a.c,params));check('CF-T05','branch analytical report visibly partial',true,branchReport.partial_scope);
  await approvalRejected('CF-T05',a,params,'formal approval of partial branch cash list');
  const token=await reauth(a.c,'snapshot.approve');const full=await T(a.c,t=>SN.freeze(t,a.c,{report_type:'cash_flow' as any,params:{from:params.from,to:params.to},approve:true,reauth:token}));check('CF-T05','complete company approval stays available','approved',full.status);check('CF-T05','company report excludes other company99','13.00',full.content.totals.operating);
  const scoped=await T(emp,t=>CF.cashFlowStatement(t,emp,{from:params.from,to:params.to}));check('CF-T05','employee sees only permitted cash lines','5.00',scoped.totals.operating);check('CF-T05','employee restricted report remains partial',true,scoped.partial_scope);
  const explicitNull=await T(emp,t=>CF.cashFlowStatement(t,emp,{from:params.from,to:params.to,branch_id:null}));
  check('CF-T05','employee null scope remains own permitted branch5',{branch_id:branch.id,operating:'5.00',partial_scope:true},{branch_id:explicitNull.branch_id,operating:explicitNull.totals.operating,partial_scope:explicitNull.partial_scope});
  const wrongBranch=await capture(()=>T(emp,t=>CF.cashFlowStatement(t,emp,{from:params.from,to:params.to,branch_id:foreignBranch.id})));check('CF-T05','employee cannot request foreign branch',{rejected:true,status:403},{rejected:wrongBranch.rejected,status:(wrongBranch as any).status});
  const app=await buildApp();try{const foreignSnap=await http(app,b.c,'GET',`/api/snapshots/${full.id}`);check('CF-T05','other company cannot read saved company cash list',404,foreignSnap.statusCode);}finally{await app.close();}
  record('CF-T05','ownership and partial/report approval evidence',{kind:'permissions',branch_report:branchReport,employee_report:scoped,company_snapshot:full});
});

test('CF-T06 missing data and policy-semantic conflicts prevent approval; noncash revisions stay separate and immutable',async()=>{
  const f=await fixture('CFT06',{exclude:['sales']});await postEvent(f,{reference:'CF06-MISSING',date:'2026-01-02',lines:[{key:'bank',debit:'5.00'},{key:'sales',credit:'5.00'}]});const params={from:'2026-01-01',to:'2026-01-31'};
  const missing=await T(f.c,t=>CF.cashFlowStatement(t,f.c,params));check('CF-T06','missing used-account meaning is a blocker',true,missing.issues.length>0);await approvalRejected('CF-T06',f,params,'missing used account definition');
  await T(f.c,t=>CF.defineCashFlowAccount(t,f.c,{account_id:f.ids.get('sales')!,valid_from:'2026-01-01',kind:'non_cash',semantic:'general',rationale:'صريح غير نقدي بلا نشاط؛ لا تخمين'}));
  const activityMissing=await T(f.c,t=>CF.cashFlowStatement(t,f.c,params));check('CF-T06','missing general activity is a blocker',true,activityMissing.issues.length>0);await approvalRejected('CF-T06',f,params,'missing activity does not imply operating');
  const p=await fixture('CFT06-NOPOLICY',{policy:false});await postEvent(p,{reference:'CF06-POLICY',date:'2026-01-02',lines:[{key:'bank',debit:'5.00'},{key:'sales',credit:'5.00'}]});const policyMissing=await T(p.c,t=>CF.cashFlowStatement(t,p.c,params));check('CF-T06','missing explicit policy is a blocker',true,policyMissing.issues.length>0);await approvalRejected('CF-T06',p,params,'missing policy approval');
  const semantics=await fixture('CFT06-SEMANTICS');const interest=await postEvent(semantics,{reference:'CF06-INTEREST',date:'2026-01-02',lines:[{key:'interest_paid',debit:'4.00'},{key:'bank',credit:'4.00'}]});const il=interest.source.lines;
  await rejectWithoutEffect('CF-T06','explicit allocation conflicts with declared interest financing policy',semantics,()=>T(semantics.c,t=>CF.classifyCashFlowEntry(t,semantics.c,{entry_id:interest.source.head.id,reason:'لا يسمح هذا الاختبار بتجاوز السياسة',allocations:[{cash_line_id:il[1].id,counterpart_line_id:il[0].id,amount:'4.00',activity:'operating'}]})));
  const noncash=await postEvent(semantics,{reference:'CF06-NONCASH',date:'2026-01-03',lines:[{key:'machine',debit:'50.00'},{key:'loan',credit:'50.00'}]});const before=await state(semantics);
  const revision=await T(semantics.c,t=>CF.classifyCashFlowEntry(t,semantics.c,{entry_id:noncash.source.head.id,allocations:[],noncash_note:'شراء أصل بقرض دون نقد؛ إيضاح يدوي مثبت',reason:'إيضاح مصرح دون أثر يومية'}));const after=await state(semantics);
  check('CF-T06','noncash note leaves entry count intact',before.journal_entries,after.journal_entries);check('CF-T06','noncash note leaves all financial lines intact',before.journal_lines,after.journal_lines);
  const r=await T(semantics.c,t=>CF.cashFlowStatement(t,semantics.c,params));check('CF-T06','noncash asset loan creates no extra external flow',{operating:'0.00',investing:'0.00',financing:'-4.00',net_cash_flow:'-4.00'},totals(r));check('CF-T06','noncash operation is separately disclosed',true,r.non_cash.some((x:any)=>x.entry_id===noncash.source.head.id));
  await rejectWithoutEffect('CF-T06','ordinary role cannot delete immutable analytical revision',semantics,()=>T(semantics.c,t=>t.query('delete from cash_flow_entry_classifications where company_id=$1 and entry_id=$2',[semantics.c.companyId,noncash.source.head.id])));
  record('CF-T06','missing inputs and noncash revision evidence',{kind:'negative_and_noncash',missing,activityMissing,policyMissing,revision,noncash_source:noncash.source,report:r});
});

test('CF-T07 existing cash API, CSV, frozen snapshot and as-issued comparison agree without live rewriting',async()=>{
  const f=await fixture('CFT07');await T(f.c,t=>A.addDefinition(t,f.c,f.ids.get('bank')!,{name:'=1+1',valid_from:'2026-01-02',reason:'اسم اصطناعي لاختبار حياد النص عند تصديرCSV'}));
  const receipt=await postEvent(f,{reference:'CF07-RECEIPT',date:'2026-01-03',lines:[{key:'bank',debit:'13.37'},{key:'sales',credit:'13.37'}]});const params={from:'2026-01-01',to:'2026-01-31'};
  const core=await T(f.c,t=>CF.cashFlowStatement(t,f.c,params));const snap=await T(f.c,t=>SN.freeze(t,f.c,{report_type:'cash_flow' as any,params}));
  const app=await buildApp();try{
    const api=await http(app,f.c,'GET',`/api/statements/cash_flow?from=${params.from}&to=${params.to}`);record('CF-T07','cash flow HTTP response',{kind:'http',status:api.statusCode,body:api.statusCode===200?api.json():api.body});check('CF-T07','cash report existing authenticated API',200,api.statusCode);
    const data=api.json().current??api.json();check('CF-T07','API and core exact totals',totals(core),totals(data));check('CF-T07','API and core source line identities',actualCashRows(core),actualCashRows(data));
    const alias=await http(app,f.c,'GET',`/api/reports/cash-flow?from=${params.from}&to=${params.to}`);check('CF-T07','cash flow report alias contract',200,alias.statusCode);check('CF-T07','cash alias and core amounts',totals(core),totals(alias.json()));
    const csv=await http(app,f.c,'GET',`/api/export/cash_flow?from=${params.from}&to=${params.to}`);record('CF-T07','cash CSV export',{kind:'csv',status:csv.statusCode,body:csv.body});check('CF-T07','cash export endpoint',200,csv.statusCode);check('CF-T07','cash CSV preserves13.37',true,csv.body.includes('13.37'));
    check('CF-T07','cash CSV escapes formula-looking account label',true,csv.body.includes("'=1+1"));check('CF-T07','cash CSV has no bare formula account cell',false,csv.body.includes('\r\n=1+1,'));
    const expectedTrace=`${receipt.source.head.number},${receipt.source.head.id},${receipt.source.lines[0].id},1,2026-01-03,Z91,13.37,${receipt.source.lines[1].id}`;
    check('CF-T07','cash CSV exports the exact journal/cash/counterpart identity and amount',true,csv.body.includes(expectedTrace));
  }finally{await app.close();}
  await T(f.c,t=>CF.defineCashFlowAccount(t,f.c,{account_id:f.ids.get('sales')!,valid_from:'2026-02-01',kind:'non_cash',activity:'investing',semantic:'general',rationale:'تغيير تحليلي لاحق لا يغير القائمة المحفوظة'}));
  const old=await T(f.c,t=>SN.getSnapshot(t,f.c,snap.id)),compare=await T(f.c,t=>SN.withComparison(t,f.c,'cash_flow' as any,params,{type:'as_issued',snapshot_id:snap.id}));
  check('CF-T07','frozen content exact after analytical revision',snap.content,old.content);check('CF-T07','frozen hash remains intact',true,old.integrity_ok);check('CF-T07','frozen report scope/year retained',snap.year_id,old.year_id);check('CF-T07','company analytical revision gives stale reason',true,old.stale_reasons.length>0);check('CF-T07','as-issued comparison is saved original content',snap.content,compare.comparison.data);
  await postEvent(f,{reference:'CF07-LATER-RECEIPT',date:'2026-02-03',lines:[{key:'bank',debit:'2.00'},{key:'sales',credit:'2.00'}]});
  const historical=await T(f.c,t=>SN.withComparison(t,f.c,'cash_flow' as any,{from:'2026-02-01',to:'2026-02-28'},{type:'historical',from:params.from,to:params.to}));
  check('CF-T07','current February comparison period uses later investing2',{operating:'0.00',investing:'2.00',financing:'0.00',net_cash_flow:'2.00'},totals(historical.current));
  check('CF-T07','historical January comparison retains operating13.37',{operating:'13.37',investing:'0.00',financing:'0.00',net_cash_flow:'13.37'},totals(historical.comparison.data));
  record('CF-T07','snapshot and comparison immutable evidence',{kind:'snapshot_comparison',initial:snap,after:old,comparison:compare,historical});
});

test('CF-T08 exact decimal text above Number halala range survives flow, ledger and BS',async()=>{
  const f=await fixture('CFT08');const amount='90071992547409.93';const e=await postEvent(f,{reference:'CF08-EXACT',date:'2026-01-02',lines:[{key:'bank',debit:amount},{key:'sales',credit:amount}]});
  const r=await T(f.c,t=>CF.cashFlowStatement(t,f.c,{from:'2026-01-01',to:'2026-01-31'})),bs=await T(f.c,t=>S.balanceSheet(t,f.c,{to:'2026-01-31'})),ledger=await T(f.c,t=>B.ledger(t,f.c,f.ids.get('bank')!,{from:'2026-01-01',to:'2026-01-31',mode:'raw'}));
  check('CF-T08','independent literal exact activity/net/cash amount',{operating:amount,investing:'0.00',financing:'0.00',net_cash_flow:amount},totals(r));check('CF-T08','exact reconciled cash',amount,r.reconciliation.closing_cash);check('CF-T08','exact ledger cash',amount,ledger.closing);check('CF-T08','exact BS assets',amount,bs.totals.assets);
  check('CF-T08','one exact amount/source flow row',[{entry_id:e.source.head.id,number:e.source.head.number,line_id:e.source.lines[0].id,line_no:1,date:'2026-01-02',account_id:f.ids.get('bank'),amount,activity:'operating',counterpart_line_ids:[e.source.lines[1].id]}],actualCashRows(r));check('CF-T08','no rounding issues',[],r.issues);
  record('CF-T08','large exact decimal committed proof',{kind:'precision',expected:amount,source:e.source,report:r,ledger,bs});
});

test('CF-T09 annual fiscal start selects dated policy regime; cross-year and incompatible2027 choices reject',async()=>{
  const f=await fixture('CFT09',{policy:false});await T(f.c,t=>F.createYear(t,f.c,{start_date:'2027-01-01',end_date:'2027-12-31'}));
  const newPolicy={...POLICY,valid_from:'2027-01-01',valid_to:'2027-12-31'};
  for(const [label,policy] of [
    ['2027 interest paid operating',{...newPolicy,interest_paid:'operating'}],
    ['2027 interest received operating',{...newPolicy,interest_received:'operating'}],
    ['2027 dividends paid operating',{...newPolicy,dividends_paid:'operating'}],
    ['2027 dividends received operating',{...newPolicy,dividends_received:'operating'}],
    ['unsupported special entity basis',{...newPolicy,entity_basis:'financial_institution'}],
    ['policy spanning two fiscal years',{...POLICY,valid_to:'2027-12-31'}],
  ] as any[])await rejectWithoutEffect('CF-T09',label,f,()=>T(f.c,t=>CF.configureCashFlowPolicy(t,f.c,policy)));
  const calendar=await T(f.c,t=>CF.configureCashFlowPolicy(t,f.c,newPolicy as any));
  check('CF-T09','calendar2027 explicit annual policy records applicable regime',{annual_period_start:'2027-01-01',regime:'ias7_ifrs18_general',entity_basis:'general_no_specified_main_activity'},
    {annual_period_start:calendar.annual_period_start,regime:calendar.regime,entity_basis:calendar.entity_basis});
  const noncalendar=await fixture('CFT09-NONCAL',{year:false,policy:false});
  await T(noncalendar.c,t=>F.createYear(t,noncalendar.c,{start_date:'2026-10-01',end_date:'2027-09-30'}));
  const historical=await T(noncalendar.c,t=>CF.configureCashFlowPolicy(t,noncalendar.c,{...POLICY,valid_from:'2026-10-01',valid_to:'2027-09-30',interest_paid:'operating',
    rationale:'اختيار تاريخي معلن للفوائد المدفوعة، لسنة مالية تبدأ قبل2027 وتستمر خلال2027؛ لا تطبيق مبكر ضمني'} as any));
  await postEvent(noncalendar,{reference:'CF09-OPEN',date:'2026-10-01',purpose:'opening',equity_class:'contribution',lines:[{key:'bank',debit:'100.00'},{key:'capital',credit:'100.00'}]});
  await postEvent(noncalendar,{reference:'CF09-INTEREST',date:'2027-01-02',lines:[{key:'interest_paid',debit:'4.00'},{key:'bank',credit:'4.00'}]});
  const report=await T(noncalendar.c,t=>CF.cashFlowStatement(t,noncalendar.c,{from:'2027-01-01',to:'2027-01-31'}));
  check('CF-T09','noncalendar annual start prevents applying newer calendar-date policy backwards',{annual_period_start:'2026-10-01',regime:'ias7_before_ifrs18'},
    {annual_period_start:historical.annual_period_start,regime:historical.regime});
  check('CF-T09','noncalendar January2027 honors explicit existing annual policy',{operating:'-4.00',investing:'0.00',financing:'0.00',net_cash_flow:'-4.00'},totals(report));
  check('CF-T09','noncalendar independent cash bridge',{opening_cash:'100.00',foundational_opening:'0.00',cash_closing_entries:'0.00',net_cash_flow:'-4.00',expected_closing:'96.00',closing_cash:'96.00',difference:'0.00',balanced:true},report.reconciliation);
  check('CF-T09','noncalendar defined historical choice has no approval blocker',[],report.issues);
  record('CF-T09','independent annual-period effective date evidence',{kind:'policy_effective_date',calendar,historical,report});
});
