// Qoyod-style statements (2026-11-22): income-statement sections on the account tree, the balance sheet by
// classification, the indirect cash flow reconciled to the cash accounts, comparison periods, and the trial
// balance's net-movement pair. Spec: docs/workflows/qoyod-reports-parity-statements.md
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_sttree_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const A = await import('../src/core/accounts.ts');
const B = await import('../src/core/books.ts');
const S = await import('../src/core/statements.ts');
const ST = await import('../src/trader/statement-tree.ts');
type Ctx = import('../src/core/types.ts').Ctx;

const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn);
let c: Ctx;
const id: Record<string, number> = {};
const val = (rows: any[], key: string, col = 0) => { const r = rows.find((x) => x.key === key); assert.ok(r, `row ${key}`); return r.values?.[col]; };

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  const adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code: 'STT', name: 'شركة القوائم', manager_email: 'stt@m.test', manager_name: 'مدير' }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: 'stt-mgr', password: pw }));
  c = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.setManualChart(t, c));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  const group = async (code: string, name: string, classification: string, parent?: string) => {
    id[code] = (await T(c, (t) => A.createAccount(t, c, { parent_id: parent ? id[parent] : null, code, name, classification, is_group: true, start_date: '2026-01-01' }))).id;
  };
  const leaf = async (code: string, name: string, classification: string, nature: 'debit' | 'credit', parent: string, line: number) => {
    const closing = ['revenue', 'expense'].includes(classification) ? 'temporary' : 'permanent';
    id[code] = (await T(c, (t) => A.createAccount(t, c, { parent_id: id[parent], code, name, classification, is_group: false, nature, closing, start_date: '2026-01-01', presentation: { type: 'fixed', line } }))).id;
  };
  await group('1', 'الأصول', 'asset'); await group('11', 'أصول متداولة', 'asset', '1'); await group('12', 'أصول غير متداولة', 'asset', '1');
  await leaf('1101', 'الصندوق', 'asset', 'debit', '11', 1); await leaf('1102', 'العملاء', 'asset', 'debit', '11', 3); await leaf('1103', 'المخزون', 'asset', 'debit', '11', 4);
  await leaf('1201', 'المعدات', 'asset', 'debit', '12', 9); await leaf('1202', 'مجمع إهلاك المعدات', 'asset', 'credit', '12', 9);
  await group('2', 'الالتزامات', 'liability'); await group('21', 'متداولة', 'liability', '2'); await group('22', 'غير متداولة', 'liability', '2');
  await leaf('2101', 'الموردون', 'liability', 'credit', '21', 13); await leaf('2102', 'ضريبة القيمة المضافة', 'liability', 'credit', '21', 15); await leaf('2201', 'مكافأة نهاية الخدمة', 'liability', 'credit', '22', 20);
  await group('3', 'حقوق الملكية', 'equity'); await leaf('3101', 'رأس المال', 'equity', 'credit', '3', 22);
  await group('4', 'الإيرادات', 'revenue'); await group('41', 'المبيعات', 'revenue', '4'); await group('42', 'إيرادات أخرى', 'revenue', '4');
  await leaf('4101', 'مبيعات', 'revenue', 'credit', '41', 27); await leaf('4201', 'إيراد متنوع', 'revenue', 'credit', '42', 33);
  await group('5', 'المصروفات', 'expense'); await group('51', 'تكلفة المبيعات', 'expense', '5'); await group('52', 'تشغيلية', 'expense', '5'); await group('55', 'تمويل', 'expense', '5');
  await leaf('5101', 'تكلفة البضاعة', 'expense', 'debit', '51', 28); await leaf('5201', 'إهلاك', 'expense', 'debit', '52', 31); await leaf('5202', 'منافع موظفين', 'expense', 'debit', '52', 31);
  await leaf('5501', 'فوائد', 'expense', 'debit', '55', 35);
  const post = (date: string, lines: [string, string, string][]) => T(c, (t) => J.postEntry(t, c, { date, description: 'اختبار القوائم', purpose: 'normal',
    lines: lines.map(([code, d, cr]) => ({ account_id: id[code], ...(d ? { debit: d } : {}), ...(cr ? { credit: cr } : {}) })) }));
  await post('2026-01-05', [['1101', '100000', ''], ['3101', '', '100000']]);
  await post('2026-02-01', [['1201', '12000', ''], ['1101', '', '12000']]);
  await post('2026-03-01', [['1103', '5000', ''], ['2101', '', '5000']]);
  await post('2026-04-01', [['1102', '11500', ''], ['4101', '', '10000'], ['2102', '', '1500']]);
  await post('2026-04-01', [['5101', '3000', ''], ['1103', '', '3000']]);
  await post('2026-05-01', [['1101', '8000', ''], ['1102', '', '8000']]);
  await post('2026-06-01', [['2101', '2000', ''], ['1101', '', '2000']]);
  await post('2026-11-30', [['5201', '500', ''], ['1202', '', '500']]);
  await post('2026-11-30', [['5202', '700', ''], ['2201', '', '700']]);
  await post('2026-11-15', [['5501', '100', ''], ['1101', '', '100']]);
  await post('2026-12-10', [['1101', '250', ''], ['4201', '', '250']]);
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

