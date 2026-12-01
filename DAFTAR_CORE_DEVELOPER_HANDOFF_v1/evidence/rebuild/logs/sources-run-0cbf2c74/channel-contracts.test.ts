import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setup, teardown, newCompany, T, inspect, lookup, capture, check, record, employee, http, login, buildApp, CO, M, INV, VCH, AI, J } from './audit-helpers.ts';
before(() => setup('bounded existing channel contracts'));
after(teardown);

async function fixture(code: string, supply = 8) {
  const c = await newCompany({ code }), branch = (await T(c, (t:any) => M.structure(t,c))).branches[0];
  const supplier = await T(c, (t:any) => M.createParty(t,c,{kind:'supplier',name:'مورد وهمي'}));
  const customer = await T(c, (t:any) => M.createParty(t,c,{kind:'customer',name:'عميل وهمي'}));
  const item = await T(c, (t:any) => M.saveItem(t,c,{code:'CHANNEL-ONE',name_ar:'صنف عقد وهمي',base_unit:'وحدة',vat_rate_pct:15,units:[{name:'وحدة',factor:1,price:100,is_default:true}]}));
  const base = {branch_id:branch.id,date:'2026-02-01',payment_method:'credit',paid:'0'};
  await T(c,(t:any)=>INV.createInvoice(t,c,{...base,kind:'purchase',party_id:supplier.id,lines:[{item_id:item.id,unit_name:'وحدة',qty:supply,price:'50.00'}]}));
  const sale = {...base,kind:'sale',party_id:customer.id,lines:[{item_id:item.id,unit_name:'وحدة',qty:1,price:'100.00'}]};
  return {c,branch,supplier,customer,item,sale};
}
async function state(c:any) {
  return inspect(async (q:any) => {
    const result:any = {};
    for (const table of ['journal_entries','journal_lines','invoices','invoice_lines','vouchers','voucher_lines','items','item_stock','doc_sequences','audit_log','zatca_state','ai_pending','drafts']) {
      const rows = (await q.query(`select * from ${table} where company_id=$1 order by ${table === 'doc_sequences' ? 'kind' : table === 'zatca_state' ? 'company_id' : table === 'item_stock' ? 'item_id,warehouse_id' : 'id'}`,[c.companyId])).rows;
      result[table] = table === 'ai_pending' ? rows.map((r:any)=>({...r,id:`sha256:${createHash('sha256').update(r.id).digest('hex')}`})) : rows;
    }
    result.sequence = (await q.query('select next from entry_sequences where company_id=$1',[c.companyId])).rows;
    result.book_version = (await q.query('select book_version from companies where id=$1',[c.companyId])).rows;
    return result;
  });
}
async function voucherInput(c:any, branchId:number, request_id?:string) {
  return {kind:'receipt',branch_id:branchId,date:'2026-02-01',cash_account_id:await lookup(c,'110101'),request_id,
    lines:[{account_id:await lookup(c,'310101'),amount:'10.10'}]};
}

test('CH-01 invoice intent replay, normalized money and conflicting contents after commit', async () => {
  const {c,sale} = await fixture('CH01');
  const input = {...sale,request_id:'ch01-request'};
  const first = await T(c,(t:any)=>INV.createInvoice(t,c,input)), frozen=await state(c);
  const replay = await T(c,(t:any)=>INV.createInvoice(t,c,{...input,lines:[{...input.lines[0],price:100}]}));
  check('CH-01','Identical semantic amount returns the exact saved document',{id:first.id,total:115,vat:15,cost:50},{id:replay.id,total:replay.total,vat:replay.vat,cost:replay.cost_total});
  check('CH-01','Replay causes no financial, stock, tax, numbering or audit effect',frozen,await state(c));
  for (const changed of [{...input,lines:[{...input.lines[0],price:'101.00'}]},{...input,kind:'sale_return',original_invoice_number:first.number},{...input,notes:'محتوى مختلف'}]) {
    const result:any=await capture(()=>T(c,(t:any)=>INV.createInvoice(t,c,changed)));
    check('CH-01','Conflicting content is rejected and preserves the first request',{rejected:true,status:409},{rejected:result.rejected,status:result.status});
    check('CH-01','Conflicting command has zero committed effect',frozen,await state(c));
  }
  const second=await T(c,(t:any)=>INV.createInvoice(t,c,{...input,request_id:'ch01-distinct'}));
  check('CH-01','Separate legitimate request is allowed',true,second.id!==first.id);
});

