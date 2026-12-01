import { test, before, after } from 'node:test';
import { setup, teardown, newCompany, T, inspect, post, lookup, check, record, capture,
  reauth, A, J, B, S, SN } from './audit-helpers.ts';
before(() => setup('reference obligations'));
after(teardown);

test('RO-01 independent decimal 0.10 plus 0.20 equals 0.30, with committed line-level values', async () => {
  const c = await newCompany({ code: 'RO01' });
  const [cash, bank, capital] = await Promise.all(['110101','110102','310101'].map(x => lookup(c,x)));
  const p = await post(c, { date: '2026-01-01', description: 'كسور مستقلة', purpose: 'normal', equity_class: 'contribution',
    lines: [{account_id:cash,debit:'0.10'},{account_id:bank,debit:'0.20'},{account_id:capital,credit:'0.30'}] });
  const lines = await inspect(async(q:any) => (await q.query('select debit::text,credit::text from journal_lines where entry_id=$1 order by line_no',[p.id])).rows);
  check('RO-01','Each cell is independent decimal expectation', [{debit:'0.10',credit:'0.00'},{debit:'0.20',credit:'0.00'},{debit:'0.00',credit:'0.30'}], lines);
});

test('RO-02 five committed journal lines balance to independently fixed 100000 per side', async () => {
  const c=await newCompany({code:'RO02'});
  const ids=await Promise.all(['110101','110102','310101','210101','410101'].map(x=>lookup(c,x)));
  const p=await post(c,{date:'2026-01-01',description:'خمس سطور مستقلة',purpose:'normal',equity_class:'contribution',
    lines:[{account_id:ids[0],debit:'60000.01'},{account_id:ids[1],debit:'39999.99'},
      {account_id:ids[2],credit:'70000.00'},{account_id:ids[3],credit:'20000.00'},{account_id:ids[4],credit:'10000.00'}]});
  const actual=await inspect(async(q:any)=>(await q.query('select count(*)::int as lines,sum(debit)::text as debit,sum(credit)::text as credit from journal_lines where entry_id=$1',[p.id])).rows[0]);
  check('RO-02','Independent five-line aggregate', {lines:5,debit:'100000.00',credit:'100000.00'}, actual);
});

test('RO-03 report boundaries, backdated ordering, running balances, reversal dates and no-movement range', async () => {
  const c=await newCompany({code:'RO03'}),cash=await lookup(c,'110101'),capital=await lookup(c,'310101');
  const save=(date:string,amount:string)=>post(c,{date,description:'حركة تاريخ مستقلة',purpose:'normal',equity_class:'contribution',
    lines:[{account_id:cash,debit:amount},{account_id:capital,credit:amount}]});
  const ten=await save('2026-01-10','100.00');
  await save('2026-01-01','10.00');await save('2026-02-01','2.00');
  const reversal=await T(c,t=>J.reverseEntry(t,c,ten.id,'2026-03-01'));
  await T(c,t=>J.postDraft(t,c,reversal.id,reversal.version));
  const ledger=(from:string,to:string)=>T(c,t=>B.ledger(t,c,cash,{from,to,mode:'raw'}));
  const before=await ledger('2025-12-01','2025-12-31');
  check('RO-03','Before first journal remains zero', {opening:'0.00',debit:'0.00',credit:'0.00',closing:'0.00',lines:0},
    {opening:before.opening,debit:before.total_debit,credit:before.total_credit,closing:before.closing,lines:before.lines.length});
  const jan=await ledger('2026-01-01','2026-01-31');
  check('RO-03','Date order and each independent running balance', [{date:'2026-01-01',balance:'10.00'},{date:'2026-01-10',balance:'110.00'}],jan.lines.map((x:any)=>({date:x.date,balance:x.balance})));
  const feb=await ledger('2026-02-01','2026-02-28');
  check('RO-03','First-day event included once in movement, not opening', {opening:'110.00',debit:'2.00',credit:'0.00',closing:'112.00'},
    {opening:feb.opening,debit:feb.total_debit,credit:feb.total_credit,closing:feb.closing});
  const empty=await ledger('2026-02-02','2026-02-28');
  check('RO-03','No movement opening equals closing', {opening:'112.00',debit:'0.00',credit:'0.00',closing:'112.00'},
    {opening:empty.opening,debit:empty.total_debit,credit:empty.total_credit,closing:empty.closing});
  const mar=await ledger('2026-03-01','2026-03-31');
  check('RO-03','Reversal affects its own date only', {opening:'112.00',debit:'0.00',credit:'100.00',closing:'12.00'},
    {opening:mar.opening,debit:mar.total_debit,credit:mar.total_credit,closing:mar.closing});
  const wrong=await capture(()=>ledger('2026-02-28','2026-02-01'));
  check('RO-03','Invalid report range refused',true,wrong.rejected);
});

