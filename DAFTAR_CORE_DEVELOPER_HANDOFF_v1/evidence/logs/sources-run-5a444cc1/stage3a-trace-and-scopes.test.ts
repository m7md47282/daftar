import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newCompany, T, inspect, lookup, post, employee, capture, record, check, http, buildApp, J, B, S, M } from './audit-helpers.ts';

// Constants in stage3a-trace-and-scopes-cases.json were calculated without any
// Daftar money or report function. Dynamic IDs only bind the observed source.
before(()=>setup('Stage3A limited repeated-account trace and two companies'));
after(teardown);
const r={from:'2026-01-01',to:'2026-12-31'};
const funds=async(c:any)=>({cash:await lookup(c,'110101'),capital:await lookup(c,'310101'),sales:await lookup(c,'410101'),expense:await lookup(c,'520101')});
const journal=(date:string,description:string,debit:number,credit:number,amount:string,extra:any={})=>({date,description,purpose:'normal',lines:[{account_id:debit,debit:amount},{account_id:credit,credit:amount}],...extra});
const branch=async(c:any,name:string)=> (await T(c,t=>M.createBranch(t,c,{name}))).id;
async function committed(c:any){return inspect(async t=>(await t.query(`select
  (select count(*)::int from journal_entries where company_id=$1) as entries,
  (select count(*)::int from journal_lines where company_id=$1) as lines,
  (select coalesce(sum(debit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as debit,
  (select coalesce(sum(credit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as credit,
  (select next from entry_sequences where company_id=$1) as next`,[c.companyId])).rows[0]);}

test('S3A-TR01 two same-account lines retain unique journal-to-ledger trace and reach TB and statements once',async()=>{
  const c=await newCompany({code:'S3ATR01'}),a=await funds(c);
  const saved=await post(c,{date:'2026-02-01',description:'سطران للحساب نفسه بمبالغ مختلفة',purpose:'normal',equity_class:'contribution',request_id:'s3a-trace-two-lines',
    lines:[{account_id:a.cash,debit:'6.40',description:'الجزء الأول'},{account_id:a.cash,debit:'3.60',description:'الجزء الثاني'},{account_id:a.capital,credit:'10.00'}]});
  const raw=await inspect(async t=>(await t.query('select id,entry_id,line_no,account_id,date,purpose,debit::text,credit::text from journal_lines where company_id=$1 and entry_id=$2 order by line_no',[c.companyId,saved.id])).rows);
  const journalDetail=await T(c,t=>J.getEntry(t,c,saved.id));
  const l=await T(c,t=>B.ledger(t,c,a.cash,r));
  const tb=await T(c,t=>B.trialBalance(t,c,r));
  const is=await T(c,t=>S.incomeStatement(t,c,r));
  const bs=await T(c,t=>S.balanceSheet(t,c,{to:r.to}));
  const eq=await T(c,t=>S.equityChanges(t,c,r));
  const got=l.lines.map((x:any)=>({line_no:x.line_no,line_id:x.line_id,entry_id:x.entry_id,number:x.number,date:x.date,purpose:x.purpose,debit:x.debit,credit:x.credit,balance:x.balance,balance_side:x.balance_side}));
  const wanted=raw.slice(0,2).map((x:any,i:number)=>({line_no:i+1,line_id:x.id,entry_id:saved.id,number:saved.number,date:'2026-02-01',purpose:'normal',debit:i===0?'6.40':'3.60',credit:'0.00',balance:i===0?'6.40':'10.00',balance_side:'مدين'}));
  record('S3A-TR01','independent per-line source bridge with repeated account',{kind:'oracle',independent_amount_constants:['6.40','3.60','10.00'],after_commit_source:raw,journal_detail:journalDetail,ledger_lines:got,expected_ledger_lines:wanted});
  check('S3A-TR01','two distinct stored line identities and exact movement ordering',{unique:true,source_line_numbers:[1,2,3],ledger_lines:wanted},{unique:new Set(raw.map((x:any)=>x.id)).size===3,source_line_numbers:raw.map((x:any)=>x.line_no),ledger_lines:got});
  check('S3A-TR01','journal detail exposes exactly the same stored financial lines',raw.map((x:any)=>({id:x.id,line_no:x.line_no,account_id:x.account_id,debit:x.debit,credit:x.credit})),journalDetail.lines.map((x:any)=>({id:x.id,line_no:x.line_no,account_id:x.account_id,debit:x.debit,credit:x.credit})));
  const cash=tb.rows.find((x:any)=>x.account_id===a.cash),cap=tb.rows.find((x:any)=>x.account_id===a.capital);
  check('S3A-TR01','the two cash lines aggregate exactly once through all implemented statements',
    {cash_debit:'10.00',cash_closing:'10.00',capital_credit:'10.00',capital_closing:'10.00',tb_debit:'10.00',tb_credit:'10.00',ledger_debit:'10.00',ledger_closing:'10.00',income:'0.00',assets:'10.00',liabilities:'0.00',equity:'10.00',equity_changes:'10.00',balanced:true},
    {cash_debit:cash.debit,cash_closing:cash.closing_debit,capital_credit:cap.credit,capital_closing:cap.closing_credit,tb_debit:tb.totals.debit,tb_credit:tb.totals.credit,ledger_debit:l.total_debit,ledger_closing:l.closing,income:is.totals.net_result,assets:bs.totals.assets,liabilities:bs.totals.liabilities,equity:bs.totals.equity,equity_changes:eq.totals.closing,balanced:tb.balanced&&bs.balanced});
});