test('CH-02 voucher intent replay, different content and distinct legitimate request',async()=>{
  const c=await newCompany({code:'CH02'}),branch=(await T(c,(t:any)=>M.structure(t,c))).branches[0],input=await voucherInput(c,branch.id,'ch02-request');
  const first=await T(c,(t:any)=>VCH.createVoucher(t,c,input)),frozen=await state(c);
  const replay=await T(c,(t:any)=>VCH.createVoucher(t,c,{...input,lines:[{...input.lines[0],amount:10.1}]}));
  check('CH-02','Same intent returns saved voucher',{id:first.id,total:10.1},{id:replay.id,total:replay.total});
  check('CH-02','Replay has no committed effect',frozen,await state(c));
  for(const changed of [{...input,kind:'payment'},{...input,lines:[{...input.lines[0],amount:'10.11'}]},{...input,cash_memo:'محتوى آخر'}]) {
    const rejected:any=await capture(()=>T(c,(t:any)=>VCH.createVoucher(t,c,changed)));
    check('CH-02','Changed command rejects409',{rejected:true,status:409},{rejected:rejected.rejected,status:rejected.status});
    check('CH-02','Rejected voucher preserves all state',frozen,await state(c));
  }
  const second=await T(c,(t:any)=>VCH.createVoucher(t,c,{...input,request_id:'ch02-distinct'}));
  check('CH-02','Distinct legitimate voucher is allowed',true,second.id!==first.id);
});

function signal(){let open!:()=>void;const promise=new Promise<void>((r)=>open=r);return{promise,open};}
async function bounded<X>(p:Promise<X>,label:string):Promise<X>{let timer:any;try{return await Promise.race([p,new Promise<never>((_,r)=>timer=setTimeout(()=>r(new Error(label)),8000))]);}finally{clearTimeout(timer);}}
for(const kind of ['invoice','voucher'] as const) test(`CH-${kind==='invoice'?'03':'04'} same ${kind} request on two real connections under proved company lock`,{timeout:20000},async()=>{
  const id=kind==='invoice'?'CH-03':'CH-04',{c,branch,sale}=await fixture(id.replace('-',''));
  const input=kind==='invoice'?{...sale,request_id:`${id}-request`}:await voucherInput(c,branch.id,`${id}-request`);
  const run=(t:any)=>kind==='invoice'?INV.createInvoice(t,c,input):VCH.createVoucher(t,c,input);
  const held=signal(),release=signal(),started=signal();let apid=0,bpid=0;let bp:Promise<any>|undefined;
  const ap=capture(()=>T(c,async(t:any)=>{apid=(await t.query('select pg_backend_pid() as pid')).rows[0].pid;await t.query("set local lock_timeout='12000ms'");
    const real=t.query.bind(t);let gated=false;t.query=async(sql:any,...args:any[])=>{const r=await real(sql,...args);if(!gated&&String(sql).includes('select id from companies where id = $1 for update')){gated=true;held.open();await bounded(release.promise,'first lock release');}return r;};return run(t);}));
  try{
    await bounded(held.promise,'first company lock');
    bp=capture(()=>T(c,async(t:any)=>{bpid=(await t.query('select pg_backend_pid() as pid')).rows[0].pid;await t.query("set local lock_timeout='12000ms'");started.open();return run(t);}));
    await bounded(started.promise,'second connection');let blocked=false;
    for(let i=0;i<256;i++){const r:any=await inspect((q:any)=>q.query('select pg_blocking_pids($1) as blockers',[bpid]));if(r.rows[0].blockers.includes(apid)){blocked=true;break;}}
    check(id,'Second real connection blocks on first company lock',true,blocked);release.open();const a:any=await ap,b:any=await bp;
    check(id,'Both responses succeed with one saved identity',{first_rejected:false,second_rejected:false,same_id:true},{first_rejected:a.rejected,second_rejected:b.rejected,same_id:!a.rejected&&!b.rejected&&a.value.id===b.value.id});
    const saved:any=await inspect((q:any)=>q.query(`select count(*)::int as docs from ${kind==='invoice'?'invoices':'vouchers'} where company_id=$1 and request_id=$2`,[c.companyId,input.request_id]));
    check(id,'One document survives independent after-commit observation',1,saved.rows[0].docs);record(id,'Bounded deterministic replay schedule',{kind:'schedule',first_pid:apid,second_pid:bpid,blocked,independent_observer:true});
  }finally{release.open();await Promise.allSettled([ap,...(bp?[bp]:[])]);}
});