test('RO-04 mixed debit/credit child balances are not netted or double-counted into grand total', async()=>{
  const c=await newCompany({code:'RO04'}),ids=await Promise.all(['110101','110102','310101'].map(x=>lookup(c,x)));
  await post(c,{date:'2026-01-01',description:'أوراق مدين ودائن',purpose:'normal',equity_class:'contribution',
    lines:[{account_id:ids[0],debit:'100.00'},{account_id:ids[1],credit:'60.00'},{account_id:ids[2],credit:'40.00'}]});
  const tb=await T(c,t=>B.trialBalance(t,c,{from:'2026-01-01',to:'2026-01-31',mode:'raw'}));
  const parent=tb.rows.find((x:any)=>x.code==='1101');
  check('RO-04','Parent preserves both child sides',{debit:'100.00',credit:'60.00'},
    {debit:parent.closing_debit,credit:parent.closing_credit});
  check('RO-04','Grand total excludes duplicate parent rows',{debit:'100.00',credit:'100.00'},
    {debit:tb.totals.closing_debit,credit:tb.totals.closing_credit});
});

test('RO-05 unmapped effective account remains in trial balance and actually blocks approved snapshot',async()=>{
  const c=await newCompany({code:'RO05'}),capital=await lookup(c,'310101');
  const a=await T(c,t=>A.createAccount(t,c,{code:'999905',name:'حساب بلا ربط عرض',classification:'asset',is_group:false,nature:'debit',closing:'permanent',start_date:'2026-01-01'}));
  await post(c,{date:'2026-01-01',description:'حركة بلا ربط عرض',purpose:'normal',equity_class:'contribution',lines:[{account_id:a.id,debit:'5.00'},{account_id:capital,credit:'5.00'}]});
  const bs=await T(c,t=>S.balanceSheet(t,c,{to:'2026-12-31'}));
  const tb=await T(c,t=>B.trialBalance(t,c,{from:'2026-01-01',to:'2026-12-31',mode:'raw'}));
  check('RO-05','Unmapped account is not lost from raw trial balance','5.00',tb.rows.find((x:any)=>x.account_id===a.id).closing_debit);
  check('RO-05','Position has a reported mapping issue',true,bs.issues.some((x:any)=>x.type==='unmapped'||x.code==='unmapped'));
  const proof=await reauth(c,'snapshot.approve');
  const saved=await capture(()=>T(c,t=>SN.freeze(t,c,{report_type:'balance_sheet',params:{to:'2026-12-31'},approve:true,reauth:proof}),{serializable:true}));
  check('RO-05','Actual approval request is refused',true,saved.rejected);
});

test('RO-06 exact text money survives ledger, position and immutable snapshot beyond Number safe precision',async()=>{
  const c=await newCompany({code:'RO06'}),cash=await lookup(c,'110101'),capital=await lookup(c,'310101');
  const amount='90071992547409.93';
  await post(c,{date:'2026-01-01',description:'مبلغ نصي ضخم مستقل',purpose:'normal',equity_class:'contribution',lines:[{account_id:cash,debit:amount},{account_id:capital,credit:amount}]});
  const ledger=await T(c,t=>B.ledger(t,c,cash,{from:'2026-01-01',to:'2026-12-31',mode:'raw'}));
  const bs=await T(c,t=>S.balanceSheet(t,c,{to:'2026-12-31'}));
  const snapshot=await T(c,t=>SN.freeze(t,c,{report_type:'balance_sheet',params:{to:'2026-12-31'}}),{serializable:true});
  check('RO-06','Independent string amount at all three outputs',{ledger:amount,assets:amount,snapshot:amount},
    {ledger:ledger.closing,assets:bs.totals.assets,snapshot:snapshot.content.totals.assets});
});
