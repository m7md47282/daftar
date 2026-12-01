import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { test, before, after } from 'node:test';
const ROOT=process.env.DAFTAR_SOURCE_ROOT;
const OUT=process.env.DAFTAR_EVIDENCE_ROOT;
if(!ROOT||!OUT)throw new Error('R08 requires explicit DAFTAR_SOURCE_ROOT and DAFTAR_EVIDENCE_ROOT from the portable acceptance runner');
const runId=process.env.AUDIT_RUN_ID!;
const container=process.env.AUDIT_CONTAINER_NAME!;
if(process.env.AUDIT_ISOLATED_CLUSTER!=='daftar-core-developer-handoff-v1' ||
   !process.env.PG_HOST?.startsWith(OUT+'/runtime/') || !/^[a-z0-9]+$/.test(runId??'') ||
   !container?.startsWith('daftar-core-handoff-') || !process.env.AUDIT_FIXTURE_PASSWORD)
  throw new Error('R08 safety guard: new handoff network-disabled cluster only');
const {adminPool,pool}=await import(ROOT+'/server/src/db/pools.ts');
const {migrateDatabase,schemaIdentity,legacyPreflight,migrationsDirectory,digest}=await import(ROOT+'/server/src/db/migrations.ts');
const {ensureDatabase}=await import(ROOT+'/server/src/db/bootstrap.ts');
const env=(await import(ROOT+'/server/src/env.ts')).env;
const i=(s:string)=>'"'+s.replaceAll('"','""')+'"';
const lit=(s:string)=>"'"+s.replaceAll("'","''")+"'";
const runtime=join(OUT,'runtime',runId,'r08');mkdirSync(runtime,{recursive:true});
const evidence:any={suite:'E-final-populated-upgrade-restore',run_id:runId,baseline_commit:'bac2a7d6a571e443b452a730a70028a222d1d08c',cases:[],limits:[
  'Only generated fixtures in a fresh independent PostgreSQL cluster; no production upgrade.',
  'Binary backups and byte-level attachment copies remain private runtime files and are excluded from delivery; commands, hashes and assertions are included.',
  'Restore restores database objects/ACLs using the same separately verified existing test roles, not a whole-cluster role recreation.',
  'Past unknown authors, account changes or already omitted equity-source issues cannot be invented or inferred from current stored content.'
]};
const attachmentBytes=Buffer.from('FAKE-R08-AUDIT-ATTACHMENT\n'.repeat(6)).subarray(0,128);
assert.equal(attachmentBytes.length,128);
const attachmentSource=join(runtime,'source-attachments','fake-r08','key');
const attachmentBackup=join(runtime,'backup-attachments','fake-r08','key');
mkdirSync(join(runtime,'source-attachments','fake-r08'),{recursive:true});
mkdirSync(join(runtime,'backup-attachments','fake-r08'),{recursive:true});
writeFileSync(attachmentSource,attachmentBytes);copyFileSync(attachmentSource,attachmentBackup);
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
function record(id:string,data:any){evidence.cases.push({id,...data});mkdirSync(join(OUT,'results'),{recursive:true});writeFileSync(join(OUT,'results',`upgrade-restore-${runId}.json`),JSON.stringify(evidence,null,2)+'\n');}
async function withDb<T>(name:string,fn:(p:any)=>Promise<T>):Promise<T>{const p=adminPool(name);try{return await fn(p);}finally{await p.end();}}
async function create(name:string){await withDb('postgres',p=>p.query('create database '+i(name)));}
const old=`s3a_r08_${runId}_old`, restored=`s3a_r08_${runId}_restored`;
const backup=join(runtime,'populated-baseline.dump');
let beforeState:any, oldSchema:any, rolesHash:string;
function docker(args:string[],input?:Buffer){
  const childEnv={...process.env,PGPASSWORD:env.pgAdminPassword};
  for(const k of ['DOCKER_HOST','DOCKER_CONTEXT','DOCKER_TLS','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH'])delete childEnv[k];
  return execFileSync('docker',['--host=unix:///var/run/docker.sock','exec','-i','-e','PGPASSWORD',container,...args],
    {env:childEnv,input,maxBuffer:16*1024*1024,timeout:45000});
}
async function canonical(name:string,columns?:Record<string,string[]>){return withDb(name,async p=>{
  const {rows:tables}=await p.query(`select tablename from pg_tables where schemaname='public' and tablename<>'schema_migrations' order by tablename`);
  const result:any={tables:{},sequences:{},column_projection:{}};
  for(const {tablename:t} of tables){
    let cols=columns?.[t];
    if(!cols)cols=(await p.query(`select column_name from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position`,[t])).rows.map((r:any)=>r.column_name);
    if(columns&&!columns[t])continue;
    result.column_projection[t]=cols;
    const {rows}=await p.query(`select row_to_json(x)::text as v from (select ${cols!.map(i).join(',')} from ${i(t)}) x order by row_to_json(x)::text`);
    result.tables[t]={rows:rows.length,sha256:hash(rows.map((r:any)=>r.v).join('\n'))};
  }
  const {rows:seqs}=await p.query(`select sequencename from pg_sequences where schemaname='public' order by sequencename`);
  for(const {sequencename:s} of seqs){
    if(columns){const owner=(await p.query(`select t.relname from pg_depend d join pg_class t on t.oid=d.refobjid where d.objid=$1::regclass and d.deptype in ('a','i')`,['public.'+s])).rows[0];if(!owner||!columns[owner.relname])continue;}
    const {rows:[v]}=await p.query('select last_value::text,is_called from '+i(s));result.sequences[s]=v;}
  result.financial=(await p.query(`select company_id,count(*)::int lines,sum(debit)::text debit,sum(credit)::text credit from journal_lines group by company_id order by company_id`)).rows;
  result.hash=hash(JSON.stringify({tables:result.tables,sequences:result.sequences,financial:result.financial}));
  return result;
});}
async function privilegeIdentity(name:string){return withDb(name,async p=>{
  const {rows}=await p.query(`select c.relname,c.relrowsecurity,c.relforcerowsecurity,
    has_table_privilege($1,c.oid,'SELECT') s,has_table_privilege($1,c.oid,'INSERT') ins,
    has_table_privilege($1,c.oid,'UPDATE') u,has_table_privilege($1,c.oid,'DELETE') d,
    has_table_privilege($1,c.oid,'TRUNCATE') tr,has_table_privilege($1,c.oid,'TRIGGER') tg,
    pg_get_userbyid(c.relowner) owner
    from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and c.relname<>'schema_migrations' order by c.relname`,[env.pgAppUser]);
  return {sha256:hash(JSON.stringify(rows)),tables:rows};
});}
async function expectBlocked(fn:()=>Promise<any>,reason:string){let e:any;try{await fn();}catch(error){e=error;}assert(e,'must reject');assert.equal(e.code,'MIGRATION_BLOCKED');assert.equal(e.report.reason,reason);return e.report;}
async function seed(name:string){await withDb(name,async p=>{
  await p.query(readFileSync(join(migrationsDirectory,'0000-baseline.sql'),'utf8'));
  await p.query(`grant usage on schema public to ${i(env.pgAppUser)}; grant select,insert,update,delete on all tables in schema public to ${i(env.pgAppUser)};grant usage,select on all sequences in schema public to ${i(env.pgAppUser)}`);
  await p.query(`insert into users(id,username,password_hash,full_name,is_platform_admin) values(1,'r08_fixture', $1,'مستخدم وهمي تاريخي',true)`,[hash(process.env.AUDIT_FIXTURE_PASSWORD!)]);
  await p.query(`insert into companies(id,code,name,chart_state,chart_start_date,created_by,book_version) values
    (1,'R08-A','شركة ترقية وهمية أ','manual','2026-01-01',1,7),(2,'R08-B','شركة ترقية وهمية ب','manual','2026-01-01',1,3);
    insert into memberships(company_id,user_id,role) values(1,1,'manager'),(2,1,'manager');
    insert into branches(id,company_id,name) values(1,1,'فرع أ'),(2,2,'فرع ب');
    insert into accounts(id,company_id,classification,is_group,nature,closing,start_date) values
      (1,1,'asset',false,'debit','permanent','2026-01-01'),(2,1,'equity',false,'credit','permanent','2026-01-01'),
      (3,1,'revenue',false,'credit','temporary','2026-01-01'),(4,2,'asset',false,'debit','permanent','2026-01-01'),(5,2,'equity',false,'credit','permanent','2026-01-01');
    insert into account_definitions(company_id,account_id,code,name,valid_from,valid_to,presentation) values
      (1,1,'101','نقد تاريخي أصلي','2026-01-01','2026-06-30','{"type":"fixed","line":1}'),
      (1,1,'101','نقد باسم لاحق','2026-07-01',null,'{"type":"fixed","line":1}'),
      (1,2,'301','رأس المال','2026-01-01',null,'{"type":"fixed","line":18}'),
      (1,3,'401','المبيعات','2026-01-01',null,'{"type":"fixed","line":101}'),
      (2,4,'101','نقد ب','2026-01-01',null,'{"type":"fixed","line":1}'),
      (2,5,'301','رأس مال ب','2026-01-01',null,'{"type":"fixed","line":18}');
    insert into account_codes(company_id,account_id,code) values(1,1,'101'),(1,2,'301'),(1,3,'401'),(2,4,'101'),(2,5,'301');
    update companies set result_account_id=case id when 1 then 2 else 5 end;
    insert into fiscal_years(id,company_id,name,start_date,end_date) values(1,1,'2026','2026-01-01','2026-12-31'),(2,2,'2026','2026-01-01','2026-12-31');
    insert into periods(company_id,year_id,start_date,end_date) values(1,1,'2026-01-01','2026-12-31'),(2,2,'2026-01-01','2026-12-31');
    insert into parties(id,company_id,kind,name,branch_id) values(1,1,'customer','طرف تاريخي أ',1),(2,2,'supplier','طرف ب',2);
    insert into cost_centers(id,company_id,name) values(1,1,'مركز أ'),(2,2,'مركز ب');
    insert into drafts(id,company_id,date,description,lines,status,entry_id,created_by,updated_by) values
      (1,1,'2026-02-02','مسودة مرحلة ذات مؤلف أصلي','[{"account_id":1,"debit":"25.35","party_id":1},{"account_id":3,"credit":"25.35"}]','posted',null,1,1),
      (2,1,'2026-09-01','مسودة غير مؤثرة','[{"account_id":1,"debit":"7.00"},{"account_id":3,"credit":"7.00"}]','draft',null,1,1);
    insert into entry_sequences(company_id,next) values(1,5),(2,2);`);
  await p.query('begin');
  try{
    await p.query(`insert into journal_entries(id,company_id,number,date,year_id,description,purpose,created_by,created_by_name,posted_by,posted_by_name,branch_id,request_id,request_hash,draft_id,source_entry_id,reverses_entry_id) values
      (1,1,1,'2026-01-01',1,'افتتاح معروف','opening',null,null,1,'مرحل أصلي',1,null,null,null,null,null),
      (2,1,2,'2026-02-02',1,'بيع تاريخي','normal',1,'مؤلف أصلي',1,'مرحل أصلي',1,'fixture-sale','known-old-request-hash',1,null,null),
      (3,1,3,'2026-03-03',1,'عكس كامل موثق','normal',1,'مؤلف أصلي',1,'مرحل أصلي',1,null,null,null,2,2),
      (4,1,4,'2026-08-08',1,'حركة الاسم اللاحق','normal',1,'مؤلف أصلي',1,'مرحل أصلي',1,null,null,null,null,null),
      (5,2,1,'2026-01-01',2,'افتتاح مستقل ب','opening',1,'مؤلف ب',1,'مرحل ب',2,null,null,null,null,null);
    insert into journal_lines(company_id,entry_id,line_no,account_id,account_code,account_name,debit,credit,date,purpose,branch_id,party_id,cost_center_id) values
      (1,1,1,1,'101','نقد تاريخي أصلي',1000.01,0,'2026-01-01','opening',1,null,null),
      (1,1,2,2,'301','رأس المال',0,1000.01,'2026-01-01','opening',1,null,null),
      (1,2,1,1,'101','نقد تاريخي أصلي',25.35,0,'2026-02-02','normal',1,1,1),
      (1,2,2,3,'401','المبيعات',0,25.35,'2026-02-02','normal',1,null,null),
      (1,3,1,1,'101','نقد تاريخي أصلي',0,25.35,'2026-03-03','normal',1,1,1),
      (1,3,2,3,'401','المبيعات',25.35,0,'2026-03-03','normal',1,null,null),
      (1,4,1,1,'101','نقد باسم لاحق',10.10,0,'2026-08-08','normal',1,null,null),
      (1,4,2,3,'401','المبيعات',0,10.10,'2026-08-08','normal',1,null,null),
      (2,5,1,4,'101','نقد ب',55.55,0,'2026-01-01','opening',2,null,null),
      (2,5,2,5,'301','رأس مال ب',0,55.55,'2026-01-01','opening',2,null,null);
    update drafts set entry_id=2 where id=1;
    insert into audit_log(company_id,user_id,user_name,via,action,entity,entity_id,after) values(1,1,'مرحل أصلي','web','entry.post','journal_entry',2,'{"original":true}');
    insert into platform_audit(user_id,company_id,action,detail) values(1,1,'fixture.known','{"preserve":true}');
    insert into access_log(company_id,user_id,user_name,role,via,action) values(1,1,'مرحل أصلي','manager','web','fixture.read');
    insert into period_events(company_id,year_id,period_id,action,reason,user_id) values(1,1,1,'lock','سبب تاريخي معلوم',1);
    insert into attachments(company_id,draft_id,entry_id,filename,mime,size,sha256,storage_key,uploaded_by) values(1,1,2,'fixture.pdf','application/pdf',128,'${hash(attachmentBytes)}','fake-r08/key',1);`);
    await p.query('commit');
  }catch(e){await p.query('rollback');throw e;}
  const content={to:'2026-06-30',balanced:true,totals:{debit:'1000.01',credit:'1000.01'},historical_name:'نقد تاريخي أصلي'};
  const canon=JSON.stringify(content,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
  await p.query(`insert into report_snapshots(company_id,report_type,params,status,year_id,book_version,last_entry_id,profile_version,content,content_hash,issued_by,issued_by_name) values(1,'trial_balance','{"from":"2026-01-01","to":"2026-06-30"}','frozen',1,7,3,'fixture-historical',$1,$2,1,'مصدر أصلي')`,[content,hash(canon)]);
  // Explicit fixture IDs must not leave sequences behind; compare these exact
  // positions before/after upgrade and restore, not just the current MAX(id).
  const {rows:seqs}=await p.query(`select c.relname as table_name,a.attname as column_name,pg_get_serial_sequence('public.'||c.relname,a.attname) as sequence_name
    from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid where n.nspname='public' and a.attnum>0 and not a.attisdropped and c.relkind='r' and pg_get_serial_sequence('public.'||c.relname,a.attname) is not null`);
  for(const s of seqs)await p.query(`select setval($1,coalesce((select max(${i(s.column_name)}) from ${i(s.table_name)}),1),exists(select 1 from ${i(s.table_name)}))`,[s.sequence_name]);
});}
async function clone(name:string){await create(name);docker(['pg_restore','--exit-on-error','-h','/var/run/postgresql','-U',env.pgAdminUser,'-d',name],readFileSync(backup));}
before(async()=>{
  await withDb('postgres',async p=>{
    if(!(await p.query('select 1 from pg_roles where rolname=$1',[env.pgAppUser])).rowCount)
      await p.query(`create role ${i(env.pgAppUser)} login nosuperuser nocreatedb nocreaterole nobypassrls password ${lit(env.pgAppPassword)}`);
    const {rows}=await p.query('select rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,rolpassword from pg_authid where rolname=$1',[env.pgAppUser]);
    rolesHash=hash(JSON.stringify(rows)); // digest only; never save credential material
  });
  await create(old);await seed(old);
  oldSchema=await withDb(old,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);});
  const manifest={baseline_commit:evidence.baseline_commit,baseline_sql_sha256:digest(readFileSync(join(migrationsDirectory,'0000-baseline.sql'))),catalogue_sha256:oldSchema.sha256,
    catalogue_method:'schemaIdentity: definitions/constraints/indexes/triggers/policies/functions/extensions; excludes data/owners/ACLs',
    postgres_major:16};
  const manifestPath=join(migrationsDirectory,'0000-baseline.catalog.json');
  if(existsSync(manifestPath))assert.deepEqual(JSON.parse(readFileSync(manifestPath,'utf8')),manifest,'measured immutable baseline catalogue must match');
  else throw new Error('Immutable baseline catalogue is missing; acceptance must not create or guess it');
  beforeState=await canonical(old);
  assert.deepEqual(beforeState.financial,[{company_id:1,lines:8,debit:'1060.81',credit:'1060.81'},{company_id:2,lines:2,debit:'55.55',credit:'55.55'}],'independent fixture totals: 1000.01+25.35+25.35+10.10 and 55.55');
  evidence.baseline_schema=manifest;evidence.before=beforeState;evidence.before_privileges=await privilegeIdentity(old);
  const dump=docker(['pg_dump','-Fc','-h','/var/run/postgresql','-U',env.pgAdminUser,'-d',old]);writeFileSync(backup,dump);
  evidence.backup={format:'PostgreSQL custom archive',sha256:hash(dump),bytes:dump.length,delivery_excluded:true};
  record('R08-SETUP',{status:'ready',populated_entries:5,populated_lines:10,two_companies:true,historical_names_and_definitions:true,linked_draft_and_reversal:true,nonfinancial_draft:true,legacy_unknown_author_preserved:true});
});
after(async()=>{await pool.end();});
test('R08-01 exact baseline identity and populated legacy preflight',async()=>{
  const findings=await withDb(old,legacyPreflight);assert.deepEqual(findings,[]);
  const refusal=await expectBlocked(()=>migrateDatabase(old),'existing_unversioned_database_requires_explicit_baseline_adoption');
  assert.equal((await canonical(old)).hash,beforeState.hash);
  record('R08-01',{status:'pass',findings,unrequested_adoption:refusal,legacy_data_unchanged:true});
});
test('R08-02 populated numbered upgrade preserves financial rows, history, links and sequences',async()=>{
  const result=await migrateDatabase(old,{adoptBaseline:true});assert.equal(result.target_version,3);assert.deepEqual(result.applied,[1,2,3]);assert(result.baseline_adopted);
  const after=await canonical(old,beforeState.column_projection);assert.deepEqual(after.tables,beforeState.tables);assert.deepEqual(after.sequences,beforeState.sequences);assert.deepEqual(after.financial,beforeState.financial);
  const metadata=await withDb(old,p=>p.query('select version,name,sha256,baseline_adopted from schema_migrations order by version'));
  assert.equal(metadata.rows.length,4);
  const legacySeal=await withDb(old,p=>p.query('select count(*)::int total,count(construction_xid)::int historical_xids,count(*) filter(where created_by is null)::int unknown_authors from journal_entries'));
  assert.deepEqual(legacySeal.rows[0],{total:5,historical_xids:0,unknown_authors:1});
  record('R08-02',{status:'pass',result,after,metadata:metadata.rows,legacy_seal:legacySeal.rows[0],privileges:await privilegeIdentity(old),intentional_metadata:['schema_migrations history','journal_entries.construction_xid nullable NULL for committed legacy','drafts.request_id/request_hash nullable NULL; no invented identities','invoices/vouchers.request_hash NULL for legacy; no guessed content','cash-flow metadata tables initially empty; no inferred cash meaning or policy']});
});
test('R08-03 migration replay is idempotent and applied checksum changes are blocked',async()=>{
  const before=await canonical(old,beforeState.column_projection);
  const versionBefore=await withDb(old,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'));
  const result=await migrateDatabase(old);assert.deepEqual(result.applied,[]);assert.equal(result.baseline_adopted,false);
  const versionAfter=await withDb(old,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'));assert.deepEqual(versionAfter.rows,versionBefore.rows);
  const altered=join(runtime,'checksum-changed');mkdirSync(altered);
  for(const file of readdirSync(migrationsDirectory))copyFileSync(join(migrationsDirectory,file),join(altered,file));
  writeFileSync(join(altered,'0001-core-foundation.sql'),readFileSync(join(altered,'0001-core-foundation.sql'),'utf8')+'\n-- changed release checksum\n');
  const refusal=await expectBlocked(()=>migrateDatabase(old,{directory:altered}),'applied_migration_checksum_mismatch');
  assert.equal((await canonical(old,beforeState.column_projection)).hash,before.hash);
  record('R08-03',{status:'pass',replay:result,checksum_refusal:refusal,metadata_unchanged:true,financial_hash:before.hash});
});
test('R08-04 a controlled mid-DDL failure fully rolls back adoption, permissions and schema',async()=>{
  const name=`s3a_r08_${runId}_failure`;await clone(name);
  const broken=join(runtime,'controlled-failure');mkdirSync(broken);
  for(const file of readdirSync(migrationsDirectory))copyFileSync(join(migrationsDirectory,file),join(broken,file));
  const sql=readFileSync(join(broken,'0003-cash-flow.sql'),'utf8');
  writeFileSync(join(broken,'0003-cash-flow.sql'),sql+'\ncreate table r08_partial_ddl(id int);select 1/0;\n');
  let error:any;try{await migrateDatabase(name,{adoptBaseline:true,directory:broken});}catch(e){error=e;}assert.equal(error?.code,'22012');
  const state=await withDb(name,async p=>{await p.query('set search_path=public,pg_catalog');return {schema:await schemaIdentity(p),findings:await legacyPreflight(p),objects:(await p.query("select to_regclass('schema_migrations') as versions,to_regclass('r08_partial_ddl') as partial")).rows[0]};});
  assert.equal(state.schema.sha256,oldSchema.sha256);assert.deepEqual(state.findings,[]);assert.deepEqual(state.objects,{versions:null,partial:null});
  assert.equal((await canonical(name)).hash,beforeState.hash);assert.equal((await privilegeIdentity(name)).sha256,evidence.before_privileges.sha256);
  record('R08-04',{status:'pass',failure_code:error.code,schema_unchanged:true,data_unchanged:true,privileges_unchanged:true,no_version_record:true,no_partial_table:true});
});
test('R08-05 actual custom-backup restore matches data, snapshots, names, links, sequences, privileges and old guards',async()=>{
  await clone(restored);
  const actual=await canonical(restored);assert.deepEqual(actual.tables,beforeState.tables);assert.deepEqual(actual.sequences,beforeState.sequences);assert.deepEqual(actual.financial,beforeState.financial);
  const privileges=await privilegeIdentity(restored);assert.equal(privileges.sha256,evidence.before_privileges.sha256);
  const identity=await withDb(restored,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);});assert.equal(identity.sha256,oldSchema.sha256);
  const result=await migrateDatabase(restored,{adoptBaseline:true});assert.equal(result.target_version,3);
  assert.equal((await canonical(restored,beforeState.column_projection)).hash,beforeState.hash);
  const restoredAttachment=join(runtime,'restored-attachments','fake-r08','key');mkdirSync(join(runtime,'restored-attachments','fake-r08'),{recursive:true});copyFileSync(attachmentBackup,restoredAttachment);assert.deepEqual(readFileSync(restoredAttachment),attachmentBytes);
  record('R08-05',{status:'pass',attachment_bytes_restored:128,attachment_sha256:hash(readFileSync(restoredAttachment)),restored_database:restored,restored_data:actual,restored_schema_sha256:identity.sha256,restored_acl_sha256:privileges.sha256,reupgrade:result,post_reupgrade_original_data_hash:beforeState.hash});
});
test('R08-06 unsafe legacy fixtures are blocked and not rewritten',async()=>{
  const fixtures=[
    {id:'cycle',sql:"update accounts set is_group=true,nature=null,closing=null,parent_id=2 where id=1;update accounts set is_group=true,nature=null,closing=null,parent_id=1,classification='asset' where id=2",code:'chart_cycle'},
    {id:'classification',sql:"update accounts set is_group=true,nature=null,closing=null where id=2;update accounts set parent_id=2 where id=1",code:'chart_parent_classification'},
    {id:'closing',sql:"update accounts set closing='permanent' where id=3",code:'chart_leaf_closing_or_validity'},
    {id:'foreign',sql:'update memberships set branch_id=2 where company_id=1',code:'foreign_company:memberships.branch_id'},
    {id:'draft_foreign',sql:`update drafts set lines='[{"account_id":4,"debit":"7.00"}]' where id=2`,code:'draft_foreign_or_missing_dimensions'},
    {id:'empty_head',sql:"insert into journal_entries(company_id,number,date,year_id,description,purpose,posted_by,posted_by_name) values(1,5,'2026-01-15',1,'رأس قديم ناقص','normal',1,'وهمي')",code:'journal_head_missing_or_unbalanced'},
    {id:'reverse_dimensions',sql:"alter table journal_lines disable trigger journal_lines_immutable;update journal_lines set party_id=null where entry_id=3 and line_no=1;set constraints all immediate;alter table journal_lines enable trigger journal_lines_immutable",code:'linked_reversal_not_full_mirror'},
    {id:'line_copy',sql:"alter table journal_lines disable trigger journal_lines_immutable;update journal_lines set date='2026-01-02' where entry_id=1;set constraints all immediate;alter table journal_lines enable trigger journal_lines_immutable",code:'journal_head_line_disagreement'},
    {id:'bad_snapshot',sql:`insert into report_snapshots(company_id,report_type,params,status,year_id,book_version,profile_version,content,content_hash,issued_by,issued_by_name) values(1,'trial_balance','{}','approved',1,7,'fixture','{"balanced":false}','known-invalid',1,'وهمي')`,code:'approved_snapshot_blocking_content'},
    {id:'fake_final',sql:"update fiscal_years set status='final' where id=1",code:'final_year_missing_close_evidence'},
    {id:'double_opening',sql:`begin;insert into journal_entries(company_id,number,date,year_id,description,purpose,posted_by,posted_by_name) values(1,5,'2026-01-01',1,'افتتاح ثان قديم','opening',1,'وهمي');insert into journal_lines(company_id,entry_id,line_no,account_id,account_code,account_name,debit,credit,date,purpose) values(1,currval('journal_entries_id_seq'),1,1,'101','نقد',1,0,'2026-01-01','opening'),(1,currval('journal_entries_id_seq'),2,2,'301','مال',0,1,'2026-01-01','opening');commit;`,code:'opening_more_than_one'},
  ];
  const outcomes=[];
  for(const f of fixtures){
    const name=`s3a_r08_${runId}_bad_${f.id}`;await clone(name);await withDb(name,p=>p.query(f.sql));
    const before=await canonical(name);const refusal=await expectBlocked(()=>migrateDatabase(name,{adoptBaseline:true}),'legacy_data_requires_explicit_review');
    assert(refusal.findings.some((x:any)=>x.code===f.code),`expected ${f.code}`);assert.equal((await canonical(name)).hash,before.hash);
    const versions=await withDb(name,p=>p.query("select to_regclass('schema_migrations') as v"));assert.equal(versions.rows[0].v,null);
    outcomes.push({fixture:f.id,required_finding:f.code,report:refusal,unchanged_hash:before.hash});
  }
  record('R08-06',{status:'pass',independent_invalid_fixtures:outcomes.length,outcomes,no_delete_or_guessed_rewrite:true});
});
test('R08-07 an unknown existing schema cannot be adopted',async()=>{
  const name=`s3a_r08_${runId}_unknown`;await clone(name);await withDb(name,p=>p.query('alter table accounts add column unexpected_legacy_field text'));
  const before=await canonical(name);const refusal=await expectBlocked(()=>migrateDatabase(name,{adoptBaseline:true}),'existing_schema_does_not_match_known_baseline');assert.equal((await canonical(name)).hash,before.hash);
  record('R08-07',{status:'pass',refusal,data_unchanged:true});
});
test('R08-08 application cannot run DDL/write migration history and setup preserves existing credentials',async()=>{
  const appConfig={host:env.pgHost,port:env.pgPort,user:env.pgAppUser,password:env.pgAppPassword,database:old};
  const pg=(await import(ROOT+'/server/node_modules/pg/lib/index.js')).default;const app=new pg.Pool(appConfig);
  const refusals=[];
  try{for(const sql of ['create table public.app_cannot_ddl(id int)','update public.schema_migrations set sha256=repeat(\'0\',64)','alter table journal_lines disable trigger all','truncate journal_entries cascade']){
    let error:any;try{await app.query(sql);}catch(e){error=e;}assert.equal(error?.code,'42501');refusals.push({operation:sql.split(' ').slice(0,3).join(' '),code:error.code});}
  }finally{await app.end();}
  const beforeCredential=rolesHash;
  const ensured=await ensureDatabase(old);assert.equal(ensured.created,false);assert.deepEqual(ensured.migration.applied,[]);
  const afterCredential=await withDb('postgres',async p=>{const {rows}=await p.query('select rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,rolpassword from pg_authid where rolname=$1',[env.pgAppUser]);return hash(JSON.stringify(rows));});assert.equal(afterCredential,beforeCredential);
  record('R08-08',{status:'pass',application_role:env.pgAppUser,refusals,existing_test_role_credentials_and_flags_unchanged:true,migration_identity:env.pgAdminUser,role_credential_material_not_saved:true});
});
test('R08-09 PUBLIC and inherited legacy write privileges block upgrade without changing roles or data',async()=>{
  const outcomes=[];
  for(const kind of ['public','inherited','set_role_noinherit']){
    const name=`s3a_r08_${runId}_acl_${kind}`;await clone(name);
    const support=`r08_support_${runId}_${kind}`;
    if(kind==='public')await withDb(name,p=>p.query('grant update,truncate on audit_log to public'));
    else{
      await withDb('postgres',p=>p.query(`create role ${i(support)} nologin nosuperuser nocreatedb nocreaterole nobypassrls;grant ${i(support)} to ${i(env.pgAppUser)} with inherit ${kind==='set_role_noinherit'?'false':'true'},set true`));
      await withDb(name,p=>p.query(`grant delete,truncate on audit_log to ${i(support)}`));
    }
    const before=await canonical(name),beforeAcl=await privilegeIdentity(name);
    if(kind==='set_role_noinherit'){const effective=await withDb(name,p=>p.query("select has_table_privilege($1,'public.audit_log','TRUNCATE') as immediate,pg_has_role($1,$2,'SET') as can_set_role",[env.pgAppUser,support]));assert.deepEqual(effective.rows[0],{immediate:false,can_set_role:true});}
    try{
      const refusal=await expectBlocked(()=>migrateDatabase(name,{adoptBaseline:true}),'effective_application_privileges_are_unsafe');
      assert(refusal.findings.some((x:any)=>x.table==='audit_log'));
      assert.equal((await canonical(name)).hash,before.hash);assert.equal((await privilegeIdentity(name)).sha256,beforeAcl.sha256);
      const state=await withDb(name,p=>p.query("select to_regclass('schema_migrations') as versions,(select count(*) from information_schema.columns where table_name='journal_entries' and column_name='construction_xid')::int as new_columns"));
      assert.deepEqual(state.rows[0],{versions:null,new_columns:0});
      if(kind!=='public'){
        const membership=await withDb('postgres',p=>p.query("select pg_has_role($1,$2,'MEMBER') as member",[env.pgAppUser,support]));assert.equal(membership.rows[0].member,true);
      }
      outcomes.push({legacy_grant:kind,report:refusal,data_unchanged:true,privileges_unchanged:true,adoption_rolled_back:true,global_membership_not_rewritten:true});
    }finally{
      // Test cleanup only removes the membership this fixture explicitly added,
      // so later independent cases cannot inherit its intentionally unsafe grant.
      if(kind!=='public')await withDb('postgres',p=>p.query(`revoke ${i(support)} from ${i(env.pgAppUser)}`));
    }
  }
  record('R08-09',{status:'pass',outcomes});
});
test('R08-10 versioned trigger drift and effective inherited permissions are checked on replay',async()=>{
  const name=`s3a_r08_${runId}_drift`;await clone(name);await migrateDatabase(name,{adoptBaseline:true});
  await withDb(name,p=>p.query('alter table journal_lines disable trigger journal_lines_construction'));
  const before=await canonical(name,beforeState.column_projection);
  const refusal=await expectBlocked(()=>migrateDatabase(name),'versioned_schema_catalogue_drift');
  assert.equal((await canonical(name,beforeState.column_projection)).hash,before.hash);
  await withDb(name,p=>p.query('alter table journal_lines enable trigger journal_lines_construction;grant update on audit_log to public'));
  const permissionRefusal=await expectBlocked(()=>migrateDatabase(name),'effective_application_privileges_are_unsafe');
  assert(permissionRefusal.findings.some((x:any)=>x.table==='audit_log'&&x.operation==='UPDATE'));
  assert.equal((await canonical(name,beforeState.column_projection)).hash,before.hash);
  record('R08-10',{status:'pass',trigger_drift:refusal,effective_permission_drift:permissionRefusal,no_mutation_after_rejected_replay:true});
});

