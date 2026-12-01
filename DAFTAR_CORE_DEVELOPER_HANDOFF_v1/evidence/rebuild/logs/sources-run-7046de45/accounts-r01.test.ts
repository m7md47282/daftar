import { test, before, after } from 'node:test';
import { setup, teardown, newCompany, T, inspect, capture, check, record, A, lookup, post } from './audit-helpers.ts';

// New criteria fixed before execution in accounts-r01-cases.json. Existing
// NF-07/08/11/12/13/16/31 and adapted CC-03/04/05 cover the prior regressions.
before(setup);
after(teardown);

async function leaf(c: any, code: string, extra: any = {}) {
  return T(c, (t) => A.createAccount(t, c, { code, name: `حساب وهمي ${code}`, classification: 'asset', is_group: false,
    nature: 'debit', closing: 'permanent', start_date: '2026-01-01', presentation: { type: 'fixed', line: 1 }, ...extra }));
}
async function inventory(c: any) {
  return inspect(async (t) => (await t.query(`select
    (select count(*)::int from accounts where company_id=$1) as accounts,
    (select count(*)::int from account_definitions where company_id=$1) as definitions,
    (select count(*)::int from account_codes where company_id=$1) as codes,
    (select count(*)::int from audit_log where company_id=$1) as audits,
    (select book_version::int from companies where id=$1) as book_version,
    (select next from entry_sequences where company_id=$1) as next,
    (select count(*)::int from journal_entries where company_id=$1) as entries,
    (select count(*)::int from journal_lines where company_id=$1) as lines,
    (select coalesce(sum(debit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as debit,
    (select coalesce(sum(credit),0)::numeric(30,2)::text from journal_lines where company_id=$1) as credit`, [c.companyId])).rows[0]);
}
async function state(id: number) {
  return inspect(async (t) => (await t.query('select parent_id,classification,is_group,nature,closing,start_date,stop_date from accounts where id=$1', [id])).rows[0]);
}

test('R01-01 invalid leaf closing/class pairs reject before any write and valid pairs remain supported', async () => {
  const c = await newCompany({ code: 'R01CLASSES' }), before = await inventory(c), rejected: boolean[] = [];
  const invalid = [['asset','temporary'], ['liability','temporary'], ['equity','temporary'], ['revenue','permanent'], ['expense','permanent']];
  for (const [i, [classification, closing]] of invalid.entries()) rejected.push((await capture(() => leaf(c, `BADPAIR${i}`, { classification, closing }))).rejected);
  const afterInvalid = await inventory(c);
  await leaf(c, 'GOODREVENUE', { classification: 'revenue', closing: 'temporary', nature: 'credit', presentation: { type: 'fixed', line: 27 } });
  await leaf(c, 'GOODEXPENSE', { classification: 'expense', closing: 'temporary', presentation: { type: 'fixed', line: 31 } });
  const afterValid = await inventory(c);
  record('R01-01', 'After-commit independent reader inventory', { kind: 'measurement', before, afterInvalid, afterValid });
  check('R01-01', 'Creation enforces the already-declared template closing rule without residue',
    { rejected: [true,true,true,true,true], invalidUnchanged: true, validAccountDelta: 2, validDefinitionDelta: 2, validCodeDelta: 2, validBookDelta: 2, entries: 0, lines: 0 },
    { rejected, invalidUnchanged: JSON.stringify(before) === JSON.stringify(afterInvalid), validAccountDelta: afterValid.accounts-before.accounts,
      validDefinitionDelta: afterValid.definitions-before.definitions, validCodeDelta: afterValid.codes-before.codes, validBookDelta: afterValid.book_version-before.book_version,
      entries: afterValid.entries, lines: afterValid.lines });
});

test('R01-02 one-field patch validates the full closing/class state while a valid combined unused-account change succeeds', async () => {
  const c = await newCompany({ code: 'R01NEXTSTATE' }), a: any = await leaf(c, 'UNUSEDROOT'), before = await inventory(c), rejected: boolean[] = [];
  for (const patch of [{ classification: 'revenue' }, { closing: 'temporary' }, { nature: 'invalid' }, { is_group: 'false' }])
    rejected.push((await capture(() => T(c, (t) => A.updateStructure(t, c, a.id, patch as any)))).rejected);
  const afterInvalid = await inventory(c);
  await T(c, (t) => A.updateStructure(t, c, a.id, { classification: 'revenue', closing: 'temporary', nature: 'credit' }));
  await T(c, (t) => A.addDefinition(t, c, a.id, { presentation: { type: 'fixed', line: 27 }, valid_from: '2026-02-01' }));
  const after = await state(a.id);
  check('R01-02', 'Complete next state rejects isolated inconsistent fields and accepts coherent combined change',
    { rejected: [true,true,true,true], invalidUnchanged: true, after: { parent_id: null, classification: 'revenue', is_group: false, nature: 'credit', closing: 'temporary', start_date: '2026-01-01', stop_date: null } },
    { rejected, invalidUnchanged: JSON.stringify(before) === JSON.stringify(afterInvalid), after });
});

