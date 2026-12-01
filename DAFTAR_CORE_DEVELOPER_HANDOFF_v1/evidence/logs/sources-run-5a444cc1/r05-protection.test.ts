import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newCompany, T, inspect, post, lookup, check, capture, reauth, http, buildApp, F, CL, SN, M, RV, B } from './audit-helpers.ts';
import type { Ctx } from './audit-helpers.ts';

let app: any;
before(async () => { await setup(); app = buildApp(); await app.ready(); });
after(async () => { await app.close(); await teardown(); });
const range = { from: '2026-01-01', to: '2026-12-31' };
const yearId = async (c: Ctx) => (await T(c, (t) => t.query('select id from fiscal_years where company_id=$1 and start_date=$2', [c.companyId, range.from]))).rows[0].id;
const accounts = async (c: Ctx) => ({ cash: await lookup(c, '110101'), sales: await lookup(c, '410101') });
const sale = (a: { cash: number; sales: number }, date: string, amount: string) => ({ date, description: 'R05 independent synthetic sale', purpose: 'normal', lines: [{ account_id: a.cash, debit: amount }, { account_id: a.sales, credit: amount }] });
const physical = (c: Ctx) => inspect(async (t) => {
  const { rows: [r] } = await t.query(`select book_version,
    (select count(*)::int from journal_entries where company_id=$1) as entries,
    (select count(*)::int from journal_lines where company_id=$1) as lines,
    (select count(*)::int from closing_runs where company_id=$1) as runs,
    (select count(*)::int from report_snapshots where company_id=$1) as snapshots,
    (select count(*)::int from period_events where company_id=$1) as period_events,
    (select jsonb_agg(status order by id) from fiscal_years where company_id=$1) as years,
    (select jsonb_agg(status order by id) from periods where company_id=$1) as periods
    from companies where id=$1`, [c.companyId]);
  return r;
});

test('S3A-R05-01 runtime state allowlists reject forged final and invalid period targets without changes', async () => {
  const c = await newCompany({ code: 'S3AR0501' }); const y = await yearId(c);
  await T(c, (t) => F.startReview(t, c, y));
  const p = (await T(c, (t) => t.query('select id from periods where company_id=$1 order by id limit 1', [c.companyId]))).rows[0].id;
  const before = await physical(c);
  const probes = [
    await http(app, c, 'POST', `/api/years/${y}/reopen`, { to: 'final', periods_to: 'open', reason: 'forged final', reauth: await reauth(c, 'year.reopen') }),
    await http(app, c, 'POST', `/api/years/${y}/reopen`, { to: 'open', periods_to: 'locked', reason: 'wrong reopen period target', reauth: await reauth(c, 'year.reopen') }),
    await http(app, c, 'POST', `/api/periods/${p}/lock`, { to: 'open', reauth: await reauth(c, 'period.lock') }),
    await http(app, c, 'POST', `/api/periods/${p}/reopen`, { to: 'final', reason: 'wrong period target', reauth: await reauth(c, 'period.reopen') }),
  ];
  check('S3A-R05-01', 'Invalid transitions are refused at HTTP and leave no financial/fiscal artifacts', { status_codes: [400, 400, 400, 400], unchanged: true }, { status_codes: probes.map((r) => r.statusCode), unchanged: JSON.stringify(await physical(c)) === JSON.stringify(before) });
  const valid = await http(app, c, 'POST', `/api/years/${y}/reopen`, { to: 'open', periods_to: 'open', reason: 'authorized reopening control', reauth: await reauth(c, 'year.reopen') });
  assert.equal(valid.statusCode, 200);
  assert.equal((await physical(c)).years[0], 'open');
});

test('S3A-R05-02 legitimate final close captures five consistent fresh immutable references', async () => {
  const c = await newCompany({ code: 'S3AR0502' }); const a = await accounts(c); const y = await yearId(c);
  await post(c, sale(a, '2026-01-10', '12.34'));
  const token = await reauth(c, 'year.close');
  const out = await T(c, (t) => CL.closeYear(t, c, { year_id: y, mode: 'final', reason: 'R05 real close', reauth: token, request_id: 'S3AR0502-close' }), { serializable: true });
  assert.equal(out.net_result, '12.34');
  const ids = (await T(c, (t) => t.query('select id from report_snapshots where company_id=$1 order by id', [c.companyId]))).rows.map((r) => r.id);
  const snapshots = await Promise.all(ids.map((id) => T(c, (t) => SN.getSnapshot(t, c, id))));
  const actual = snapshots.map((s) => ({ company: s.company_id === c.companyId, year: s.year_id === y, closing_run: s.closing_run_id === out.run.id, integrity: s.integrity_ok, fresh: s.stale_reasons.length === 0, branch: s.scope.branch_id }));
  check('S3A-R05-02', 'Final snapshots match committed revision and validated closing provenance', { snapshots: Array.from({ length: 5 }, () => ({ company: true, year: true, closing_run: true, integrity: true, fresh: true, branch: null })), year_status: 'final', locked_periods: 12 }, { snapshots: actual, year_status: (await physical(c)).years[0], locked_periods: (await physical(c)).periods.filter((p: string) => p === 'locked').length });
  const beforeReplay = await physical(c);
  const repeated = await T(c, (t) => CL.closeYear(t, c, { year_id: y, mode: 'final', reason: 'replay', request_id: 'S3AR0502-close' }));
  assert.equal(repeated.repeated, true);
  assert.deepEqual(await physical(c), beforeReplay);
});

