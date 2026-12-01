import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setup, teardown, newCompany, T, inspect, lookup, post, reauth,
  check, record, capture, A, J, F, CL,
} from './audit-helpers.ts';

// Stage3A keeps v2 financial acceptance criteria; only real-query scheduling is adapted to the new shared company guard.
// See TEST_ADAPTATION_REVIEW.md and concurrency-cases.json for original and replacement schedules.
// These wrappers delay real connection query boundaries; they neither replace
// accounting functions nor synthesize database results.
before(async () => setup('bounded deterministic concurrency'));
after(async () => teardown());

const COMPANY_LOCK = /select id from companies where id = \$1 for update/;

type Event = { index: number; elapsed_ms: number; event: string; pid?: number };
type Events = Event[] & { started?: number };
function note(events: Events, event: string, pid?: number) {
  events.started ??= performance.now();
  events.push({ index: events.length + 1, elapsed_ms: Number((performance.now() - events.started).toFixed(3)), event, ...(pid ? { pid } : {}) });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
async function bounded<T>(p: Promise<T>, label: string, ms = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_r, reject) => {
      timer = setTimeout(() => reject(new Error(`Audit schedule timed out: ${label}`)), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function gate(label: string) {
  const reached = deferred(), release = deferred();
  return { label, reached, release, open: release.resolve, wait: () => bounded(reached.promise, label) };
}
async function gated(tx: any, match: RegExp, when: 'before'|'after', g: ReturnType<typeof gate>, events: Events, pid: number, fn: () => Promise<any>) {
  const original = tx.query.bind(tx);
  let used = false;
  tx.query = async (...args: any[]) => {
    const sql = typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '');
    const selected = !used && match.test(sql);
    if (selected) used = true;
    if (selected && when === 'before') {
      note(events, `${g.label}:before-real-query`, pid); g.reached.resolve();
      await bounded(g.release.promise, `${g.label} release`);
    }
    const result = await original(...args);
    if (selected && when === 'after') {
      note(events, `${g.label}:real-query-completed`, pid); g.reached.resolve();
      await bounded(g.release.promise, `${g.label} release`);
    }
    return result;
  };
  try { return await fn(); }
  finally { tx.query = original; }
}
async function connection(tx: any) {
  await tx.query("set local statement_timeout = '15000ms'");
  await tx.query("set local lock_timeout = '12000ms'");
  return (await tx.query('select pg_backend_pid() as pid')).rows[0].pid;
}
async function blockingProof(pid: number, blocker: number, events: Events) {
  // Bounded observer queries wait for a real database lock state; no sleeps,
  // randomized timing, or busy work in the product transactions.
  for (let attempt = 0; attempt < 256; attempt++) {
    const r: any = await inspect((tx) => tx.query('select pg_blocking_pids($1) as blockers', [pid]));
    if (r.rows[0].blockers.includes(blocker)) { note(events, `observer:pid-${pid}-blocked-by-${blocker}`, pid); return; }
  }
  throw new Error('Bounded observer could not establish required row-lock ordering');
}
async function book(c: any) {
  return inspect(async (tx) => {
    const { rows: [r] } = await tx.query(`select
      (select count(*)::int from journal_entries where company_id=$1) as entries,
      (select count(*)::int from journal_entries where company_id=$1 and purpose='opening') as opening_entries,
      (select count(*)::int from journal_lines where company_id=$1) as lines,
      (select coalesce(sum(debit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as debit,
      (select coalesce(sum(credit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as credit,
      (select count(*)::int from audit_log where company_id=$1 and action='entry.post') as post_audit_events`, [c.companyId]);
    return r;
  });
}
async function input(c: any, request_id?: string, purpose = 'normal') {
  return { date: '2026-02-01', description: 'حالة تزامن محدودة', purpose, ...(request_id ? { request_id } : {}),
    ...(purpose === 'opening' ? { equity_class: 'contribution' } : {}),
    lines: [{ account_id: await lookup(c, purpose === 'opening' ? '110101' : '530104'), debit: '100.00' },
      { account_id: await lookup(c, purpose === 'opening' ? '310101' : '110101'), credit: '100.00' }] };
}
function timeline(id: string, events: Events, outcomes: any) {
  record(id, 'Real connections, controlled query boundaries, and after-commit evidence', { kind: 'schedule', timeline: events, outcomes, bounds: { case_timeout_ms: 20000, gate_timeout_ms: 8000, sql_timeout_ms: 15000, observer_query_limit: 256 }, fabric_reference_executed: false });
}

test('CC-01 same draft is posted once under a proven row-lock wait', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC01' }), e = await input(c), events: Events = [];
  const d: any = await T(c, (tx) => J.saveDraft(tx, c, e));
  const aGate = gate('A:company-lock-held-before-draft-check'), bGate = gate('B:attempt-company-lock-before-draft-check');
  let apid = 0, bpid = 0;
  const a = capture(() => T(c, async (tx) => { apid = await connection(tx); return gated(tx, COMPANY_LOCK, 'after', aGate, events, apid, () => J.postDraft(tx, c, d.id)); }));
  let b: Promise<any> | undefined;
  try {
    await aGate.wait();
    b = capture(() => T(c, async (tx) => { bpid = await connection(tx); return gated(tx, COMPANY_LOCK, 'before', bGate, events, bpid, () => J.postDraft(tx, c, d.id)); }));
    await bGate.wait(); bGate.open(); await bounded(blockingProof(bpid, apid, events), 'draft blocking proof');
    aGate.open(); const ar = await a; note(events, 'A:transaction-completed', apid);
    const br = await b; note(events, 'B:transaction-completed', bpid);
    const state: any = await inspect((tx) => tx.query('select status,entry_id from drafts where id=$1', [d.id]));
    const financial = await book(c);
    timeline('CC-01', events, { a: ar.rejected ? ar : { rejected: false, id: ar.value.id }, b: br.rejected ? br : { rejected: false, id: br.value.id }, financial, draft: state.rows[0] });
    check('CC-01', 'Concurrent draft has one complete financial effect and two equal responses',
      { successfulResponses: 2, sameEntryId: true, entries: 1, lines: 2, debit: '100.00', credit: '100.00', postAuditEvents: 1, draftStatus: 'posted' },
      { successfulResponses: Number(!ar.rejected) + Number(!br.rejected), sameEntryId: !ar.rejected && !br.rejected && ar.value.id === br.value.id,
        entries: financial.entries, lines: financial.lines, debit: financial.debit, credit: financial.credit, postAuditEvents: financial.post_audit_events, draftStatus: state.rows[0].status });
  } finally { aGate.open(); bGate.open(); await Promise.allSettled([a, ...(b ? [b] : [])]); }
});

test('CC-02 same direct request: inspect financial effect separately from replay response', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC02' }), e = await input(c, 'cc02-identical-request'), events: Events = [];
  const ga = gate('A:company-lock-held-before-request-lookup'), gb = gate('B:attempt-company-lock-before-request-lookup');
  let apid=0, bpid=0, b:Promise<any>|undefined;
  const a = capture(() => T(c, async tx => { apid=await connection(tx); return gated(tx, COMPANY_LOCK, 'after', ga, events, apid, () => J.postEntry(tx,c,e)); }));
  try {
    await ga.wait();
    b=capture(() => T(c, async tx => { bpid=await connection(tx); return gated(tx, COMPANY_LOCK, 'before', gb, events, bpid, () => J.postEntry(tx,c,e)); }));
    await gb.wait(); gb.open(); await bounded(blockingProof(bpid,apid,events), 'same request shared-guard blocking proof');
    ga.open(); const ar = await a; note(events, 'A:transaction-completed',apid);
    const br = await b; note(events, 'B:transaction-completed',bpid);
    const financial = await book(c);
    const replay: any = await capture(() => post(c, e));
    timeline('CC-02', events, { a: ar.rejected ? ar : { rejected: false, id: ar.value.id }, b: br.rejected ? br : { rejected: false, id: br.value.id }, financial, laterReplay: replay.rejected ? replay : { rejected: false, id: replay.value.id } });
    record('CC-02', 'Distinct financial and response judgments', { kind: 'measurement', financial_once: financial.entries === 1 && financial.lines === 2 && financial.debit === '100.00' && financial.credit === '100.00', concurrent_second_sqlstate: br.code ?? null, successful_sequential_replay: !replay.rejected });
    check('CC-02', 'Identical direct concurrent requests return the same committed entry once',
      { entries: 1, lines: 2, debit: '100.00', credit: '100.00', postAuditEvents: 1, successfulResponses: 2, sameEntryId: true },
      { entries: financial.entries, lines: financial.lines, debit: financial.debit, credit: financial.credit, postAuditEvents: financial.post_audit_events,
        successfulResponses: Number(!ar.rejected) + Number(!br.rejected), sameEntryId: !ar.rejected && !br.rejected && ar.value.id === br.value.id });
  } finally { ga.open(); gb.open(); await Promise.allSettled([a, ...(b ? [b] : [])]); }
});