test('S3A-TR02 independent companies and current employee/manager scopes keep exact operations isolated',async()=>{
  const a=await newCompany({code:'S3ATR02A'}),b=await newCompany({code:'S3ATR02B'}),aa=await funds(a),ba=await funds(b);
  const a1=await branch(a,'الفرع A1'),a2=await branch(a,'الفرع A2'),b1=await branch(b,'الفرع B1');
  const ae=await employee(a,a1),be=await employee(b,b1);
  const aOpen=journal('2026-01-01','افتتاح A مستقل',aa.cash,aa.capital,'100.00',{purpose:'opening',equity_class:'contribution',branch_id:a1,request_id:'same-key-independent-companies'});
  const bOpen=journal('2026-01-01','افتتاح B مستقل',ba.cash,ba.capital,'200.00',{purpose:'opening',equity_class:'contribution',branch_id:b1,request_id:'same-key-independent-companies'});
  const ao=await post(a,aOpen),bo=await post(b,bOpen);
  assert.notEqual(ao.id,bo.id);
  assert.equal((await post(a,aOpen)).id,ao.id);assert.equal((await post(b,bOpen)).id,bo.id);
  await post(ae,journal('2026-02-01','إيراد A1',aa.cash,aa.sales,'17.11',{branch_id:a1}));
  await post(a,journal('2026-02-02','إيراد A2',aa.cash,aa.sales,'33.25',{branch_id:a2}));
  await post(be,journal('2026-02-01','مصروف B1',ba.expense,ba.cash,'7.03',{branch_id:b1}));
  const beforeB=await committed(b),beforeA=await committed(a);
  const foreignAccount=await capture(()=>post(a,journal('2026-03-01','حساب B داخل A مرفوض',ba.cash,aa.sales,'9.99',{branch_id:a1})));
  const unauthorizedBranch=await capture(()=>post(ae,journal('2026-03-01','موظف A1 يحاول A2',aa.cash,aa.sales,'9.99',{branch_id:a2})));
  const probe=async(c:any,cash:number,br?:number)=>T(c,async t=>{
    const scope={...r,...(br?{branch_id:br}:{})};
    const l=await B.ledger(t,c,cash,scope),tb=await B.trialBalance(t,c,scope),is=await S.incomeStatement(t,c,scope),bs=await S.balanceSheet(t,c,{to:r.to,...(br?{branch_id:br}:{})});
    const row=tb.rows.find((x:any)=>x.account_id===cash);
    return {ledger:l.closing,tb:row.closing_debit,assets:bs.totals.assets,income:is.totals.net_result};
  });
  const app=await buildApp();let ah:any,bh:any,foreignHttp:any;
  try {
    ah=await http(app,ae,'GET',`/api/books/ledger?account_id=${aa.cash}&from=${r.from}&to=${r.to}&branch_id=${a1}`);
    bh=await http(app,be,'GET',`/api/books/ledger?account_id=${ba.cash}&from=${r.from}&to=${r.to}&branch_id=${b1}`);
    foreignHttp=await http(app,ae,'GET',`/api/books/ledger?account_id=${ba.cash}&from=${r.from}&to=${r.to}`);
  } finally {await app.close();}
  const values={a_manager:await probe(a,aa.cash),a_employee:await probe(ae,aa.cash,a1),b_manager:await probe(b,ba.cash),b_employee:await probe(be,ba.cash,b1)};
  record('S3A-TR02','two company independent signed-amount oracle and existing branch policy',{kind:'oracle',expected:{A:{opening:'100.00',sales_A1:'17.11',sales_A2:'33.25'},B:{opening:'200.00',expense:'7.03'}},actual:values,after_commit_A:await committed(a),after_commit_B:await committed(b),rejections:{foreign_account:foreignAccount,employee_other_branch:unauthorizedBranch},http:{a:ah.statusCode,b:bh.statusCode,foreign:foreignHttp.statusCode},policy_limit:'Tests existing single authorized employee branch and manager company scope. Does not decide multi-branch entry policy or artifact-sharing/final branch approval policy.'});
  check('S3A-TR02','companies and authorized scopes produce independently calculated results',
    {a_manager:{ledger:'150.36',tb:'150.36',assets:'150.36',income:'50.36'},a_employee:{ledger:'117.11',tb:'117.11',assets:'117.11',income:'17.11'},b_manager:{ledger:'192.97',tb:'192.97',assets:'192.97',income:'-7.03'},b_employee:{ledger:'192.97',tb:'192.97',assets:'192.97',income:'-7.03'}},values);
  check('S3A-TR02','cross company and existing employee branch authorization refusals are atomic',{foreign_account:true,employee_other_branch:true,A:beforeA,B:beforeB,http:[200,200,404],http_balances:['117.11','192.97']},{foreign_account:foreignAccount.rejected,employee_other_branch:unauthorizedBranch.rejected,A:await committed(a),B:await committed(b),http:[ah.statusCode,bh.statusCode,foreignHttp.statusCode],http_balances:[ah.statusCode===200?ah.json().closing:null,bh.statusCode===200?bh.json().closing:null]});
});

