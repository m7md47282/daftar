// Independent audit cases. This file lives outside the product repository.
// Expectations are accounting/security contracts fixed before execution, never copied from results.
import { test, before, after } from 'node:test';
import { setup, teardown, newCompany, T, inspect, post, lookup, check, record, A, J, B, F, MONEY as M, tx } from './audit-helpers.ts';
import type { Ctx } from './audit-helpers.ts';

before(setup);
after(teardown);

async function attempt(fn: () => Promise<any> | any) {
  try { return { rejected: false, value: await fn() }; }
  catch (error: any) { return { rejected: true, error: { name: error.name, code: String(error.code ?? error.status ?? ''), message: String(error.message) } }; }
}
async function financial(c: Ctx) {
  return inspect(async (t: any) => (await t.query(`select
    (select count(*)::int from journal_entries where company_id=$1) as entries,
    (select count(*)::int from journal_lines where company_id=$1) as lines,
    (select coalesce(sum(debit),0)::text from journal_lines where company_id=$1) as debit,
    (select coalesce(sum(credit),0)::text from journal_lines where company_id=$1) as credit,
    (select next from entry_sequences where company_id=$1) as next`, [c.companyId])).rows[0]);
}
async function pair(c: Ctx, amount: unknown = '10.01', extra: any = {}) {
  return { date: '2026-02-01', description: 'اختبار مستقل للنواة', purpose: 'normal',
    lines: [{ account_id: await lookup(c, '110101'), debit: amount }, { account_id: await lookup(c, '310101'), credit: amount }], ...extra };
}
async function leaf(c: Ctx, code: string, extra: any = {}) {
  return T(c, (t: any) => A.createAccount(t, c, { code, name: `حساب ${code}`, parent_id: null,
    classification: 'asset', is_group: false, nature: 'debit', closing: 'permanent',
    start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 }, ...extra }));
}
async function group(c: Ctx, code: string, extra: any = {}) {
  return T(c, (t: any) => A.createAccount(t, c, { code, name: `مجموعة ${code}`, classification: 'asset',
    is_group: true, start_date: '2026-01-01', ...extra }));
}
const noFinancial = { entries: 0, lines: 0, debit: '0', credit: '0', next: 1 };

test('NF-01 company creation does not inherit another company chart or journal', async () => {
  const a = await newCompany({ code: 'CFCREATEA' });
  await post(a, await pair(a));
  const b = await newCompany({ code: 'CFCREATEB', template: false, year: false });
  const actual = await T(b, async (t: any) => (await t.query(`select
    (select count(*)::int from accounts) as accounts,
    (select count(*)::int from account_definitions) as definitions,
    (select count(*)::int from journal_entries) as entries,
    (select count(*)::int from journal_lines) as lines,
    (select count(*)::int from drafts) as drafts,
    (select count(*)::int from fiscal_years) as years`)).rows[0]);
  check('NF-01', 'new company accounting domain is empty', { accounts: 0, definitions: 0, entries: 0, lines: 0, drafts: 0, years: 0 }, actual);
});

test('NF-02 actual application role cannot read foreign company accounting rows', async () => {
  const a = await newCompany({ code: 'CFREADA' }), b = await newCompany({ code: 'CFREADB' });
  await post(b, await pair(b));
  await T(b, (t: any) => J.saveDraft(t, b, { description: 'مسودة الشركة B' }));
  const actual: Record<string, number> = {};
  for (const table of ['accounts', 'account_definitions', 'account_codes', 'fiscal_years', 'periods', 'journal_entries', 'journal_lines', 'drafts', 'audit_log'])
    actual[table] = await T(a, async (t: any) => (await t.query(`select count(*)::int as n from ${table} where company_id=$1`, [b.companyId])).rows[0].n);
  check('NF-02', 'foreign IDs reveal no rows in 9 accounting tables', Object.fromEntries(Object.keys(actual).map(k => [k, 0])), actual);
});

test('NF-03 foreign company account is refused with no partial posting or sequence increment', async () => {
  const a = await newCompany({ code: 'CFPOSTA' }), b = await newCompany({ code: 'CFPOSTB' });
  const input = await pair(a);
  input.lines[0].account_id = await lookup(b, '110101');
  const outcome = await attempt(() => post(a, input));
  check('NF-03', 'foreign posting refusal is atomic', { rejected: true, finance: noFinancial }, { rejected: outcome.rejected, finance: await financial(a) });
});

