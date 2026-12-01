import test, { before, after } from 'node:test';
import { newCompany,T,inspect,platformTx,A,CO,TP,SN,post,reauth,setup,teardown,record,check,capture,buildApp,http } from './audit-helpers.ts';
const CF=await import(process.env.DAFTAR_SOURCE_ROOT!+'/server/src/core/cashflow.ts');
before(()=>setup('review-cash-composition-boundary'));
after(teardown);
record('IR-06','Independent boundary expectation fixed before fixture',{kind:'independent_oracle',expected:{january_cash:'10.00',february_change_on_first_day_is_issue:true,formal_approval_rejected:true,financial_journal_unchanged:true},rationale:'A cash composition change effective on the first day is within the declared report period; unsupported composition changes cannot silently erase the prior cash balance.'});

test('IR-06 cash composition change effective exactly on first report date cannot silently approve',async()=>{
  const c=await newCompany({code:'IR06',template:false});await T(c,t=>TP.setManualChart(t,c));
  const specs:any[]=[['cash','asset',1,'cash',null],['retained','equity',24,'non_cash','financing'],['sales','revenue',27,'non_cash','operating']];const ids:any={};
  for(const [key,classification,line,kind,activity] of specs) {
    const g=await T(c,t=>A.createAccount(t,c,{code:'G-'+key,name:'مجموعة مستقلة '+key,classification,is_group:true,start_date:'2026-01-01'}));
    const a=await T(c,t=>A.createAccount(t,c,{code:'C-'+key,name:'حساب مستقل '+key,classification,parent_id:g.id,is_group:false,nature:classification==='asset'?'debit':'credit',closing:classification==='revenue'?'temporary':'permanent',start_date:'2026-01-01',presentation:{type:'fixed',line}}));ids[key]=a.id;
    await T(c,t=>CF.defineCashFlowAccount(t,c,{account_id:a.id,valid_from:'2026-01-01',kind,activity,rationale:'تصنيف مؤرخ أصلي للاختبار المستقل'}));
  }
  await T(c,t=>A.setResultAccount(t,c,ids.retained));
  await T(c,t=>CF.configureCashFlowPolicy(t,c,{valid_from:'2026-01-01',valid_to:'2026-12-31',entity_basis:'general_no_specified_main_activity',method:'direct',framework:'ias7_design_basis',interest_paid:'financing',interest_received:'investing',dividends_received:'investing',dividends_paid:'financing',income_taxes:'operating',rationale:'سياسة بيانات وهمية معلنة دون شهادة امتثال'}));
  await post(c,{date:'2026-01-10',purpose:'normal',description:'نقد تاريخي قبل تغير أول يوم',request_id:'IR06-'+c.companyId,lines:[{account_id:ids.cash,debit:'10.00'},{account_id:ids.sales,credit:'10.00'}]});
  const physical=()=>inspect(async t=>(await t.query('select id,entry_id,line_no,account_id,date,purpose,debit,credit from journal_lines where company_id=$1 order by entry_id,line_no',[c.companyId])).rows);
  const financial=await physical(),janParams={from:'2026-01-01',to:'2026-01-31'},febParams={from:'2026-02-01',to:'2026-02-28'};
  const january=await T(c,t=>CF.cashFlowStatement(t,c,janParams));check('IR-06','January original correct cash10','10.00',january.reconciliation.closing_cash);
  await T(c,t=>CF.defineCashFlowAccount(t,c,{account_id:ids.cash,valid_from:'2026-02-01',kind:'non_cash',activity:'operating',rationale:'تغير مكونات النقد بالضبط أول يوم الفترة؛ معالجة التحول غير مدعومة تلقائيًا'}));
  const february=await T(c,t=>CF.cashFlowStatement(t,c,febParams)),januaryAfter=await T(c,t=>CF.cashFlowStatement(t,c,janParams));
  record('IR-06','Actual first-day cash definition boundary',{kind:'composition_boundary',january,february,januaryAfter,source_lines:financial});
  check('IR-06','First-day cash composition change cannot silently remove opening cash',true,february.issues.some((x:any)=>x.code==='cash_composition_change'));
  check('IR-06','Earlier cash report stays temporally correct',january,januaryAfter);
  check('IR-06','Definition change never alters journal',financial,await physical());
  const token=await reauth(c,'snapshot.approve');
  const outcome=await capture(()=>T(c,t=>SN.freeze(t,c,{report_type:'cash_flow',params:febParams,approve:true,reauth:token})));
  check('IR-06','Unsupported first-day composition cannot approve',true,outcome.rejected);
  const snapshots=await inspect(async t=>(await t.query('select count(*)::int n from report_snapshots where company_id=$1',[c.companyId])).rows[0].n);
  check('IR-06','Rejected approval stores no snapshot',0,snapshots);
});

