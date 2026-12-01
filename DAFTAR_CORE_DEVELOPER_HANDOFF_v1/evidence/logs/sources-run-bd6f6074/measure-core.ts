// Bounded measurements on actual accounting functions and the ordinary RLS role.
// Invoke only through run-acceptance.py --script measure-core.ts.
import assert from 'node:assert/strict';
import os from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, teardown, newCompany, T, inspect, lookup, post, B, record } from '../tests/audit-helpers.ts';

const out = process.env.DAFTAR_EVIDENCE_ROOT!;
const runId = process.env.AUDIT_RUN_ID!;
const observations: any[] = [];
// Independent integer oracle: deliberately does not import Daftar money functions.
const decimal = (n: bigint) => `${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
const elapsed = (start: number) => Number((performance.now() - start).toFixed(3));
const bounded = async <T>(promise: Promise<T>, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Bounded measurement timeout: ${label}`)), 15000);
  })]); } finally { clearTimeout(timer!); }
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
const range = { from: '2026-01-01', to: '2026-12-31', mode: 'raw' as const };
const fixtureInput = (cash: number, equity: number, amount: string, request: string) => ({
  date: '2026-02-01', description: 'قياس اصطناعي محدود', purpose: 'normal',
  equity_class: 'contribution', request_id: request,
  lines: [{ account_id: cash, debit: amount }, { account_id: equity, credit: amount }],
});