test('NF-04 RLS WITH CHECK refuses writing a foreign company row', async () => {
  const a = await newCompany({ code: 'CFWRITEA' }), b = await newCompany({ code: 'CFWRITEB' });
  const before = await inspect(async (t: any) => (await t.query('select count(*)::int as n from accounts where company_id=$1', [b.companyId])).rows[0].n);
  const outcome = await attempt(() => T(a, (t: any) => t.query(`insert into accounts(company_id,classification,is_group,start_date)
    values($1,'asset',true,'2026-01-01')`, [b.companyId])));
  const after = await inspect(async (t: any) => (await t.query('select count(*)::int as n from accounts where company_id=$1', [b.companyId])).rows[0].n);
  check('NF-04', 'foreign row rejected and target unchanged', { rejected: true, target_unchanged: true }, { rejected: outcome.rejected, target_unchanged: after === before });
});

test('NF-05 absent company context sees no accounting data and cannot write', async () => {
  const c = await newCompany({ code: 'CFEMPTY' });
  await post(c, await pair(c));
  const counts = await tx({ companyId: null, platform: false }, async (t: any) => (await t.query(`select
    (select count(*)::int from companies) as companies,
    (select count(*)::int from accounts) as accounts,
    (select count(*)::int from journal_entries) as entries,
    (select count(*)::int from audit_log) as audit`)).rows[0]);
  const outcome = await attempt(() => tx({ companyId: null, platform: false }, (t: any) => t.query(`insert into accounts(company_id,classification,is_group,start_date)
    values($1,'asset',true,'2026-01-01')`, [c.companyId])));
  check('NF-05', 'context empty is fail closed', { counts: { companies: 0, accounts: 0, entries: 0, audit: 0 }, rejected: true }, { counts, rejected: outcome.rejected });
});

test('NF-06 account parent must be a group from the same company', async () => {
  const a = await newCompany({ code: 'CFPARENTA' }), b = await newCompany({ code: 'CFPARENTB' });
  const foreign = await lookup(b, '1101'), posting = await lookup(a, '110101');
  const results = [];
  for (const [code, parent_id] of [['PARENT-FOREIGN', foreign], ['PARENT-LEAF', posting]] as const)
    results.push((await attempt(() => leaf(a, code, { parent_id }))).rejected);
  check('NF-06', 'foreign and posting parents refused', [true, true], results);
});

test('NF-07 structural moves cannot introduce self or descendant cycles', async () => {
  const c = await newCompany({ code: 'CFCYCLE' });
  const p = await group(c, 'CYCLE-P'), kid = await group(c, 'CYCLE-K', { parent_id: p.id });
  const results = [];
  for (const parent_id of [p.id, kid.id]) results.push((await attempt(() => T(c, (t: any) => A.updateStructure(t, c, p.id, { parent_id })))).rejected);
  const tree = await T(c, (t: any) => A.getAccount(t, c, p.id));
  check('NF-07', 'cycle attempts rejected and root stays root', { rejected: [true, true], parent_id: null }, { rejected: results, parent_id: tree.parent_id });
});

test('NF-08 group with children cannot become a posting account', async () => {
  const c = await newCompany({ code: 'CFGROUP' });
  const p = await group(c, 'GROUP-P');
  await leaf(c, 'GROUP-K', { parent_id: p.id });
  const outcome = await attempt(() => T(c, (t: any) => A.updateStructure(t, c, p.id, { is_group: false, nature: 'debit', closing: 'permanent' })));
  const p2 = await T(c, (t: any) => A.getAccount(t, c, p.id));
  check('NF-08', 'group stays a group after failed conversion', { rejected: true, is_group: true }, { rejected: outcome.rejected, is_group: p2.is_group });
});

