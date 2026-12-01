import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newCompany, lookup, buildApp, login, T, inspect, J, MONEY, check, record } from './audit-helpers.ts';
let app: any;
before(async () => { await setup('R04 exact JSON monetary source'); app = buildApp(); });
after(async () => { await app?.close(); await teardown(); });

test('MC-01 real HTTP rejects already lossy or fractional JSON lexemes, preserving exact large text', async () => {
  const c = await newCompany({ code: 'MC01' });
  const cash = await lookup(c, '110201'), capital = await lookup(c, '310101');
  const cookie = await login(app, c);
  const before = await inspect(async t => (await t.query('select count(*)::int n from journal_entries where company_id=$1', [c.companyId])).rows[0].n);
  const probe = async (raw: string) => app.inject({ method: 'POST', url: '/api/entries',
    headers: { cookie, 'x-company-id': String(c.companyId), 'content-type': 'application/json' },
    payload: `{"date":"2026-02-01","description":"مصدر JSON مبلغ اختبار","purpose":"normal","lines":[{"account_id":${cash},"debit":${raw}},{"account_id":${capital},"credit":${raw}}]}` });
  const rejected: any[] = [];
  for (const raw of ['90071992547409.91', '0.10000000000000001', '1e2']) {
    const res = await probe(raw);
    rejected.push({ lexeme: raw, status: res.statusCode, noSuccess: res.statusCode >= 400 && res.statusCode < 500 });
  }
  const afterBad = await inspect(async t => (await t.query('select count(*)::int n from journal_entries where company_id=$1', [c.companyId])).rows[0].n);
  check('MC-01', 'Every unsafe lexical input rejected before a committed entry', { rejected: [true, true, true], entriesUnchanged: true },
    { rejected: rejected.map(x => x.noSuccess), entriesUnchanged: afterBad === before });
  const large = await probe('"90071992547409.91"');
  assert.equal(large.statusCode, 200);
  const small = await probe('0.29');
  assert.equal(small.statusCode, 200);
  const amounts = await inspect(async t => (await t.query('select debit::text from journal_lines where company_id=$1 and debit>0 order by id', [c.companyId])).rows.map(x => x.debit));
  check('MC-01', 'Both safe Number and exact large text retain independent literal halalas', ['90071992547409.91', '0.29'], amounts);
  record('MC-01', 'Lexeme rejection and correct controls', { rejected, stringAmount: '90071992547409.91', safeNumericAmount: '0.29' });
});

test('MC-02 bigint line limits and Number converter limits are independent, with exact core maximum', async () => {
  for (const invalid of [-1n, MONEY.LINE_MAX + 1n]) assert.throws(() => MONEY.parseAmount(invalid));
  assert.equal(MONEY.parseAmount(MONEY.LINE_MAX), MONEY.LINE_MAX);
  assert.equal(MONEY.parseAmount('9999999999999999.99'), 999999999999999999n);
  assert.throws(() => MONEY.strictHalala('90071992547409.93'));
  assert.equal(MONEY.strictHalala('90071992547409.91'), 9007199254740991);
  const c = await newCompany({ code: 'MC02' });
  const cash = await lookup(c, '110201'), capital = await lookup(c, '310101');
  await T(c, t => J.postEntry(t, c, { date: '2026-02-01', description: 'ضابط الحد النصي الصحيح', purpose: 'normal',
    lines: [{ account_id: cash, debit: '9999999999999999.99' }, { account_id: capital, credit: '9999999999999999.99' }] }));
  const actual = await inspect(async t => (await t.query('select sum(debit)::text d,sum(credit)::text c from journal_lines where company_id=$1', [c.companyId])).rows[0]);
  check('MC-02', 'Committed maximum core text survives exactly on each side', { d: '9999999999999999.99', c: '9999999999999999.99' }, actual);
});

test('MC-03 channel adapter preserves safe integer halalas without an intermediate SAR Number', async () => {
  const exact = MONEY.numberHalalasToStr(9007199254740990);
  check('MC-03', 'Independent literal adapter result', '90071992547409.90', exact);
  assert.throws(() => MONEY.numberHalalasToStr(9007199254740992));
  assert.throws(() => MONEY.numberHalalasToStr(-1));
  const c = await newCompany({ code: 'MC03' });
  const cash = await lookup(c, '110201'), capital = await lookup(c, '310101');
  await T(c, t => J.postEntry(t, c, { date: '2026-02-01', description: 'ضابط ناقل هللات القناة', purpose: 'normal',
    lines: [{ account_id: cash, debit: exact }, { account_id: capital, credit: exact }] }));
  const actual = await inspect(async t => (await t.query('select sum(debit)::text d,sum(credit)::text c from journal_lines where company_id=$1', [c.companyId])).rows[0]);
  check('MC-03', 'Actual central commit retains adapter amount exactly', { d: '90071992547409.90', c: '90071992547409.90' }, actual);
});