record('IR-07','Independent synthetic template expectations before fixture',{kind:'independent_oracle',expected:{accounts:5,groups:2,leaves:3,codes:['A','A1','Q','Q1','Q2'],result_code:'Q2',cash_code:'A1',fault_points:['first_definition','fourth_account','company_metadata','branch_cash'],rollback:'all company chart/configuration/history/audit effects',repeat_apply:'same state no new effects'},source:'Synthetic reviewer template; no private Fabric account list or code copied.'});
test('IR-07 real template apply rolls back faults after real account/configuration writes and succeeds exactly once on retry',async()=>{
  const admin=await inspect(async t=>(await t.query('select id from users where is_platform_admin order by id limit 1')).rows[0]);
  const content={slug:'independent-atomic-'+process.env.AUDIT_RUN_ID,version:'1',name:'قالب اختبار ذرية مستقل',activity:'بيانات وهمية',currency:'SAR',description:'خمسة حسابات اصطناعية لاختبار التراجع فقط',accounts:[
    {code:'A',name:'الأصول',classification:'asset',is_group:true},
    {code:'A1',name:'نقد اصطناعي',parent:'A',classification:'asset',is_group:false,nature:'debit',closing:'permanent',presentation:{type:'fixed',line:1},ref_function:'cash_main'},
    {code:'Q',name:'حقوق الملكية',classification:'equity',is_group:true},
    {code:'Q1',name:'رأس مال اصطناعي',parent:'Q',classification:'equity',is_group:false,nature:'credit',closing:'permanent',presentation:{type:'fixed',line:22}},
    {code:'Q2',name:'نتيجة اصطناعية',parent:'Q',classification:'equity',is_group:false,nature:'credit',closing:'permanent',presentation:{type:'fixed',line:24},ref_function:'retained_earnings'},
  ]};
  const template=await platformTx((t:any)=>TP.publishTemplate(t,admin.id,content));
  for(const point of ['first_definition','fourth_account','company_metadata','branch_cash']) {
    const manager=await newCompany({code:'IR07-'+point,template:false,year:false}),c={...manager,userId:admin.id,userName:'مدير منصة الاختبار الوهمي',role:'platform' as const};
    const state=()=>inspect(async t=>({
      company:(await t.query('select chart_state,template_id,template_applied_at,template_applied_by,chart_start_date,result_account_id,pack_accounts,book_version from companies where id=$1',[c.companyId])).rows[0],
      accounts:(await t.query('select * from accounts where company_id=$1 order by id',[c.companyId])).rows,
      definitions:(await t.query('select * from account_definitions where company_id=$1 order by id',[c.companyId])).rows,
      codes:(await t.query('select * from account_codes where company_id=$1 order by code',[c.companyId])).rows,
      branches:(await t.query('select id,cash_account_id from branches where company_id=$1 order by id',[c.companyId])).rows,
      audit:(await t.query('select * from audit_log where company_id=$1 order by id',[c.companyId])).rows,
      financial:(await t.query('select count(*)::int n from journal_entries where company_id=$1',[c.companyId])).rows[0].n,
    }));
    const initial=await state();let injected=false,createdAccounts=0;
    const outcome=await capture(()=>T(c,async t=>{
      const real=t.query.bind(t);
      t.query=async (query:any,...params:any[])=>{
        const result=await real(query,...params);const sql=String(typeof query==='string'?query:query.text).toLowerCase();
        if(sql.includes('insert into accounts'))createdAccounts++;
        if(!injected && ((point==='first_definition'&&sql.includes('insert into account_definitions')) ||
          (point==='fourth_account'&&sql.includes('insert into accounts')&&createdAccounts===4) ||
          (point==='company_metadata'&&sql.includes("update companies set chart_state = 'from_template'")) ||
          (point==='branch_cash'&&sql.includes('update branches set cash_account_id')))) {
          injected=true;throw new Error('Independent actual SQL template failure '+point);
        }
        return result;
      };
      return TP.applyTemplate(t,c,template.id,'2026-01-01',true);
    }));
    check('IR-07',point+' injected after real SQL',{injected:true,rejected:true},{injected,rejected:outcome.rejected});
    check('IR-07',point+' complete committed chart/config/audit rollback',initial,await state());
    const applied=await T(c,t=>TP.applyTemplate(t,c,template.id,'2026-01-01',true)),after=await state();
    check('IR-07',point+' retry creates exactly one complete chart',{applied:true,accounts:5},applied);
    check('IR-07',point+' complete chart definitions and code reservations',{accounts:5,definitions:5,codes:['A','A1','Q','Q1','Q2'],financial:0},{accounts:after.accounts.length,definitions:after.definitions.length,codes:after.codes.map((x:any)=>x.code),financial:after.financial});
    const idFor=(code:string)=>after.definitions.find((x:any)=>x.code===code).account_id;
    check('IR-07',point+' result/branch/parent ownership',{chart:'from_template',template:template.id,result:idFor('Q2'),cash:idFor('A1'),cash_parent:idFor('A'),retained_parent:idFor('Q')},{chart:after.company.chart_state,template:after.company.template_id,result:after.company.result_account_id,cash:after.branches[0].cash_account_id,cash_parent:after.accounts.find((x:any)=>x.id===idFor('A1')).parent_id,retained_parent:after.accounts.find((x:any)=>x.id===idFor('Q2')).parent_id});
    const replay=await T(c,t=>TP.applyTemplate(t,c,template.id,'2026-01-01',true));
    check('IR-07',point+' replay explicitly same apply',{already:true},replay);check('IR-07',point+' replay has no repeated chart/config/audit effect',after,await state());
    record('IR-07',point+' actual template atomicity evidence',{kind:'template_rollback_retry',initial,injected,outcome,after,replay});
  }
});