test('NF-09 dated definitions preserve account identity and posting-time labels', async () => {
  const c = await newCompany({ code: 'CFDEFINITION' });
  const a = await leaf(c, 'DEFINITION-OLD', { name: 'اسم أصلي' });
  const equity = await lookup(c, '310101');
  const one = await post(c, { date: '2026-03-01', description: 'قبل السريان', purpose: 'normal', lines: [{ account_id: a.id, debit: '10.10' }, { account_id: equity, credit: '10.10' }] });
  await T(c, (t: any) => A.addDefinition(t, c, a.id, { code: 'DEFINITION-NEW', name: 'اسم جديد', valid_from: '2026-06-01' }));
  const two = await post(c, { date: '2026-07-01', description: 'بعد السريان', purpose: 'normal', lines: [{ account_id: a.id, debit: '10.20' }, { account_id: equity, credit: '10.20' }] });
  const original = await T(c, (t: any) => J.getEntry(t, c, one.id));
  const oldDef = await T(c, async (t: any) => (await A.definitionsAsOf(t, c.companyId, '2026-05-31', [a.id])).get(a.id));
  const newDef = await T(c, async (t: any) => (await A.definitionsAsOf(t, c.companyId, '2026-06-01', [a.id])).get(a.id));
  const ledger = await T(c, (t: any) => B.ledger(t, c, a.id, { from: '2026-01-01', to: '2026-12-31' }));
  check('NF-09', 'dated names do not move balances or rewrite old entry labels', { identity: true, old: ['DEFINITION-OLD', 'اسم أصلي'], new: ['DEFINITION-NEW', 'اسم جديد'], old_label: 'DEFINITION-OLD', new_label: 'DEFINITION-NEW', closing: '20.30' },
    { identity: one.lines[0].account_id === two.lines[0].account_id, old: [oldDef.code, oldDef.name], new: [newDef.code, newDef.name], old_label: original.lines[0].account_code, new_label: two.lines[0].account_code, closing: ledger.closing });
});

test('NF-10 all historical codes remain reserved after rename and deletion', async () => {
  const c = await newCompany({ code: 'CFRESERVED' });
  const a = await leaf(c, 'RESERVED-OLD');
  await T(c, (t: any) => A.addDefinition(t, c, a.id, { code: 'RESERVED-NEW', valid_from: '2026-04-01' }));
  await T(c, (t: any) => A.deleteAccount(t, c, a.id));
  const results = [];
  for (const code of ['RESERVED-OLD', 'RESERVED-NEW']) results.push((await attempt(() => leaf(c, code))).rejected);
  const row = await inspect(async (t: any) => (await t.query('select deleted_at is not null as deleted, (select count(*)::int from account_codes where account_id=$1) as reservations from accounts where id=$1', [a.id])).rows[0]);
  check('NF-10', 'historical reservation survives soft deletion', { rejected: [true, true], deleted: true, reservations: 2 }, { rejected: results, ...row });
});

test('NF-11 used leaf and its ancestors resist deletion and structural changes', async () => {
  const c = await newCompany({ code: 'CFUSED' });
  const p = await group(c, 'USED-P'), a = await leaf(c, 'USED-K', { parent_id: p.id });
  await post(c, { date: '2026-02-01', description: 'حركة مثبتة', purpose: 'normal', lines: [{ account_id: a.id, debit: '12.34' }, { account_id: await lookup(c, '310101'), credit: '12.34' }] });
  const results = [];
  for (const id of [a.id, p.id]) {
    results.push((await attempt(() => T(c, (t: any) => A.deleteAccount(t, c, id)))).rejected);
    results.push((await attempt(() => T(c, (t: any) => A.updateStructure(t, c, id, { classification: 'liability' })))).rejected);
  }
  check('NF-11', 'posted usage protects leaf and ancestry', { rejected: [true, true, true, true], finance: { entries: 1, lines: 2, debit: '12.34', credit: '12.34', next: 2 } }, { rejected: results, finance: await financial(c) });
});

test('NF-12 F14 classification-only patch must preserve parent classification', async () => {
  const c = await newCompany({ code: 'CFCLASSLEAF' });
  const p = await group(c, 'CLASS-P'), a = await leaf(c, 'CLASS-K', { parent_id: p.id });
  const outcome = await attempt(() => T(c, (t: any) => A.updateStructure(t, c, a.id, { classification: 'liability' })));
  const row = await inspect(async (t: any) => (await t.query('select a.classification as child, p.classification as parent from accounts a join accounts p on p.id=a.parent_id where a.id=$1', [a.id])).rows[0]);
  check('NF-12', 'classification-only leaf mutation does not contradict its parent', { rejected: true, child: 'asset', parent: 'asset' }, { rejected: outcome.rejected, ...row });
});

