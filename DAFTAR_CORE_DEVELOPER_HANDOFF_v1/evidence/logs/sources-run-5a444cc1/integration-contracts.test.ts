import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newCompany, T, inspect, lookup, post, check, record, capture,
  employee, reauth, http, login, buildApp, CO, J, B, M, INV, VCH, AI, F } from './audit-helpers.ts';

before(() => setup('integration'));
after(teardown);

async function state(c: any) {
  return inspect(async (q: any) => {
    const { rows: [r] } = await q.query(`select
      (select count(*)::int from journal_entries where company_id=$1) as entries,
      (select count(*)::int from journal_lines where company_id=$1) as lines,
      (select coalesce(sum(debit),0)::text from journal_lines where company_id=$1) as debit,
      (select coalesce(sum(credit),0)::text from journal_lines where company_id=$1) as credit,
      (select next from entry_sequences where company_id=$1) as next_number,
      (select book_version from companies where id=$1) as book_version,
      (select count(*)::int from audit_log where company_id=$1) as audit_count`, [c.companyId]);
    const d = await q.query('select id,status,entry_id,version from drafts where company_id=$1 order by id', [c.companyId]);
    const a = await q.query('select id,draft_id,entry_id,excluded_at from attachments where company_id=$1 order by id', [c.companyId]);
    return { ...r, drafts: d.rows, attachments: a.rows };
  });
}
for (const [id, point] of [['IT-01', 'head'], ['IT-02', 'first_line'], ['IT-03', 'draft_link']] as const) {
  test(`${id} actual posting rollback after ${point}, observed independently after transaction`, { timeout: 20000 }, async () => {
    const c = await newCompany({ code: id.replace('-', '') });
    const cash = await lookup(c, '110101'), capital = await lookup(c, '310101');
    const draft = await T(c, (t) => J.saveDraft(t, c, { date: '2026-02-01', description: 'مسودة حقن عطل وهمي', purpose: 'normal',
      lines: [{ account_id: cash, debit: '12.34' }, { account_id: capital, credit: '12.34' }] }));
    const beforeState = await state(c);
    let injected = false;
    const failed = await capture(() => T(c, async (t) => {
      const realQuery = t.query.bind(t);
      t.query = async (sql: any, ...params: any[]) => {
        const result = await realQuery(sql, ...params);
        const text = typeof sql === 'string' ? sql.toLowerCase() : String(sql.text).toLowerCase();
        if (!injected && ((point === 'head' && text.includes('insert into journal_entries')) ||
            (point === 'first_line' && text.includes('insert into journal_lines')) ||
            (point === 'draft_link' && text.includes("update drafts set status = 'posted'")))) {
          injected = true; throw new Error(`Audit controlled failure ${point}`);
        }
        return result;
      };
      return J.postDraft(t, c, draft.id, draft.version);
    }));
    check(id, 'Controlled failure reached real SQL write', { injected: true, rejected: true }, { injected, rejected: failed.rejected });
    check(id, 'All financial rows, draft links, audit, company sequence and balances rolled back', beforeState, await state(c));
    const posted = await T(c, (t) => J.postDraft(t, c, draft.id, draft.version));
    const afterState = await state(c);
    check(id, 'Positive control succeeds exactly once', { entries: 1, lines: 2, debit: '12.34', credit: '12.34', status: 'posted' },
      { entries: afterState.entries, lines: afterState.lines, debit: afterState.debit, credit: afterState.credit, status: afterState.drafts[0].status });
    record(id, 'Surrogate serial ID gaps are not an acceptance failure', { kind: 'note', generated_entry_id: posted.id });
  });
}

test('IT-04 current membership revocation blocks an existing real HTTP session', async () => {
  const c = await newCompany({ code: 'IT04' }), e = await employee(c, null);
  const app = buildApp();
  try {
    const cookie = await login(app, e);
    const headers = { cookie, 'x-company-id': String(c.companyId) };
    const good = await app.inject({ method: 'GET', url: '/api/accounts', headers });
    check('IT-04', 'Active employee positive HTTP control', 200, good.statusCode);
    const m = (await T(c, (t) => t.query('select id from memberships where company_id=$1 and user_id=$2', [c.companyId, e.userId]))).rows[0];
    await T(c, (t) => CO.setMemberStatus(t, c, m.id, 'inactive', 'إيقاف وهمي للتدقيق'));
    const stopped = await app.inject({ method: 'GET', url: '/api/accounts', headers });
    check('IT-04', 'Same session is denied after live membership changes', 403, stopped.statusCode);
    const identity = await inspect((q: any) => q.query('select active from users where id=$1', [e.userId]));
    check('IT-04', 'Identity was retained and not disabled globally', true, identity.rows[0].active);
  } finally { await app.close(); }
});

