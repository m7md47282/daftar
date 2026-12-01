import { test, before, after } from 'node:test';
import { setup, teardown, newCompany, T, inspect, post, reauth, record, check, A, TP, J, F, RV, CL, B, S } from './audit-helpers.ts';
import type { Ctx } from './audit-helpers.ts';

before(setup);
after(teardown);

// Stage3A reruns the retained connected-cycle oracle and verifies every bridge.
// FR-03/04 supplementary checkpoints are separately rerun in their own suite.
// Added source line-ID/number assertions are explicitly documented as Stage3A,
// since the original v2 result only proved this fixture's unique composite join.
type Key = 'assets'|'cash'|'ar'|'liabilities'|'payable'|'equity'|'capital'|'retained'|'revenues'|'sales'|'expenses'|'expense';
type Spec = { key:Key; code:string; name:string; parent:Key|null; classification:string; group:boolean; nature?:string; closing?:string; line?:number };
const CHART: Spec[] = [
  {key:'assets',code:'A',name:'أصول الدورة',parent:null,classification:'asset',group:true},
  {key:'cash',code:'A-CASH',name:'نقد الدورة',parent:'assets',classification:'asset',group:false,nature:'debit',closing:'permanent',line:1},
  {key:'ar',code:'A-AR',name:'ذمم الدورة',parent:'assets',classification:'asset',group:false,nature:'debit',closing:'permanent',line:3},
  {key:'liabilities',code:'L',name:'التزامات الدورة',parent:null,classification:'liability',group:true},
  {key:'payable',code:'L-PAY',name:'مستحقات الدورة',parent:'liabilities',classification:'liability',group:false,nature:'credit',closing:'permanent',line:13},
  {key:'equity',code:'E',name:'حقوق الدورة',parent:null,classification:'equity',group:true},
  {key:'capital',code:'E-CAP',name:'رأس مال الدورة',parent:'equity',classification:'equity',group:false,nature:'credit',closing:'permanent',line:22},
  {key:'retained',code:'E-RET',name:'أرباح الدورة المحولة',parent:'equity',classification:'equity',group:false,nature:'credit',closing:'permanent',line:24},
  {key:'revenues',code:'R',name:'إيرادات الدورة',parent:null,classification:'revenue',group:true},
  {key:'sales',code:'R-SALES',name:'إيراد الدورة',parent:'revenues',classification:'revenue',group:false,nature:'credit',closing:'temporary',line:27},
  {key:'expenses',code:'X',name:'مصروفات الدورة',parent:null,classification:'expense',group:true},
  {key:'expense',code:'X-EXP',name:'مصروف الدورة',parent:'expenses',classification:'expense',group:false,nature:'debit',closing:'temporary',line:31},
];
const LEAVES = CHART.filter(x=>!x.group);
const BY_KEY = new Map(CHART.map(x=>[x.key,x]));
const cents = (x:string) => { const neg=x.startsWith('-'); const [w,d='']=(neg?x.slice(1):x).split('.'); const v=BigInt(w)*100n+BigInt(d.padEnd(2,'0')); return neg?-v:v; };
const money = (x:bigint) => `${x<0n?'-':''}${(x<0n?-x:x)/100n}.${String((x<0n?-x:x)%100n).padStart(2,'0')}`;
const signedSide = (x:string,side:string) => cents(x)*(side==='دائن'?-1n:1n);
const canon = (x:any):string => JSON.stringify(x,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):typeof v==='bigint'?v.toString():v);
const sorted = (a:any[]) => a.map(canon).sort();
type Line = {key:Key; debit:string; credit:string};
type Event = {number:number; date:string; purpose:string; reference:string|null; equity_class:string|null; lines:Line[]};
const ordinary = (number:number,date:string,reference:string,debit:Key,credit:Key,amount:string,purpose='normal'):Event => ({number,date,purpose,reference,equity_class:purpose==='opening'?'contribution':null,lines:[{key:debit,debit:amount,credit:'0.00'},{key:credit,debit:'0.00',credit:amount}]});
// Declared literal events and account placements; product outputs never set money expectations.
const EVENTS = [
  ordinary(1,'2026-01-01','CY-OPEN','cash','capital','1000.00','opening'),
  ordinary(2,'2026-02-01','CY-CREDIT-SALE','ar','sales','200.00'),
  ordinary(3,'2026-02-02','CY-RECEIPT','cash','ar','50.00'),
  ordinary(4,'2026-02-03','CY-EXPENSE','expense','cash','20.00'),
  ordinary(5,'2026-02-04','CY-DRAFT-SALE','cash','sales','40.00'),
  ordinary(6,'2026-12-31','CY-ADJUSTMENT','expense','payable','5.00','adjustment'),
  {number:7,date:'2026-12-31',purpose:'closing',reference:null,equity_class:null,lines:[{key:'sales',debit:'240.00',credit:'0.00'},{key:'expense',debit:'0.00',credit:'25.00'},{key:'retained',debit:'0.00',credit:'215.00'}]} as Event,
];
const COLUMN_NAMES=['opening_debit','opening_credit','debit','credit','closing_debit','closing_credit'];
const mapBlank = () => new Map<Key,bigint>(LEAVES.map(a=>[a.key,0n]));
const leafNet = (events:Event[], pred:(e:Event)=>boolean) => {const m=mapBlank();for(const e of events)if(pred(e))for(const l of e.lines)m.set(l.key,m.get(l.key)!+cents(l.debit)-cents(l.credit));return m;};
function expectedBooks(events:Event[],from:string,to:string) {
  const opening=leafNet(events,e=>e.date<from);const closing=leafNet(events,e=>e.date<=to);
  const rows=new Map<Key,string[]>();
  for(const a of LEAVES){let d=0n,c=0n;for(const e of events)if(e.date>=from&&e.date<=to)for(const l of e.lines)if(l.key===a.key){d+=cents(l.debit);c+=cents(l.credit);}const o=opening.get(a.key)!,cl=closing.get(a.key)!;rows.set(a.key,[o>0n?o:0n,o<0n?-o:0n,d,c,cl>0n?cl:0n,cl<0n?-cl:0n].map(money));}
  for(const a of CHART.filter(x=>x.group))rows.set(a.key,Array.from({length:6},(_,i)=>money(LEAVES.filter(l=>l.parent===a.key).reduce((s,l)=>s+cents(rows.get(l.key)![i]),0n))));
  const totals=Array.from({length:6},(_,i)=>money(LEAVES.reduce((s,a)=>s+cents(rows.get(a.key)![i]),0n)));
  return {opening,closing,rows,totals};
}
function expectedStatements(events:Event[],from:string,to:string) {
  const bal=leafNet(events,e=>e.date<=to);const prior=leafNet(events,e=>e.date<from);const movement=leafNet(events,e=>e.date>=from&&e.date<=to&&e.purpose!=='closing');
  const income=new Map<number,{amount:string;accounts:{key:Key;amount:string}[]}>();
  for(let id=27;id<=37;id++){const aa=LEAVES.filter(a=>a.closing==='temporary'&&a.line===id&&movement.get(a.key)!==0n).map(a=>({key:a.key,amount:money(movement.get(a.key)!*(a.classification==='revenue'?-1n:1n))}));income.set(id,{amount:money(aa.reduce((s,a)=>s+cents(a.amount),0n)),accounts:aa});}
  const bs=new Map<number|string,{amount:string;accounts:{key:Key;amount:string}[]}>();
  for(let id=1;id<=26;id++){const aa=LEAVES.filter(a=>a.closing==='permanent'&&a.line===id&&bal.get(a.key)!==0n).map(a=>({key:a.key,amount:money(bal.get(a.key)!*(a.classification==='asset'?1n:-1n))}));bs.set(id,{amount:money(aa.reduce((s,a)=>s+cents(a.amount),0n)),accounts:aa});}
  const temps=LEAVES.filter(a=>a.closing==='temporary');const priorResult=-temps.reduce((s,a)=>s+prior.get(a.key)!,0n);const unclosed=-temps.reduce((s,a)=>s+bal.get(a.key)!,0n);
  bs.set('prior_unclosed',{amount:money(priorResult),accounts:[]});bs.set('current_unclosed',{amount:money(unclosed-priorResult),accounts:[]});
  const comps=new Map<string,any>();for(const id of [22,23,24,25,26,'unclosed'])comps.set(String(id),{id,opening:0n,result:0n,contribution:0n,distribution:0n,reserve_transfer:0n,prior_adjustment:0n,other:0n,unclassified:0n,closing_transfer:0n,closing:0n});
  for(const a of LEAVES){if(a.classification==='equity')comps.get(String(a.line)).opening-=prior.get(a.key)!;if(a.closing==='temporary')comps.get('unclosed').opening-=prior.get(a.key)!;}
  for(const e of events)if(e.date>=from&&e.date<=to)for(const l of e.lines){const a=BY_KEY.get(l.key)!;const amount=-(cents(l.debit)-cents(l.credit));if(a.closing==='temporary')comps.get('unclosed')[e.purpose==='closing'?'closing_transfer':'result']+=amount;else if(a.classification==='equity')comps.get(String(a.line))[e.purpose==='closing'?'closing_transfer':e.equity_class??'unclassified']+=amount;}
  for(const c of comps.values())c.closing=c.opening+c.result+c.contribution+c.distribution+c.reserve_transfer+c.prior_adjustment+c.other+c.unclassified+c.closing_transfer;
  const equityComponents=[...comps.values()].map(c=>Object.fromEntries(Object.entries(c).map(([k,v])=>[k,k==='id'?v:money(v as bigint)])));
  const sales=-movement.get('sales')!;const expense=movement.get('expense')!;const net=sales-expense;
  const assets=bal.get('cash')!+bal.get('ar')!;const liabilities=-bal.get('payable')!;const permanent=-bal.get('capital')!-bal.get('retained')!;const totalEquity=permanent+unclosed;
  const incomeTotals={net_sales:money(sales),gross_profit:money(sales),operating_profit:money(net),profit_before_tax:money(net),net_result:money(net),book_result:money(net)};
  const bsTotals={assets:money(assets),liabilities:money(liabilities),equity:money(totalEquity),liabilities_and_equity:money(liabilities+totalEquity),permanent_equity:money(permanent),unclosed_result:money(unclosed)};
  const eqTotals={closing:money([...comps.values()].reduce((sum,c)=>sum+c.closing,0n)),closing_transfer:money([...comps.values()].reduce((sum,c)=>sum+c.closing_transfer,0n))};
  return {income,bs,equityComponents,incomeTotals,bsTotals,eqTotals};
}
const comparison = (label:string,expected:any,actual:any,errors:any[]) => {if(canon(expected)!==canon(actual))errors.push({label,expected,actual});};