record('IR-08','Independent company validity expectations before fixture',{kind:'independent_oracle',expected:{case_insensitive_duplicate_rejected:true,blank_name_rejected:true,invalid_commands_have_zero_effect:true,valid_company_adds_one_each:['companies','branches','warehouses','cost_centers','zatca_state','entry_sequences','invitations','platform_audit']}});
test('IR-08 company duplicate code and empty name reject atomically, with complete positive company fixture',async()=>{
  const c=await newCompany({code:'IR08',template:false,year:false});
  const admin=await inspect(async t=>(await t.query('select id from users where is_platform_admin order by id limit 1')).rows[0]);
  const code=(await T(c,t=>t.query('select code from companies where id=$1',[c.companyId]))).rows[0].code;
  const tables=['companies','branches','warehouses','cost_centers','zatca_state','entry_sequences','invitations','platform_audit'];
  const counts=()=>inspect(async t=>{const out:any={};for(const name of tables)out[name]=(await t.query(`select count(*)::int n from ${name}`)).rows[0].n;return out;});
  for(const [label,input] of [
    ['case insensitive duplicate code',{code:code.toUpperCase(),name:'اسم شركة اختبار'}],
    ['blank company name',{code:'IR08-blank-'+process.env.AUDIT_RUN_ID,name:'   '}],
  ]) {
    const before=await counts(),result=await capture(()=>platformTx(t=>CO.createCompany(t,admin.id,{...input,manager_email:'ir08@audit.invalid',manager_name:'مدير وهمي'}))),after=await counts();
    record('IR-08',label,{kind:'company_contract',before,result:result.rejected?result:{rejected:false},after});
    check('IR-08',label+' explicitly rejects',true,result.rejected);check('IR-08',label+' leaves no partial company shell',before,after);
  }
  const before=await counts(),made=await platformTx(t=>CO.createCompany(t,admin.id,{code:'IR08-positive-'+process.env.AUDIT_RUN_ID,name:'شركة ضابط مستقل صحيح',manager_email:'ir08-positive@audit.invalid',manager_name:'مدير وهمي'})),after=await counts();
  const delta=Object.fromEntries(tables.map(k=>[k,after[k]-before[k]]));
  check('IR-08','one company yields complete owned shell exactly once',Object.fromEntries(tables.map(k=>[k,1])),delta);
  record('IR-08','valid company fixture counts, no invitation secrets',{kind:'positive_control',company_id:made.company.id,delta});
});

