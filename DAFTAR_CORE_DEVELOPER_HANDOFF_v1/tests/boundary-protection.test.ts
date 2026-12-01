// Stage3A rerun of prior real boundary probes. Original v2 files remain immutable.
// Independent acceptance expectations are unchanged on the authorized repaired audit copy.
import { test, before, after } from 'node:test';
import { setup, teardown, newCompany, T, inspect, lookup, check, record, capture,
  employee, buildApp, http } from './audit-helpers.ts';
import type { Ctx } from './audit-helpers.ts';
let app: any;
before(async () => { await setup('targeted boundary protection'); app = await buildApp(); });
after(async () => { await app?.close(); await teardown(); });

async function finance(c: Ctx) {
  return inspect(async (t: any) => (await t.query(`select
    (select count(*)::int from journal_entries where company_id=$1) as entries,
    (select count(*)::int from journal_lines where company_id=$1) as lines,
    (select coalesce(sum(debit),0)::text from journal_lines where company_id=$1) as debit,
    (select coalesce(sum(credit),0)::text from journal_lines where company_id=$1) as credit,
    (select next from entry_sequences where company_id=$1) as next`, [c.companyId])).rows[0]);
}
async function refs(c: Ctx) {
  return T(c, async (t: any) => ({
    party: (await t.query("insert into parties(company_id,kind,name) values($1,'customer','طرف حدود وهمي') returning id", [c.companyId])).rows[0].id,
    cost: (await t.query('select id from cost_centers where company_id=$1 order by id limit 1', [c.companyId])).rows[0].id,
    branch: (await t.query('select id from branches where company_id=$1 order by id limit 1', [c.companyId])).rows[0].id,
  }));
}
async function entry(c: Ctx, amount = '11.11', extra: any = {}) {
  return { date: '2026-02-01', description: 'قيد حدود HTTP مستقل', purpose: 'normal',
    lines: [{ account_id: await lookup(c, '110201'), debit: amount }, { account_id: await lookup(c, '310101'), credit: amount }], ...extra };
}
const empty = { entries: 0, lines: 0, debit: '0', credit: '0', next: 1 };

test('BP01 actual HTTP direct journal refuses each foreign party, cost and header/line branch reference', async () => {
  const a = await newCompany({ code: 'BP01A' }), b = await newCompany({ code: 'BP01B' });
  const own = await refs(a), foreign = await refs(b);
  const base = await entry(a);
  const ownInput = { ...base, branch_id: own.branch,
    lines: [{ ...base.lines[0], party_id: own.party, cost_center_id: own.cost }, { ...base.lines[1], cost_center_id: own.cost }] };
  const probes = [
    { name: 'foreign_party', input: { ...ownInput, lines: [{ ...ownInput.lines[0], party_id: foreign.party }, ownInput.lines[1]] } },
    { name: 'foreign_cost_center', input: { ...ownInput, lines: ownInput.lines.map(l => ({ ...l, cost_center_id: foreign.cost })) } },
    { name: 'foreign_header_branch', input: { ...ownInput, branch_id: foreign.branch } },
    { name: 'foreign_line_branch', input: { ...ownInput, lines: [{ ...ownInput.lines[0], branch_id: foreign.branch }, ownInput.lines[1]] } },
  ];
  const outcomes = [];
  for (const probe of probes) {
    const response = await http(app, a, 'POST', '/api/entries', probe.input);
    outcomes.push({ name: probe.name, status: response.statusCode, rejected: response.statusCode >= 400 && response.statusCode < 500,
      entry_id: response.statusCode === 200 ? response.json().id : null });
  }
  const afterBad = await finance(a);
  // Run positive control even when the earlier probes reveal a product defect.
  const controlInput = { ...ownInput, description: 'ضابط موجب للأبعاد المملوكة',
    lines: [{ ...ownInput.lines[0], debit: '12.34' }, { ...ownInput.lines[1], credit: '12.34' }] };
  const control = await http(app, a, 'POST', '/api/entries', controlInput);
  const controlId = control.statusCode === 200 ? control.json().id : null;
  const controlRows = controlId === null ? [] : await inspect(async (t: any) => (await t.query(`select
    party_id, cost_center_id, branch_id, debit::text, credit::text from journal_lines where entry_id=$1 order by line_no`, [controlId])).rows);
  const finalFinance = await finance(a);
  const foreignRefs = await inspect(async (t: any) => (await t.query(`select
    (select count(*)::int from journal_lines where company_id=$1 and party_id=$2) as party_lines,
    (select count(*)::int from journal_lines where company_id=$1 and cost_center_id=$3) as cost_lines,
    (select count(*)::int from journal_entries where company_id=$1 and branch_id=$4) as foreign_headers,
    (select count(*)::int from journal_lines where company_id=$1 and branch_id=$4) as foreign_branch_lines`, [a.companyId, foreign.party, foreign.cost, foreign.branch])).rows[0]);
  record('BP01', 'all foreign HTTP probes and positive control after commit', { kind: 'observation',
    actual_role_mutation: 'product HTTP T; admin observer read only', outcomes, after_foreign_probes: afterBad,
    positive_control_status: control.statusCode, positive_control_lines: controlRows, final_finance: finalFinance, foreign_references_committed: foreignRefs });
  check('BP01', 'HTTP foreign dimensions are refused independently and own dimensions remain valid',
    { refusals: [true, true, true, true], after_foreign_probes: empty, positive_control_status: 200,
      positive_control_lines: [{ party_id: own.party, cost_center_id: own.cost, branch_id: own.branch, debit: '12.34', credit: '0.00' },
        { party_id: null, cost_center_id: own.cost, branch_id: own.branch, debit: '0.00', credit: '12.34' }],
      final_finance: { entries: 1, lines: 2, debit: '12.34', credit: '12.34', next: 2 },
      foreign_references_committed: { party_lines: 0, cost_lines: 0, foreign_headers: 0, foreign_branch_lines: 0 } },
    { refusals: outcomes.map(o => o.rejected), after_foreign_probes: afterBad, positive_control_status: control.statusCode,
      positive_control_lines: controlRows, final_finance: finalFinance, foreign_references_committed: foreignRefs });
});