test('CC-03 declared one-opening policy survives two distinct concurrent identities', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC03' }), ea = await input(c, 'cc03-opening-a', 'opening'), eb = { ...ea, request_id: 'cc03-opening-b' }, events: Events = [];
  const ga = gate('A:company-lock-held-before-opening-check'), gb = gate('B:attempt-company-lock-before-opening-check');
  let apid=0,bpid=0,b:Promise<any>|undefined;
  const a=capture(() => T(c,async tx=>{apid=await connection(tx);return gated(tx,COMPANY_LOCK,'after',ga,events,apid,()=>J.postEntry(tx,c,ea));}));
  try {
    await ga.wait();
    b=capture(() => T(c,async tx=>{bpid=await connection(tx);return gated(tx,COMPANY_LOCK,'before',gb,events,bpid,()=>J.postEntry(tx,c,eb));}));
    await gb.wait(); gb.open(); await bounded(blockingProof(bpid,apid,events),'one opening shared-guard blocking proof');
    ga.open(); const ar=await a; note(events,'A:transaction-completed',apid);
    const br=await b; note(events,'B:transaction-completed',bpid);
    const financial = await book(c);
    const later = await capture(() => post(c, { ...ea, request_id: 'cc03-opening-c' }));
    timeline('CC-03', events, { a: ar.rejected ? ar : { rejected: false, id: ar.value.id }, b: br.rejected ? br : { rejected: false, id: br.value.id }, financial, sequentialControl: later });
    check('CC-03', 'Company-wide one-opening policy rejects second committed opening under controlled concurrency',
      { entries: 1, openingEntries: 1, debit: '100.00', credit: '100.00', sequentialControlRejected: true },
      { entries: financial.entries, openingEntries: financial.opening_entries, debit: financial.debit, credit: financial.credit, sequentialControlRejected: later.rejected });
  } finally { ga.open(); gb.open(); await Promise.allSettled([a, ...(b ? [b] : [])]); }
});