record('IR-09','Independent template access and explicit policy expectations before fixture',{kind:'independent_oracle',expected:{unauthenticated_http:401,manager_cannot_spoof_platform:403,unpublished_template:404,missing_or_false_acknowledgement:400,string_false_is_not_acknowledgement:400,explicit_true_applies_once:200,synthetic_accounts:5}});
test('IR-09 template needs published version, authenticated trusted actor and actual boolean variable-presentation acknowledgement',async()=>{
  const c=await newCompany({code:'IR09',template:false,year:false}),admin=await inspect(async t=>(await t.query('select id from users where is_platform_admin order by id limit 1')).rows[0]);
  const content={slug:'IR09-variable-'+process.env.AUDIT_RUN_ID,version:'1',name:'قالب سياسة اصطناعي',activity:'اختبار',currency:'SAR',description:'تأكيد عرض متغير دون نسخ قالب مرجعي',accounts:[
    {code:'A',name:'أصل',classification:'asset',is_group:true},
    {code:'A1',name:'حساب متغير اصطناعي',parent:'A',classification:'asset',is_group:false,nature:'variable',closing:'permanent',presentation:{type:'by_balance',debit_line:1,credit_line:14},ref_function:'cash_main'},
    {code:'Q',name:'حقوق',classification:'equity',is_group:true},
    {code:'Q1',name:'رأس مال',parent:'Q',classification:'equity',is_group:false,nature:'credit',closing:'permanent',presentation:{type:'fixed',line:22}},
    {code:'Q2',name:'نتيجة',parent:'Q',classification:'equity',is_group:false,nature:'credit',closing:'permanent',presentation:{type:'fixed',line:24},ref_function:'retained_earnings'},
  ]};
  const template=await platformTx(t=>TP.publishTemplate(t,admin.id,content));
  const draft=await platformTx(async t=>(await t.query("insert into chart_templates(slug,version,name,activity,currency,content,content_hash,status) values($1,'1','مسودة قالب اختبار','اختبار','SAR',$2,$3,'draft') returning id",['IR09-draft-'+process.env.AUDIT_RUN_ID,JSON.stringify(content),'0'.repeat(64)])).rows[0]);
  const state=()=>inspect(async t=>({company:(await t.query('select chart_state,template_id,result_account_id,pack_accounts,book_version from companies where id=$1',[c.companyId])).rows[0],accounts:(await t.query('select count(*)::int n from accounts where company_id=$1',[c.companyId])).rows[0].n,audit:(await t.query('select count(*)::int n from audit_log where company_id=$1',[c.companyId])).rows[0].n}));
  const app=await buildApp();try {
    const before=await state(),unauth=await app.inject({method:'POST',url:'/api/company/template',payload:{template_id:template.id,start_date:'2026-01-01',accept_policy:true}});
    check('IR-09','unauthenticated template apply rejected',401,unauth.statusCode);check('IR-09','unauth apply leaves chart untouched',before,await state());
    const spoof=await http(app,c,'POST','/api/company/template',{template_id:template.id,start_date:'2026-01-01',accept_policy:true,role:'platform',user_id:admin.id});
    check('IR-09','body cannot promote manager to trusted platform actor',403,spoof.statusCode);check('IR-09','spoof leaves chart untouched',before,await state());
    await platformTx(t=>CO.updateCompanyPlatform(t,admin.id,c.companyId,{template_choice:'manager'}));
    for(const [label,id,accept_policy,wanted] of [
      ['unpublished version',draft.id,true,404],['no acknowledgement',template.id,undefined,400],['false acknowledgement',template.id,false,400],['string false is not boolean consent',template.id,'false',400],
    ]) {
      const initial=await state(),response=await http(app,c,'POST','/api/company/template',{template_id:id,start_date:'2026-01-01',accept_policy}),after=await state();
      record('IR-09',label as string,{kind:'http_template_contract',status:response.statusCode,body:response.statusCode===200?response.json():response.body,initial,after});
      check('IR-09',label+' rejects with correct status',wanted,response.statusCode);check('IR-09',label+' preserves pending chart',initial,after);
    }
    const positive=await http(app,c,'POST','/api/company/template',{template_id:template.id,start_date:'2026-01-01',accept_policy:true});check('IR-09','explicit true boolean valid apply succeeds',200,positive.statusCode);
    const after=await state();check('IR-09','correct template applied as complete five accounts',{chart_state:'from_template',template_id:template.id,accounts:5},{chart_state:after.company.chart_state,template_id:after.company.template_id,accounts:after.accounts});
    const replay=await http(app,c,'POST','/api/company/template',{template_id:template.id,start_date:'2026-01-01',accept_policy:true});check('IR-09','same version replay succeeds',200,replay.statusCode);check('IR-09','same version apply no new financial/chart/audit effects',after,await state());
  } finally {await app.close();}
});