for(const [id,kind,point] of [['CH-05','invoice','stock'],['CH-06','invoice','first_line'],['CH-07','invoice','tax_state'],['CH-08','voucher','first_line'],['CH-09','voucher','document_link']] as const) {
  test(`${id} ${kind} controlled failure after real SQL ${point}`,async()=>{
    const {c,branch,sale}=await fixture(id.replace('-','')),input=kind==='invoice'?{...sale,request_id:`${id}-request`}:await voucherInput(c,branch.id,`${id}-request`),beforeState=await state(c);let injected=false;
    const failed:any=await capture(()=>T(c,async(t:any)=>{const real=t.query.bind(t);t.query=async(sql:any,...args:any[])=>{const r=await real(sql,...args),text=String(sql).toLowerCase();
      if(!injected&&((point==='stock'&&text.includes('update items set total_qty_milli'))||(point==='first_line'&&text.includes('insert into journal_lines'))||(point==='tax_state'&&text.includes('update zatca_state set icv'))||(point==='document_link'&&text.includes('update vouchers set entry_id')))){injected=true;throw new Error(`Controlled channel failure ${id}`);}return r;};return kind==='invoice'?INV.createInvoice(t,c,input):VCH.createVoucher(t,c,input);}));
    check(id,'Injected failure reached actual write and rejected',{injected:true,rejected:true},{injected,rejected:failed.rejected});
    check(id,'Independent reader verifies complete rollback of financial/document/stock/tax/sequence/audit state',beforeState,await state(c));
    const good:any=await T(c,(t:any)=>kind==='invoice'?INV.createInvoice(t,c,input):VCH.createVoucher(t,c,input));
    check(id,'Same intent succeeds after transient failure',kind==='invoice'?115:10.1,good.total);
  });
}

test('CH-10 AI changed valuation with identical sale total requires a fresh preview',async()=>{
  const {c,item,sale}=await fixture('CH10'),ai={...c,via:'ai' as const},input={...sale,lines:[{...sale.lines[0],price:'100.00'}]};
  const preview:any=await AI.callTool(ai,'create_invoice',input);
  check('CH-10','Independent initial preview',{total:115,cost:50},{total:preview.preview.total,cost:preview.preview.cost_total});
  // A legitimate receipt into existing stock changes moving-average valuation;
  // the sale proceeds remain115. This probes journal fingerprint beyond total.
  const supplier=(await T(c,(t:any)=>M.listParties(t,c,'supplier')))[0];
  await T(c,(t:any)=>INV.createInvoice(t,c,{kind:'purchase',branch_id:sale.branch_id,date:'2026-02-01',party_id:supplier.id,payment_method:'credit',paid:0,lines:[{item_id:item.id,unit_name:'وحدة',qty:8,price:'70.00'}]}));
  const beforeState=await state(c),failed:any=await capture(()=>AI.confirmTool(ai,preview.pending_id));
  check('CH-10','Different cost allocation rejects even though customer total is unchanged',{rejected:true,status:409},{rejected:failed.rejected,status:failed.status});
  check('CH-10','Fingerprint rejection rolls back everything including pending consumption',beforeState,await state(c));
  const fresh:any=await AI.callTool(ai,'create_invoice',input),saved:any=await AI.confirmTool(ai,fresh.pending_id);
  check('CH-10','New exact preview is accepted with independently expected moving average',{preview_cost:60,saved_cost:60,total:115},{preview_cost:fresh.preview.cost_total,saved_cost:saved.result.cost_total,total:saved.result.total});
});