const year = { from: '2026-01-01', to: '2026-12-31' };

test('income statement tree: Qoyod sections, «مجموع» rows and results equal to the core statement', async () => {
  const st: any = await T(c, (t) => ST.incomeStatementTree(t, c, year));
  const core: any = await T(c, (t) => S.incomeStatement(t, c, year));
  assert.equal(val(st.rows, 'gross_profit'), '7000.00');
  assert.equal(val(st.rows, 'operating_profit'), '6050.00');
  assert.equal(val(st.rows, 'net_result'), '5950.00');
  assert.equal(st.totals.net_result, core.totals.net_result);
  assert.equal(val(st.rows, 'operating_revenue:t'), '10000.00');
  assert.equal(val(st.rows, 'direct_costs:t'), '3000.00');
  assert.equal(val(st.rows, 'other_revenue:t'), '250.00');
  assert.equal(val(st.rows, 'operating_costs:t'), '1200.00');
  assert.equal(val(st.rows, 'finance_tax:t'), '100.00');
  // the tree inside a section starts at level 2: head «52 - تشغيلية», its accounts, then «مجموع 52 - تشغيلية»
  const keys = st.rows.map((r: any) => r.key);
  const h = keys.indexOf(`operating_costs:${id['52']}:h`), tt = keys.indexOf(`operating_costs:${id['52']}:t`);
  assert.ok(h >= 0 && tt > h + 2, 'head, two accounts, total');
  assert.equal(st.rows[tt].name, 'مجموع 52 - تشغيلية');
  assert.equal(val(st.rows, `operating_costs:${id['52']}:t`), '1200.00');
  assert.ok(!keys.some((k: string) => k.endsWith(`:${id['5']}:h`)), 'the root is the section itself');
  // «عرض نوع الحساب فقط»: one row per section, no accounts
  const typeOnly: any = await T(c, (t) => ST.incomeStatementTree(t, c, { ...year, depth: 'type' }));
  assert.equal(val(typeOnly.rows, 'operating_costs'), '1200.00');
  assert.ok(!typeOnly.rows.some((r: any) => r.account_id));
  // level 2 rolls 5201 and 5202 into one «52» row
  const lv2: any = await T(c, (t) => ST.incomeStatementTree(t, c, { ...year, depth: 2 }));
  assert.equal(val(lv2.rows, `operating_costs:${id['52']}`), '1200.00');
});

test('comparison columns shift by the unit, clamp to the fiscal year and mark missing years', async () => {
  const st: any = await T(c, (t) => ST.incomeStatementTree(t, c, { ...year, compare: 'month', periods: 2 }));
  assert.deepEqual(st.columns.map((x: any) => [x.from, x.to, x.available]), [['2026-01-01', '2026-12-31', true], ['2026-01-01', '2026-11-30', true], ['2026-01-01', '2026-10-31', true]]);
  assert.deepEqual(st.rows.find((r: any) => r.key === 'net_result').values, ['5950.00', '5700.00', '7000.00']);
  const ly: any = await T(c, (t) => ST.incomeStatementTree(t, c, { ...year, compare: 'year', periods: 1 }));
  assert.equal(ly.columns[1].available, false);
  assert.equal(val(ly.rows, 'net_result', 1), null);
  assert.equal(ST.shiftBack('2026-03-31', 'month', 1), '2026-02-28');
  assert.equal(ST.shiftBack('2026-02-28', 'month', 1), '2026-01-31');
  assert.equal(ST.shiftBack('2026-11-30', 'quarter', 1), '2026-08-31');
});