test('NF-13 F14 classification-only group patch must preserve child classifications', async () => {
  const c = await newCompany({ code: 'CFCLASSGROUP' });
  const p = await group(c, 'CLASSGROUP-P'), a = await leaf(c, 'CLASSGROUP-K', { parent_id: p.id });
  const outcome = await attempt(() => T(c, (t: any) => A.updateStructure(t, c, p.id, { classification: 'liability' })));
  const row = await inspect(async (t: any) => (await t.query('select a.classification as child, p.classification as parent from accounts a join accounts p on p.id=a.parent_id where a.id=$1', [a.id])).rows[0]);
  check('NF-13', 'classification-only group mutation keeps descendants consistent', { rejected: true, child: 'asset', parent: 'asset' }, { rejected: outcome.rejected, ...row });
});

test('NF-14 incomplete and unbalanced drafts have no financial effect or book bump', async () => {
  const c = await newCompany({ code: 'CFDRAFT' });
  const before = await T(c, async (t: any) => (await t.query('select book_version::text as v from companies where id=$1', [c.companyId])).rows[0].v);
  await T(c, (t: any) => J.saveDraft(t, c, { description: 'مسودة بلا تاريخ', lines: [{ account_id: null, debit: '' }, { account_id: null, credit: '' }] }));
  const expense = await lookup(c, '530106');
  await T(c, (t: any) => J.saveDraft(t, c, { date: '2026-02-01', description: 'غير متوازنة', lines: [{ account_id: expense, debit: '12.34' }] }));
  const after = await T(c, async (t: any) => (await t.query('select book_version::text as v from companies where id=$1', [c.companyId])).rows[0].v);
  const tb = await T(c, (t: any) => B.trialBalance(t, c, { from: '2026-01-01', to: '2026-12-31' }));
  check('NF-14', 'drafts remain outside the accounting ledger', { finance: noFinancial, book_unchanged: true, report_rows: 0 }, { finance: await financial(c), book_unchanged: before === after, report_rows: tb.rows.length });
});

test('NF-15 posting validation rejects malformed inputs atomically', async () => {
  const c = await newCompany({ code: 'CFVALIDATE' });
  const valid = await pair(c);
  const invalid = [
    { ...valid, lines: [{ ...valid.lines[0], debit: '10.001' }, valid.lines[1]] },
    { ...valid, lines: [{ ...valid.lines[0], debit: '-10.01' }, valid.lines[1]] },
    { ...valid, date: '2026-02-30' },
    { ...valid, lines: [{ ...valid.lines[0], credit: '0.01' }, valid.lines[1]] },
    { ...valid, lines: [{ ...valid.lines[0], debit: '10.00' }, valid.lines[1]] },
    { ...valid, lines: [{ account_id: await lookup(c, '1101'), debit: '10.01' }, valid.lines[1]] },
  ];
  const rejected = [];
  for (const input of invalid) rejected.push((await attempt(() => post(c, input))).rejected);
  check('NF-15', 'invalid amount/date/side/balance/group leave no financial residue', { rejected: [true, true, true, true, true, true], finance: noFinancial }, { rejected, finance: await financial(c) });
});

test('NF-16 account start and stop dates are inclusive and block new out-of-range entries', async () => {
  const c = await newCompany({ code: 'CFDATES' });
  const a = await leaf(c, 'DATES-A', { start_date: '2026-04-01' }), equity = await lookup(c, '310101');
  await T(c, (t: any) => A.setStopDate(t, c, a.id, '2026-06-30', 'حدود نشاط الحساب'));
  const input = (date: string) => ({ date, description: 'اختبار حدود التاريخ', purpose: 'normal', lines: [{ account_id: a.id, debit: '1.01' }, { account_id: equity, credit: '1.01' }] });
  const rejected = [];
  for (const date of ['2026-03-31', '2026-07-01']) rejected.push((await attempt(() => post(c, input(date)))).rejected);
  for (const date of ['2026-04-01', '2026-06-30']) await post(c, input(date));
  check('NF-16', 'inclusive activity boundary follows the journal contract', { rejected: [true, true], finance: { entries: 2, lines: 4, debit: '2.02', credit: '2.02', next: 3 } }, { rejected, finance: await financial(c) });
});