test('CH-11 AI post-draft changed same total accounts requires new preview',async()=>{
  const c=await newCompany({code:'CH11'}),cash=await lookup(c,'110101'),capital=await lookup(c,'310101'),liability=await lookup(c,'210401'),ai={...c,via:'ai' as const};
  const input={date:'2026-02-01',description:'مسودة تأكيد وهمية',purpose:'normal' as const,lines:[{account_id:cash,debit:'10.00'},{account_id:capital,credit:'10.00'}]};
  const d:any=await T(c,(t:any)=>J.saveDraft(t,c,input)),preview:any=await AI.callTool(ai,'post_draft',{draft_id:d.id});
  await T(c,(t:any)=>J.saveDraft(t,c,{...input,lines:[input.lines[0],{account_id:liability,credit:'10.00'}]},d.id,d.version));
  const beforeState=await state(c),rejected:any=await capture(()=>AI.confirmTool(ai,preview.pending_id));
  check('CH-11','Same total with different account rejects',{rejected:true,status:409},{rejected:rejected.rejected,status:rejected.status});
  check('CH-11','No accidental draft posting or pending consumption',beforeState,await state(c));
  const fresh:any=await AI.callTool(ai,'post_draft',{draft_id:d.id}),done:any=await AI.confirmTool(ai,fresh.pending_id);
  check('CH-11','Fresh approved account is exactly what gets posted',liability,done.result.lines[1].account_id);
});

test('CH-12 AI callback failure restores pending and exact retry writes once',async()=>{
  const {c,sale}=await fixture('CH12'),ai={...c,via:'ai' as const},preview:any=await AI.callTool(ai,'create_invoice',sale),beforeState=await state(c);
  const failed:any=await capture(()=>AI.confirmTool(ai,preview.pending_id,async()=>{throw new Error('Controlled confirmation callback failure');}));
  check('CH-12','After-write callback failed',true,failed.rejected);
  check('CH-12','Document, GL, stock, tax, numbering, audit and pending all roll back',beforeState,await state(c));
  const done:any=await AI.confirmTool(ai,preview.pending_id),replayed:any=await capture(()=>AI.confirmTool(ai,preview.pending_id));
  check('CH-12','Retry saves original approved total exactly once',{total:115,replay_rejected:true},{total:done.result.total,replay_rejected:replayed.rejected});
});

test('CH-13 AI confirmation rechecks a revoked current membership using stale internal context',async()=>{
  const {c,sale}=await fixture('CH13'),e=await employee(c,null),ai={...e,via:'ai' as const},preview:any=await AI.callTool(ai,'create_invoice',sale);
  const membership=(await T(c,(t:any)=>t.query('select id from memberships where company_id=$1 and user_id=$2',[c.companyId,e.userId]))).rows[0];
  await T(c,(t:any)=>CO.setMemberStatus(t,c,membership.id,'inactive','إيقاف وهمي'));
  const beforeState=await state(c),failed:any=await capture(()=>AI.confirmTool(ai,preview.pending_id));
  check('CH-13','Current permission revocation rejects stale context',{rejected:true,status:403},{rejected:failed.rejected,status:failed.status});
  check('CH-13','No effect after revoked confirmation',beforeState,await state(c));
});

test('CH-14 server cash eligibility rejects noncash in cash group, expense and foreign company',async()=>{
  const c=await newCompany({code:'CH14'}),foreign=await newCompany({code:'CH14FOREIGN'}),branch=(await T(c,(t:any)=>M.structure(t,c))).branches[0],input=await voucherInput(c,branch.id);
  const good:any=await T(c,(t:any)=>VCH.createVoucher(t,c,input));check('CH-14','Explicit existing bank positive control',10.1,good.total);
  const beforeState=await state(c);
  for(const cash_account_id of [await lookup(c,'110104'),await lookup(c,'520101'),await lookup(foreign,'110101')]){
    const rejected:any=await capture(()=>T(c,(t:any)=>VCH.createVoucher(t,c,{...input,cash_account_id})));
    check('CH-14','Ineligible semantic cash account is refused',true,rejected.rejected);check('CH-14','Invalid cash has no committed effect',beforeState,await state(c));
  }
});