test('IT-05 changing company header does not grant company membership', async () => {
  const a = await newCompany({ code: 'IT05A' }), b = await newCompany({ code: 'IT05B' });
  const app = buildApp();
  try {
    const cookie = await login(app, a);
    const own = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie, 'x-company-id': String(a.companyId) } });
    const other = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie, 'x-company-id': String(b.companyId) } });
    check('IT-05', 'Own company succeeds and foreign header is refused', { own: 200, foreign: 403 }, { own: own.statusCode, foreign: other.statusCode });
  } finally { await app.close(); }
});

async function invoiceFixture(code: string, supply: number = 1) {
  const c = await newCompany({ code });
  const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
  const supplier = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد وهمي' }));
  const customer = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل وهمي' }));
  const item = await T(c, (t) => M.saveItem(t, c, { code: 'TEST-ONE', name_ar: 'صنف اختبار عقد', base_unit: 'وحدة', vat_rate_pct: 15,
    units: [{ name: 'وحدة', factor: 1, price: 100, is_default: true }] }));
  const base = { branch_id: branch.id, date: '2026-02-01', payment_method: 'credit', paid: '0' };
  await T(c, (t) => INV.createInvoice(t, c, { ...base, kind: 'purchase', party_id: supplier.id,
    lines: [{ item_id: item.id, unit_name: 'وحدة', qty: supply, price: '50' }] }));
  const sale = { ...base, kind: 'sale', party_id: customer.id,
    lines: [{ item_id: item.id, unit_name: 'وحدة', qty: 1 }] };
  return { c, item, customer, branch, sale };
}

test('IT-06 generic full reversal of a document entry needs an explicit ownership/correction contract', async () => {
  const { c, item, sale } = await invoiceFixture('IT06');
  const doc = await T(c, (t) => INV.createInvoice(t, c, sale));
  check('IT-06', 'Positive document control has the independently calculated VAT and total', { vat: 15, total: 115, cost: 50 }, { vat: doc.vat, total: doc.total, cost: doc.cost_total });
  const app = buildApp();
  try {
    const res = await http(app, c, 'POST', `/api/entries/${doc.entry_id}/reverse`, { date: '2026-02-02' });
    if (res.statusCode === 200) {
      const draft = res.json();
      const saved = await http(app, c, 'POST', `/api/drafts/${draft.id}/post`, { version: draft.version });
      const vatAccount = await lookup(c, '210301');
      const effect = await inspect(async (q: any) => {
        const { rows: [r] } = await q.query(`select
          (select coalesce(sum(vat),0) from invoices where company_id=$1 and kind='sale')::text as document_vat_halalas,
          (select coalesce(sum(credit-debit),0) from journal_lines where company_id=$1 and account_id=$2)::text as ledger_output_vat,
          (select total_qty_milli from items where id=$3)::text as inventory_quantity_milli,
          (select count(*)::int from journal_entries where reverses_entry_id=$4) as linked_reversals`, [c.companyId, vatAccount, item.id, doc.entry_id]);
        return r;
      });
      record('IT-06', 'After-commit contract divergence, not a requirement to physically return goods for every correcting journal',
        { kind: 'observation', reversal_post_http_status: saved.statusCode, effects: effect,
          policy_limit: 'The generic full-reversal endpoint has no explicit ledger-only correction mode or document-owned cancellation contract.' });
      check('IT-06', 'Generic document cancellation cannot silently leave active tax document inconsistent with ledger', true,
        saved.statusCode !== 200 || Number(effect.document_vat_halalas) / 100 === Number(effect.ledger_output_vat));
    } else {
      check('IT-06', 'Document-owned entry is protected from generic full reversal', true, [400,403,409].includes(res.statusCode));
    }
  } finally { await app.close(); }
});

test('IT-07 internal AI preview has no committed financial effect, then exact stable confirmation saves once', async () => {
  const { c, sale } = await invoiceFixture('IT07', 2);
  const ai = { ...c, via: 'ai' as const }, beforeState = await state(c);
  const preview: any = await AI.callTool(ai, 'create_invoice', sale);
  check('IT-07', 'Preview independent amount', { status: 'preview_not_saved', total: 115 }, { status: preview.status, total: preview.preview.total });
  const previewState = await state(c);
  check('IT-07', 'Preview rolled back all financial effects', { entries: beforeState.entries, lines: beforeState.lines, debit: beforeState.debit },
    { entries: previewState.entries, lines: previewState.lines, debit: previewState.debit });
  const done: any = await AI.confirmTool(ai, preview.pending_id);
  const replay = await capture(() => AI.confirmTool(ai, preview.pending_id));
  check('IT-07', 'Stable values save the shown total and confirmation is single-use', { total: 115, replay_rejected: true }, { total: done.result.total, replay_rejected: replay.rejected });
});