test('CC-04 first posting holds the shared guard before a competing structural check', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC04' }), e = await input(c), id = e.lines[0].account_id, events: Events = [];
  const unused=await newCompany({code:'CC04UNUSED'}),unusedId=await lookup(unused,'530104');
  const validPatch={start_date:'2025-12-31'};
  const validUnused=await capture(()=>T(unused,tx=>A.updateStructure(tx,unused,unusedId,validPatch)));
  assert.equal(validUnused.rejected,false,'The concurrent patch must be valid on an unused same-class account');
  const gp = gate('post:company-lock-held-before-first-usage'), gs=gate('structure:attempt-company-lock-before-used-check');
  let ppid=0,spid=0,change:Promise<any>|undefined;
  const pendingPost=capture(()=>T(c,async tx=>{ppid=await connection(tx);return gated(tx,COMPANY_LOCK,'after',gp,events,ppid,()=>J.postEntry(tx,c,e));}));
  try {
    await gp.wait();
    change=capture(()=>T(c,async tx=>{spid=await connection(tx);return gated(tx,COMPANY_LOCK,'before',gs,events,spid,()=>A.updateStructure(tx,c,id,validPatch));}));
    await gs.wait();gs.open();await bounded(blockingProof(spid,ppid,events),'structure must wait before unused check');
    gp.open();const posting=await pendingPost;note(events,'posting:transaction-completed',ppid);
    const result=await change;note(events,'structure:transaction-completed',spid);
    const account:any=await inspect(tx=>tx.query('select closing,start_date from accounts where id=$1',[id]));
    const financial=await book(c);
    const sequential=await capture(()=>T(c,tx=>A.updateStructure(tx,c,id,validPatch)));
    timeline('CC-04',events,{posting:posting.rejected?posting:{rejected:false,id:posting.value.id},change:result.rejected?result:{rejected:false},account:account.rows[0],financial,sequentialControl:sequential,unusedPositiveControl:{rejected:validUnused.rejected,patch:validPatch}});
    check('CC-04','Used account date is preserved; the error is the usage guard',{start_date:'2026-01-01',usage_guard:true},{start_date:account.rows[0].start_date,usage_guard:result.rejected&&result.message.includes('حركات')});
    check('CC-04','The no-structural-change-after-usage rule holds across concurrent first posting',
      { postingSucceeded:true,structureUpdateRejected:true,accountClosing:'temporary',journalDebit:'100.00',sequentialUsedControlRejected:true },
      { postingSucceeded:!posting.rejected,structureUpdateRejected:result.rejected,accountClosing:account.rows[0].closing,journalDebit:financial.debit,sequentialUsedControlRejected:sequential.rejected });
  } finally {gp.open();gs.open();await Promise.allSettled([pendingPost,...(change?[change]:[])]);}
});