test('CH-15 source-owned voucher void is atomic and matches the exact original dimensions',async()=>{
  const c=await newCompany({code:'CH15'}),branch=(await T(c,(t:any)=>M.structure(t,c))).branches[0],input=await voucherInput(c,branch.id,'ch15-voucher');
  const original:any=await T(c,(t:any)=>VCH.createVoucher(t,c,input)),beforeState=await state(c);let injected=false;
  const bad:any=await capture(()=>T(c,async(t:any)=>{const real=t.query.bind(t);t.query=async(sql:any,...args:any[])=>{const r=await real(sql,...args);if(!injected&&String(sql).includes("update vouchers set status = 'voided'")){injected=true;throw new Error('Controlled void link failure');}return r;};return VCH.voidVoucher(t,c,original.id,'سبب اختبار','2026-02-02');}));
  check('CH-15','Void failure reached real document link',{injected:true,rejected:true},{injected,rejected:bad.rejected});check('CH-15','Reversal and document state roll back together',beforeState,await state(c));
  const done:any=await T(c,(t:any)=>VCH.voidVoucher(t,c,original.id,'سبب اختبار','2026-02-02'));
  const proof:any=await inspect(async(q:any)=>({voucher:(await q.query('select status,entry_id,void_entry_id from vouchers where id=$1',[original.id])).rows[0],lines:(await q.query('select account_id,sum(debit-credit)::text as net from journal_lines where company_id=$1 group by account_id order by account_id',[c.companyId])).rows}));
  check('CH-15','Source and ledger truth agree',{status:'voided',all_balances_zero:true,linked:true},{status:done.status,all_balances_zero:proof.lines.every((l:any)=>Number(l.net)===0),linked:!!proof.voucher.void_entry_id});
  const repeat:any=await capture(()=>T(c,(t:any)=>VCH.voidVoucher(t,c,original.id,'تكرار','2026-02-02')));check('CH-15','Duplicate void cannot reverse twice',true,repeat.rejected);
});


test('CH-16 legacy request identity with no proven content safely conflicts and exposes its saved reference',async()=>{
  const {c,sale,branch}=await fixture('CH16'),invoice:any=await T(c,(t:any)=>INV.createInvoice(t,c,sale)),input=await voucherInput(c,branch.id),voucher:any=await T(c,(t:any)=>VCH.createVoucher(t,c,input));
  // Synthetic legacy metadata: mirrors the NULL hash deliberately preserved by
  // the migration. Financial rows are not modified; actual populated upgrade
  // preservation is covered separately by the migration suite.
  await T(c,async(t:any)=>{await t.query('update invoices set request_id=$2,request_hash=NULL where id=$1',[invoice.id,'ch16-legacy-invoice']);await t.query('update vouchers set request_id=$2,request_hash=NULL where id=$1',[voucher.id,'ch16-legacy-voucher']);});
  const beforeState=await state(c),app=buildApp();
  try{
    for(const [type,doc,body] of [['invoice',invoice,{...sale,request_id:'ch16-legacy-invoice'}],['voucher',voucher,{...input,request_id:'ch16-legacy-voucher'}]] as const){
      const response:any=await http(app,c,'POST',type==='invoice'?'/api/invoices':'/api/vouchers',body),data=response.json();
      check('CH-16','Unproved historical content cannot replay as new success',409,response.statusCode);
      check('CH-16','Conflict includes recoverable existing document reference',{type,id:doc.id,kind:doc.kind,number:doc.number,url:`/api/${type==='invoice'?'invoices':'vouchers'}/id/${doc.id}`},data.details?.existing_document);
      check('CH-16','Historical conflict has no financial or document mutation',beforeState,await state(c));
    }
  }finally{await app.close();}
});

test('CH-17 custom cash account eligibility is explicit and dated, including later noncash exclusion',async()=>{
  const CF=await import(process.env.DAFTAR_SOURCE_ROOT + '/server/src/core/cashflow.ts');
  const c=await newCompany({code:'CH17'}),branch=(await T(c,(t:any)=>M.structure(t,c))).branches[0],input=await voucherInput(c,branch.id),custom=await lookup(c,'110103');
  await T(c,(t:any)=>CF.defineCashFlowAccount(t,c,{account_id:custom,valid_from:'2026-02-02',kind:'cash',rationale:'نقد مستديم حقيقي معرف بإقرار وهمي للاختبار'}));
  let beforeState=await state(c);const old:any=await capture(()=>T(c,(t:any)=>VCH.createVoucher(t,c,{...input,cash_account_id:custom,date:'2026-02-01'})));
  check('CH-17','Future cash definition is never borrowed by earlier voucher',true,old.rejected);check('CH-17','Pre-effective definition rejects with no effect',beforeState,await state(c));
  const positive:any=await T(c,(t:any)=>VCH.createVoucher(t,c,{...input,cash_account_id:custom,date:'2026-02-02'}));check('CH-17','Dated explicit custom cash positive control',10.1,positive.total);
  await T(c,(t:any)=>CF.defineCashFlowAccount(t,c,{account_id:custom,valid_from:'2026-03-01',kind:'non_cash',rationale:'انتهت الصفة النقدية؛ تعريف اختبار جديد لا يعدل الحركة السابقة'}));
  beforeState=await state(c);const later:any=await capture(()=>T(c,(t:any)=>VCH.createVoucher(t,c,{...input,cash_account_id:custom,date:'2026-03-01'})));
  check('CH-17','Later explicit noncash account rejects as cash',true,later.rejected);check('CH-17','Later rejection preserves historical voucher and all balances',beforeState,await state(c));
  await T(c,(t:any)=>CF.defineCashFlowAccount(t,c,{account_id:input.cash_account_id,valid_from:'2026-03-01',kind:'non_cash',rationale:'تعريف صريح يستبعد حساب دور البنك القديم'}));
  beforeState=await state(c);const mapped:any=await capture(()=>T(c,(t:any)=>VCH.createVoucher(t,c,{...input,date:'2026-03-01'})));
  check('CH-17','Explicit noncash overrides a legacy cash/bank pack role',true,mapped.rejected);check('CH-17','Pack fallback cannot override explicit dated evidence',beforeState,await state(c));
});