test('E-11 new database and generated schema snapshot have the same final semantic catalogue',async()=>{
  const fresh=`h1_r08_${runId}_fresh`,snapshot=`h1_r08_${runId}_snapshot`;
  const result=await ensureDatabase(fresh);assert.equal(result.created,true);assert.equal(result.migration.target_version,3);assert.deepEqual(result.migration.applied,[0,1,2,3]);
  await create(snapshot);
  await withDb(snapshot,async p=>{await p.query('begin');try{await p.query("select set_config('daftar.app_role',$1,true)",[env.pgAppUser]);await p.query(readFileSync(join(ROOT,'db/schema.sql'),'utf8'));await p.query('commit');}catch(e){await p.query('rollback');throw e;}});
  const identities=[];
  for(const name of [old,fresh,snapshot])identities.push(await withDb(name,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);}));
  assert.equal(identities[1].sha256,identities[0].sha256);assert.equal(identities[2].sha256,identities[0].sha256);
  const acl=await privilegeIdentity(fresh);
  for(const table of ['cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications']){
    const row=acl.tables.find((x:any)=>x.relname===table);assert(row&&row.s&&row.ins&&!row.u&&!row.d&&!row.tr&&!row.tg&&row.relrowsecurity&&row.relforcerowsecurity);
  }
  const empty=await withDb(fresh,p=>p.query(`select (select count(*)::int from journal_entries) entries,(select count(*)::int from cash_flow_policies) policies,(select count(*)::int from cash_flow_account_definitions) definitions,(select count(*)::int from cash_flow_entry_classifications) classifications`));
  assert.deepEqual(empty.rows[0],{entries:0,policies:0,definitions:0,classifications:0});
  record('E-11',{status:'pass',fresh_migration:result.migration,final_catalogue_sha256:identities[0].sha256,three_paths_match:['populated baseline upgrade','fresh numbered migrations','fresh generated schema snapshot'],metadata_privileges:acl.tables.filter((x:any)=>x.relname.startsWith('cash_flow_')),no_guessed_cash_or_policy:true,snapshot_is_catalogue_equivalence_not_bootstrap_acl_recipe:true});
});

