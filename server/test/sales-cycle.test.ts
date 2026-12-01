import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { billingGaps } from '../src/trader/billing.ts';

process.env.PG_DATABASE = `daftar_sx_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const B = await import('../src/core/books.ts');
const M = await import('../src/trader/masters.ts');
const SAL = await import('../src/trader/sales.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn);
const consumer = { legalName: 'فرد اختبار', entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' };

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
  const branch = await T(m, (t) => M.createBranch(t, m, { name: 'الرياض' }));
  const warehouse = await T(m, (t) => M.createSimple(t, m, 'warehouses', { name: 'المستودع', branch_id: branch.id }));
  const item = await T(m, (t) => M.saveItem(t, m, { code: 'A1', name_ar: 'قماش', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const customer = await T(m, (t) => M.createParty(t, m, { kind: 'customer', name: 'عميل', billing: consumer }));
  const other = await T(m, (t) => M.createParty(t, m, { kind: 'customer', name: 'عميل آخر', billing: consumer }));
  const idOf = async (accountCode: string) => {
    const { rows: [r] } = await T(m, (t) => t.query(
      `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.company_id = $1 and d.code = $2`, [m.companyId, accountCode]));
    return r.id as number;
  };
  const balance = async (accountId: number) => {
    const tb = await T(m, (t) => B.trialBalance(t, m, { from: '2026-01-01', to: '2026-12-31', mode: 'after_adjustments' }));
    const row = tb.rows.find((r: any) => r.account_id === accountId);
    return { debit: row?.closing_debit ?? '0.00', credit: row?.closing_credit ?? '0.00' };
  };
  const stock = (qty: string, value: string, average: string, last: string | null, estimate: string | null) => T(m, (t) => t.query(
    `insert into item_valuations(company_id, item_id, qty, value, average, last_actual, estimate)
     values ($1,$2,$3::bigint,$4::bigint,$5::bigint,$6::bigint,$7::bigint)
     on conflict (company_id, item_id) do update set qty = excluded.qty, value = excluded.value, average = excluded.average, last_actual = excluded.last_actual, estimate = excluded.estimate`,
    // the fixture states metre hundredths; the engine keeps ten-thousandths
    [m.companyId, item.id, String(BigInt(qty) * 100n), value, average, last, estimate]));
  return { m, branch, warehouse, item, customer, other, idOf, balance, stock };
}

const sale = (box: Awaited<ReturnType<typeof books>>, input: Record<string, unknown>) => T(box.m, (t) => SAL.postSale(t, box.m, {
  date: '2026-06-01', branch_id: box.branch.id, warehouse_id: box.warehouse.id, party_id: box.customer.id, item_id: box.item.id,
  invoice_type: 'simplified', ...input,
}));

test('a standard invoice lists the missing buyer fields and a simplified consumer does not', () => {
  const gaps = billingGaps({ entityType: 'establishment', vatStatus: 'registered', country: 'SA' }, { invoiceType: 'standard' });
  assert.ok(gaps.some((g) => g.path === 'legalName'));
  assert.ok(gaps.some((g) => g.path === 'postalCode'));
  assert.deepEqual(billingGaps(consumer, { invoiceType: 'simplified' }), []);
  assert.ok(billingGaps({ ...consumer, entityType: 'company', dealing: 'business' }, { invoiceType: 'simplified' }).some((g) => g.path === 'invoiceType'));
});

test('covered metres use the live average and ignore the card estimate', async () => {
  const box = await books('SX1');
  await box.stock('10000', '110000', '1100', '1100', '1300');
  await sale(box, { mode: 'direct', metres: '20.00', net: '400.00', vat: '60.00' });
  assert.equal((await box.balance(await box.idOf('51001'))).debit, '220.00');
  assert.equal((await box.balance(await box.idOf('11301'))).credit, '220.00');
  assert.equal((await box.balance(await box.idOf('11201'))).debit, '460.00');
  const pending = await T(box.m, (t) => t.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = '51092'`, [box.m.companyId]));
  assert.equal(pending.rows.length, 0);
});