test('CC-05 opposite concurrent parent changes cannot commit a two-account cycle', { timeout: 20000 }, async () => {
  async function roots(c: any) {
    const a: any = await T(c, (tx) => A.createAccount(tx, c, { code: 'CCROOTA', name: 'جذر أ', classification: 'asset', is_group: true, start_date: '2026-01-01' }));
    const b: any = await T(c, (tx) => A.createAccount(tx, c, { code: 'CCROOTB', name: 'جذر ب', classification: 'asset', is_group: true, start_date: '2026-01-01' }));
    return [a.id, b.id];
  }
  const control = await newCompany({ code: 'CC05CTRL' }), [ca, cb] = await roots(control);
  await T(control, (tx) => A.updateStructure(tx, control, ca, { parent_id: cb }));
  const sequential = await capture(() => T(control, (tx) => A.updateStructure(tx, control, cb, { parent_id: ca })));
  assert.equal(sequential.rejected, true, 'Correct sequential cycle control must reject');
  const c = await newCompany({ code: 'CC05' }), [aid, bid] = await roots(c), events: Events = [];
  const ga=gate('A:company-lock-held-before-cycle-check'),gb=gate('B:attempt-company-lock-before-cycle-check');
  let apid=0,bpid=0,b:Promise<any>|undefined;
  const a=capture(()=>T(c,async tx=>{apid=await connection(tx);return gated(tx,COMPANY_LOCK,'after',ga,events,apid,()=>A.updateStructure(tx,c,aid,{parent_id:bid}));}));
  try {
    await ga.wait();
    b=capture(()=>T(c,async tx=>{bpid=await connection(tx);return gated(tx,COMPANY_LOCK,'before',gb,events,bpid,()=>A.updateStructure(tx,c,bid,{parent_id:aid}));}));
    await gb.wait();gb.open();await bounded(blockingProof(bpid,apid,events),'chart cycle shared-guard blocking proof');
    ga.open();const ar=await a;note(events,'A:transaction-completed',apid);
    const br=await b;note(events,'B:transaction-completed',bpid);
    const state: any = await inspect((tx) => tx.query('select id,parent_id from accounts where id=any($1) order by id', [[aid, bid]]));
    const mutualCycle = state.rows.find((r: any) => r.id === aid).parent_id === bid && state.rows.find((r: any) => r.id === bid).parent_id === aid;
    timeline('CC-05', events, { a: ar.rejected ? ar : { rejected: false }, b: br.rejected ? br : { rejected: false }, accounts: state.rows, sequentialControl: sequential });
    check('CC-05', 'Concurrent parent validation preserves an acyclic company chart',
      { mutualCycle: false, committedUpdates: 1, sequentialControlRejected: true },
      { mutualCycle, committedUpdates: Number(!ar.rejected) + Number(!br.rejected), sequentialControlRejected: sequential.rejected });
  } finally { ga.open(); gb.open(); await Promise.allSettled([a, ...(b ? [b] : [])]); }
});