try {
  await setup('bounded two-size measurements');
  const postgres = await inspect(async t => (await t.query('select version() as version')).rows[0].version);
  for (const count of [100, 1000]) {
    const c = await newCompany({ code: `MEASURE${count}` });
    const cash = await lookup(c, '110101'), equity = await lookup(c, '310101');
    let oracle = 0n;
    const postTimes: number[] = [];
    const totalStart = performance.now();
    for (let i = 1; i <= count; i++) {
      const cents = BigInt(i);
      oracle += cents;
      const start = performance.now();
      await post(c, fixtureInput(cash, equity, decimal(cents), `measure-${count}-${i}`));
      postTimes.push(elapsed(start));
    }
    const totalPostingMs = elapsed(totalStart);
    const ledgerTimes: number[] = [], tbTimes: number[] = [];
    let ledger: any, tb: any;
    const selectedQueries: { sql: string; values: any[]; type: string }[] = [];
    for (let repetition = 0; repetition < 3; repetition++) {
      let start = performance.now();
      ledger = await T(c, async t => {
        const original = t.query.bind(t);
        if (repetition === 0) t.query = (async (...args: any[]) => {
          const sql = String(args[0]);
          if (/from journal_lines jl/i.test(sql)) selectedQueries.push({ sql, values: args[1], type: 'ledger' });
          return original(...args as [any]);
        }) as typeof t.query;
        try { return await B.ledger(t, c, cash, range); } finally { t.query = original; }
      });
      ledgerTimes.push(elapsed(start));
      start = performance.now();
      tb = await T(c, async t => {
        const original = t.query.bind(t);
        if (repetition === 0) t.query = (async (...args: any[]) => {
          const sql = String(args[0]);
          if (/from journal_lines jl/i.test(sql)) selectedQueries.push({ sql, values: args[1], type: 'trial_balance' });
          return original(...args as [any]);
        }) as typeof t.query;
        try { return await B.trialBalance(t, c, range); } finally { t.query = original; }
      });
      tbTimes.push(elapsed(start));
    }
    assert.equal(ledger.lines.length, count);
    assert.equal(ledger.closing, decimal(oracle));
    assert.equal(ledger.total_debit, decimal(oracle));
    assert.equal(ledger.total_credit, '0.00');
    let running = 0n;
    const lineIds = new Set<number>();
    for (let i = 0; i < count; i++) {
      running += BigInt(i + 1);
      assert.equal(ledger.lines[i].debit, decimal(BigInt(i + 1)));
      assert.equal(ledger.lines[i].balance, decimal(running));
      assert.equal(ledger.lines[i].line_no, 1);
      assert.equal(ledger.lines[i].date, '2026-02-01');
      assert.ok(!lineIds.has(ledger.lines[i].line_id));
      lineIds.add(ledger.lines[i].line_id);
    }
    const expectedTotals = { opening_debit: '0.00', opening_credit: '0.00',
      debit: decimal(oracle), credit: decimal(oracle), closing_debit: decimal(oracle), closing_credit: decimal(oracle) };
    assert.deepEqual(tb.totals, expectedTotals);
    assert.equal(tb.rows.find((r: any) => r.account_id === cash).closing_debit, decimal(oracle));
    assert.equal(tb.rows.find((r: any) => r.account_id === equity).closing_credit, decimal(oracle));
    const raw = await inspect(async t => (await t.query(`select
      (select count(*)::int from journal_entries where company_id=$1) as entries,
      (select count(*)::int from journal_lines where company_id=$1) as lines,
      (select sum(debit)::text from journal_lines where company_id=$1) as debit,
      (select sum(credit)::text from journal_lines where company_id=$1) as credit`, [c.companyId])).rows[0]);
    assert.equal(raw.entries, count); assert.equal(raw.lines, count * 2);
    assert.equal(raw.debit, decimal(oracle)); assert.equal(raw.credit, decimal(oracle));
    const queryPlans: any[] = [];
    for (const q of selectedQueries) {
      const plan = await T(c, async t => (await t.query('explain (analyze, buffers, format json) ' + q.sql, q.values)).rows[0]['QUERY PLAN']);
      queryPlans.push({ report: q.type, sql: q.sql, parameter_values: q.values, plan });
    }
    const sortedTimes = [...postTimes].sort((a, b) => a - b);
    const result = { id: `MEAS-${count}`, size: { entries: count, lines: count * 2, companies: 1 },
      expected: { totals: expectedTotals, cash_ledger_lines: count, no_missing_or_duplicate_lines: true },
      actual: { totals: tb.totals, cash_ledger_lines: ledger.lines.length, raw_post_commit: raw, all_running_balances_match: true },
      timing_ms: { posting_total: totalPostingMs, posting_mean: totalPostingMs / count,
        posting_p50: sortedTimes[Math.floor(count * 0.5)], posting_p95: sortedTimes[Math.floor(count * 0.95)],
        ledger_three_runs: ledgerTimes, trial_balance_three_runs: tbTimes }, query_plans: queryPlans,
      role: process.env.PG_APP_USER, oracle: 'independent integer cents and triangular sum; no product calculation functions' };
    observations.push(result); record(result.id, 'bounded measurement and independently checked results', result);
  }

  // Measure the real shared company lock and independently prove another company progresses.
  const c = await newCompany({ code: 'LOCKMEAS1' }), other = await newCompany({ code: 'LOCKMEAS2' });
  const cash = await lookup(c, '110101'), equity = await lookup(c, '310101');
  const otherCash = await lookup(other, '110101'), otherEquity = await lookup(other, '310101');
  const holderReached = deferred(), release = deferred(), waiterReached = deferred();
  let holderPid = 0, waiterPid = 0, finished = false;
  const holder = T(c, async t => {
    holderPid = (await t.query('select pg_backend_pid() as pid')).rows[0].pid;
    await t.query('select id from companies where id=$1 for update', [c.companyId]);
    holderReached.resolve(); await bounded(release.promise, 'release own company holder');
  });
  await bounded(holderReached.promise, 'holder acquired company row');
  const waiterStart = performance.now();
  const waiter = T(c, async t => {
    waiterPid = (await t.query('select pg_backend_pid() as pid')).rows[0].pid;
    waiterReached.resolve();
    const { J } = await import('../tests/audit-helpers.ts');
    return J.postEntry(t, c, fixtureInput(cash, equity, '1.00', 'lock-measure-same-company'));
  }).then(v => { finished = true; return v; });
  try {
    await bounded(waiterReached.promise, 'waiter connection established');
    let blockers: number[] = [];
    for (let i = 0; i < 256; i++) {
      blockers = await inspect(async t => (await t.query('select pg_blocking_pids($1) as blockers', [waiterPid])).rows[0].blockers);
      if (blockers.includes(holderPid)) break;
    }
    assert.ok(blockers.includes(holderPid), 'observer must establish actual PostgreSQL row lock wait');
    assert.equal(finished, false);
    const otherStart = performance.now();
    await bounded(post(other, fixtureInput(otherCash, otherEquity, '2.00', 'lock-measure-other-company')), 'other company posting while first company held');
    const otherMs = elapsed(otherStart);
    assert.equal(finished, false, 'other company completion must not require releasing first company');
    release.resolve(); await bounded(holder, 'holder commit'); await bounded(waiter, 'waiter commit');
    const result = { id: 'MEAS-LOCK', actual_pg_blockers: blockers, holder_pid: holderPid, waiter_pid: waiterPid,
      timing_ms: { same_company_total_wait_and_post: elapsed(waiterStart), other_company_while_held: otherMs },
      actual: { same_company_waits: true, other_company_commits_before_release: true,
        same_company_cash: (await T(c, t => B.ledger(t, c, cash, range))).closing,
        other_company_cash: (await T(other, t => B.ledger(t, other, otherCash, range))).closing },
      expected: { same_company_cash: '1.00', other_company_cash: '2.00' },
      interpretation: 'one intentionally held row, two real application connections; no throughput or production capacity promise' };
    assert.equal(result.actual.same_company_cash, result.expected.same_company_cash);
    assert.equal(result.actual.other_company_cash, result.expected.other_company_cash);
    observations.push(result); record(result.id, 'bounded observed lock scope', result);
  } finally { release.resolve(); await Promise.allSettled([holder, waiter]); }
  const payload = { run_id: runId, recorded_utc: new Date().toISOString(), node: process.version, postgres,
    machine: { platform: os.platform(), release: os.release(), architecture: os.arch(), cpu_count: os.cpus().length,
      cpu_model: os.cpus()[0]?.model, total_memory_bytes: os.totalmem() },
    limits: ['single cloud machine', 'synthetic data', 'cold then warm queries, three repetitions', 'no production capacity assertion'], observations };
  mkdirSync(join(out, 'results'), { recursive: true });
  writeFileSync(join(out, 'results', `bounded-measurement-${runId}.json`), JSON.stringify(payload, null, 2) + '\n');
  console.log(JSON.stringify({ measurement: 'complete', sizes: [100, 1000], lock_scope_verified: true, run_id: runId }));
} finally { await teardown(); }