test('E-12 populated Stage3A version one upgrades to final three without data, sequence or old migration mutation',async()=>{
  const name=`h1_r08_${runId}_version1`;await clone(name);
  const first=await migrateDatabase(name,{adoptBaseline:true,targetVersion:1});assert.deepEqual(first.applied,[1]);assert.equal(first.target_version,1);
  const before=await canonical(name),versions=await withDb(name,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'));
  const result=await migrateDatabase(name);assert.deepEqual(result.applied,[2,3]);assert.equal(result.target_version,3);
  const after=await canonical(name,before.column_projection);assert.deepEqual(after.tables,before.tables);assert.deepEqual(after.sequences,before.sequences);assert.deepEqual(after.financial,before.financial);
  const applied=await withDb(name,p=>p.query('select row_to_json(s)::text v from schema_migrations s where version<=1 order by version'));assert.deepEqual(applied.rows,versions.rows);
  const columns=await withDb(name,p=>p.query(`select table_name,column_name,is_nullable from information_schema.columns where table_schema='public' and table_name in ('invoices','vouchers') and column_name='request_hash' order by table_name`));
  assert.deepEqual(columns.rows,[{table_name:'invoices',column_name:'request_hash',is_nullable:'YES'},{table_name:'vouchers',column_name:'request_hash',is_nullable:'YES'}]);
  const replay=await migrateDatabase(name);assert.deepEqual(replay.applied,[]);
  record('E-12',{status:'pass',initial:first,upgrade:result,replay,original_version_rows_unchanged:true,prior_data_hash:before.hash,final_original_projection_hash:after.hash,new_content_hash_columns:columns.rows,no_historical_identity_or_allocation_backfill:true,limit:'This financial migration fixture has no legacy commercial documents; channel-specific legacy identity replay is covered in channel tests.'});
});

test('E-13 final custom backup restores actual cash-flow metadata, frozen report, all rows, attachments, ACLs and triggers',async()=>{
  const cf=await import(ROOT+'/server/src/core/cashflow.ts'),snapshots=await import(ROOT+'/server/src/core/snapshots.ts');
  const c:any={companyId:1,userId:1,userName:'مستخدم وهمي تاريخي',role:'manager',branchId:null,via:'web'};
  const p=adminPool(old),db=await p.connect();let generated:any;
  try{
    await db.query('begin');await db.query("select set_config('app.company_id','1',true),set_config('app.branch_scope','all',true),set_config('app.user_id','1',true)");
    const policy=await cf.configureCashFlowPolicy(db,c,{valid_from:'2026-01-01',valid_to:'2026-12-31',method:'direct',framework:'ias7_design_basis',entity_basis:'general_no_specified_main_activity',interest_paid:'financing',interest_received:'investing',dividends_received:'investing',dividends_paid:'financing',income_taxes:'operating',rationale:'سياسة اختبار مؤرخة وصريحة فقط'});
    const definitions=[];
    for(const spec of [{account_id:1,kind:'cash'},{account_id:2,kind:'non_cash',activity:'financing'},{account_id:3,kind:'non_cash',activity:'operating'}] as const)
      definitions.push(await cf.defineCashFlowAccount(db,c,{...spec,valid_from:'2026-01-01',rationale:'معنى وهمي صريح دون استنتاج من الاسم'}));
    const classification=await cf.classifyCashFlowEntry(db,c,{entry_id:4,allocations:[{cash_line_id:7,counterpart_line_id:8,amount:'10.10',activity:'operating'}],reason:'تخصيص وهمي لأسطر فعلية محفوظة'});
    const report=await cf.cashFlowStatement(db,c,{from:'2026-01-01',to:'2026-12-31'});
    const frozen=await snapshots.freeze(db,c,{report_type:'cash_flow',params:{from:'2026-01-01',to:'2026-12-31'},approve:false});
    await db.query('commit');generated={policy,definitions,classification,report,frozen};
  }catch(e){await db.query('rollback');throw e;}finally{db.release();await p.end();}
  const finalBefore=await canonical(old),aclBefore=await privilegeIdentity(old),schemaBefore=await withDb(old,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);});
  assert.deepEqual(finalBefore.financial,beforeState.financial,'metadata cannot change any committed journal total');
  const dump=docker(['pg_dump','-Fc','-h','/var/run/postgresql','-U',env.pgAdminUser,'-d',old]),file=join(runtime,'final-populated.dump');writeFileSync(file,dump);
  const name=`h1_r08_${runId}_final_restore`;await create(name);docker(['pg_restore','--exit-on-error','-h','/var/run/postgresql','-U',env.pgAdminUser,'-d',name],readFileSync(file));
  const actual=await canonical(name),aclAfter=await privilegeIdentity(name),schemaAfter=await withDb(name,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);});
  assert.deepEqual(actual.tables,finalBefore.tables);assert.deepEqual(actual.sequences,finalBefore.sequences);assert.deepEqual(actual.financial,finalBefore.financial);assert.equal(aclAfter.sha256,aclBefore.sha256);assert.equal(schemaAfter.sha256,schemaBefore.sha256);
  const restoredAttachment=join(runtime,'final-restored-attachments','fake-r08','key');mkdirSync(join(runtime,'final-restored-attachments','fake-r08'),{recursive:true});copyFileSync(attachmentBackup,restoredAttachment);
  const row=await withDb(name,p=>p.query('select size,sha256,storage_key from attachments where id=1'));assert.equal(row.rows[0].size,attachmentBytes.length);assert.equal(row.rows[0].sha256,hash(readFileSync(restoredAttachment)));assert.equal(row.rows[0].storage_key,'fake-r08/key');
  const versionBefore=await withDb(name,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'));const replay=await migrateDatabase(name);assert.deepEqual(replay.applied,[]);
  assert.deepEqual((await withDb(name,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'))).rows,versionBefore.rows);
  const cfg={host:env.pgHost,port:env.pgPort,user:env.pgAppUser,password:env.pgAppPassword,database:name},pg=(await import(ROOT+'/server/node_modules/pg/lib/index.js')).default,app=new pg.Pool(cfg),refusals=[];
  try{for(const table of ['cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications']){
    let e:any;try{await app.query('update '+i(table)+" set created_by=created_by");}catch(error){e=error;}assert.equal(e?.code,'42501');refusals.push({table,code:e.code});
  }}finally{await app.end();}
  assert.equal((await canonical(name)).hash,actual.hash);
  record('E-13',{status:'pass',generated_cash_flow:generated,backup:{sha256:hash(dump),bytes:dump.length,format:'PostgreSQL custom archive',delivery_excluded:true},restored_data:actual,restored_schema_sha256:schemaAfter.sha256,restored_acl_sha256:aclAfter.sha256,attachment:{restored_bytes:128,sha256:hash(readFileSync(restoredAttachment)),metadata_and_actual_bytes_match:true},immutable_metadata_refusals:refusals,replay,limits:['Database custom archive uses preexisting verified ephemeral roles; no credential-changing role recreation.','Attachment bytes require a separately paired filesystem backup; pg_dump does not include storage files.']});
});

test('E-14 failed forward migration from version one restores cleanly and then upgrades successfully',async()=>{
  const name=`h1_r08_${runId}_v1_failure`;await clone(name);await migrateDatabase(name,{adoptBaseline:true,targetVersion:1});
  const before=await canonical(name),acl=await privilegeIdentity(name),identity=await withDb(name,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);}),versions=await withDb(name,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'));
  const dump=docker(['pg_dump','-Fc','-h','/var/run/postgresql','-U',env.pgAdminUser,'-d',name]);
  const broken=join(runtime,'v1-forward-failure');mkdirSync(broken);for(const file of readdirSync(migrationsDirectory))copyFileSync(join(migrationsDirectory,file),join(broken,file));writeFileSync(join(broken,'0003-cash-flow.sql'),readFileSync(join(broken,'0003-cash-flow.sql'),'utf8')+'\ncreate table r08_v1_partial_ddl(id int);select 1/0;\n');
  let error:any;try{await migrateDatabase(name,{directory:broken});}catch(e){error=e;}assert.equal(error?.code,'22012');
  assert.equal((await canonical(name)).hash,before.hash);assert.equal((await privilegeIdentity(name)).sha256,acl.sha256);assert.equal((await withDb(name,async p=>{await p.query('set search_path=public,pg_catalog');return schemaIdentity(p);})).sha256,identity.sha256);assert.deepEqual((await withDb(name,p=>p.query('select row_to_json(s)::text v from schema_migrations s order by version'))).rows,versions.rows);
  const restored=`h1_r08_${runId}_v1_recovery`;await create(restored);docker(['pg_restore','--exit-on-error','-h','/var/run/postgresql','-U',env.pgAdminUser,'-d',restored],dump);assert.equal((await canonical(restored)).hash,before.hash);
  const upgraded=await migrateDatabase(restored);assert.deepEqual(upgraded.applied,[2,3]);assert.equal((await canonical(restored,before.column_projection)).hash,before.hash);
  record('E-14',{status:'pass',controlled_failure_code:error.code,version_one_schema_data_acl_and_metadata_unchanged:true,real_version_one_backup:{sha256:hash(dump),bytes:dump.length},restored_original_hash:before.hash,successful_recovery_upgrade:upgraded,no_partial_financial_or_schema_effect:true});
});
