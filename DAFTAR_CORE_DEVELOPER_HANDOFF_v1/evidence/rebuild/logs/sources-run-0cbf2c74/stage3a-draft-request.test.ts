import { before, after, test } from 'node:test';
import { setup,teardown,newCompany,T,inspect,lookup,capture,record,check,J } from './audit-helpers.ts';
before(()=>setup('Stage3A draft request identity'));
after(teardown);
async function state(c:any){return inspect(async t=>({
  drafts:(await t.query('select id,status,version,entry_id,description,request_id from drafts where company_id=$1 order by id',[c.companyId])).rows,
  finance:(await t.query(`select (select count(*)::int from journal_entries where company_id=$1) as entries,
    (select count(*)::int from journal_lines where company_id=$1) as lines,
    (select coalesce(sum(debit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as debit,
    (select coalesce(sum(credit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as credit,
    (select next from entry_sequences where company_id=$1) as next`,[c.companyId])).rows[0],
  audit_count:(await t.query('select count(*)::int as n from audit_log where company_id=$1',[c.companyId])).rows[0].n
}));}
test('S3A-ID01 same draft identity replays once, conflicting content is refused, equal amounts with distinct identities remain legitimate',async()=>{
  const c=await newCompany({code:'S3AID01'}),cash=await lookup(c,'110101'),capital=await lookup(c,'310101');
  const base={date:'2026-02-01',description:'مسودة بهوية ومحتوى ثابتين',purpose:'normal',request_id:'draft-request-identity-one',lines:[{account_id:cash,debit:'8.17'},{account_id:capital,credit:'8.17'}]};
  const one=await T(c,t=>J.saveDraft(t,c,base));
  const initial=await state(c),retry=await T(c,t=>J.saveDraft(t,c,base)),afterRetry=await state(c);
  check('S3A-ID01','same content replays the same draft without a version or audit write',{same_id:true,same_version:true,state:initial},{same_id:retry.id===one.id,same_version:retry.version===one.version,state:afterRetry});
  const conflict=await capture(()=>T(c,t=>J.saveDraft(t,c,{...base,description:'محتوى مختلف بهوية واحدة'})));
  check('S3A-ID01','conflicting identity cannot edit or return misleading success',{rejected:true,status:409,state:initial},{rejected:conflict.rejected,status:conflict.status,state:await state(c)});
  const two=await T(c,t=>J.saveDraft(t,c,{...base,request_id:'draft-request-identity-two'}));
  const p1=await T(c,t=>J.postDraft(t,c,one.id,one.version)),p2=await T(c,t=>J.postDraft(t,c,two.id,two.version));
  const replayPosted=await T(c,t=>J.saveDraft(t,c,base));
  const postingRetry=await T(c,t=>J.postDraft(t,c,one.id));
  const final=await state(c);
  record('S3A-ID01','independent draft identity evidence',{kind:'observation',initial,conflict,after_retry:afterRetry,final,posted_replay:{draft_id:replayPosted.id,status:replayPosted.status,entry_id:replayPosted.entry_id},first_entry:p1.id,second_entry:p2.id,posting_retry_entry:postingRetry.id});
  check('S3A-ID01','equal money is not an identity; distinct legitimate requests post twice and each retry retrieves its own reference',
    {distinct_drafts:true,distinct_entries:true,posted_replay_same_draft:true,posted_replay_status:'posted',posted_replay_entry:p1.id,post_retry_entry:p1.id,finance:{entries:2,lines:4,debit:'16.34',credit:'16.34',next:3}},
    {distinct_drafts:one.id!==two.id,distinct_entries:p1.id!==p2.id,posted_replay_same_draft:replayPosted.id===one.id,posted_replay_status:replayPosted.status,posted_replay_entry:replayPosted.entry_id,post_retry_entry:postingRetry.id,finance:final.finance});
});