test('S3A-TR03 actual draft author stays distinct from authenticated poster',async()=>{
  const c=await newCompany({code:'S3ATR03'}),a=await funds(c),br=await branch(c,'فرع مؤلف المسودة'),e=await employee(c,br);
  const d=await T(e,t=>J.saveDraft(t,e,journal('2026-02-01','مؤلف موظف ومرحل مدير',a.cash,a.capital,'12.10',{branch_id:br})));
  const p=await T(c,t=>J.postDraft(t,c,d.id,d.version));
  const raw=await inspect(async t=>(await t.query('select created_by,created_by_name,posted_by,posted_by_name,draft_id from journal_entries where company_id=$1 and id=$2',[c.companyId,p.id])).rows[0]);
  record('S3A-TR03','trusted draft provenance obtained from stored draft',{kind:'observation',stored_header:raw,draft_id:d.id,draft_author_user_id:e.userId,poster_user_id:c.userId});
  check('S3A-TR03','a legitimate different author is preserved while the posting actor is authenticated',{created_by:e.userId,created_by_name:e.userName,posted_by:c.userId,posted_by_name:c.userName,draft_id:d.id},raw);
  check('S3A-TR03','draft posts exactly once with expected independent amount',{entries:1,lines:2,debit:'12.10',credit:'12.10',next:2},await committed(c));
});