test('NF-17 text money preserves exact halalas beyond the JS safe integer and at line limit', async () => {
  const c = await newCompany({ code: 'CFTEXTMONEY' });
  const limit = '9999999999999999.99';
  const one = await post(c, await pair(c, limit));
  const two = await post(c, await pair(c, limit));
  check('NF-17', 'text to BigInt to numeric text has no lost halala', { parsed: ['123456', '9007199254740991', '999999999999999999'], entry_totals: [limit, limit], finance: { entries: 2, lines: 4, debit: '19999999999999999.98', credit: '19999999999999999.98', next: 3 } },
    { parsed: [M.parseAmount('١٬٢٣٤٫٥٦').toString(), M.parseAmount('90071992547409.91').toString(), M.parseAmount(limit).toString()], entry_totals: [one.total, two.total], finance: await financial(c) });
});

test('NF-18 money validator must reject negative and over-limit BigInt inputs', async () => {
  const inputs = [-1n, 1000000000000000000n];
  const actual = [];
  for (const input of inputs) {
    const outcome = await attempt(() => M.parseAmount(input));
    actual.push(outcome.rejected);
    record('NF-18', 'BigInt validator boundary observation', { kind: 'observation', input: input.toString(), rejected: outcome.rejected, returned_halalas: outcome.value?.toString() ?? null });
  }
  check('NF-18', 'BigInt has the same validation contract as text', [true, true], actual);
});

test('NF-19 unsafe JSON numeric money cannot silently lose a halala while remaining balanced', async () => {
  const c = await newCompany({ code: 'CFJSONMONEY' });
  // Independent expected lexeme is retained before JSON.parse; neither expected value uses Number.
  const lexeme = '90071992547409.91';
  const amount = JSON.parse('{"amount":90071992547409.91}').amount;
  const input = await pair(c, amount);
  const outcome = await attempt(() => post(c, input));
  record('NF-19', 'JSON numeric transport observation', { kind: 'observation', expected_lexeme: lexeme, parsed_number_text: String(amount), rejected: outcome.rejected, returned_total: outcome.value?.total ?? null });
  const finance = await financial(c);
  check('NF-19', 'unsafe numeric input is refused rather than silently changing the original amount',
    { rejected: true, expected_lexeme: lexeme, finance: noFinancial },
    { rejected: outcome.rejected, expected_lexeme: lexeme, finance });
});

test('NF-20 trader strictHalala must protect integer precision before returning Number', async () => {
  const lexeme = '90071992547409.93';
  const outcome = await attempt(() => M.strictHalala(lexeme));
  // The integer oracle is a constant: 90,071,992,547,409.93 SAR = 9,007,199,254,740,993 halalas.
  const actual = { rejected: outcome.rejected, returned_halalas: outcome.value === undefined ? null : String(outcome.value) };
  record('NF-20', 'independent integer oracle at trader precision boundary', { kind: 'observation', sar_text: lexeme, expected_exact_halalas: '9007199254740993', ...actual });
  check('NF-20', 'trader Number boundary must reject an unrepresentable exact integer', { rejected: true, returned_halalas: null }, actual);
});

test('NF-21 sequential same-key retry yields one entry, conflict is refused, key is company scoped', async () => {
  const a = await newCompany({ code: 'CFIDEMA' }), b = await newCompany({ code: 'CFIDEMB' });
  const input = await pair(a, '10.01', { request_id: 'audit:sequential' });
  const one = await post(a, input), retry = await post(a, input);
  const conflict = await attempt(() => post(a, { ...input, description: 'محتوى مختلف' }));
  const other = await post(b, await pair(b, '10.01', { request_id: 'audit:sequential' }));
  check('NF-21', 'one financial effect for the same key and payload', { same_entry: true, conflict_rejected: true, company_scoped: true, finance: { entries: 1, lines: 2, debit: '10.01', credit: '10.01', next: 2 } },
    { same_entry: one.id === retry.id, conflict_rejected: conflict.rejected, company_scoped: other.id !== one.id, finance: await financial(a) });
});

