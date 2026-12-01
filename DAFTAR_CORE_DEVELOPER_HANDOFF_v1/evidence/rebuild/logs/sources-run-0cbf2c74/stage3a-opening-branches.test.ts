import {before,after,test} from 'node:test';
import {setup,teardown,newCompany,T,inspect,lookup,employee,post,capture,check,record,J,B,M} from './audit-helpers.ts';
before(()=>setup('Stage3A company-wide opening across RLS-hidden branches'));
after(teardown);
async function physical(c:any){return inspect(async t=>(await t.query(`select
  (select count(*)::int from journal_entries where company_id=$1) as entries,
  (select count(*)::int from journal_entries where company_id=$1 and purpose='opening') as openings,
  (select count(*)::int from journal_lines where company_id=$1) as lines,
  (select coalesce(sum(debit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as debit,
  (select coalesce(sum(credit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as credit,
  (select next from entry_sequences where company_id=$1) as next,
  (select book_version from companies where id=$1) as book_version,
  (select count(*)::int from audit_log where company_id=$1) as audit_count`,[c.companyId])).rows[0]);}
test('S3A-R01-07 one company opening holds when another branch cannot see the first opening through RLS',async()=>{
  const c=await newCompany({code:'S3AOPENBRANCHES'}),cash=await lookup(c,'110101'),capital=await lookup(c,'310101');
  const branchA=(await T(c,t=>M.createBranch(t,c,{name:'فرع الافتتاح A'}))).id,branchB=(await T(c,t=>M.createBranch(t,c,{name:'فرع الافتتاح B'}))).id;
  const a=await employee(c,branchA),b=await employee(c,branchB);
  const input=(branch_id:number,amount:string,request_id:string,purpose='opening')=>({date:'2026-01-01',description:'افتتاح تأسيسي شركة واحدة عبر الفروع',purpose,branch_id,request_id,
    ...(purpose==='opening'?{equity_class:'contribution'}:{}),lines:[{account_id:cash,debit:amount},{account_id:capital,credit:amount}]});
  const accepted=await post(a,input(branchA,'100.00','S3A-opening-branch-A'));
  const before=await physical(c);
  const visible=(await T(b,t=>t.query("select count(*)::int as n from journal_entries where company_id=$1 and purpose='opening'",[c.companyId]))).rows[0].n;
  check('S3A-R01-07','precondition is a real committed opening invisible to the other branch employee',{accepted_total:'100.00',physical_openings:1,branch_B_visible_openings:0},{accepted_total:accepted.total,physical_openings:before.openings,branch_B_visible_openings:visible});
  let serviceOpeningLookupRows:number|null=null;
  const second=await capture(()=>T(b,async t=>{
    const real=t.query.bind(t);
    t.query=async(sql:any,...params:any[])=>{
      const answer=await real(sql,...params);
      if(typeof sql==='string'&&/select 1 from journal_entries where company_id = \$1 and purpose = 'opening' limit 1/.test(sql))serviceOpeningLookupRows=answer.rows.length;
      return answer;
    };
    try{return await J.postEntry(t,b,input(branchB,'200.00','S3A-opening-branch-B'));}
    finally{t.query=real;}
  }));
  const after=await physical(c);
  const index=await inspect(async t=>(await t.query("select indexdef from pg_indexes where schemaname='public' and tablename='journal_entries' and indexname='one_company_opening'")).rows[0]);
  record('S3A-R01-07','database company opening guard operates across filtered header reads',{kind:'observation',actual_company_id:c.companyId,employee_branches:{A:branchA,B:branchB},branch_B_visible_openings:visible,real_service_opening_lookup_rows:serviceOpeningLookupRows,attempt:second,before,after,index,
    attempted_write_role:'Actual employee service transaction using non-superuser app role and genuine own-branch GUC scope.',observer:'Separate read-only observer after commit; physical counts do not claim foreign-branch user read access.',concurrency_evidence:'CC-03 independently covers two concurrent distinct opening identities; this case fills the RLS-hidden cross-branch sequential guarantee without rerunning that schedule.'});
  check('S3A-R01-07','company-wide DB uniqueness prevents a second hidden opening and leaves all committed financial state unchanged',{rejected:true,sqlstate:'23505',service_lookup_rows:0,state:before},{rejected:second.rejected,sqlstate:second.code,service_lookup_rows:serviceOpeningLookupRows,state:after});
  // Same B employee, same company/branch/period/accounts remains legitimately
  // authorized for a normal entry. Rejection is not a fabricated branch policy.
  const positive=await post(b,input(branchB,'17.00','S3A-normal-branch-B','normal'));
  const l=await T(b,t=>B.ledger(t,b,cash,{from:'2026-01-01',to:'2026-12-31',branch_id:branchB}));
  const final=await physical(c);
  check('S3A-R01-07','own-branch positive posting remains available without creating another opening',{positive_total:'17.00',branch_B_cash:'17.00',entries:2,openings:1,lines:4,debit:'117.00',credit:'117.00',next:3},{positive_total:positive.total,branch_B_cash:l.closing,entries:final.entries,openings:final.openings,lines:final.lines,debit:final.debit,credit:final.credit,next:final.next});
});