async function period(c: any) {
  return (await T(c, (tx) => F.periodForDate(tx, c.companyId, '2026-02-01')))!.id;
}

test('CC-06 posting company guard commits before competing period tightening', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC06' }), e = await input(c), periodId = await period(c), token = await reauth(c, 'period.lock'), events: Events = [];
  const gp = gate('post:company-guard-held'), gl = gate('lock:attempt-company-guard-before-period');
  let ppid = 0, lpid = 0, locking: Promise<any> | undefined;
  const posting = capture(() => T(c, async (tx) => { ppid = await connection(tx); return gated(tx, COMPANY_LOCK, 'after', gp, events, ppid, () => J.postEntry(tx, c, e)); }));
  try {
    await gp.wait();
    locking = capture(() => T(c, async (tx) => { lpid = await connection(tx); return gated(tx, COMPANY_LOCK, 'before', gl, events, lpid, () => F.lockPeriod(tx, c, periodId, 'locked', token)); }));
    await gl.wait(); gl.open(); await bounded(blockingProof(lpid, ppid, events), 'period lock blocking proof');
    gp.open(); const pr = await posting; note(events, 'post:transaction-completed', ppid);
    const lr = await locking; note(events, 'lock:transaction-completed', lpid);
    const p: any = await inspect((tx) => tx.query('select status from periods where id=$1', [periodId]));
    const financial = await book(c), later = await capture(async () => post(c, await input(c)));
    timeline('CC-06', events, { posting: pr.rejected ? pr : { rejected: false, id: pr.value.id }, lock: lr, period: p.rows[0], financial, laterPosting: later });
    check('CC-06', 'Posting and period tightening have a consistent proven lock order',
      { postSucceeded: true, lockSucceeded: true, periodStatus: 'locked', entries: 1, debit: '100.00', newPostAfterLockRejected: true },
      { postSucceeded: !pr.rejected, lockSucceeded: !lr.rejected, periodStatus: p.rows[0].status, entries: financial.entries, debit: financial.debit, newPostAfterLockRejected: later.rejected });
  } finally { gp.open(); gl.open(); await Promise.allSettled([posting, ...(locking ? [locking] : [])]); }
});

test('CC-07 period tightening company guard commits before competing posting', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC07' }), e = await input(c), periodId = await period(c), token = await reauth(c, 'period.lock'), events: Events = [];
  const gl = gate('lock:company-guard-held-before-period-update'), gp = gate('post:attempt-company-guard-before-period-share');
  let ppid = 0, lpid = 0, posting: Promise<any> | undefined;
  const locking = capture(() => T(c, async (tx) => { lpid = await connection(tx); return gated(tx, COMPANY_LOCK, 'after', gl, events, lpid, () => F.lockPeriod(tx, c, periodId, 'locked', token)); }));
  try {
    await gl.wait();
    posting = capture(() => T(c, async (tx) => { ppid = await connection(tx); return gated(tx, COMPANY_LOCK, 'before', gp, events, ppid, () => J.postEntry(tx, c, e)); }));
    await gp.wait(); gp.open(); await bounded(blockingProof(ppid, lpid, events), 'posting block proof');
    gl.open(); const lr = await locking; note(events, 'lock:transaction-completed', lpid);
    const pr = await posting; note(events, 'post:transaction-completed', ppid);
    const p: any = await inspect((tx) => tx.query('select status from periods where id=$1', [periodId]));
    const financial = await book(c);
    timeline('CC-07', events, { lock: lr, posting: pr.rejected ? pr : { rejected: false, id: pr.value.id }, period: p.rows[0], financial });
    check('CC-07', 'A posting ordered after tightening cannot create financial effect',
      { postRejected: true, lockSucceeded: true, periodStatus: 'locked', entries: 0, debit: '0.00' },
      { postRejected: pr.rejected, lockSucceeded: !lr.rejected, periodStatus: p.rows[0].status, entries: financial.entries, debit: financial.debit });
  } finally { gl.open(); gp.open(); await Promise.allSettled([locking, ...(posting ? [posting] : [])]); }
});

