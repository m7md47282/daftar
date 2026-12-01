// تهيئة الشركة (2026-11-20, docs/workflows/onboarding.md): a company created on the platform is readied in one step
// (chart, fiscal year, taxes), then brings its data from another system through Excel: customers, suppliers and products,
// and opening balances on the cut-over day for accounts, customers' and suppliers' unpaid invoices and stock. Every file
// is checked first (dry run), imported all-or-nothing, and imported twice adds nothing twice. The opening items are then
// worked like any other: an opening receivable is collected, an opening payable is paid, aging reads both.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_onb_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-onb-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const ONB = await import('../src/trader/onboarding.ts');
const XL = await import('../src/core/xlsx.ts');
const SAL = await import('../src/trader/sales.ts');
const FIN = await import('../src/trader/sales-finance.ts');
const PUR = await import('../src/trader/purchasing.ts');
const TR = await import('../src/trader/reports.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const CUT = '2026-01-01';

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  return { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' } as Ctx;
}

// the company's own template, filled with `rows` under its header (the prefilled rows are replaced)
async function file(c: Ctx, kind: string, rows: (string | number)[][]) {
  const tpl: any = await T(c, (t) => ONB.template(t, c, kind));
  const head = XL.readXlsx(Buffer.from(tpl.data, 'base64'))[0];
  return XL.writeXlsx([{ name: 'x', rows: [head, ...rows] }]).toString('base64');
}
// a dry run is the route's rollback transaction: here the transaction is thrown away after reading the result
async function run(c: Ctx, kind: string, data: string, extra: any = {}, dry = false) {
  if (!dry) return T(c, (t) => ONB.importFile(t, c, { kind, file: data, ...extra })) as Promise<any>;
  let out: any;
  await T(c, async (t) => { out = await ONB.importFile(t, c, { kind, file: data, dry_run: true, ...extra }); throw new Error('__dry'); })
    .catch((e) => { if ((e as Error).message !== '__dry') throw e; });
  return out;
}
const moved = (c: Ctx, code: string) => T(c, async (t) => (await t.query(
  `select coalesce(sum(l.debit - l.credit), 0)::numeric(20,2)::text as n from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
   where l.company_id = $1 and d.code = $2`, [c.companyId, code])).rows[0].n as string);

describe('onboarding a company that starts fresh', () => {
  test('a new company shows what is missing; one quick start applies the chart, opens the year and seeds the taxes', async () => {
    const c = await company('ONB1');
    const s0: any = await T(c, (t) => ONB.status(t, c));
    assert.equal(s0.chart_ready, false);
    assert.deepEqual(s0.steps.filter((x: any) => x.group === 'setup' && !x.done).map((x: any) => x.key), ['profile', 'chart', 'year', 'taxes']);
    await assert.rejects(T(c, (t) => ONB.quickStart(t, c, { start_date: CUT })), /أقرّ بسياسة/);
    const r: any = await T(c, (t) => ONB.quickStart(t, c, { start_date: CUT, accept_policy: true }));
    assert.deepEqual(r.done, ['chart', 'year', 'taxes']);
    assert.deepEqual(r.status.steps.filter((x: any) => ['chart', 'year', 'taxes'].includes(x.key)).map((x: any) => x.done), [true, true, true]);
    assert.ok(r.status.offsets.some((a: any) => a.code === '31001' && a.suggested), 'owner capital is the suggested opening offset');
    const again: any = await T(c, (t) => ONB.quickStart(t, c, { start_date: CUT, accept_policy: true }));
    assert.deepEqual(again.done, [], 'a second quick start changes nothing');
  });
});

describe('onboarding a company that brings its data', () => {
  test('masters, then opening balances on 1 Jan; the opening items are collected, paid and aged like any other', async () => {
    const c = await company('ONB2');
    await T(c, (t) => ONB.quickStart(t, c, { start_date: CUT, accept_policy: true }));
    const offset = ((await T(c, (t) => ONB.status(t, c))) as any).offsets.find((a: any) => a.code === '31001').id;

    // ---- customers: a dry run writes nothing, the real run creates them, the same file again skips them
    const cust = await file(c, 'customers', [
      ['C-100', 'مؤسسة الأمل للأقمشة', 'مؤسسة الأمل للأقمشة التجارية', 'مؤسسة', '300000000000003', '0500000001', '', 'الرياض', 'العليا', 'التحلية', '1234', '12345', '30', '50000'],
      ['', 'خالد أحمد', '', 'فرد', '', '0500000002', '', '', '', '', '', '', '', ''],
    ]);
    const dry: any = await run(c, 'customers', cust, {}, true);
    assert.deepEqual([dry.summary.ok, dry.summary.errors], [2, 0]);
    assert.equal(((await T(c, (t) => ONB.status(t, c))) as any).steps.find((x: any) => x.key === 'customers').done, false, 'the dry run wrote nothing');
    const real: any = await run(c, 'customers', cust);
    assert.equal(real.summary.ok, 2);
    const twice: any = await run(c, 'customers', cust);
    assert.deepEqual([twice.summary.ok, twice.summary.skipped], [0, 2]);

    // ---- suppliers and products
    const sup: any = await run(c, 'suppliers', await file(c, 'suppliers', [['S-1', 'مصنع النسيج الوطني', '', '310000000000003', '', '', 'جدة', 'الصفا', 'فلسطين', '4321', '23456', '', '60']]));
    assert.equal(sup.summary.ok, 1);
    const prod: any = await run(c, 'products', await file(c, 'products', [['قماش', 'F-01', 'قطن مصري', 'Egyptian cotton', '25.00', 'S', '', ''], ['خدمة', 'SV-01', 'تفصيل', '', '50', 'S', 'قطعة', '']]));
    assert.deepEqual([prod.summary.ok, prod.summary.errors], [2, 0], JSON.stringify(prod.results));

    // ---- an unknown customer stops the whole opening file: the dry run names the row, the real run writes nothing
    const bad = await file(c, 'opening_customers', [['C-100', '', 'INV-77', '2025-11-15', '2025-12-15', '1150.00'], ['C-999', '', 'X', '', '', '10']]);
    const badDry: any = await run(c, 'opening_customers', bad, { date: CUT, offset_account_id: offset }, true);
    assert.deepEqual(badDry.results.map((r: any) => r.status), ['ok', 'error']);
    assert.match(badDry.results[1].message, /غير موجود/);
    await assert.rejects(run(c, 'opening_customers', bad, { date: CUT, offset_account_id: offset }), (e: any) => e.status === 422 && e.details?.import?.summary?.errors === 1);
    assert.equal(await moved(c, '1120101'), '0.00');

    // ---- accounts: bank 50,000 and accrued expenses 20,000; the offset takes the 30,000 difference in the one opening entry
    const acc: any = await run(c, 'opening_accounts', await file(c, 'opening_accounts', [['111201', '', '50000', ''], ['21201', '', '', '20000']]), { date: CUT, offset_account_id: offset });
    assert.deepEqual([acc.summary.ok, acc.summary.errors, acc.entries], [2, 0, 1], JSON.stringify(acc.results));
    const purpose = (await T(c, (t) => t.query(`select purpose from journal_entries where company_id = $1 and reference = 'onboarding:accounts'`, [c.companyId]))).rows[0].purpose;
    assert.equal(purpose, 'opening');
    const refused: any = await run(c, 'opening_accounts', await file(c, 'opening_accounts', [['1120101', '', '5', '']]), { date: CUT, offset_account_id: offset }, true);
    assert.match(refused.results[0].message, /ملفه الخاص/, 'receivables come from the customers file, not as a lump');

    // ---- customers: an unpaid invoice of 1,150 (due 15 Dec) and a credit of 200 owed to the walk-in customer
    const oc: any = await run(c, 'opening_customers', await file(c, 'opening_customers', [['C-100', '', 'INV-77', '15/11/2025', '15/12/2025', '1,150.00'], ['خالد أحمد', '', '', '', '', '-200']]),
      { date: CUT, offset_account_id: offset });
    assert.deepEqual([oc.summary.ok, oc.entries], [2, 2]);
    // ---- suppliers: 1,500 unpaid; stock: 100 m at 12
    const os: any = await run(c, 'opening_suppliers', await file(c, 'opening_suppliers', [['S-1', '', 'B-9', '2025-12-20', '2026-01-19', '1500']]), { date: CUT, offset_account_id: offset });
    assert.equal(os.summary.ok, 1);
    const st: any = await run(c, 'opening_stock', await file(c, 'opening_stock', [['F-01', '', '', '100', '12'], ['SV-01', '', '', '1', '1']]), { date: CUT, offset_account_id: offset }, true);
    assert.match(st.results[1].message, /الخدمة لا رصيد/);
    const st2: any = await run(c, 'opening_stock', await file(c, 'opening_stock', [['F-01', '', '', '100', '12']]), { date: CUT, offset_account_id: offset });
    assert.equal(st2.summary.ok, 1);

    // the books: every opening against owner capital
    assert.deepEqual([await moved(c, '111201'), await moved(c, '21201'), await moved(c, '1120101'), await moved(c, '21302'), await moved(c, '2110101'), await moved(c, '11301')],
      ['50000.00', '-20000.00', '1150.00', '-200.00', '-1500.00', '1200.00']);
    assert.equal(await moved(c, '31001'), (-(50000 - 20000 + 1150 - 200 - 1500 + 1200)).toFixed(2), 'the offset holds exactly the difference');
    const val = (await T(c, (t) => t.query(`select v.qty::text, v.value::text from item_valuations v join items i on i.id = v.item_id where i.company_id = $1 and i.code = 'F-01'`, [c.companyId]))).rows[0];
    assert.deepEqual([val.qty, val.value], ['1000000', '120000'], '100 m worth 1,200 in the item valuation');

    // aging on 31 Jan: the opening invoice is 47 days late, the supplier's 12
    const ag: any = await T(c, (t) => TR.agingReport(t, c, { kind: 'customer', date: '2026-01-31' }));
    const amal = ag.rows.find((r: any) => /الأمل/.test(r.name ?? r.party_name));
    assert.ok(amal, JSON.stringify(ag.rows));
    assert.equal(amal.d60 ?? amal.buckets?.d60, '1150.00', JSON.stringify(amal));
    const agS: any = await T(c, (t) => TR.agingReport(t, c, { kind: 'supplier', date: '2026-01-31' }));
    assert.equal(agS.totals.d30, '1500.00', JSON.stringify(agS.totals));

    // the opening receivable is collected from the receipt screen's invoice picker
    const open: any[] = await T(c, (t) => FIN.openInvoices(t, c, {}));
    const inv = open.find((o) => o.remaining === '1150.00');
    assert.ok(inv, 'the opening invoice is offered to receipts');
    const { rows: [br] } = await T(c, (t) => t.query('select id, cash_account_id from branches where company_id = $1 order by id limit 1', [c.companyId]));
    await T(c, (t) => SAL.collect(t, c, { date: '2026-02-01', branch_id: br.id, party_id: inv.party_id, allocations: [{ sale_id: inv.document_id, amount: '1150.00' }],
      parts: [{ method: 'cash', amount: '1150.00', account_id: br.cash_account_id }] }));
    assert.equal(await moved(c, '1120101'), '0.00');
    // the opening payable is paid oldest-first
    const supplierId = (await T(c, (t) => t.query(`select id from parties where company_id = $1 and kind = 'supplier'`, [c.companyId]))).rows[0].id;
    await T(c, (t) => PUR.payMany(t, c, { date: '2026-02-01', branch_id: br.id, party_id: supplierId, currency: 'SAR', cash_account_id: br.cash_account_id, total: '1500.00', oldest: true } as any));
    assert.equal(await moved(c, '2110101'), '0.00');

    // the same opening files again add nothing
    const ocAgain: any = await run(c, 'opening_customers', await file(c, 'opening_customers', [['C-100', '', 'INV-77', '15/11/2025', '15/12/2025', '1,150.00'], ['خالد أحمد', '', '', '', '', '-200']]),
      { date: CUT, offset_account_id: offset });
    assert.deepEqual([ocAgain.summary.ok, ocAgain.summary.skipped, ocAgain.entries], [0, 2, 0]);
    const s: any = await T(c, (t) => ONB.status(t, c));
    assert.deepEqual(s.steps.filter((x: any) => x.group !== 'setup').map((x: any) => x.done), [true, true, true, true, true, true, true]);
  });

  test('rows typed on the screen post the same opening entry as the Excel file', async () => {
    const c = await company('ONB3');
    await T(c, (t) => ONB.quickStart(t, c, { start_date: CUT, accept_policy: true }));
    const offset = ((await T(c, (t) => ONB.status(t, c))) as any).offsets.find((a: any) => a.code === '31001').id;
    const r: any = await T(c, (t) => ONB.importRows(t, c, { kind: 'opening_accounts', date: CUT, offset_account_id: offset, description: 'رصيد افتتاحي من الشاشة', rows: [['111201', 'بنك', '1000', '']] }));
    assert.equal(r.summary.ok, 1);
    assert.equal(r.entries, 1);
    const desc = (await T(c, (t) => t.query(`select description from journal_entries where company_id = $1 and reference = 'onboarding:accounts'`, [c.companyId]))).rows[0].description;
    assert.match(desc, /من الشاشة/);
    assert.equal(await moved(c, '111201'), '1000.00');
  });

  // «أرصدة إفتتاحية» (2026-11-22): Qoyod's screen reads its choices from one call and opens the entry «متابعة» made.
  // Qoyod (entry 396, «QA1122») names the entry «أرصدة إفتتاحية : <الوصف>»; the screen sends a positive balance on the
  // account's normal side, so 400 on a liability arrives as a credit and the offset takes the difference.
  test('the opening-balance screen: choices, Qoyod description, entry number, normal-side balances', async () => {
    const c = await company('ONB4');
    const before: any = await T(c, (t) => ONB.openingMeta(t, c));
    assert.equal(before.chart_ready, false);
    await T(c, (t) => ONB.quickStart(t, c, { start_date: CUT, accept_policy: true }));
    const m: any = await T(c, (t) => ONB.openingMeta(t, c));
    assert.equal(m.chart_ready, true);
    assert.equal(m.can_post, true);
    assert.equal(m.cutover, CUT);
    assert.ok(m.offsets.length && m.offsets.every((a: any) => a.code.startsWith('3')), 'offsets are equity accounts');
    const offset = m.offsets.find((a: any) => a.code === '31001').id;
    const receivables = (await T(c, (t) => t.query(`select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = '1120101'`, [c.companyId]))).rows[0].id;
    assert.ok(m.subledger_ids.includes(receivables), 'the customers control account is left to the customers form');
    const r: any = await T(c, (t) => ONB.importRows(t, c, { kind: 'opening_accounts', date: CUT, offset_account_id: offset, description: 'QA',
      rows: [['111201', 'بنك', '1000', ''], ['21201', '', '', '400']] }));
    assert.equal(r.entry_numbers.length, 1);
    const e = (await T(c, (t) => t.query(`select id, description from journal_entries where company_id = $1 and number = $2`, [c.companyId, r.entry_numbers[0]]))).rows[0];
    assert.equal(e.description, 'أرصدة إفتتاحية : QA');
    const lines = (await T(c, (t) => t.query(`select d.code, l.debit::text, l.credit::text from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null where l.entry_id = $1 order by d.code`, [e.id]))).rows;
    assert.deepEqual(lines.map((l: any) => [l.code, l.debit, l.credit]), [['111201', '1000.00', '0.00'], ['21201', '0.00', '400.00'], ['31001', '0.00', '600.00']]);
  });
});