test('BP02 ordinary direct HTTP journal cannot spoof a real unrelated creator or document origin', async () => {
  const a = await newCompany({ code: 'BP02A' }), other = await newCompany({ code: 'BP02REALACTOR' });
  const normal = await entry(a, '10.01');
  const control = await http(app, a, 'POST', '/api/entries', normal);
  const beforeSpoof = await finance(a);
  const spoof = await http(app, a, 'POST', '/api/entries', { ...normal,
    description: 'ادعاء منشئ حقيقي آخر ومصدر فاتورة', created_by: other.userId, created_by_name: other.userName, origin: 'invoice' });
  const afterSpoof = await finance(a);
  const row = spoof.statusCode === 200 ? await inspect(async (t: any) => (await t.query(`select
    created_by,created_by_name,posted_by,posted_by_name,origin,draft_id from journal_entries where id=$1`, [spoof.json().id])).rows[0]) : null;
  const refusedAtomically = spoof.statusCode >= 400 && spoof.statusCode < 500 && JSON.stringify(beforeSpoof) === JSON.stringify(afterSpoof);
  const creatorSafe = refusedAtomically || !!row && row.created_by === a.userId && row.created_by_name === a.userName;
  const originSafe = refusedAtomically || !!row && row.origin === 'journal';
  const posterSafe = refusedAtomically || !!row && row.posted_by === a.userId && row.posted_by_name === a.userName;
  const actorExists = await inspect(async (t: any) => (await t.query('select exists(select 1 from users where id=$1) as present', [other.userId])).rows[0].present);
  record('BP02', 'ordinary external endpoint provenance observation', { kind: 'observation', control_http_status: control.statusCode,
    spoof_http_status: spoof.statusCode, spoofed_real_actor_exists: actorExists, before_spoof: beforeSpoof, after_spoof: afterSpoof, stored_header: row,
    policy_boundary: 'External ordinary POST /api/entries, no draft or real invoice context; this expectation does not prohibit trusted internal preservation of an actual draft creator or a real document origin.' });
  check('BP02', 'ordinary external journal metadata is server attributed or explicitly refused',
    { positive_control_status: 200, spoofed_real_actor_exists: true, creator_safe: true, origin_safe: true, poster_safe: true },
    { positive_control_status: control.statusCode, spoofed_real_actor_exists: actorExists, creator_safe: creatorSafe, origin_safe: originSafe, poster_safe: posterSafe });
});

