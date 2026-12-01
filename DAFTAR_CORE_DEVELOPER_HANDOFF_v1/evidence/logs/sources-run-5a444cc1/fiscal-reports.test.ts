import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newCompany, T, inspect, post, lookup, check, record, reauth, employee, http as callHttp, buildApp, F, CL, B, S, SN, RV, J, AT, M } from './audit-helpers.ts';
import type { Ctx } from './audit-helpers.ts';
const { createYear, startReview, reopenYear, lockPeriod, reopenPeriod } = F;
const { closeYear } = CL;
const { trialBalance, ledger } = B;
const { incomeStatement, balanceSheet, equityChanges } = S;
const { freeze, getSnapshot, contentHash } = SN;
const { createCycle, createBatch } = RV;
const { saveDraft, postEntry, setDraftStatus } = J;
const { addAttachment } = AT;
const { createBranch } = M;
let app: any;
const http = (c: Ctx, method: string, url: string, payload?: any) => callHttp(app, c, method, url, payload);
before(async () => { await setup(); app = buildApp(); await app.ready(); });
after(async () => { await app.close(); await teardown(); });
const range26 = { from: '2026-01-01', to: '2026-12-31' };
const y26 = async (c: Ctx) => (await T(c, (t) => t.query('select id from fiscal_years where start_date = $1', ['2026-01-01']))).rows[0].id;
const periodJan = async (c: Ctx) => (await T(c, (t) => t.query('select id from periods where start_date = $1', ['2026-01-01']))).rows[0].id;
const denied = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch { return true; } };
const branches = async (c: Ctx) => {
  const a = await T(c, (t) => createBranch(t, c, { name: 'audit branch A' }));
  const b = await T(c, (t) => createBranch(t, c, { name: 'audit branch B' }));
  return { a: a.id, b: b.id };
};
const accounts = async (c: Ctx) => ({ cash: await lookup(c, '110101'), capital: await lookup(c, '310101'), sales: await lookup(c, '410101'), expense: await lookup(c, '520101'), retained: await lookup(c, '330101') });
const entry = (description: string, date: string, debit: number, credit: number, amount: string, extra: any = {}) => ({ description, date, purpose: 'normal', lines: [{ account_id: debit, debit: amount }, { account_id: credit, credit: amount }], ...extra });
const state = async (c: Ctx, year: number) => T(c, async (t) => {
  const { rows: [s] } = await t.query(`select status,
    (select count(*)::int from drafts where company_id=$2 and status='draft') as unresolved_drafts,
    (select count(*)::int from closing_runs where year_id=$1) as closing_runs,
    (select count(*)::int from report_snapshots where year_id=$1) as snapshots
    from fiscal_years where id=$1`, [year, c.companyId]);
  return s;
});