test('NF-22 no-key repeated direct posting is two authorized postings under the current contract', async () => {
  const c = await newCompany({ code: 'CFNOKEY' });
  const input = await pair(c, '10.01');
  const one = await post(c, input), two = await post(c, input);
  check('NF-22', 'absence of key offers no replay protection; document this API contract', { distinct: true, finance: { entries: 2, lines: 4, debit: '20.02', credit: '20.02', next: 3 } }, { distinct: one.id !== two.id, finance: await financial(c) });
});

test('NF-23 application SQL cannot UPDATE or DELETE posted header or lines', async () => {
  const c = await newCompany({ code: 'CFIMMUTABLE' });
  const e = await post(c, await pair(c, '5.00'));
  const rejected = [];
  for (const sql of [
    "update journal_entries set description='عبث' where id=$1",
    'delete from journal_entries where id=$1',
    "update journal_lines set debit=6 where entry_id=$1 and line_no=1",
    'delete from journal_lines where entry_id=$1',
  ]) rejected.push((await attempt(() => T(c, (t: any) => t.query(sql, [e.id])))).rejected);
  check('NF-23', 'existing journal update/delete triggers are effective for application role', { rejected: [true, true, true, true], finance: { entries: 1, lines: 2, debit: '5.00', credit: '5.00', next: 2 } }, { rejected, finance: await financial(c) });
});

test('NF-24 F10 app SQL cannot append a balanced pair to an already committed journal', async () => {
  const c = await newCompany({ code: 'CFAPPEND' });
  const e = await post(c, await pair(c, '5.00'));
  const outcome = await attempt(() => T(c, async (t: any) => {
    await t.query(`insert into journal_lines(company_id,entry_id,line_no,account_id,account_code,account_name,debit,credit,date,purpose)
      values($1,$2,3,$3,'110101','البنك الرئيسي','2.00','0.00','2026-02-01','normal'),
            ($1,$2,4,$4,'310101','رأس المال المدفوع','0.00','2.00','2026-02-01','normal')`,
      [c.companyId, e.id, e.lines[0].account_id, e.lines[1].account_id]);
  }));
  check('NF-24', 'committed journal is immutable as a complete financial event', { rejected: true, finance: { entries: 1, lines: 2, debit: '5.00', credit: '5.00', next: 2 } }, { rejected: outcome.rejected, finance: await financial(c) });
});

test('NF-25 F10 app SQL cannot commit a journal header with no lines', async () => {
  const c = await newCompany({ code: 'CFHEADER' });
  const outcome = await attempt(() => T(c, async (t: any) => {
    const y = (await t.query('select id from fiscal_years where company_id=$1 order by start_date limit 1', [c.companyId])).rows[0].id;
    await t.query(`insert into journal_entries(company_id,number,date,year_id,description,purpose,posted_by,posted_by_name,via)
      values($1,999,'2026-02-01',$2,'رأس بلا أسطر','normal',$3,$4,'web')`, [c.companyId, y, c.userId, c.userName]);
  }));
  check('NF-25', 'deferred completeness guard covers header-only inserts', { rejected: true, finance: noFinancial }, { rejected: outcome.rejected, finance: await financial(c) });
});

test('NF-26 SQL journal line copies must agree with header date and purpose', async () => {
  const c = await newCompany({ code: 'CFLINECOPY' });
  const cash = await lookup(c, '110101'), equity = await lookup(c, '310101');
  const outcome = await attempt(() => T(c, async (t: any) => {
    const y = (await t.query('select id from fiscal_years where company_id=$1 order by start_date limit 1', [c.companyId])).rows[0].id;
    const e = (await t.query(`insert into journal_entries(company_id,number,date,year_id,description,purpose,posted_by,posted_by_name,via)
      values($1,998,'2026-02-01',$2,'اختلاف تاريخ وغرض الأسطر','normal',$3,$4,'web') returning id`, [c.companyId, y, c.userId, c.userName])).rows[0].id;
    await t.query(`insert into journal_lines(company_id,entry_id,line_no,account_id,account_code,account_name,debit,credit,date,purpose)
      values($1,$2,1,$3,'110101','البنك الرئيسي','3.00','0.00','2026-06-01','opening'),
            ($1,$2,2,$4,'310101','رأس المال المدفوع','0.00','3.00','2026-06-01','opening')`, [c.companyId, e, cash, equity]);
  }));
  check('NF-26', 'denormalized report fields cannot contradict the journal header', { rejected: true, finance: noFinancial }, { rejected: outcome.rejected, finance: await financial(c) });
});

