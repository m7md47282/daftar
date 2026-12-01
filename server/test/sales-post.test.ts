// Sales amounts from the shared engine, posted through the existing journal.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { applyExit, coverReceipt, directSale, invoiceBeforeControl, money, recognizeControl, text } from '../src/trader/sales-math.ts';

process.env.PG_DATABASE = `daftar_sal_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const A = await import('../src/core/accounts.ts');
const B = await import('../src/core/books.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tplId = (await platformTx((t) => TP.publishTemplate(t, adminId, approvedFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, {
    code, name: `مبيعات ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير',
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const m: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(m, (t) => TP.applyTemplate(t, { ...m, role: 'platform' }, tplId, '2025-01-01', true, []));
  await T(m, (t) => F.createYear(t, m, { start_date: '2026-01-01', end_date: '2026-12-31', name: '2026' }));
  const byCode = async (accountCode: string) => {
    const { rows: [r] } = await T(m, (t) => t.query(
      `select a.id, a.parent_id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.company_id = $1 and d.code = $2`, [m.companyId, accountCode]));
    return r as { id: number; parent_id: number };
  };
  const line = (account_id: number, debit?: string, credit?: string) => ({ account_id, debit: debit ?? null, credit: credit ?? null });
  const post = (description: string, lines: ReturnType<typeof line>[]) =>
    T(m, (t) => J.postEntry(t, m, { date: '2026-06-01', description, purpose: 'normal', lines }));
  const balance = async (accountId: number) => {
    const tb = await T(m, (t) => B.trialBalance(t, m, { from: '2026-01-01', to: '2026-12-31', mode: 'after_adjustments' }));
    const row = tb.rows.find((r) => r.account_id === accountId);
    return { debit: row?.closing_debit ?? '0.00', credit: row?.closing_credit ?? '0.00' };
  };
  return { m, byCode, line, post, balance };
}

test('a direct credit sale posts revenue, VAT, and cost once', async () => {
  const { byCode, line, post, balance } = await books('SAL2');
  const inventory = (await byCode('11301')).id, customers = (await byCode('11201')).id;
  const sales = (await byCode('41001')).id, vat = (await byCode('21401')).id, cogs = (await byCode('51001')).id;
  const suppliers = (await byCode('21101')).id;
  await post('رصيد قماش', [line(inventory, '1500.00'), line(suppliers, undefined, '1500.00')]);
  const sale = directSale(money('200.00'), money('30.00'));
  await post('بيع 10 متر', [
    line(customers, text(sale.customer)), line(sales, undefined, text(sale.sales)), line(vat, undefined, text(sale.vat)),
    line(cogs, '100.00'), line(inventory, undefined, '100.00'),
  ]);
  assert.equal((await balance(customers)).debit, '230.00');
  assert.equal((await balance(sales)).credit, '200.00');
  assert.equal((await balance(vat)).credit, '30.00');
  assert.equal((await balance(cogs)).debit, '100.00');
  assert.equal((await balance(inventory)).debit, '1400.00');
});

test('an invoice before control recognizes revenue only as each part is delivered', async () => {
  const { m, byCode, line, post, balance } = await books('SAL10');
  const inventory = (await byCode('11301')).id, customers = (await byCode('11201')).id;
  const sales = (await byCode('41001')).id, vat = (await byCode('21401')).id, cogs = (await byCode('51001')).id;
  const suppliers = (await byCode('21101')).id;
  const parent = (await byCode('21301')).parent_id;
  const deferred = (await T(m, (t) => A.createAccount(t, m, {
    parent_id: parent, code: '21311', name: 'مبيعات مفوترة لم تنتقل سيطرتها', is_group: false, nature: 'credit', closing: 'permanent', start_date: '2025-01-01',
  }))).id;
  await post('رصيد قماش', [line(inventory, '1500.00'), line(suppliers, undefined, '1500.00')]);
  const bill = invoiceBeforeControl(money('1000.00'), money('150.00'));
  await post('فاتورة قبل السيطرة', [
    line(customers, text(bill.customer)), line(deferred, undefined, text(bill.deferred)), line(vat, undefined, text(bill.vat)),
  ]);
  assert.equal((await balance(sales)).credit, '0.00');
  assert.equal((await balance(cogs)).debit, '0.00');
  assert.equal((await balance(inventory)).debit, '1500.00');
  for (const part of [money('400.00'), money('600.00')]) {
    const recognized = recognizeControl(part);
    await post('سيطرة', [
      line(deferred, text(recognized.deferred)), line(sales, undefined, text(recognized.sales)),
      line(cogs, text(part)), line(inventory, undefined, text(part)),
    ]);
  }
  assert.equal((await balance(deferred)).credit, '0.00');
  assert.equal((await balance(sales)).credit, '1000.00');
  assert.equal((await balance(vat)).credit, '150.00');
  assert.equal((await balance(cogs)).debit, '1000.00');
  assert.equal((await balance(inventory)).debit, '500.00');
  assert.equal((await balance(customers)).debit, '1150.00');
});

test('an uncovered sale settles from the card estimate and a later receipt', async () => {
  const { m, byCode, line, post, balance } = await books('SALX');
  const inventory = (await byCode('11301')).id, clearing = (await byCode('11701')).id;
  const cogs = (await byCode('51001')).id, suppliers = (await byCode('21101')).id;
  const parent = (await byCode('51001')).parent_id;
  const pending = (await T(m, (t) => A.createAccount(t, m, {
    parent_id: parent, code: '51092', name: 'تكلفة مباع تقديرية معلقة', is_group: false, nature: 'debit', closing: 'temporary', start_date: '2025-01-01',
  }))).id;
  let state = applyExit({ quantity: 0n, value: 0n, average: 0n, lastActual: null, pendingQty: 0n, pendingValue: 0n }, money('20.00'), money('10.00'));
  await post('بيع غير مغطى', [line(pending, text(-state.value)), line(inventory, undefined, text(-state.value))]);
  const first = coverReceipt(state, money('10.00'), money('120.00'));
  await post('فاتورة أول 10', [line(clearing, '120.00'), line(suppliers, undefined, '120.00')]);
  await post('استلام أول 10', [line(inventory, '120.00'), line(clearing, undefined, '120.00')]);
  await post('تسوية أول 10', [line(cogs, text(first.actualCogs)), line(pending, undefined, text(first.estimateReleased)), line(inventory, undefined, text(first.actualCogs - first.estimateReleased))]);
  state = first.state;
  const second = coverReceipt(state, money('20.00'), money('240.00'));
  await post('فاتورة 20', [line(clearing, '240.00'), line(suppliers, undefined, '240.00')]);
  await post('استلام 20', [line(inventory, '240.00'), line(clearing, undefined, '240.00')]);
  await post('تسوية 10 المتبقية', [line(cogs, text(second.actualCogs)), line(pending, undefined, text(second.estimateReleased)), line(inventory, undefined, text(second.actualCogs - second.estimateReleased))]);
  await post('تكلفة متأخرة', [line(clearing, '30.00'), line(suppliers, undefined, '30.00')]);
  await post('أثر التكلفة المتأخرة', [line(cogs, '20.00'), line(inventory, '10.00'), line(clearing, undefined, '30.00')]);
  assert.equal((await balance(pending)).debit, '0.00');
  assert.equal((await balance(cogs)).debit, '260.00');
  assert.equal((await balance(inventory)).debit, '130.00');
  assert.equal((await balance(clearing)).debit, '0.00');
  assert.equal((await balance(suppliers)).credit, '390.00');
});