test('IT-08 changed resolved default amount needs a new AI confirmation', async () => {
  const { c, item, sale } = await invoiceFixture('IT08', 2), ai = { ...c, via: 'ai' as const };
  const preview: any = await AI.callTool(ai, 'create_invoice', sale);
  check('IT-08', 'Before-run independent preview amount', 115, preview.preview.total);
  await T(c, (t) => M.saveItem(t, c, { code: item.code, name_ar: item.name_ar, base_unit: 'وحدة', vat_rate_pct: 15,
    units: [{ ...item.units[0], price: 120 }] }, item.id));
  const done: any = await capture(() => AI.confirmTool(ai, preview.pending_id));
  const afterState = await state(c);
  record('IT-08', 'Resolved default changed after preview', { kind: 'observation', preview_total: 115,
    newly_resolved_total_independent: 138, saved_total: done.rejected ? null : done.value.result.total, rejected: done.rejected,
    committed_entries: afterState.entries });
  check('IT-08', 'Commit is refused or still matches the amount explicitly confirmed', true, done.rejected || done.value.result.total === 115);
});

test('IT-09 AI rechecks an actual period change before confirmation and leaves no document', async () => {
  const { c, sale } = await invoiceFixture('IT09', 2), ai = { ...c, via: 'ai' as const };
  const preview: any = await AI.callTool(ai, 'create_invoice', sale);
  const year = (await T(c, (t) => F.listYears(t, c)))[0];
  const proof = await reauth(c, 'period.lock');
  await T(c, (t) => F.lockPeriod(t, c, year.periods[1].id, 'locked', proof));
  const beforeState = await state(c), rejected: any = await capture(() => AI.confirmTool(ai, preview.pending_id));
  check('IT-09', 'Period change blocks confirmation', true, rejected.rejected);
  const afterState = await state(c);
  check('IT-09', 'No committed extra financial effect', { entries: beforeState.entries, lines: beforeState.lines, debit: beforeState.debit },
    { entries: afterState.entries, lines: afterState.lines, debit: afterState.debit });
});

test('IT-10 receipt voucher requires an eligible cash or bank account on the server', async () => {
  const c = await newCompany({ code: 'IT10' });
  const capital = await lookup(c, '310101'), cash = await lookup(c, '110101'), expense = await lookup(c, '520101');
  const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
  const input = { kind: 'receipt', branch_id: branch.id, date: '2026-02-01', cash_account_id: cash,
    lines: [{ account_id: capital, amount: '10' }] };
  const positive = await T(c, (t) => VCH.createVoucher(t, c, input));
  check('IT-10', 'Valid cash positive control', 10, positive.total);
  const bad = await capture(() => T(c, (t) => VCH.createVoucher(t, c, { ...input, cash_account_id: expense })));
  record('IT-10', 'Cash-account semantic probe', { kind: 'observation', rejected: bad.rejected });
  check('IT-10', 'Wrong cash-account semantic is refused', true, bad.rejected);
});

test('IT-11 membership branch must belong to its company', async () => {
  const a = await newCompany({ code: 'IT11A' }), b = await newCompany({ code: 'IT11B' }), e = await employee(a, null);
  const own = (await T(a, (t) => M.structure(t, a))).branches[0], foreign = (await T(b, (t) => M.structure(t, b))).branches[0];
  const member = (await T(a, (t) => t.query('select id from memberships where user_id=$1 and company_id=$2', [e.userId, a.companyId]))).rows[0];
  await T(a, (t) => CO.setMemberBranch(t, a, member.id, own.id));
  const bad = await capture(() => T(a, (t) => CO.setMemberBranch(t, a, member.id, foreign.id)));
  const saved = await inspect((q: any) => q.query('select branch_id from memberships where id=$1', [member.id]));
  record('IT-11', 'Independent membership state after attempted foreign reference', { kind: 'observation', expected_own_branch: own.id, actual_saved_branch: saved.rows[0].branch_id });
  check('IT-11', 'Foreign company branch is refused', true, bad.rejected);
});

test('IT-12 CSV preserves exact financial text and neutralizes executable text', async () => {
  const { toCsv } = await import(process.env.DAFTAR_SOURCE_ROOT + '/server/src/http/export.ts');
  const csv = toCsv('journal', [{ number: 1, date: '2026-02-01', purpose_label: 'عادي', description: '=1+1', reference: '@danger',
    total: '9999999999999999.99', posted_by_name: 'مستخدم وهمي', created_at: '2026-02-01T00:00:00Z' },
    { number: 2, date: '2026-02-01', purpose_label: 'عادي', description: '-danger', total: '-0.10' }]);
  check('IT-12', 'Exact amounts and text escaping', { large: true, negative: true, formula: true, reference: true, unsafe_description: true },
    { large: csv.includes('9999999999999999.99'), negative: csv.includes('-0.10'), formula: csv.includes("'=1+1"),
      reference: csv.includes("'@danger"), unsafe_description: csv.includes("'-danger") });
});