test('CH-18 real HTTP lexical subcent amounts reject across invoice price/paid and voucher amount without effect',async()=>{
  const {c,sale,branch}=await fixture('CH18'),app=buildApp();
  try{
    const cookie=await login(app,c),headers={cookie,'x-company-id':String(c.companyId),'content-type':'application/json'},input=await voucherInput(c,branch.id);
    for(const [url,payload] of [['/api/invoices',JSON.stringify(sale).replace('"price":"100.00"','"price":0.10000000000000001')],['/api/invoices',JSON.stringify(sale).replace('"paid":"0"','"paid":0.10000000000000001')],['/api/vouchers',JSON.stringify(input).replace('"amount":"10.10"','"amount":0.10000000000000001')]] as const){
      const beforeState=await state(c),bad=await app.inject({method:'POST',url,headers,payload});
      check('CH-18','Original monetary lexeme cannot round into accepted two-decimal amount',400,bad.statusCode);check('CH-18','Lexical rejection has no document, stock, GL, tax or audit effect',beforeState,await state(c));
    }
    const goodInvoice=await app.inject({method:'POST',url:'/api/invoices',headers,payload:{...sale,lines:[{...sale.lines[0],price:'0.10'}]}}),goodVoucher=await app.inject({method:'POST',url:'/api/vouchers',headers,payload:{...input,lines:[{...input.lines[0],amount:'0.10'}]}});
    check('CH-18','Valid two-decimal controls remain available',{invoice:200,voucher:200},{invoice:goodInvoice.statusCode,voucher:goodVoucher.statusCode});
    check('CH-18','Valid controls preserve independent exact amounts',{invoice_total:'0.12',voucher_total:'0.10'},{invoice_total:goodInvoice.json().total_exact,voucher_total:goodVoucher.json().total_exact});
  }finally{await app.close();}
});