test('an empty item keeps the last real average ahead of the card, then the card, then refuses', async () => {
  const last = await books('SX2');
  await last.stock('0', '0', '0', '1100', '1300');
  await sale(last, { mode: 'direct', metres: '20.00', net: '50.00', vat: '0.00' });
  assert.equal((await last.balance(await last.idOf('51092'))).debit, '220.00');

  const card = await books('SX3');
  await card.stock('0', '0', '0', null, '1300');
  await sale(card, { mode: 'direct', metres: '20.00', net: '50.00', vat: '0.00' });
  assert.equal((await card.balance(await card.idOf('51092'))).debit, '260.00');

  const blank = await books('SX4');
  await assert.rejects(() => sale(blank, { mode: 'direct', metres: '20.00', net: '50.00', vat: '0.00' }), /التكلفة التقديرية/);
});

test('a quote does not post, and a reservation blocks the other customer', async () => {
  const box = await books('SX5');
  await box.stock('10000', '100000', '1000', '1000', null);
  const quote = await T(box.m, (t) => SAL.savePlan(t, box.m, { kind: 'quote', date: '2026-06-01', branch_id: box.branch.id, party_id: box.customer.id, metres: '10.00' }));
  assert.equal(quote.entry_id, null);
  assert.equal((await box.balance(await box.idOf('41001'))).credit, '0.00');
  await T(box.m, (t) => SAL.reserve(t, box.m, { party_id: box.other.id, item_id: box.item.id, warehouse_id: box.warehouse.id, metres: '60.00' }));
  await assert.rejects(() => sale(box, { mode: 'direct', metres: '50.00', net: '100.00', vat: '0.00' }), /محجوزة/);
  await T(box.m, (t) => SAL.postSale(t, box.m, {
    mode: 'direct', date: '2026-06-01', branch_id: box.branch.id, warehouse_id: box.warehouse.id,
    party_id: box.other.id, item_id: box.item.id, invoice_type: 'simplified', metres: '60.00', net: '100.00', vat: '0.00',
  }));
  assert.equal((await box.balance(await box.idOf('51001'))).debit, '600.00');
});

test('dispatch keeps the cloth owned, and control after the invoice recognizes revenue once', async () => {
  const box = await books('SX6');
  await box.stock('10000', '100000', '1000', '1000', null);
  await T(box.m, (t) => SAL.dispatchOwned(t, box.m, {
    date: '2026-06-01', branch_id: box.branch.id, warehouse_id: box.warehouse.id, party_id: box.customer.id, item_id: box.item.id, metres: '20.00',
  }));
  assert.equal((await box.balance(await box.idOf('41001'))).credit, '0.00');
  assert.equal((await box.balance(await box.idOf('51001'))).debit, '0.00');
  assert.equal((await box.balance(await box.idOf('11301'))).credit, '200.00');
  assert.equal((await box.balance(await box.idOf('11303'))).debit, '200.00');

  const before = await sale(box, { mode: 'before', metres: '40.00', net: '400.00', vat: '60.00' });
  assert.equal((await box.balance(await box.idOf('41001'))).credit, '0.00');
  await T(box.m, (t) => SAL.postSale(t, box.m, {
    mode: 'recognize', date: '2026-06-02', branch_id: box.branch.id, warehouse_id: box.warehouse.id,
    source_id: before.id, net: '200.00', vat: '0.00', metres: '20.00',
  }));
  assert.equal((await box.balance(await box.idOf('41001'))).credit, '200.00');
  assert.equal((await box.balance(await box.idOf('51001'))).debit, '200.00');
  assert.equal((await box.balance(await box.idOf('21401'))).credit, '60.00');
});

