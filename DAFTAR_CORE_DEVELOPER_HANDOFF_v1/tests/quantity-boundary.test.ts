import test,{before,after} from 'node:test';
import {setup,teardown,newCompany,T,inspect,M,INV,check,record,capture,buildApp,login} from './audit-helpers.ts';
before(()=>setup('quantity-to-money-boundary'));
after(teardown);
record('IR-10','Independent literal quantity-to-money expectations before fixture',{kind:'independent_oracle',source:'Literal decimal quantity9007199254740.989 × price10.00SAR = amount90071992547409.89SAR; milli9007199254740989; no product parser or calculator used.',expected:{large_quantity:'9007199254740.989',large_milli:'9007199254740989',price:'10.00',large_amount:'90071992547409.89',large_halala:'9007199254740989',allowed:'Either full exact persisted document/stock/journal, or explicit rejection with no committed effect',small_quantity:'0.151',small_milli:'151',small_amount:'1.51'}});

test('IR-10 large quantity cannot lose milli and alter an otherwise safe money result; exact small quantity stays supported',async()=>{
  const c=await newCompany({code:'IR10'}),branch=(await T(c,t=>M.structure(t,c))).branches[0];
  const supplier=await T(c,t=>M.createParty(t,c,{kind:'supplier',name:'مورد وهمي لاختبار دقة الكمية'}));
  const item=await T(c,t=>M.saveItem(t,c,{code:'IR10-ITEM',name_ar:'صنف حد الكمية والمبلغ',base_unit:'وحدة',vat_rate_pct:0,units:[{name:'وحدة',factor:1,price:10,is_default:true}]}));
  const state=()=>inspect(async t=>{
    const out:any={};
    for(const name of ['invoices','invoice_lines','items','item_stock','journal_entries','journal_lines','doc_sequences','audit_log','zatca_state','entry_sequences']) {
      const order=name==='doc_sequences'?'kind':name==='item_stock'?'item_id,warehouse_id':['zatca_state','entry_sequences'].includes(name)?'company_id':'id';
      out[name]=(await t.query(`select * from ${name} where company_id=$1 order by ${order}`,[c.companyId])).rows;
    }
    out.book_version=(await t.query('select book_version from companies where id=$1',[c.companyId])).rows[0].book_version;
    return out;
  });
  const input=(qty:string,request_id:string)=>({kind:'purchase',branch_id:branch.id,date:'2026-01-03',party_id:supplier.id,payment_method:'credit',request_id,lines:[{item_id:item.id,qty,price:'10.00'}]});
  const before=await state(),large=await capture(()=>T(c,t=>INV.createInvoice(t,c,input('9007199254740.989','IR10-large-'+c.companyId)))),after=await state();
  if(large.rejected) {
    record('IR-10','Large quantity explicitly refused',{kind:'refused_boundary',outcome:large,before,after});
    check('IR-10','unsupported quantity refuses without partial financial/document/stock effect',before,after);
  } else {
    const actual=await inspect(async t=>({
      document:(await t.query('select total::text from invoices where company_id=$1 and id=$2',[c.companyId,large.value.id])).rows[0].total,
      quantity:(await t.query('select qty_milli::text from invoice_lines where company_id=$1 and invoice_id=$2',[c.companyId,large.value.id])).rows[0].qty_milli,
      stock:(await t.query('select total_qty_milli::text from items where company_id=$1 and id=$2',[c.companyId,item.id])).rows[0].total_qty_milli,
      journal:(await t.query('select sum(debit)::text debit,sum(credit)::text credit from journal_lines where company_id=$1',[c.companyId])).rows[0],
    }));
    record('IR-10','Accepted large quantity actual persisted and journal evidence',{kind:'accepted_boundary',expected:{document:'9007199254740989',quantity:'9007199254740989',stock:'9007199254740989',journal:{debit:'90071992547409.89',credit:'90071992547409.89'}},actual,before,after});
    check('IR-10','accepted quantity and all resulting money retain exact original intent',{document:'9007199254740989',quantity:'9007199254740989',stock:'9007199254740989',journal:{debit:'90071992547409.89',credit:'90071992547409.89'}},actual);
  }
  const positive=await T(c,t=>INV.createInvoice(t,c,input('0.151','IR10-small-'+c.companyId)));
  const small=await inspect(async t=>({
    line:(await t.query('select qty_milli::text,price::text,total::text from invoice_lines where company_id=$1 and invoice_id=$2',[c.companyId,positive.id])).rows[0],
    journal:(await t.query('select sum(debit)::text debit,sum(credit)::text credit from journal_lines where company_id=$1 and entry_id=$2',[c.companyId,positive.entry_id])).rows[0],
  }));
  check('IR-10','ordinary three-decimal quantity still posts precise amount',{line:{qty_milli:'151',price:'1000',total:'151'},journal:{debit:'1.51',credit:'1.51'}},small);
  record('IR-10','correct small quantity positive control',{kind:'positive_control',small});
});