test('CC-08 stale close uses actual isolation, rolls back, and caller retry closes committed posting', { timeout: 20000 }, async () => {
  const c = await newCompany({ code: 'CC08' }), e = await input(c), events: Events = [];
  const yearId = (await T(c, (tx) => F.yearForDate(tx, c.companyId, e.date)))!.id;
  const token = await reauth(c, 'year.close'), g = gate('close:old-snapshot-before-company-lock');
  let isolation = '';
  const closing = capture(() => T(c, async (tx) => {
    const pid = await connection(tx); isolation = (await tx.query('show transaction_isolation')).rows[0].transaction_isolation;
    // Establish a genuine MVCC snapshot before the other transaction commits.
    // Pause before company FOR UPDATE: holding the new shared guard would block
    // the posting and make this intended stale-snapshot schedule impossible.
    await tx.query('select book_version from companies where id=$1', [c.companyId]);
    return gated(tx, COMPANY_LOCK, 'before', g, events, pid,
      () => CL.closeYear(tx, c, { year_id: yearId, mode: 'preliminary', reason: 'حالة تزامن منضبطة', reauth: token, request_id: 'cc08-close' }));
  }, { serializable: true }));
  try {
    await g.wait(); const posting = await capture(() => post(c, e)); note(events, 'post:transaction-completed');
    g.open(); const first = await closing; note(events, 'close:first-transaction-completed');
    const readState = () => inspect(async (tx) => {
      const { rows: [r] } = await tx.query(`select
        (select count(*)::int from closing_runs where company_id=$1) as closing_runs,
        (select status from fiscal_years where id=$2) as year_status,
        (select coalesce(sum(debit-credit),0)::numeric(30,2)::text from journal_lines where company_id=$1 and account_id=$3) as expense_remainder`, [c.companyId, yearId, e.lines[0].account_id]);
      return r;
    });
    const firstState = await readState();
    // Explicit fresh caller retry. Product tx() contains no automatic retry.
    const retry = await capture(() => T(c, (tx) => CL.closeYear(tx, c, { year_id: yearId, mode: 'preliminary', reason: 'إعادة محاولة اختبار صريحة', reauth: token, request_id: 'cc08-close' }), { serializable: true }));
    note(events, 'close:explicit-fresh-retry-completed');
    const retryState = await readState();
    timeline('CC-08', events, { isolation, posting: posting.rejected ? posting : { rejected: false, id: posting.value.id }, firstClose: first, firstState, retry: retry.rejected ? retry : { rejected: false, run: retry.value.run, net_result: retry.value.net_result }, retryState, retry_policy: 'No automatic product retry; explicit one-time caller retry in this independent test.' });
    check('CC-08', 'Serialization abort is atomic and a fresh close includes exactly the committed expense',
      { actualIsolation: 'repeatable read', postingSucceeded: true, firstCloseSqlstate: '40001', firstAttemptClosingRuns: 0, firstAttemptYearStatus: 'open', firstAttemptExpenseRemainder: '100.00', retrySucceeded: true, retryClosingRuns: 1, retryNetResult: '-100.00', retryExpenseRemainder: '0.00', retryYearStatus: 'under_review' },
      { actualIsolation: isolation, postingSucceeded: !posting.rejected, firstCloseSqlstate: first.code ?? null, firstAttemptClosingRuns: firstState.closing_runs, firstAttemptYearStatus: firstState.year_status, firstAttemptExpenseRemainder: firstState.expense_remainder, retrySucceeded: !retry.rejected, retryClosingRuns: retryState.closing_runs, retryNetResult: retry.rejected ? null : retry.value.net_result, retryExpenseRemainder: retryState.expense_remainder, retryYearStatus: retryState.year_status });
  } finally { g.open(); await Promise.allSettled([closing]); }
});