test('CH-19 exact large intermediary and aggregate numeric domain on real document and journal',async()=>{
  const {c,sale,item,branch}=await fixture('CH19');
  await T(c,(t:any)=>M.saveItem(t,c,{code:item.code,name_ar:item.name_ar,base_unit:'وحدة',vat_rate_pct:0,units:[{...item.units[0],price:100}]},item.id));
  const priceHalalas=9007199254740990n,quantityMilli=151n,expectedHalalas=(priceHalalas*quantityMilli+500n)/1000n;
  const expectedText=`${expectedHalalas/100n}.${String(expectedHalalas%100n).padStart(2,'0')}`;
  assert.equal(expectedText,'13600870874658.89');
  const doc:any=await T(c,(t:any)=>INV.createInvoice(t,c,{...sale,lines:[{...sale.lines[0],qty:0.151,price:'90071992547409.90'}]}));
  const observed:any=await inspect(async(q:any)=>({invoice:(await q.query('select total::text,subtotal::text,vat::text,cost_total::text from invoices where id=$1',[doc.id])).rows[0],lines:(await q.query('select debit::text,credit::text from journal_lines where entry_id=$1 order by line_no',[doc.entry_id])).rows}));
  check('CH-19','Independent BigInt oracle agrees with raw document and exact wire',{document_halalas:expectedHalalas.toString(),wire_total:expectedText,wire_line:expectedText,vat:'0',cost:'755'},{document_halalas:observed.invoice.total,wire_total:doc.total_exact,wire_line:doc.lines[0].total_exact,vat:observed.invoice.vat,cost:observed.invoice.cost_total});
  check('CH-19','The same exact sale proceeds reach journal debit and revenue credit',{debit:expectedText,credit:expectedText},{debit:observed.lines[0].debit,credit:observed.lines[1].credit});
  const beforeState=await state(c);
  const over:any=await capture(()=>T(c,(t:any)=>INV.createInvoice(t,c,{...sale,discount_pct:100,lines:[{...sale.lines[0],qty:1,price:'90071992547409.90'},{...sale.lines[0],qty:1,price:'90071992547409.90'}]})));
  check('CH-19','Unsafe subtotal rejects even when complete discount makes cash/net small',true,over.rejected);check('CH-19','Overflow rejection preserves all financial and stock state',beforeState,await state(c));
  const voucher=await voucherInput(c,branch.id),badVoucher:any=await capture(()=>T(c,(t:any)=>VCH.createVoucher(t,c,{...voucher,lines:[{...voucher.lines[0],amount:'90071992547409.90'},{...voucher.lines[0],amount:'90071992547409.90'}]})));
  check('CH-19','Unsafe voucher aggregate rejects',true,badVoucher.rejected);check('CH-19','Aggregate voucher rejection preserves all state',beforeState,await state(c));
  const largeVoucher:any=await T(c,(t:any)=>VCH.createVoucher(t,c,{...voucher,lines:[{...voucher.lines[0],amount:'90071992547409.91'}]}));
  const raw:any=await inspect((q:any)=>q.query('select total::text from vouchers where id=$1',[largeVoucher.id]));
  check('CH-19','Safe halala boundary has exact text even when legacy Number display is lossy',{raw:'9007199254740991',wire:'90071992547409.91',line:'90071992547409.91',journal:'90071992547409.91'},{raw:raw.rows[0].total,wire:largeVoucher.total_exact,line:largeVoucher.lines[0].amount_exact,journal:largeVoucher.journal[0].debit_exact});
  const largeInvoice:any=await T(c,(t:any)=>INV.createInvoice(t,c,{...sale,lines:[{...sale.lines[0],qty:1,price:'90071992547409.91'}]}));
  const qr=Buffer.from(largeInvoice.qr,'base64');let qrTotal:string|null=null;
  for(let at=0;at<qr.length;){const tag=qr[at++],length=qr[at++],value=qr.subarray(at,at+length).toString('utf8');at+=length;if(tag===4)qrTotal=value;}
  check('CH-19','Existing QR adapter takes the same exact amount as the header',{header:'90071992547409.91',qr:'90071992547409.91'},{header:largeInvoice.total_exact,qr:qrTotal});
});