test('FR-01 HTTP year transition controls and final-through-reopen bypass', async () => {
  const c = await newCompany({ code: 'FR01' }); const a = await accounts(c); const year = await y26(c);
  const e = await employee(c, null); const other = await newCompany({ code: 'FR01OTHER' });
  await T(c, (t) => saveDraft(t, c, entry('unresolved draft', '2026-01-10', a.cash, a.sales, '11.00')));
  await http(c, 'POST', `/api/years/${year}/review`, {});
  const base = { to: 'open', periods_to: 'open', reason: 'audit transition' };
  const wrong = await http(c, 'POST', `/api/years/${year}/reopen`, { ...base, reauth: 'audit-invalid-token' });
  const action = await http(c, 'POST', `/api/years/${year}/reopen`, { ...base, reauth: await reauth(c, 'year.close') });
  const company = await http(c, 'POST', `/api/years/${year}/reopen`, { ...base, reauth: await reauth(other, 'year.reopen') });
  const role = await http(e, 'POST', `/api/years/${year}/reopen`, { ...base, reauth: await reauth(e, 'year.reopen') });
  const reason = await http(c, 'POST', `/api/years/${year}/reopen`, { ...base, reason: '', reauth: await reauth(c, 'year.reopen') });
  assert.deepEqual([wrong.statusCode, action.statusCode, company.statusCode, role.statusCode, reason.statusCode], [401, 401, 401, 403, 400], 'negative controls must execute at real API boundary');
  const valid = await http(c, 'POST', `/api/years/${year}/reopen`, { ...base, reauth: await reauth(c, 'year.reopen') });
  assert.equal(valid.statusCode, 200); assert.equal((await state(c, year)).status, 'open');
  await http(c, 'POST', `/api/years/${year}/review`, {});
  const bypass = await http(c, 'POST', `/api/years/${year}/reopen`, { to: 'final', periods_to: 'open', reason: 'invalid final via reopening', reauth: await reauth(c, 'year.reopen') });
  const s = await state(c, year);
  check('FR-01', 'API final transition cannot bypass closing blockers', { controls_reject: true, valid_reopen: true, bypass_refused: true, year_status: 'under_review', unresolved_drafts: 1, closing_runs: 0, snapshots: 0 },
    { controls_reject: true, valid_reopen: true, bypass_refused: bypass.statusCode >= 400, year_status: s.status, unresolved_drafts: s.unresolved_drafts, closing_runs: s.closing_runs, snapshots: s.snapshots });
});

test('FR-02 authorized fiscal transitions and posting controls', async () => {
  const c = await newCompany({ code: 'FR02' }); const a = await accounts(c); const year = await y26(c); const p = await periodJan(c);
  assert.ok(await denied(() => T(c, (t) => lockPeriod(t, c, p, 'locked', 'audit-invalid-token'))));
  // Invalid token above is a negative control; state must remain open.
  assert.equal((await T(c, (t) => t.query('select status from periods where id=$1', [p]))).rows[0].status, 'open');
  const tok = await reauth(c, 'period.lock'); await T(c, (t) => lockPeriod(t, c, p, 'locked', tok));
  const blocked = await denied(() => post(c, entry('locked control', '2026-01-10', a.cash, a.sales, '10.00')));
  const rtok = await reauth(c, 'period.reopen'); await T(c, (t) => reopenPeriod(t, c, p, 'open', 'authorized audit reopen', rtok));
  await post(c, entry('unlocked valid control', '2026-01-10', a.cash, a.sales, '10.00'));
  await T(c, (t) => startReview(t, c, year));
  const reviewBlocked = await denied(() => post(c, entry('review refuses normal', '2026-02-01', a.cash, a.sales, '1.00')));
  const ctok = await reauth(c, 'year.close'); await T(c, (t) => closeYear(t, c, { year_id: year, mode: 'final', reason: 'valid final control', reauth: ctok }), { serializable: true });
  const s = await state(c, year);
  const locked = (await T(c, (t) => t.query("select count(*)::int as n from periods where year_id=$1 and status='locked'", [year]))).rows[0].n;
  const afterBlocked = await denied(() => post(c, entry('final refuses normal', '2026-02-01', a.cash, a.sales, '1.00')));
  check('FR-02', 'valid lock/reopen/review/close flow', { lock_reopen_controls: true, closed: 'final', locked_periods: 12, snapshots: 5, normal_after_close_refused: true }, { lock_reopen_controls: blocked && reviewBlocked, closed: s.status, locked_periods: locked, snapshots: s.snapshots, normal_after_close_refused: afterBlocked });
});