test('BP03 actual HTTP artifact mutations preserve company isolation while branch sharing is recorded as policy', async () => {
  const c = await newCompany({ code: 'BP03A' }), foreign = await newCompany({ code: 'BP03FOREIGN' });
  const own = await refs(c);
  const bBranch = await T(c, async (t: any) => (await t.query("insert into branches(company_id,name) values($1,'فرع B وهمي') returning id", [c.companyId])).rows[0].id);
  const e = await employee(c, own.branch);
  const draftInput = await entry(c, '30.07', { branch_id: bBranch, description: 'مسودة أصلها الفرع B' });
  const created = await http(app, c, 'POST', '/api/drafts', draftInput);
  const d = created.json();
  const bytes = Buffer.from('%PDF-1.4\n%synthetic boundary evidence\n%%EOF\n');
  const added = await http(app, c, 'POST', '/api/attachments', { draft_id: d.id, filename: 'boundary.pdf', data: bytes.toString('base64') });
  const attachment = added.json();
  const posted = await http(app, c, 'POST', '/api/entries', await entry(c, '30.07', { branch_id: bBranch }));
  const frozen = await http(app, c, 'POST', '/api/snapshots', { report_type: 'trial_balance', params: { from: '2026-01-01', to: '2026-12-31', mode: 'raw' } });
  const snapshot = frozen.json();
  const reads = [];
  for (const url of [`/api/drafts/${d.id}`, `/api/attachments/${attachment.id}`, `/api/snapshots/${snapshot.id}`]) {
    const response = await http(app, e, 'GET', url);
    reads.push({ url_kind: url.split('/')[2], status: response.statusCode,
      attachment_bytes_match: url.includes('/attachments/') && response.statusCode === 200 ? response.rawPayload.equals(bytes) : null,
      snapshot_company_debit: url.includes('/snapshots/') && response.statusCode === 200 ? response.json().content.totals.debit : null });
  }
  const employeeLive = await http(app, e, 'GET', '/api/books/trial-balance?from=2026-01-01&to=2026-12-31&mode=raw');
  // Foreign-company denial is mandatory for reads and mutations, independently of branch sharing policy.
  const foreignOutcomes = [];
  for (const url of [`/api/drafts/${d.id}`, `/api/attachments/${attachment.id}`, `/api/snapshots/${snapshot.id}`]) {
    const response = await http(app, foreign, 'GET', url);
    foreignOutcomes.push({ operation: 'GET ' + url.split('/')[2], status: response.statusCode, denied: response.statusCode === 404 });
  }
  const foreignEdit = await http(app, foreign, 'PUT', `/api/drafts/${d.id}`, { ...draftInput, version: d.version });
  foreignOutcomes.push({ operation: 'PUT draft', status: foreignEdit.statusCode, denied: foreignEdit.statusCode >= 400 && foreignEdit.statusCode < 500 });
  const foreignExclude = await http(app, foreign, 'POST', `/api/attachments/${attachment.id}/exclude`, { reason: 'طلب شركة أخرى مرفوض' });
  foreignOutcomes.push({ operation: 'POST attachment exclude', status: foreignExclude.statusCode === undefined ? 0 : foreignExclude.statusCode, denied: foreignExclude.statusCode === 404 });
  const afterForeign = await inspect(async (t: any) => (await t.query(`select
    (select version from drafts where id=$1) as version,
    (select branch_id from drafts where id=$1) as draft_branch,
    (select excluded_at is null from attachments where id=$2) as attachment_active`, [d.id, attachment.id])).rows[0]);
  // Record actual branch operations without presuming an unresolved product policy prohibits them.
  const branchEdit = await http(app, e, 'PUT', `/api/drafts/${d.id}`, { ...draftInput, version: d.version, description: 'تعديل موظف الفرع A على مسودة B' });
  const branchExclude = await http(app, e, 'POST', `/api/attachments/${attachment.id}/exclude`, { reason: 'استبعاد موظف الفرع A لمرفق B' });
  const afterBranch = await inspect(async (t: any) => (await t.query(`select
    (select version from drafts where id=$1) as version,
    (select branch_id from drafts where id=$1) as draft_branch,
    (select excluded_at is not null from attachments where id=$2) as attachment_excluded`, [d.id, attachment.id])).rows[0]);
  record('BP03', 'HTTP artifact branch-read and branch-mutation policy observation', { kind: 'policy_observation',
    policy_status: 'branch artifact sharing is unresolved; no mandatory branch denial fabricated from the fabric model',
    initial_draft_branch: bBranch, employee_branch: own.branch, artifact_read_observations: reads,
    employee_live_status: employeeLive.statusCode, employee_live_debit: employeeLive.statusCode === 200 ? employeeLive.json().totals.debit : null,
    foreign_company_requests: foreignOutcomes, after_foreign_requests: afterForeign,
    same_company_other_branch_edit_status: branchEdit.statusCode, same_company_other_branch_exclude_status: branchExclude.statusCode, after_branch_requests: afterBranch });
  check('BP03', 'actual HTTP company isolation holds for artifact reads and mutations',
    { manager_controls: [200, 200, 200, 200], foreign_denied: [true, true, true, true, true], after_foreign: { version: d.version, draft_branch: bBranch, attachment_active: true } },
    { manager_controls: [created.statusCode, added.statusCode, posted.statusCode, frozen.statusCode], foreign_denied: foreignOutcomes.map(x => x.denied), after_foreign: afterForeign });
});