test('CH-20 legacy bigint read contract preserves raw text without rewriting financial rows',async()=>{
  const {c,branch,customer,item,sale}=await fixture('CH20'),halalas='9007199254740993',amount='90071992547409.93';
  const cash=await lookup(c,'110101'),capital=await lookup(c,'310101'),receivables=await lookup(c,'110201'),sales=await lookup(c,'410101');
  // A deliberate synthetic imported read fixture with exact linked GL. This
  // bypasses the numeric creation channel solely to represent an old int8 row;
  // it does not certify historical inventory, tax issuance, or invoice business
  // calculations. No existing document or financial line is changed.
  const imported:any=await T(c,async(t:any)=>{
    const invoiceEntry:any=await J.postOwnedEntry(t,c,{date:'2026-02-01',description:'قراءة فاتورة تاريخية وهمية',purpose:'normal',branch_id:branch.id,
      lines:[{account_id:receivables,party_id:customer.id,debit:amount},{account_id:sales,credit:amount},{account_id:cash,debit:'0.01'},{account_id:receivables,party_id:customer.id,credit:'0.01'}]},{origin:'invoice'});
    const invoice:any=(await t.query(`insert into invoices(company_id,kind,number,branch_id,date,party_id,party_name,payment_method,paid,subtotal,discount,vat,total,cost_total,entry_id,created_by,created_by_name)
      values($1,'sale',900,$2,'2026-02-01',$3,'عميل قراءة تاريخية','credit',1,$4,0,0,$4,0,$5,$6,$7) returning id`,[c.companyId,branch.id,customer.id,halalas,invoiceEntry.id,c.userId,c.userName])).rows[0];
    const warehouse=(await t.query('select id from warehouses where company_id=$1 and branch_id=$2 order by id limit 1',[c.companyId,branch.id])).rows[0];
    await t.query(`insert into invoice_lines(company_id,invoice_id,branch_id,line_no,item_id,item_code,item_name,unit_name,factor_milli,warehouse_id,qty_milli,price,net,vat_rate_bp,vat,total,cost)
      values($1,$2,$3,1,$4,'CHANNEL-ONE','صنف قراءة تاريخية','وحدة',1000,$5,1000,$6,$6,0,0,$6,0)`,[c.companyId,invoice.id,branch.id,item.id,warehouse.id,halalas]);
    const voucherEntry:any=await J.postOwnedEntry(t,c,{date:'2026-02-01',description:'قراءة سند تاريخي وهمي',purpose:'normal',branch_id:branch.id,
      lines:[{account_id:cash,debit:amount},{account_id:capital,credit:amount}]},{origin:'voucher'});
    const voucher:any=(await t.query(`insert into vouchers(company_id,kind,number,branch_id,date,cash_account_id,total,entry_id,created_by,created_by_name)
      values($1,'receipt',900,$2,'2026-02-01',$3,$4,$5,$6,$7) returning id`,[c.companyId,branch.id,cash,halalas,voucherEntry.id,c.userId,c.userName])).rows[0];
    await t.query('insert into voucher_lines(company_id,voucher_id,branch_id,account_id,amount) values($1,$2,$3,$4,$5)',[c.companyId,voucher.id,branch.id,capital,halalas]);
    return {invoice_id:invoice.id,invoice_entry_id:invoiceEntry.id,voucher_id:voucher.id,voucher_entry_id:voucherEntry.id};
  });
  const raw=()=>inspect(async(q:any)=>({invoice:(await q.query('select total::text,subtotal::text,paid::text from invoices where id=$1',[imported.invoice_id])).rows,
    invoice_lines:(await q.query('select price::text,net::text,total::text from invoice_lines where invoice_id=$1 order by line_no',[imported.invoice_id])).rows,
    voucher:(await q.query('select total::text from vouchers where id=$1',[imported.voucher_id])).rows,
    voucher_lines:(await q.query('select amount::text from voucher_lines where voucher_id=$1 order by id',[imported.voucher_id])).rows,
    journal:(await q.query('select entry_id,line_no,debit::text,credit::text from journal_lines where entry_id=any($1) order by entry_id,line_no',[[imported.invoice_entry_id,imported.voucher_entry_id]])).rows}));
  const beforeState=await state(c),beforeRaw=await raw(),invoice:any=await T(c,(t:any)=>INV.getInvoice(t,c,imported.invoice_id)),voucher:any=await T(c,(t:any)=>VCH.getVoucher(t,c,imported.voucher_id));
  check('CH-20','Independent literal survives above MAXSAFE as exact header/line/journal fields',{invoice:amount,line:amount,remaining:'90071992547409.92',voucher:amount,voucher_line:amount,journal:amount},
    {invoice:invoice.total_exact,line:invoice.lines[0].total_exact,remaining:invoice.remaining_exact,voucher:voucher.total_exact,voucher_line:voucher.lines[0].amount_exact,journal:voucher.journal[0].debit_exact});
  const invoiceList:any=await T(c,(t:any)=>INV.listInvoices(t,c,{})),voucherList:any=await T(c,(t:any)=>VCH.listVouchers(t,c,{}));
  check('CH-20','List interfaces preserve exact read fields too',{invoice:amount,voucher:amount},{invoice:invoiceList.find((d:any)=>d.id===imported.invoice_id).total_exact,voucher:voucherList.find((d:any)=>d.id===imported.voucher_id).total_exact});
  check('CH-20','Exact aliases do not rewrite any financial document or linked journal',beforeRaw,await raw());check('CH-20','Reads have no financial, sequence or audit effect',beforeState,await state(c));
  const denied:any=await capture(()=>T(c,(t:any)=>INV.createInvoice(t,c,{...sale,lines:[{...sale.lines[0],price:amount}]})));
  check('CH-20','Read compatibility does not expand the numeric creation domain',true,denied.rejected);check('CH-20','Rejected new out-domain document leaves all state intact',beforeRaw,await raw());
  record('CH-20','Scope of imported read fixture',{kind:'limit',raw_int8_halalas:halalas,exact_sar:amount,linked_gl_exact:true,not_a_business_cycle_or_tax_compliance_certificate:true,existing_number_fields_retained:true});
});