test('balance sheet tree places accounts by classification and balances with the unclosed result', async () => {
  const st: any = await T(c, (t) => ST.balanceSheetTree(t, c, { to: '2026-12-31' }));
  const core: any = await T(c, (t) => S.balanceSheet(t, c, { to: '2026-12-31' }));
  assert.equal(val(st.rows, 'assets:t'), '111150.00');
  assert.equal(val(st.rows, 'liabilities:t'), '5200.00');
  assert.equal(val(st.rows, 'equity:t'), '105950.00');
  assert.equal(val(st.rows, 'liabilities_and_equity'), core.totals.liabilities_and_equity);
  assert.equal(val(st.rows, 'current_unclosed'), '5950.00');
  assert.equal(val(st.rows, `assets:${id['1202']}`), '-500.00', 'the contra account shows negative inside assets');
  assert.deepEqual(st.balanced, [true]);
});

test('indirect cash flow: Qoyod categories reconcile to the cash accounts', async () => {
  const cf: any = await T(c, (t) => ST.cashFlowTree(t, c, year));
  assert.deepEqual(cf.issues, []);
  assert.equal(val(cf.rows, 'operating_profit'), '6050.00');
  assert.equal(val(cf.rows, 'cf:adjustments:t'), '1200.00');      // depreciation 500 + end-of-service 700
  assert.equal(val(cf.rows, 'cf:working_capital:t'), '-1100.00');  // receivables −3500, inventory −2000, payables +3000, VAT +1500, interest −100
  assert.equal(val(cf.rows, 'operating:t'), '6150.00');
  assert.equal(val(cf.rows, 'investing:t'), '-12000.00');
  assert.equal(val(cf.rows, 'financing:t'), '100000.00');
  assert.equal(val(cf.rows, 'net_change'), '94150.00');
  assert.equal(val(cf.rows, 'opening_cash'), '0.00');
  assert.equal(val(cf.rows, 'closing_cash'), '94150.00');
  assert.equal(val(cf.rows, `cf:receivables:${id['1102']}`), '-3500.00');
  assert.equal(val(cf.rows, `cf:depreciation:${id['1202']}`), '500.00');
  assert.equal(val(cf.rows, `cf:interest:${id['5501']}`), '-100.00');
  assert.ok(!cf.rows.some((r: any) => r.key === 'difference'));
  // a later period opens with the cash of the period before
  const dec: any = await T(c, (t) => ST.cashFlowTree(t, c, { from: '2026-12-01', to: '2026-12-31' }));
  assert.equal(val(dec.rows, 'opening_cash'), '93900.00');
  assert.equal(val(dec.rows, 'net_change'), '250.00');
  assert.equal(val(dec.rows, 'closing_cash'), '94150.00');
});

test('trial balance carries the net movement pair and the parent of each row', async () => {
  const tb: any = await T(c, (t) => B.trialBalance(t, c, { ...year, mode: 'raw' }));
  const cash = tb.rows.find((r: any) => r.account_id === id['1101']);
  assert.equal(cash.parent_id, id['11']);
  assert.equal(cash.net_move_debit, '94150.00');
  assert.equal(cash.net_move_credit, '0.00');
  const recv = tb.rows.find((r: any) => r.account_id === id['1102']);
  assert.equal(recv.net_move_debit, '3500.00');
  const g11 = tb.rows.find((r: any) => r.account_id === id['11']);
  assert.equal(g11.net_move_debit, '99650.00'); // 94150 + 3500 + 2000: children roll up side by side
  assert.equal(tb.totals.net_move_debit, tb.totals.net_move_credit);
});