async function dimensions(c: Ctx) {
  return T(c, async (t: any) => {
    const p = (await t.query("insert into parties(company_id,kind,name) values($1,'customer','طرف اختبار أول'),($1,'customer','طرف اختبار ثان') returning id", [c.companyId])).rows;
    const cc = (await t.query("insert into cost_centers(company_id,name) values($1,'مركز اختبار أول'),($1,'مركز اختبار ثان') returning id", [c.companyId])).rows;
    return { parties: p.map((r: any) => r.id), costs: cc.map((r: any) => r.id) };
  });
}
async function dimensionalOriginal(c: Ctx, d: any) {
  return post(c, { date: '2026-02-01', description: 'قيد له طرف ومركز تكلفة', purpose: 'normal',
    lines: [{ account_id: await lookup(c, '110201'), debit: '25.35', party_id: d.parties[0], cost_center_id: d.costs[0] },
      { account_id: await lookup(c, '410101'), credit: '25.35', cost_center_id: d.costs[0] }] });
}

test('NF-27 linked full reversal preserves party and cost dimensions and clears subsidiary balance', async () => {
  const c = await newCompany({ code: 'CFREVGOOD' }), d = await dimensions(c);
  const e = await dimensionalOriginal(c, d);
  const rev = await T(c, (t: any) => J.reverseAndPost(t, c, e.id, '2026-02-02', 'عكس كامل مستقل', 'audit:reverse-good'));
  const ps = await T(c, (t: any) => B.partyStatement(t, c, d.parties[0], { from: '2026-01-01', to: '2026-12-31' }));
  const cost = await inspect(async (t: any) => (await t.query('select coalesce(sum(debit-credit),0)::text as n from journal_lines where company_id=$1 and cost_center_id=$2', [c.companyId, d.costs[0]])).rows[0].n);
  check('NF-27', 'reversal cancels the original accounting dimensions', { linked: true, same_dimensions: true, party_closing: '0.00', cost_net: '0.00', total: '25.35' },
    { linked: rev.reverses_entry_id === e.id, same_dimensions: rev.lines.every((l: any, i: number) => l.party_id === e.lines[i].party_id && l.cost_center_id === e.lines[i].cost_center_id), party_closing: ps.closing, cost_net: cost, total: rev.total });
});

test('NF-28 F15 linked reversal must refuse swapping original party and cost dimensions', async () => {
  const c = await newCompany({ code: 'CFREVBAD' }), d = await dimensions(c);
  const e = await dimensionalOriginal(c, d);
  const outcome = await attempt(() => post(c, { date: '2026-02-02', description: 'عكس بأبعاد مختلفة', purpose: 'normal', reverses_entry_id: e.id,
    lines: e.lines.map((l: any) => ({ account_id: l.account_id, debit: l.credit, credit: l.debit,
      party_id: l.party_id ? d.parties[1] : null, cost_center_id: d.costs[1] })) }));
  const originalParty = await T(c, (t: any) => B.partyStatement(t, c, d.parties[0], { from: '2026-01-01', to: '2026-12-31' }));
  const otherParty = await T(c, (t: any) => B.partyStatement(t, c, d.parties[1], { from: '2026-01-01', to: '2026-12-31' }));
  check('NF-28', 'linked reversal requires a full dimensional mirror', { rejected: true, original_party: '25.35', other_party: '0.00', finance: { entries: 1, lines: 2, debit: '25.35', credit: '25.35', next: 2 } },
    { rejected: outcome.rejected, original_party: originalParty.closing, other_party: otherParty.closing, finance: await financial(c) });
});