record('IR-11','Strict three-decimal quantity expectations before HTTP execution',{kind:'independent_oracle',expected:{text_quantity:'0.1000000009',numeric_lexeme:'0.10000000000000001',both_rejected_before_effect:true,positive_quantity:'0.151',positive_amount:'1.51'},source:'The channel declares at most three quantity decimals. An epsilon or Number collapse must not authorize a more precise supplied decimal.'});
test('IR-11 exact supplied quantity precision is checked before epsilon rounding or JSON Number collapse',async()=>{
  const c=await newCompany({code:'IR11'}),branch=(await T(c,t=>M.structure(t,c))).branches[0];
  const supplier=await T(c,t=>M.createParty(t,c,{kind:'supplier',name:'مورد وهمي لعقد الدقة'})),item=await T(c,t=>M.saveItem(t,c,{code:'IR11-ITEM',name_ar:'صنف اختبار دقة النص',base_unit:'وحدة',vat_rate_pct:0,units:[{name:'وحدة',factor:1,price:10,is_default:true}]}));
  const state=()=>inspect(async t=>({
    invoices:(await t.query('select id,total::text from invoices where company_id=$1 order by id',[c.companyId])).rows,
    invoice_lines:(await t.query('select id,qty_milli::text,total::text from invoice_lines where company_id=$1 order by id',[c.companyId])).rows,
    stock:(await t.query('select total_qty_milli::text,stock_value::text from items where company_id=$1 and id=$2',[c.companyId,item.id])).rows,
    journal:(await t.query('select id,entry_id,line_no,debit::text,credit::text from journal_lines where company_id=$1 order by id',[c.companyId])).rows,
    sequences:(await t.query('select kind,next from doc_sequences where company_id=$1 order by kind',[c.companyId])).rows,
    book_version:(await t.query('select book_version from companies where id=$1',[c.companyId])).rows[0].book_version,
    audit:(await t.query('select count(*)::int n from audit_log where company_id=$1',[c.companyId])).rows[0].n,
  }));
  const app=await buildApp();try {
    const cookie=await login(app,c),headers={cookie,'x-company-id':String(c.companyId),'content-type':'application/json'},initial=await state(),responses:any[]=[];
    for(const [label,rawQty] of [['decimal text beyond3','"0.1000000009"'],['JSON numeric lexeme beyond3','0.10000000000000001']]) {
      const before=await state();
      const payload=`{"kind":"purchase","branch_id":${branch.id},"date":"2026-01-03","party_id":${supplier.id},"payment_method":"credit","request_id":"IR11-${responses.length}-${c.companyId}","lines":[{"item_id":${item.id},"qty":${rawQty},"price":"10.00"}]}`;
      const result=await app.inject({method:'POST',url:'/api/invoices',headers,payload}),after=await state();
      responses.push({label,raw_quantity:rawQty,status:result.statusCode,before,after,rejected:result.statusCode>=400&&result.statusCode<500});
    }
    record('IR-11','Actual two HTTP precision boundary results before assertions',{kind:'http_quantity_precision',initial,responses,final:await state()});
    check('IR-11','both excessive decimal inputs reject before rounding',[true,true],responses.map(x=>x.rejected));
    check('IR-11','all rejected inputs leave financial/document/stock/sequence/audit unchanged',initial,await state());
    for(const [index,qty] of ['0.151',0.151].entries()) {
      const positive=await app.inject({method:'POST',url:'/api/invoices',headers,payload:{kind:'purchase',branch_id:branch.id,date:'2026-01-03',party_id:supplier.id,payment_method:'credit',request_id:'IR11-positive-'+index+'-'+c.companyId,lines:[{item_id:item.id,qty,price:'10.00'}]}});
      check('IR-11','ordinary three-decimal '+typeof qty+' remains accepted',200,positive.statusCode);
    }
    const after=await state();check('IR-11','positive text and numeric quantities produce exact document money',[{qty_milli:'151',total:'151'},{qty_milli:'151',total:'151'}],after.invoice_lines.map((x:any)=>({qty_milli:x.qty_milli,total:x.total})));
    record('IR-11','HTTP strict precision positive control',{kind:'positive_control',after});
  }finally{await app.close();}
});