test('an advance is applied once and a mada receipt settles without new sales', async () => {
  const box = await books('SX7');
  await box.stock('10000', '100000', '1000', '1000', null);
  const cash = await box.idOf('111101');
  const bank = await box.idOf('111201');
  const advance = await T(box.m, (t) => SAL.postAdvance(t, box.m, {
    date: '2026-06-01', branch_id: box.branch.id, party_id: box.customer.id, gross: '575.00', vat: '75.00', cash_account_id: cash, invoice_type: 'simplified',
  }));
  const invoice = await sale(box, { mode: 'direct', metres: '10.00', net: '1000.00', vat: '150.00' });
  await T(box.m, (t) => SAL.applyAdvance(t, box.m, {
    date: '2026-06-02', branch_id: box.branch.id, advance_id: advance.id, sale_id: invoice.id, gross: '575.00', vat: '75.00',
  }));
  assert.equal((await box.balance(await box.idOf('11201'))).debit, '575.00');
  assert.equal((await box.balance(await box.idOf('21301'))).credit, '0.00');
  assert.equal((await box.balance(await box.idOf('21401'))).credit, '150.00');
  assert.equal((await box.balance(await box.idOf('41001'))).credit, '1000.00');

  const pay = await books('SX8');
  await pay.stock('10000', '100000', '1000', '1000', null);
  const sold = await sale(pay, { mode: 'direct', metres: '10.00', net: '1000.00', vat: '150.00' });
  const failed = await T(pay.m, (t) => SAL.collect(t, pay.m, {
    date: '2026-06-02', branch_id: pay.branch.id, party_id: pay.customer.id, sale_id: sold.id,
    parts: [{ method: 'mada', status: 'failed', amount: '1150.00' }],
  }));
  assert.equal(failed.entry_id, null);
  assert.equal((await pay.balance(await pay.idOf('11201'))).debit, '1150.00');
  const got = await T(pay.m, (t) => SAL.collect(t, pay.m, {
    date: '2026-06-03', branch_id: pay.branch.id, party_id: pay.customer.id, sale_id: sold.id,
    parts: [{ method: 'mada', status: 'confirmed', amount: '1150.00', ref: 'MADA-1' }],
  }));
  const payment = (await T(pay.m, (t) => t.query('select id from sal_payments where document_id = $1', [got.id]))).rows[0];
  const bankId = await pay.idOf('111201');
  await T(pay.m, (t) => SAL.settleProvider(t, pay.m, {
    date: '2026-06-04', branch_id: pay.branch.id, payment_id: payment.id, gross: '1150.00', fee: '10.00', bank_account_id: bankId,
  }));
  assert.equal((await pay.balance(await pay.idOf('11201'))).debit, '0.00');
  assert.equal((await pay.balance(await pay.idOf('11604'))).debit, '0.00');
  assert.equal((await pay.balance(await pay.idOf('111201'))).debit, '1140.00');
  assert.equal((await pay.balance(await pay.idOf('53005'))).debit, '10.00');
  assert.equal((await pay.balance(await pay.idOf('41001'))).credit, '1000.00');
  void cash; void bank;
});

test('a credit note does not move metres, and a return comes back at the original cost', async () => {
  const box = await books('SX9');
  await box.stock('10000', '100000', '1000', '1000', '2000');
  const sold = await sale(box, { mode: 'direct', metres: '20.00', net: '400.00', vat: '60.00' });
  await T(box.m, (t) => SAL.creditNote(t, box.m, {
    date: '2026-06-02', branch_id: box.branch.id, sale_id: sold.id, net: '50.00', vat: '7.50', invoice_type: 'simplified',
  }));
  assert.equal((await box.balance(await box.idOf('42002'))).debit, '50.00');
  assert.equal((await box.balance(await box.idOf('51001'))).debit, '200.00');
  await T(box.m, (t) => SAL.receiveReturn(t, box.m, {
    date: '2026-06-03', branch_id: box.branch.id, warehouse_id: box.warehouse.id, sale_id: sold.id, metres: '10.00',
  }));
  assert.equal((await box.balance(await box.idOf('51001'))).debit, '100.00');
  assert.equal((await box.balance(await box.idOf('11301'))).credit, '100.00');
});

test('the same request posts the sale once', async () => {
  const box = await books('SX10');
  await box.stock('10000', '100000', '1000', '1000', null);
  const body = { mode: 'direct', metres: '10.00', net: '100.00', vat: '15.00', request_id: 'same-sale' };
  const first = await sale(box, body);
  const second = await sale(box, body);
  assert.equal(first.id, second.id);
  assert.equal((await box.balance(await box.idOf('41001'))).credit, '100.00');
});