// Independent signed cents arithmetic. No money/report implementation function is used.
const cents = (v: string): bigint => { const neg = v.startsWith('-'); const [whole, fraction = ''] = (neg ? v.slice(1) : v).split('.'); const n = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')); return neg ? -n : n; };
const str = (v: bigint) => `${v < 0n ? '-' : ''}${(v < 0n ? -v : v) / 100n}.${String((v < 0n ? -v : v) % 100n).padStart(2, '0')}`;
type Evt = { date: string; purpose: string; lines: { account: number; debit: bigint; credit: bigint }[] };
const evt = (date: string, purpose: string, debit: number, credit: number, amount: string): Evt => ({ date, purpose, lines: [{ account: debit, debit: cents(amount), credit: 0n }, { account: credit, debit: 0n, credit: cents(amount) }] });
function totals(events: Evt[], from: string, to: string, omitClosing = false) {
  const map = new Map<number, bigint[]>();
  for (const e of events) for (const l of e.lines) {
    if (e.date > to || (omitClosing && e.purpose === 'closing' && e.date >= from)) continue;
    const v = map.get(l.account) ?? [0n, 0n, 0n];
    if (e.date < from) v[0] += l.debit - l.credit; else { v[1] += l.debit; v[2] += l.credit; }
    map.set(l.account, v);
  }
  return new Map([...map].map(([id, v]) => { const [o, d, c] = v; const close = o + d - c; return [id, [o > 0n ? o : 0n, o < 0n ? -o : 0n, d, c, close > 0n ? close : 0n, close < 0n ? -close : 0n].map(str)]; }));
}
async function observeOracle(c: Ctx, events: Evt[], from: string, to: string) {
  const expected = totals(events, from, to); const r = { from, to };
  const tb = await T(c, (t) => trialBalance(t, c, r));
  const leaves = tb.rows.filter((a: any) => !a.is_group && [a.opening_debit, a.opening_credit, a.debit, a.credit].some((n) => n !== '0.00'));
  const got = new Map(leaves.map((a: any) => [a.account_id, [a.opening_debit, a.opening_credit, a.debit, a.credit, a.closing_debit, a.closing_credit]]));
  const wanted = new Map([...expected].filter(([, v]) => v.slice(0, 4).some((n) => n !== '0.00')));
  const equalMap = (x: Map<any, any>, y: Map<any, any>) => JSON.stringify([...x].sort((a,b)=>a[0]-b[0])) === JSON.stringify([...y].sort((a,b)=>a[0]-b[0]));
  const leafTotals = Array.from({ length: 6 }, (_, i) => str([...wanted.values()].reduce((s, v) => s + cents(v[i]), 0n)));
  const actualTotals = [tb.totals.opening_debit, tb.totals.opening_credit, tb.totals.debit, tb.totals.credit, tb.totals.closing_debit, tb.totals.closing_credit];
  const meta = (await T(c, (t) => t.query('select id,parent_id from accounts'))).rows;
  let parentsOk = true;
  for (const row of tb.rows.filter((a: any) => a.is_group)) {
    const inside = (id: number): boolean => { const m = meta.find((a: any) => a.id === id); return Boolean(m?.parent_id && (m.parent_id === row.account_id || inside(m.parent_id))); };
    const want = Array.from({ length: 6 }, (_, i) => str([...wanted].filter(([id]) => inside(id)).reduce((s, [,v]) => s + cents(v[i]), 0n)));
    const actual = [row.opening_debit, row.opening_credit, row.debit, row.credit, row.closing_debit, row.closing_credit];
    parentsOk &&= JSON.stringify(want) === JSON.stringify(actual);
  }
  let ledgersOk = true;
  const ledgerComparisons: any[] = [];
  for (const [id, v] of wanted) {
    const l = await T(c, (t) => ledger(t, c, id, r));
    const signedOpening = cents(v[0]) - cents(v[1]); const signedClosing = cents(v[4]) - cents(v[5]);
    const gotOpening = cents(l.opening) * (l.opening_side === 'دائن' ? -1n : 1n); const gotClosing = cents(l.closing) * (l.closing_side === 'دائن' ? -1n : 1n);
    const expectedLedger = {opening:str(signedOpening),debit:v[2],credit:v[3],closing:str(signedClosing)};
    const actualLedger = {opening:str(gotOpening),debit:l.total_debit,credit:l.total_credit,closing:str(gotClosing)};
    ledgerComparisons.push({account_id:id,expected:expectedLedger,actual:actualLedger});
    ledgersOk &&= JSON.stringify(expectedLedger) === JSON.stringify(actualLedger);
  }
  // Dedicated read-only observer pool is a separate physical connection after commit; this is not a user access assertion.
  const raw = (await inspect((t) => t.query('select date,purpose,account_id,debit,credit from journal_lines where company_id=$1 order by entry_id,line_no', [c.companyId]))).rows;
  const wantRaw = events.flatMap(e => e.lines.map(l => ({ date: e.date, purpose: e.purpose, account_id: l.account, debit: str(l.debit), credit: str(l.credit) })));
  record('FR-03', 'independent cents oracle checkpoint', {kind:'oracle',from,to,expected:{leaves:[...wanted],totals:leafTotals,persisted_journal:wantRaw},actual:{leaves:[...got],totals:actualTotals,persisted_journal:raw},ledger_comparisons:ledgerComparisons,source_read:'dedicated read-only observer connection after commits; financial reports use actual app role'});
  const normalize = (v: any[]) => v.map(x=>JSON.stringify(x)).sort();
  return { persisted_lines: JSON.stringify(normalize(raw)) === JSON.stringify(normalize(wantRaw)), tb_leaves: equalMap(got, wanted), tb_totals_once: JSON.stringify(leafTotals) === JSON.stringify(actualTotals), parent_rollups: parentsOk, ledgers: ledgersOk };
}

test('FR-03/04 independent BigInt financial oracle and supplementary closing', async () => {
  const c = await newCompany({ code: 'FRORACLE' }); const a = await accounts(c); const year = await y26(c);
  const year27 = (await T(c, (t) => createYear(t, c, { start_date: '2027-01-01', end_date: '2027-12-31' }))).id;
  const events: Evt[] = [evt('2026-01-01', 'opening', a.cash, a.capital, '1234.56'), evt('2026-02-03', 'normal', a.cash, a.sales, '89.01'), evt('2026-02-04', 'normal', a.expense, a.cash, '23.45')];
  for (const [i,e] of events.entries()) await post(c, { description: `own oracle ${i}`, date: e.date, purpose: e.purpose, equity_class: e.purpose === 'opening' ? 'contribution' : undefined, lines: e.lines.map(l=>({account_id:l.account,debit:l.debit ? str(l.debit):undefined,credit:l.credit ? str(l.credit):undefined})) });
  const initial = await observeOracle(c, events, range26.from, range26.to);
  const beforeTB = await T(c, (t)=>trialBalance(t,c,range26));
  const draft = await T(c,(t)=>saveDraft(t,c,entry('unposted 999 must not count','2026-02-10',a.cash,a.sales,'999.00')));
  const afterTB = await T(c,(t)=>trialBalance(t,c,range26));
  const draftNoEffect = contentHash(beforeTB) === contentHash(afterTB);
  await T(c,(t)=>setDraftStatus(t,c,draft.id,'cancelled','oracle excludes draft before final close'));
  const is = await T(c,(t)=>incomeStatement(t,c,range26)); const bs = await T(c,(t)=>balanceSheet(t,c,{to:range26.to})); const eq = await T(c,(t)=>equityChanges(t,c,range26));
  const initialStatements = { result:is.totals.net_result,assets:bs.totals.assets,equity:bs.totals.equity,equity_changes:eq.totals.closing,balanced:bs.balanced,issues:is.issues.length+bs.issues.length+eq.issues.length };
  const nextEvt = evt('2027-01-06','normal',a.cash,a.sales,'7.89'); events.push(nextEvt); await post(c,entry('next year revenue',nextEvt.date,a.cash,a.sales,'7.89'));
  const t1 = await reauth(c,'year.close'); const first = await T(c,(t)=>closeYear(t,c,{year_id:year,mode:'final',reason:'oracle first close',reauth:t1}),{serializable:true});
  // Expected system lines are declared from independent 89.01 - 23.45 = 65.56.
  events.push({date:'2026-12-31',purpose:'closing',lines:[{account:a.sales,debit:8901n,credit:0n},{account:a.expense,debit:0n,credit:2345n},{account:a.retained,debit:0n,credit:6556n}]});
  const afterFirstIS = await T(c,(t)=>incomeStatement(t,c,range26));
  const rt = await reauth(c,'year.reopen'); await T(c,(t)=>reopenYear(t,c,year,'under_review','open','oracle late adjustment',rt));
  const cy = await T(c,(t)=>createCycle(t,c,{year_id:year,name:'oracle cycle',start_date:range26.from,end_date:range26.to}));
  const batch = await T(c,(t)=>createBatch(t,c,{cycle_id:cy.id,name:'oracle batch'}));
  events.push(evt('2026-12-31','adjustment',a.expense,a.cash,'1.11')); await post(c,entry('late cost','2026-12-31',a.expense,a.cash,'1.11',{purpose:'adjustment',batch_id:batch.id}));
  const ts = await reauth(c,'year.close'); const supplementary = await T(c,(t)=>closeYear(t,c,{year_id:year,mode:'final',reason:'oracle supplement',reauth:ts}),{serializable:true});
  events.push(evt('2026-12-31','closing',a.retained,a.expense,'1.11'));
  events.push(evt('2027-01-07','normal',a.expense,a.cash,'0.12')); await post(c,entry('next year cost','2027-01-07',a.expense,a.cash,'0.12'));
  const completeOracle = await observeOracle(c,events,'2027-01-01','2027-12-31');
  const t27 = await reauth(c,'year.close'); const close27 = await T(c,(t)=>closeYear(t,c,{year_id:year27,mode:'final',reason:'oracle second year close',reauth:t27}),{serializable:true});
  events.push({date:'2027-12-31',purpose:'closing',lines:[{account:a.sales,debit:789n,credit:0n},{account:a.expense,debit:0n,credit:12n},{account:a.retained,debit:0n,credit:777n}]});
  await T(c,(t)=>createYear(t,c,{start_date:'2028-01-01',end_date:'2028-12-31'}));
  const nextOracle = await observeOracle(c,events,'2028-01-01','2028-01-31');
  const nextIS = await T(c,(t)=>incomeStatement(t,c,{from:'2028-01-01',to:'2028-01-31'})); const nextBS = await T(c,(t)=>balanceSheet(t,c,{to:'2028-01-31'}));
  const openN = (await T(c,(t)=>t.query("select count(*)::int as n from journal_entries where purpose='opening'"))).rows[0].n;
  const retainedActual = (await inspect((t)=>t.query('select coalesce(sum(credit-debit),0)::text as v from journal_lines where company_id=$1 and account_id=$2',[c.companyId,a.retained]))).rows[0].v;
  const oracleAll = Object.values(initial).every(Boolean) && Object.values(completeOracle).every(Boolean) && Object.values(nextOracle).every(Boolean);
  check('FR-03','six fixture events agree with independent books oracle',{oracle_checks:true,draft_no_effect:true,initial_statements:{result:'65.56',assets:'1300.12',equity:'1300.12',equity_changes:'1300.12',balanced:true,issues:0}}, {oracle_checks:oracleAll,draft_no_effect:draftNoEffect,initial_statements:initialStatements});
  check('FR-04','closing result counted once and subsequent opening derives once',{first_close:'65.56',income_after_first_close:'65.56',supplementary:'-1.11',close_2027:'7.77',retained_end:'72.22',assets_2028:'1306.78',income_2028:'0.00',opening_entries:1}, {first_close:first.net_result,income_after_first_close:afterFirstIS.totals.net_result,supplementary:supplementary.net_result,close_2027:close27.net_result,retained_end:retainedActual,assets_2028:nextBS.totals.assets,income_2028:nextIS.totals.net_result,opening_entries:openN});
});

test('FR-05 same branch TB and ledger must agree with line/header dimension mismatch', async () => {
  const c = await newCompany({code:'FR05'}); const a=await accounts(c); const br=await branches(c); const e=await employee(c,br.a);
  await post(c,entry('null header both lines A','2026-02-01',a.cash,a.sales,'100.00',{branch_id:null,lines:[{account_id:a.cash,debit:'100.00',branch_id:br.a},{account_id:a.sales,credit:'100.00',branch_id:br.a}]}));
  await post(c,entry('matching B control','2026-02-01',a.cash,a.sales,'33.00',{branch_id:br.b}));
  await post(c,entry('matching A control separate date','2026-03-01',a.cash,a.sales,'20.00',{branch_id:br.a}));
  const r={from:'2026-02-01',to:'2026-02-28',branch_id:br.a};
  const mtb=await T(e,t=>trialBalance(t,e,r)); const row=mtb.rows.find((x:any)=>x.account_id===a.cash)!;
  const ml=await T(c,t=>ledger(t,c,a.cash,r)); const el=await T(e,t=>ledger(t,e,a.cash,r)); const later=await T(e,t=>ledger(t,e,a.cash,{...r,from:'2026-02-02'})); const control=await T(e,t=>ledger(t,e,a.cash,{from:'2026-03-01',to:'2026-03-31',branch_id:br.a}));
  check('FR-05','null header does not silently hide authorized financial lines',{manager_ledger:'100.00',employee_tb:'100.00',employee_ledger:'100.00',employee_ledger_later_opening:'100.00',control_employee_ledger:'20.00'}, {manager_ledger:ml.total_debit,employee_tb:row.debit,employee_ledger:el.total_debit,employee_ledger_later_opening:later.opening,control_employee_ledger:control.total_debit});
});

test('FR-06 company artifact isolation and branch-policy observation', async () => {
  const c=await newCompany({code:'FR06'}); const a=await accounts(c); const br=await branches(c); const e=await employee(c,br.a); const other=await newCompany({code:'FR06OTHER'});
  const d=await T(c,t=>saveDraft(t,c,entry('branch B private synthetic draft','2026-01-10',a.cash,a.sales,'70.00',{branch_id:br.b})));
  const file=Buffer.from('%PDF-1.4\n%audit branch B artifact\n%%EOF\n'); const att=await T(c,t=>addAttachment(t,c,{draft_id:d.id},{filename:'audit-evidence.pdf',data:file}));
  await post(c,entry('branch B financial content','2026-01-11',a.cash,a.sales,'70.00',{branch_id:br.b}));
  const sn=await T(c,t=>freeze(t,c,{report_type:'trial_balance',params:range26,purpose:'company snapshot test'}),{serializable:true});
  const sd=await http(e,'GET',`/api/drafts/${d.id}`); const sa=await http(e,'GET',`/api/attachments/${att.id}`); const ss=await http(e,'GET',`/api/snapshots/${sn.id}`); const live=await T(e,t=>trialBalance(t,e,range26));
  const fd=await http(other,'GET',`/api/drafts/${d.id}`); const fa=await http(other,'GET',`/api/attachments/${att.id}`); const fs=await http(other,'GET',`/api/snapshots/${sn.id}`);
  record('FR-06','branch artifact scope policy observation',{kind:'policy_observation',policy:'unresolved branch sharing; mandatory company isolation tested separately',draft_status:sd.statusCode,attachment_status:sa.statusCode,snapshot_status:ss.statusCode,live_employee_debit:live.totals.debit,snapshot_company_debit:ss.statusCode===200?ss.json().content.totals.debit:null,attachment_matches:sa.statusCode===200&&sa.rawPayload.equals(file),draft_source_branch:d.branch_id,other_branch_fixture:br.b});
  check('FR-06','foreign company cannot read same-company artifacts',{foreign_company_draft_denied:true,foreign_company_attachment_denied:true,foreign_company_snapshot_denied:true},{foreign_company_draft_denied:fd.statusCode===404,foreign_company_attachment_denied:fa.statusCode===404,foreign_company_snapshot_denied:fs.statusCode===404});
});

test('FR-07 approval must reject explicitly unbalanced trial balance', async () => {
  const c=await newCompany({code:'FR07'}); const a=await accounts(c); const br=await branches(c);
  await post(c,entry('balanced company cross branch','2026-01-10',a.cash,a.capital,'100.00',{equity_class:'contribution',lines:[{account_id:a.cash,debit:'100.00',branch_id:br.a},{account_id:a.capital,credit:'100.00',branch_id:br.b}]}));
  const tok=await reauth(c,'snapshot.approve'); const control=await T(c,t=>freeze(t,c,{report_type:'trial_balance',params:range26,approve:true,reauth:tok}),{serializable:true});
  const branch=await T(c,t=>trialBalance(t,c,{...range26,branch_id:br.a})); assert.equal(branch.balanced,false);
  const badtok=await reauth(c,'snapshot.approve'); const refused=await denied(()=>T(c,t=>freeze(t,c,{report_type:'trial_balance',params:{...range26,branch_id:br.a},approve:true,reauth:badtok}),{serializable:true}));
  const n=(await T(c,t=>t.query("select count(*)::int as n from report_snapshots where status='approved' and params->>'branch_id'=$1",[String(br.a)]))).rows[0].n;
  check('FR-07','approved TB must be numerically balanced',{balanced_control_approved:true,unbalanced_refused:true,unbalanced_approved_snapshots:0},{balanced_control_approved:control.status==='approved'&&control.content.balanced,unbalanced_refused:refused,unbalanced_approved_snapshots:n});
});

test('FR-08 equity approval must retain underlying unbalanced BS blocker', async () => {
  const c=await newCompany({code:'FR08'}); const a=await accounts(c); const br=await branches(c);
  await post(c,entry('balanced company but branch lacks equity','2026-01-10',a.cash,a.capital,'100.00',{equity_class:'contribution',lines:[{account_id:a.cash,debit:'100.00',branch_id:br.a},{account_id:a.capital,credit:'100.00',branch_id:br.b}]}));
  const tok=await reauth(c,'snapshot.approve'); const control=await T(c,t=>freeze(t,c,{report_type:'equity_changes',params:range26,approve:true,reauth:tok}),{serializable:true});
  const bs=await T(c,t=>balanceSheet(t,c,{to:range26.to,branch_id:br.a})); assert.equal(bs.balanced,false);
  const badtok=await reauth(c,'snapshot.approve'); const refused=await denied(()=>T(c,t=>freeze(t,c,{report_type:'equity_changes',params:{...range26,branch_id:br.a},approve:true,reauth:badtok}),{serializable:true}));
  check('FR-08','underlying unbalanced BS blocks final equity approval',{company_control_approved:true,branch_balance_sheet_balanced:false,branch_equity_refused:true},{company_control_approved:control.status==='approved',branch_balance_sheet_balanced:bs.balanced,branch_equity_refused:refused});
});

test('FR-09 frozen content integrity, latest change and normal stale signal', async () => {
  const c=await newCompany({code:'FR09'}); const a=await accounts(c); await post(c,entry('initial snapshot data','2026-01-10',a.cash,a.sales,'10.00'));
  const sn=await T(c,t=>freeze(t,c,{report_type:'trial_balance',params:range26}),{serializable:true});
  await post(c,entry('later normal commit','2026-01-11',a.cash,a.sales,'2.00'));
  const got=await T(c,t=>getSnapshot(t,c,sn.id)); const latest=await T(c,t=>trialBalance(t,c,range26));
  const updateRejected=await denied(()=>T(c,t=>t.query("update report_snapshots set purpose='altered' where id=$1",[sn.id])));
  check('FR-09','freeze stable while live changes and notification follows',{frozen_unchanged:true,integrity_ok:true,latest_changed:true,stale:true,update_rejected:true},{frozen_unchanged:contentHash(got.content)===contentHash(sn.content),integrity_ok:got.integrity_ok,latest_changed:latest.totals.debit!==got.content.totals.debit,stale:got.stale_reasons.length>0,update_rejected:updateRejected});
});

test('FR-10 ledger snapshot must track year reopening like TB snapshot', async () => {
  const c=await newCompany({code:'FR10'}); const a=await accounts(c); const year=await y26(c); await post(c,entry('initial ledger year','2026-01-10',a.cash,a.sales,'10.00'));
  await T(c,t=>startReview(t,c,year));
  const sn=await T(c,t=>freeze(t,c,{report_type:'ledger',params:{...range26,account_id:a.cash}}),{serializable:true});
  const tb=await T(c,t=>freeze(t,c,{report_type:'trial_balance',params:range26}),{serializable:true});
  const token=await reauth(c,'year.reopen'); await T(c,t=>reopenYear(t,c,year,'open','open','reopen only no new entries',token));
  const lg=await T(c,t=>getSnapshot(t,c,sn.id)); const tg=await T(c,t=>getSnapshot(t,c,tb.id));
  check('FR-10','year reopen warning reaches all report types',{ledger_year_associated:true,ledger_stale:true,tb_stale:true},{ledger_year_associated:lg.year_id===year,ledger_stale:lg.stale_reasons.length>0,tb_stale:tg.stale_reasons.length>0});
});

test('FR-11 deterministic old transaction commits after freeze and must mark stale', async () => {
  const c=await newCompany({code:'FR11'}); const a=await accounts(c); await post(c,entry('initial race data','2026-01-10',a.cash,a.sales,'10.00'));
  let ready!:()=>void; let release!:()=>void; const begun=new Promise<void>(r=>ready=r); const proceed=new Promise<void>(r=>release=r);
  const old=T(c,async t=>{await t.query('select now()');ready();await proceed;return postEntry(t,c,entry('old transaction later commit','2026-01-11',a.cash,a.sales,'2.00') as any);});
  await begun; let sn:any;
  try {sn=await T(c,t=>freeze(t,c,{report_type:'trial_balance',params:range26}),{serializable:true});} finally {release();}
  const posted=await old;
  const ordering=(await T(c,t=>t.query('select e.posted_at <= s.issued_at as older_posted_timestamp,e.posted_at,s.issued_at,s.book_version as snapshot_book_version,s.last_entry_id,e.id as later_entry_id,(select book_version from companies where id=e.company_id) as latest_book_version from journal_entries e cross join report_snapshots s where e.id=$1 and s.id=$2',[posted.id,sn.id]))).rows[0];
  assert.equal(ordering.older_posted_timestamp,true,'deterministic race precondition: now() is transaction start');
  const got=await T(c,t=>getSnapshot(t,c,sn.id)); const latest=await T(c,t=>trialBalance(t,c,range26));
  record('FR-11','deterministic transaction timestamp ordering',{kind:'ordering',...ordering,barriers:['T1 begin/select now','T2 freeze commit','T1 release/post/commit','fresh read']});
  check('FR-11','commit after snapshot cannot evade stale signal',{older_posted_timestamp:true,frozen_unchanged:true,latest_changed:true,stale:true},{older_posted_timestamp:ordering.older_posted_timestamp,frozen_unchanged:contentHash(got.content)===contentHash(sn.content),latest_changed:latest.totals.debit!==got.content.totals.debit,stale:got.stale_reasons.length>0});
});