test('BP04 actual application SQL deferred balance guard rejects at commit and fully rolls back', async () => {
  const c = await newCompany({ code: 'BP04' });
  const cash = await lookup(c, '110101'), equity = await lookup(c, '310101');
  let reachedEndOfBadBody = false;
  const insert = async (t: any, number: number, debit: string, credit: string) => {
    const y = (await t.query('select id from fiscal_years where company_id=$1 order by start_date limit 1', [c.companyId])).rows[0].id;
    const id = (await t.query(`insert into journal_entries(company_id,number,date,year_id,description,purpose,created_by,created_by_name,posted_by,posted_by_name,via)
      values($1,$2,'2026-02-01',$3,'ضابط SQL توازن مؤجل','normal',$4,$5,$4,$5,'web') returning id`, [c.companyId, number, y, c.userId, c.userName])).rows[0].id;
    await t.query(`insert into journal_lines(company_id,entry_id,line_no,account_id,account_code,account_name,debit,credit,date,purpose)
      values($1,$2,1,$3,'110101','البنك الرئيسي',$5,0,'2026-02-01','normal'),
            ($1,$2,2,$4,'310101','رأس المال المدفوع',0,$6,'2026-02-01','normal')`, [c.companyId, id, cash, equity, debit, credit]);
    return id;
  };
  const bad = await capture(() => T(c, async (t: any) => {
    await insert(t, 501, '1.00', '2.00');
    reachedEndOfBadBody = true;
  }));
  const afterBad = await finance(c);
  const good = await capture(() => T(c, (t: any) => insert(t, 502, '3.33', '3.33')));
  const afterGood = await finance(c);
  const wrongRemaining = await inspect(async (t: any) => (await t.query('select count(*)::int as n from journal_entries where company_id=$1 and number=501', [c.companyId])).rows[0].n);
  record('BP04', 'deferred trigger and positive raw-SQL control after commit', { kind: 'observation',
    bad_transaction_body_completed: reachedEndOfBadBody, bad_commit_rejected: bad.rejected, bad_error_code: bad.code ?? null,
    state_after_bad_commit: afterBad, balanced_control_rejected: good.rejected, state_after_balanced_control: afterGood,
    attempted_mutation_role: 'actual product app role; no administrator writes; observer READ ONLY',
    sequence_policy: 'Raw SQL control uses an explicit synthetic number; it does not claim the central post sequence or audit path was invoked. Surrogate serial-ID gaps are permitted.' });
  check('BP04', 'deferred balance rejection has no partially committed header or lines',
    { reached_body_end: true, bad_rejected: true, after_bad: empty, good_rejected: false,
      after_good: { entries: 1, lines: 2, debit: '3.33', credit: '3.33', next: 1 }, wrong_headers_remaining: 0 },
    { reached_body_end: reachedEndOfBadBody, bad_rejected: bad.rejected, after_bad: afterBad, good_rejected: good.rejected,
      after_good: afterGood, wrong_headers_remaining: wrongRemaining });
});