test('NF-29 F17 direct journal creation cannot spoof its creator identity from input', async () => {
  const c = await newCompany({ code: 'CFMETADATA' });
  const spoof=await attempt(async()=>post(c,await pair(c,'10.01',{created_by:987654321,created_by_name:'مؤلف وهمي من جسم الطلب'})));
  const afterSpoof=await financial(c);
  check('NF-29','unknown creator metadata is refused without financial effect',{rejected:true,finance:noFinancial},{rejected:spoof.rejected,finance:afterSpoof});
  const e=await post(c,await pair(c,'10.01'));
  const row = await inspect(async (t: any) => (await t.query('select created_by,created_by_name,posted_by,posted_by_name from journal_entries where id=$1', [e.id])).rows[0]);
  check('NF-29', 'ordinary direct journal attributes creator and poster to authenticated context', { created_by: c.userId, created_by_name: c.userName, posted_by: c.userId, posted_by_name: c.userName }, row);
});

test('NF-30 F11 audit evidence cannot be UPDATEd or DELETEd by the application DB role', async () => {
  const c = await newCompany({ code: 'CFAUDIT' });
  const e = await post(c, await pair(c));
  const id = await T(c, async (t: any) => (await t.query("select id from audit_log where company_id=$1 and action='entry.post' and entity_id=$2", [c.companyId, e.id])).rows[0].id);
  const update = await attempt(() => T(c, (t: any) => t.query("update audit_log set action='audit.tampered',user_name='مؤلف وهمي' where id=$1", [id])));
  const deletion = await attempt(() => T(c, (t: any) => t.query('delete from audit_log where id=$1', [id])));
  const row = await inspect(async (t: any) => (await t.query('select action,user_name from audit_log where id=$1', [id])).rows[0] ?? null);
  check('NF-30', 'application cannot rewrite or erase audit trail evidence', { update_rejected: true, delete_rejected: true, evidence: { action: 'entry.post', user_name: c.userName } }, { update_rejected: update.rejected, delete_rejected: deletion.rejected, evidence: row });
});

test('NF-31 continuous ledger carries prior balances into next year without a second opening', async () => {
  const c = await newCompany({ code: 'CFCARRY' });
  await T(c, (t: any) => F.createYear(t, c, { name: '2027', start_date: '2027-01-01', end_date: '2027-12-31' }));
  const cash = await lookup(c, '110101'), equity = await lookup(c, '310101'), expense = await lookup(c, '530106');
  await post(c, { date: '2026-01-01', description: 'افتتاح تأسيسي', purpose: 'opening', equity_class: 'contribution', lines: [{ account_id: cash, debit: '1000.00' }, { account_id: equity, credit: '1000.00' }] });
  await post(c, { date: '2026-12-31', description: 'مصروف السنة السابقة', purpose: 'normal', lines: [{ account_id: expense, debit: '10.25' }, { account_id: cash, credit: '10.25' }] });
  await post(c, { date: '2027-01-03', description: 'حركة السنة الجديدة', purpose: 'normal', lines: [{ account_id: cash, debit: '5.50' }, { account_id: equity, credit: '5.50' }] });
  const duplicate = await attempt(() => post(c, { date: '2027-01-01', description: 'افتتاح سنوي غير مسموح', purpose: 'opening', lines: [{ account_id: cash, debit: '1000.00' }, { account_id: equity, credit: '1000.00' }] }));
  const ledger = await T(c, (t: any) => B.ledger(t, c, cash, { from: '2027-01-01', to: '2027-12-31' }));
  const tb = await T(c, (t: any) => B.trialBalance(t, c, { from: '2027-01-01', to: '2027-12-31' }));
  check('NF-31', 'carry is cumulative history and never duplicated by annual opening', { second_opening_rejected: true, ledger: { opening: '989.75', debit: '5.50', credit: '0.00', closing: '995.25' }, trial: { opening_debit: '1000.00', opening_credit: '1000.00', debit: '5.50', credit: '5.50', closing_debit: '1005.50', closing_credit: '1005.50' } },
    { second_opening_rejected: duplicate.rejected, ledger: { opening: ledger.opening, debit: ledger.total_debit, credit: ledger.total_credit, closing: ledger.closing }, trial: tb.totals });
});