test('CY-01 one connected cycle with committed trace at every bridge', async()=>{
  const c=await newCompany({code:'CY01',template:false});await T(c,t=>TP.setManualChart(t,c));
  const ids=new Map<Key,number>();
  for(const a of CHART){const made=await T(c,t=>A.createAccount(t,c,{code:a.code,name:a.name,parent_id:a.parent?ids.get(a.parent):null,classification:a.classification,is_group:a.group,nature:a.nature as any,closing:a.closing as any,start_date:'2026-01-01',presentation:a.line?{type:'fixed',line:a.line}:null}));ids.set(a.key,made.id);}
  await T(c,t=>A.setResultAccount(t,c,ids.get('retained')!));
  const year=(await T(c,t=>t.query('select id from fiscal_years where company_id=$1 and start_date=$2',[c.companyId,'2026-01-01']))).rows[0].id;
  const events:Event[]=[];const checkpoints:any[]=[];let draftId:number|null=null;let postedDraftId:number|null=null;
  const input=(e:Event,extra:any={})=>({date:e.date,description:e.reference??'closing is generated',reference:e.reference,purpose:e.purpose,equity_class:e.equity_class,lines:e.lines.map(l=>({account_id:ids.get(l.key),debit:l.debit,credit:l.credit})),...extra});
  const bridgeNames=['chart_to_journal','journal_to_ledger','ledger_to_trial_balance','trial_balance_to_statement','draft_to_same_posted_entry'];
  async function captureStage(stage:string,from='2026-01-01',to='2026-12-31',expectedYearId=year) {
    // This observer is physically separate and read-only. Its data is not an API disclosure assertion.
    const source=await inspect(async t=>{
      const company=(await t.query('select id,code,chart_state,result_account_id from companies where id=$1',[c.companyId])).rows[0];
      const chart=(await t.query('select a.id,a.company_id,a.parent_id,a.classification,a.is_group,a.nature,a.closing,a.start_date,a.stop_date,d.code,d.name,d.presentation,d.valid_from,d.valid_to from accounts a join account_definitions d on d.account_id=a.id where a.company_id=$1 order by d.code',[c.companyId])).rows;
      const entries=(await t.query('select id,company_id,number,date,purpose,reference,equity_class,draft_id,origin,closing_run_id,posted_at from journal_entries where company_id=$1 order by number',[c.companyId])).rows;
      const lines=(await t.query('select l.id,l.company_id,l.entry_id,e.number as entry_number,l.line_no,l.date,l.purpose,l.account_id,l.account_code,l.account_name,l.debit,l.credit,l.branch_id from journal_lines l join journal_entries e on e.id=l.entry_id where l.company_id=$1 order by e.number,l.line_no',[c.companyId])).rows;
      const drafts=(await t.query('select id,company_id,date,purpose,reference,status,version,entry_id,lines from drafts where company_id=$1 order by id',[c.companyId])).rows;
      return {company,chart,entries,lines,drafts};
    });
    const range={from,to,mode:'raw' as const};
    const ledgerOutputs:any[]=[];for(const a of LEAVES)ledgerOutputs.push({key:a.key,output:await T(c,t=>B.ledger(t,c,ids.get(a.key)!,range))});
    const tb=await T(c,t=>B.trialBalance(t,c,{...range,include_zero:true}));
    const income=await T(c,t=>S.incomeStatement(t,c,{from,to}));const bs=await T(c,t=>S.balanceSheet(t,c,{to}));const equity=await T(c,t=>S.equityChanges(t,c,{from,to}));
    const expectedB=expectedBooks(events,from,to);const expectedS=expectedStatements(events,from,to);
    const errors:Record<string,any[]>=Object.fromEntries(bridgeNames.map(k=>[k,[]]));
    const expectedChart=CHART.map(a=>({id:ids.get(a.key),company_id:c.companyId,parent_id:a.parent?ids.get(a.parent):null,classification:a.classification,is_group:a.group,nature:a.nature??null,closing:a.closing??null,start_date:'2026-01-01',stop_date:null,code:a.code,name:a.name,presentation:a.line?{type:'fixed',line:a.line}:null,valid_from:'2026-01-01',valid_to:null})).sort((a,b)=>a.code.localeCompare(b.code));
    comparison('declared chart topology/classification/scope/scheduled definition',sorted(expectedChart),sorted(source.chart),errors.chart_to_journal);
    comparison('configured retained-earnings identity',ids.get('retained'),source.company.result_account_id,errors.chart_to_journal);
    const expectedLines=events.flatMap(e=>e.lines.map(l=>({entry_number:e.number,date:e.date,purpose:e.purpose,account_id:ids.get(l.key),account_code:BY_KEY.get(l.key)!.code,account_name:BY_KEY.get(l.key)!.name,debit:l.debit,credit:l.credit,company_id:c.companyId,branch_id:null})));
    const actualLines=source.lines.map(l=>Object.fromEntries(Object.keys(expectedLines[0]??{entry_number:0,date:'',purpose:'',account_id:0,account_code:'',account_name:'',debit:'',credit:'',company_id:0,branch_id:null}).map(k=>[k,l[k]])));
    comparison('literal posted journal line multiset',sorted(expectedLines),sorted(actualLines),errors.chart_to_journal);
    comparison('literal entry sequence and purposes',events.map(e=>({number:e.number,date:e.date,purpose:e.purpose,reference:e.reference,equity_class:e.equity_class})),source.entries.map(e=>({number:e.number,date:e.date,purpose:e.purpose,reference:e.reference,equity_class:e.equity_class})),errors.chart_to_journal);
    for(const e of source.entries){const lines=source.lines.filter(l=>l.entry_id===e.id);comparison(`entry ${e.number} line numbering`,Array.from({length:lines.length},(_,i)=>i+1),lines.map(l=>l.line_no),errors.chart_to_journal);if(e.purpose==='closing')comparison('closing generated by closing procedure','closing',e.origin,errors.chart_to_journal);}
    for(const a of LEAVES){const out=ledgerOutputs.find(l=>l.key===a.key)!.output;comparison(`ledger account metadata ${a.code}`,{id:ids.get(a.key),code:a.code,name:a.name,classification:a.classification},out.account,errors.journal_to_ledger);let balance=expectedB.opening.get(a.key)!;const expectedMoves:any[]=[];
      for(const e of [...events].sort((a,b)=>a.date.localeCompare(b.date)||a.number-b.number))if(e.date>=from&&e.date<=to)for(const l of e.lines)if(l.key===a.key){balance+=cents(l.debit)-cents(l.credit);expectedMoves.push({date:e.date,number:e.number,purpose:e.purpose,debit:l.debit,credit:l.credit,balance:money(balance)});}
      const actualMoves=out.lines.map((l:any)=>({date:l.date,number:l.number,purpose:l.purpose,debit:l.debit,credit:l.credit,balance:money(signedSide(l.balance,l.balance_side))}));comparison(`ledger running movements ${a.code}`,expectedMoves,actualMoves,errors.journal_to_ledger);
      comparison(`ledger signed opening ${a.code}`,money(expectedB.opening.get(a.key)!),money(signedSide(out.opening,out.opening_side)),errors.journal_to_ledger);comparison(`ledger signed closing ${a.code}`,money(expectedB.closing.get(a.key)!),money(signedSide(out.closing,out.closing_side)),errors.journal_to_ledger);
      comparison(`ledger movement totals ${a.code}`,{total_debit:expectedB.rows.get(a.key)![2],total_credit:expectedB.rows.get(a.key)![3]},{total_debit:out.total_debit,total_credit:out.total_credit},errors.journal_to_ledger);comparison(`ledger same selected range ${a.code}`,{from,to,mode:'raw'},{from:out.from,to:out.to,mode:out.mode},errors.journal_to_ledger);
    }
    for(const a of CHART){const row=tb.rows.find((r:any)=>r.account_id===ids.get(a.key));comparison(`TB ${a.code} metadata/columns`,{account_id:ids.get(a.key),code:a.code,name:a.name,classification:a.classification,is_group:a.group,values:expectedB.rows.get(a.key)},row?{account_id:row.account_id,code:row.code,name:row.name,classification:row.classification,is_group:row.is_group,values:COLUMN_NAMES.map(k=>(row as any)[k])}:null,errors.ledger_to_trial_balance);}
    comparison('TB same range and year identity',{from,to,mode:'raw',year_id:expectedYearId},{from:tb.from,to:tb.to,mode:tb.mode,year_id:tb.year?.id},errors.ledger_to_trial_balance);
    comparison('implemented statements same range and year identity',{income:{from,to,year_id:expectedYearId},bs:{to,year_id:expectedYearId},equity:{from,to,year_id:expectedYearId}},{income:{from:income.from,to:income.to,year_id:income.year.id},bs:{to:bs.to,year_id:bs.year.id},equity:{from:equity.from,to:equity.to,year_id:equity.year.id}},errors.trial_balance_to_statement);
    comparison('TB leaf totals without parent doubling',expectedB.totals,COLUMN_NAMES.map(k=>(tb.totals as any)[k]),errors.ledger_to_trial_balance);
    const memberships=(aa:any[])=>aa.map(a=>({account_id:ids.get(a.key),code:BY_KEY.get(a.key)!.code,name:BY_KEY.get(a.key)!.name,amount:a.amount}));
    for(const [id,w] of expectedS.income){const got=income.lines.find((l:any)=>l.id===id);comparison(`income line ${id} and members`,{id,amount:w.amount,accounts:sorted(memberships(w.accounts))},{id:got?.id,amount:got?.amount,accounts:sorted(got?.accounts??[])},errors.trial_balance_to_statement);}
    for(const [id,w] of expectedS.bs){const got=[...bs.assets,...bs.liabilities,...bs.equity].find((l:any)=>l.id===id);comparison(`BS line ${id} and members`,{id,amount:w.amount,accounts:sorted(memberships(w.accounts))},{id:got?.id,amount:got?.amount,accounts:sorted(got?.accounts??[])},errors.trial_balance_to_statement);}
    comparison('equity component movements and closing bridge',expectedS.equityComponents,equity.components.map((x:any)=>Object.fromEntries(Object.keys(expectedS.equityComponents[0]).map(k=>[k,x[k]]))),errors.trial_balance_to_statement);
    comparison('income totals from independent declared events',expectedS.incomeTotals,income.totals,errors.trial_balance_to_statement);comparison('BS totals from independent declared events',expectedS.bsTotals,bs.totals,errors.trial_balance_to_statement);comparison('equity totals from independent components',expectedS.eqTotals,equity.totals,errors.trial_balance_to_statement);
    comparison('all implemented statement issues',{income:[],bs:[],equity:[]},{income:income.issues,bs:bs.issues,equity:equity.issues},errors.trial_balance_to_statement);
    if(draftId){const d=source.drafts.find(d=>d.id===draftId);comparison('same draft company/date/reference',{company_id:c.companyId,date:'2026-02-04',reference:'CY-DRAFT-SALE'},{company_id:d?.company_id,date:d?.date,reference:d?.reference},errors.draft_to_same_posted_entry);comparison('same draft state/link',postedDraftId?{status:'posted',entry_id:postedDraftId}:{status:'draft',entry_id:null},{status:d?.status,entry_id:d?.entry_id},errors.draft_to_same_posted_entry);if(postedDraftId)comparison('entry points back to original draft',draftId,source.entries.find(e=>e.id===postedDraftId)?.draft_id,errors.draft_to_same_posted_entry);}
    const traces=source.lines.map(l=>{
      const a=CHART.find(a=>ids.get(a.key)===l.account_id)!;const out=ledgerOutputs.find(o=>o.key===a.key)!.output;const row=tb.rows.find(r=>r.account_id===l.account_id);const inRange=l.date>=from&&l.date<=to;
      const matches=out.lines.filter((m:any)=>m.entry_id===l.entry_id&&m.number===l.entry_number&&m.date===l.date&&m.debit===l.debit&&m.credit===l.credit);
      const identityMatches=matches.filter((m:any)=>m.line_id===l.id&&m.line_no===l.line_no);
      if(inRange){
        comparison(`source line ${l.id} uniquely joins ledger row`,1,matches.length,errors.journal_to_ledger);
        comparison(`Stage3A source line ${l.id} exposes the same stored identity and number`,{line_id:l.id,line_no:l.line_no},{line_id:matches[0]?.line_id??null,line_no:matches[0]?.line_no??null},errors.journal_to_ledger);
        comparison(`Stage3A source line ${l.id} has one exact identity movement`,1,identityMatches.length,errors.journal_to_ledger);
      }
      const journalSigned=cents(l.debit)-cents(l.credit);let incomeBridge:any;
      if(a.closing!=='temporary')incomeBridge={included:false,reason:'permanent account: no income line'};
      else if(!inRange)incomeBridge={included:false,reason:'outside selected income period'};
      else if(l.purpose==='closing')incomeBridge={included:false,reason:'system closing excluded from income so period result stays intact'};
      else {const item=income.lines.find(x=>x.id===a.line)!;const member=item.accounts.find(x=>x.account_id===l.account_id);incomeBridge={included:true,item_id:item.id,item_name:item.name,item_amount:item.amount,member,contribution:money(journalSigned*(a.classification==='revenue'?-1n:1n))};if(expectedS.income.get(a.line!)!.accounts.some(x=>x.key===a.key))comparison(`income member source line ${l.id}`,true,Boolean(member),errors.trial_balance_to_statement);}
      const bsItemId=a.closing==='temporary'?(l.date<from?'prior_unclosed':'current_unclosed'):a.line!;const bsItem=[...bs.assets,...bs.liabilities,...bs.equity].find(x=>x.id===bsItemId)!;const bsMember='accounts'in bsItem?bsItem.accounts.find((x:any)=>x.account_id===l.account_id):undefined;
      const eqItemId=a.closing==='temporary'?'unclosed':a.classification==='equity'?a.line:null;const eqItem=eqItemId===null?null:equity.components.find(x=>String(x.id)===String(eqItemId));
      return {source:{journal_line_id:l.id,entry_id:l.entry_id,entry_number:l.entry_number,line_no:l.line_no,date:l.date,purpose:l.purpose,account_id:l.account_id,code:l.account_code,debit:l.debit,credit:l.credit},chart:{parent_id:ids.get(a.parent!),classification:a.classification,presentation:a.line?{type:'fixed',line:a.line}:null},ledger:{account_id:l.account_id,representation:inRange?'movement':'opening contribution',matching_movement_count:inRange?matches.length:0,movement:inRange?matches[0]??null:null,opening:out.opening,opening_side:out.opening_side,line_no_in_ledger_api:inRange&&matches.length>0?Object.hasOwn(matches[0],'line_no'):null,line_id_in_ledger_api:inRange&&matches.length>0?Object.hasOwn(matches[0],'line_id'):null,matching_line_identity_count:inRange?identityMatches.length:0,resolution:inRange?'Stage3A verifies actual line_id/line_no against the stored source once; original v2 unique entry/number/date/account/money join remains corroboration for this fixture. Repeated-account entries are additionally checked by S3A-TR01.':'Source line contributes to opening balance outside the selected movement period; no movement line identity is inferred.'},trial_balance:{account_id:row?.account_id,code:row?.code,opening_debit:row?.opening_debit,opening_credit:row?.opening_credit,debit:row?.debit,credit:row?.credit,closing_debit:row?.closing_debit,closing_credit:row?.closing_credit,contribution_class:l.date<from?'opening':'period movement'},income:incomeBridge,balance_sheet:{item_id:bsItemId,item:bsItem,member:bsMember??null,contribution:money(journalSigned*(a.classification==='asset'?1n:-1n)),temporary_derived_policy:a.closing==='temporary'?'derived result has no account-members array; independent account contributions reconcile its total':null},equity:{item_id:eqItemId,item:eqItem,contribution_bucket:l.date<from?'opening':l.purpose==='closing'?'closing_transfer':a.closing==='temporary'?'result':a.classification==='equity'?'contribution':null}};
    });
    const verdict=Object.fromEntries(bridgeNames.map(k=>[k,errors[k].length===0]));
    const report={kind:'connected_cycle_checkpoint',stage,scope:{company_id:c.companyId,company_code:source.company.code,actor_role:c.role,branch_scope:'all',from,to,year_id:expectedYearId,mode:'raw'},expected:{chart:expectedChart,journal_lines:expectedLines,trial_balance_rows:[...expectedB.rows],trial_balance_totals:expectedB.totals,income_lines:[...expectedS.income],balance_sheet_lines:[...expectedS.bs],equity_components:expectedS.equityComponents,income_totals:expectedS.incomeTotals,balance_sheet_totals:expectedS.bsTotals,equity_totals:expectedS.eqTotals},actual:{source,ledgers:ledgerOutputs,trial_balance:tb,income_statement:income,balance_sheet:bs,equity_changes:equity},trace:traces,bridge_verdict:verdict,mismatches:errors};checkpoints.push(report);record('CY-01',`connected cycle ${stage}`,report);
  }
  await captureStage('00-chart-and-empty-baseline');
  for(let i=0;i<4;i++){await post(c,input(EVENTS[i]));events.push(EVENTS[i]);await captureStage(['01-opening','02-credit-revenue','03-receipt','04-expense'][i]);}
  const d=await T(c,t=>J.saveDraft(t,c,input(EVENTS[4])));draftId=d.id;await captureStage('05-draft-no-financial-effect');
  const posted=await T(c,t=>J.postDraft(t,c,d.id,d.version));postedDraftId=posted.id;events.push(EVENTS[4]);await captureStage('06-same-draft-posted-and-linked');
  await T(c,t=>F.startReview(t,c,year));const cycle=await T(c,t=>RV.createCycle(t,c,{year_id:year,name:'مراجعة دورة متصلة',start_date:'2026-01-01',end_date:'2026-12-31'}));const batch=await T(c,t=>RV.createBatch(t,c,{cycle_id:cycle.id,name:'دفعة الدورة'}));
  await post(c,input(EVENTS[5],{batch_id:batch.id}));events.push(EVENTS[5]);await captureStage('07-adjustment');
  const token=await reauth(c,'year.close');const closed=await T(c,t=>CL.closeYear(t,c,{year_id:year,mode:'final',reason:'إقفال الدورة المتصلة',reauth:token,request_id:'CY-CLOSE'}),{serializable:true});events.push(EVENTS[6]);await captureStage('08-generated-final-closing');
  const nextYear=await T(c,t=>F.createYear(t,c,{start_date:'2027-01-01',end_date:'2027-12-31'}));await captureStage('09-following-year-derived-opening','2027-01-01','2027-01-31',nextYear.id);
  const verdicts=Object.fromEntries(bridgeNames.map(k=>[k,checkpoints.every(p=>p.bridge_verdict[k])]));
  record('CY-01','connected cycle completion and existing evidence boundaries',{kind:'connected_cycle_summary',phase_count:checkpoints.length,verdicts,draft_id:draftId,posted_draft_entry_id:postedDraftId,closing_entry_id:closed.entry?.id,closing_net:closed.net_result,financial_statements:['income_statement','balance_sheet','equity_changes'],cashflow:'not implemented in examined product; see CONNECTED_CYCLE_EXISTING_EVIDENCE.json exhaustive inventory',existing_supplementary_evidence:'FR-04 original v2 13f11503 retained as before-change evidence; FR-03/04 rerun in Stage3A output/results.'});
  check('CY-01','all five bridges of a single committed accounting cycle',{chart_to_journal:true,journal_to_ledger:true,ledger_to_trial_balance:true,trial_balance_to_statement:true,draft_to_same_posted_entry:true},verdicts);
});
