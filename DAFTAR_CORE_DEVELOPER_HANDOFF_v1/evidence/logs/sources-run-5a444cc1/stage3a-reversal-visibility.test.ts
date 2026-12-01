import {before,after,test} from 'node:test';
import {setup,teardown,newCompany,T,inspect,lookup,employee,capture,check,record,post,J,B,M} from './audit-helpers.ts';
before(()=>setup('Stage3A RLS partial reversal'));
after(teardown);
async function state(c:any){return inspect(async t=>(await t.query(`select
  (select count(*)::int from journal_entries where company_id=$1) as entries,
  (select count(*)::int from journal_lines where company_id=$1) as lines,
  (select coalesce(sum(debit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as debit,
  (select coalesce(sum(credit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as credit,
  (select next from entry_sequences where company_id=$1) as next,
  (select book_version from companies where id=$1) as book_version,
  (select count(*)::int from audit_log where company_id=$1) as audit_count`,[c.companyId])).rows[0]);}
test('S3A-R02-01 a balanced visible subset cannot masquerade as a complete linked reversal',async()=>{
  const c=await newCompany({code:'S3AR0201'}),cash=await lookup(c,'110101'),capital=await lookup(c,'310101');
  const a=(await T(c,t=>M.createBranch(t,c,{name:'فرع عكس A'}))).id,b=(await T(c,t=>M.createBranch(t,c,{name:'فرع عكس B'}))).id,e=await employee(c,a);
  const orig=await post(c,{date:'2026-02-01',description:'قيد الشركة له مجموعتان متوازنتان',purpose:'normal',branch_id:a,
    lines:[{account_id:cash,debit:'6.00',branch_id:a},{account_id:capital,credit:'6.00',branch_id:a},{account_id:cash,debit:'4.00',branch_id:b},{account_id:capital,credit:'4.00',branch_id:b}]});
  const visible=await T(e,t=>J.getEntry(t,e,orig.id));
  check('S3A-R02-01','precondition is two visible balanced lines, not an unbalanced subset',{visible_lines:2,visible_total:'6.00',visible_branches:[a,a]},{visible_lines:visible.lines.length,visible_total:visible.total,visible_branches:visible.lines.map((l:any)=>l.branch_id)});
  const d=await T(e,t=>J.reverseEntry(t,e,orig.id,'2026-02-02'));
  const beforePost=await state(c);
  const rejected=await capture(()=>T(e,t=>J.postDraft(t,e,d.id,d.version)));
  const afterPost=await state(c);
  const draftAfter=await inspect(async t=>(await t.query('select status,entry_id,version from drafts where id=$1',[d.id])).rows[0]);
  record('S3A-R02-01','complete linked reversal guard with limited RLS visibility',{kind:'observation',original:orig,employee_visible:visible,draft_id:d.id,partial_post:rejected,before_post:beforePost,after_post:afterPost,role:'Actual employee application transaction; observer connection reads committed state only.',policy_limit:'Existing manager multi-branch entry behavior is exercised without deciding whether it should remain allowed. No foreign branch amounts are exposed to employee.'});
  check('S3A-R02-01','partial but balanced reverse is refused and leaves the entire committed financial state unchanged',{rejected:true,state:beforePost,draft:{status:'draft',entry_id:null,version:d.version}},{rejected:rejected.rejected,state:afterPost,draft:draftAfter});
  const full=await T(c,t=>J.reverseAndPost(t,c,orig.id,'2026-02-03','عكس مدير كامل لكل الأبعاد','S3AR0201-full'));
  const mirror=full.lines.map((l:any)=>({account_id:l.account_id,branch_id:l.branch_id,party_id:l.party_id,cost_center_id:l.cost_center_id,debit:l.debit,credit:l.credit}));
  const want=orig.lines.map((l:any)=>({account_id:l.account_id,branch_id:l.branch_id,party_id:l.party_id,cost_center_id:l.cost_center_id,debit:l.credit,credit:l.debit}));
  const balanceA=await T(e,t=>B.ledger(t,e,cash,{from:'2026-01-01',to:'2026-12-31',branch_id:a}));
  const balanceAll=await T(c,t=>B.ledger(t,c,cash,{from:'2026-01-01',to:'2026-12-31'}));
  check('S3A-R02-01','manager full dimensional mirror remains valid and clears both known scopes',{total:'10.00',line_count:4,mirror:want,employee_cash:'0.00',company_cash:'0.00'},{total:full.total,line_count:full.lines.length,mirror,employee_cash:balanceA.closing,company_cash:balanceAll.closing});
});