test('R01-03 start/stop and definition dates reject impossible calendars and inverted intervals without history edits', async () => {
  const c = await newCompany({ code: 'R01VALIDITY' }), a: any = await leaf(c, 'VALIDITY');
  await T(c, (t) => A.setStopDate(t, c, a.id, '2026-03-01'));
  const before = await inventory(c), rejected: boolean[] = [];
  const attempts = [
    () => T(c, (t) => A.updateStructure(t, c, a.id, { start_date: '2026-04-01' })),
    () => T(c, (t) => A.updateStructure(t, c, a.id, { start_date: '2026-02-30' })),
    () => T(c, (t) => A.setStopDate(t, c, a.id, '2026-02-30')),
    () => T(c, (t) => A.addDefinition(t, c, a.id, { name: 'اسم لن يحفظ', valid_from: '2026-02-30' })),
  ];
  for (const attempt of attempts) rejected.push((await capture(attempt)).rejected);
  const afterInvalid = await inventory(c);
  await T(c, (t) => A.setStopDate(t, c, a.id, null));
  await T(c, (t) => A.updateStructure(t, c, a.id, { start_date: '2026-02-01' }));
  const final = await state(a.id);
  const definitions: any = await inspect(async (t) => (await t.query('select code,name,valid_from,valid_to from account_definitions where account_id=$1 order by valid_from', [a.id])).rows);
  check('R01-03', 'Validity changes preserve saved definitions and reject invalid whole state',
    { rejected: [true,true,true,true], invalidUnchanged: true, start: '2026-02-01', stop: null, definitions: [{ code: 'VALIDITY', name: 'حساب وهمي VALIDITY', valid_from: '2026-01-01', valid_to: null }] },
    { rejected, invalidUnchanged: JSON.stringify(before) === JSON.stringify(afterInvalid), start: final.start_date, stop: final.stop_date, definitions });
});

test('R01-04 the designated result account keeps its valid role even before its first posting', async () => {
  const c = await newCompany({ code: 'R01RESULT' }), id = await lookup(c, '330101'), before = await inventory(c), rejected: boolean[] = [];
  for (const patch of [{ is_group: true }, { parent_id: null, classification: 'asset', closing: 'permanent' }])
    rejected.push((await capture(() => T(c, (t) => A.updateStructure(t, c, id, patch)))).rejected);
  const after = await inventory(c), account = await state(id);
  check('R01-04', 'Unused does not permit invalidating the company result-account designation',
    { rejected: [true,true], unchanged: true, classification: 'equity', closing: 'permanent', is_group: false },
    { rejected, unchanged: JSON.stringify(before) === JSON.stringify(after), classification: account.classification, closing: account.closing, is_group: account.is_group });
});

test('R01-05 account branch requires actual company ownership and the local branch remains usable', async () => {
  const c = await newCompany({ code: 'R01BRANCHA' }), b = await newCompany({ code: 'R01BRANCHB' });
  const own: any = await inspect(async (t) => (await t.query('select id from branches where company_id=$1 order by id limit 1', [c.companyId])).rows[0]);
  const foreign: any = await inspect(async (t) => (await t.query('select id from branches where company_id=$1 order by id limit 1', [b.companyId])).rows[0]);
  const before = await inventory(c), outcome = await capture(() => leaf(c, 'FOREIGNBRANCH', { branch_id: foreign.id })), after = await inventory(c);
  const valid: any = await leaf(c, 'LOCALBRANCH', { branch_id: own.id });
  check('R01-05', 'Branch ownership rejects foreign reference with no account/definition/code/audit residue',
    { rejected: true, unchanged: true, validBranch: own.id },
    { rejected: outcome.rejected, unchanged: JSON.stringify(before) === JSON.stringify(after), validBranch: valid.branch_id });
});

test('R01-06 descriptive nature keeps the prior contract; omitted patch values never detach a used child', async () => {
  const c = await newCompany({ code: 'R01DESCRIPTIVE' }), a: any = await leaf(c, 'USEDCHILD', { parent_id: await lookup(c, '1101') });
  await post(c, { date: '2026-02-01', description: 'حركة وهمية ثابتة', purpose: 'normal', lines: [{ account_id: a.id, debit: '12.34' }, { account_id: await lookup(c, '310101'), credit: '12.34' }] });
  const before = await inventory(c), original = await state(a.id);
  await T(c, (t) => A.updateStructure(t, c, a.id, { nature: 'variable', parent_id: undefined }));
  const rejected = (await capture(() => T(c, (t) => A.updateStructure(t, c, a.id, { parent_id: null })))).rejected;
  const after = await inventory(c), account = await state(a.id);
  check('R01-06', 'Descriptive nature remains editable, structural history remains protected',
    { rejected: true, parentPreserved: true, nature: 'variable', financialPreserved: true, entries: 1, lines: 2, debit: '12.34', credit: '12.34' },
    { rejected, parentPreserved: account.parent_id === original.parent_id, nature: account.nature,
      financialPreserved: ['entries','lines','debit','credit','next'].every((key) => before[key] === after[key]),
      entries: after.entries, lines: after.lines, debit: after.debit, credit: after.credit });
});