test('S3A-R05-03 public snapshot inputs cannot forge closing provenance or runtime approval type', async () => {
  const c = await newCompany({ code: 'S3AR0503' }); const a = await accounts(c);
  await post(c, sale(a, '2026-01-10', '10.00'));
  const before = await physical(c);
  const probes = [
    await http(app, c, 'POST', '/api/snapshots', { report_type: 'trial_balance', params: range, closing_run_id: 123 }),
    await http(app, c, 'POST', '/api/snapshots', { report_type: 'trial_balance', params: range, approve: 'false' }),
    await http(app, c, 'POST', '/api/snapshots', { report_type: '__proto__', params: range }),
    await http(app, c, 'POST', '/api/snapshots', { report_type: 'trial_balance', params: [] }),
  ];
  const invalidMode = await capture(() => T(c, (t) => CL.closeYear(t, c, { year_id: 1, mode: 'invalid', reason: 'invalid mode' } as any)));
  check('S3A-R05-03', 'Rejected snapshot/closing commands leave complete committed state unchanged', { statuses: [400, 400, 400, 400], invalid_close_mode_refused: true, unchanged: true }, { statuses: probes.map((r) => r.statusCode), invalid_close_mode_refused: invalidMode.rejected, unchanged: JSON.stringify(await physical(c)) === JSON.stringify(before) });
  const valid = await http(app, c, 'POST', '/api/snapshots', { report_type: 'trial_balance', params: range, approve: false });
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.json().content.totals.debit, '10.00');
  assert.equal(valid.json().closing_run_id, null);
});

test('S3A-R05-04 conservative company revision staleness distinguishes independent companies and preserves range/content', async () => {
  const c = await newCompany({ code: 'S3AR0504' }); const other = await newCompany({ code: 'S3AR0504OTHER' });
  const a = await accounts(c), oa = await accounts(other), y = await yearId(c);
  await post(c, sale(a, '2026-01-10', '10.00'));
  const january = { from: '2026-01-01', to: '2026-01-31', account_id: a.cash };
  const s = await T(c, (t) => SN.freeze(t, c, { report_type: 'ledger', params: january }));
  await post(other, sale(oa, '2026-01-10', '99.99'));
  const independent = await T(c, (t) => SN.getSnapshot(t, c, s.id));
  await post(c, sale(a, '2026-02-10', '2.00'));
  const stale = await T(c, (t) => SN.getSnapshot(t, c, s.id));
  check('S3A-R05-04', 'Revision warning is explicitly company-wide; unrelated company does not mark it stale', { foreign_company_fresh: true, later_own_company_stale: true, preserved_content_hash: true, preserved_january_debit: '10.00', scope: { company_id: c.companyId, branch_id: null, year_id: y, from: january.from, to: january.to } }, { foreign_company_fresh: independent.stale_reasons.length === 0, later_own_company_stale: stale.stale_reasons.length > 0, preserved_content_hash: stale.content_hash === s.content_hash && stale.integrity_ok, preserved_january_debit: stale.content.total_debit, scope: stale.scope });
});

test('S3A-R05-05 worksheet approval retains known before/adjustment column imbalances', async () => {
  // Existing manager semantics accept company-owned lines across branches.
  // This fixture exercises arithmetic truth, without approving that policy.
  for (const purpose of ['normal', 'adjustment'] as const) {
    const c = await newCompany({ code: `S3AR0505${purpose}` }); const a = await accounts(c), y = await yearId(c);
    const left = await T(c, (t) => M.createBranch(t, c, { name: 'R05 left branch' }));
    const right = await T(c, (t) => M.createBranch(t, c, { name: 'R05 right branch' }));
    let batchId: number | undefined;
    if (purpose === 'adjustment') {
      const cycle = await T(c, (t) => RV.createCycle(t, c, { year_id: y, name: 'R05 adjustment cycle', start_date: range.from, end_date: range.to }));
      batchId = (await T(c, (t) => RV.createBatch(t, c, { cycle_id: cycle.id, name: 'R05 adjustment batch' }))).id;
    }
    await post(c, { date: '2026-01-10', description: 'R05 worksheet arithmetic fixture', purpose, batch_id: batchId,
      lines: [{ account_id: a.cash, debit: '10.00', branch_id: left.id }, { account_id: a.sales, credit: '10.00', branch_id: right.id }] });
    const companyToken = await reauth(c, 'snapshot.approve');
    const control = await T(c, (t) => SN.freeze(t, c, { report_type: 'worksheet', params: range, approve: true, reauth: companyToken }));
    const branchParams = { ...range, branch_id: left.id };
    const branch = await T(c, (t) => B.worksheet(t, c, branchParams));
    const token = await reauth(c, 'snapshot.approve');
    const before = await physical(c);
    const denied = await capture(() => T(c, (t) => SN.freeze(t, c, { report_type: 'worksheet', params: branchParams, approve: true, reauth: token })));
    check('S3A-R05-05', `${purpose} movement: worksheet is computed but known unbalanced columns prevent approval`, {
      company_control_approved: true,
      totals: { before: { debit: purpose === 'normal' ? '10.00' : '0.00', credit: '0.00' }, adjustments: { debit: purpose === 'adjustment' ? '10.00' : '0.00', credit: '0.00' }, after: { debit: '10.00', credit: '0.00' } },
      refused: true, committed_state_unchanged: true,
    }, { company_control_approved: control.status === 'approved', totals: branch.totals, refused: denied.rejected, committed_state_unchanged: JSON.stringify(await physical(c)) === JSON.stringify(before) });
  }
});
