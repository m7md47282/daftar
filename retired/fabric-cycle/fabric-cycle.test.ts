import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_fab_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const B = await import('../src/core/books.ts');
const M = await import('../src/trader/masters.ts');
const FAB = await import('../src/trader/fabric-cycle.ts');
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
    code, name: `أقمشة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير',
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const m: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(m, (t) => TP.applyTemplate(t, { ...m, role: 'platform' }, tplId, '2025-01-01', true, []));
  await T(m, (t) => F.createYear(t, m, { start_date: '2026-01-01', end_date: '2026-12-31', name: '2026' }));
  const branch = await T(m, (t) => M.createBranch(t, m, { name: 'الرياض' }));
  const item = await T(m, (t) => M.saveItem(t, m, { code: 'A1', name_ar: 'قماش', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const supplier = await T(m, (t) => M.createParty(t, m, { kind: 'supplier', name: 'مورد' }));
  const customer = await T(m, (t) => M.createParty(t, m, { kind: 'customer', name: 'عميل' }));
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
  return { m, branch, item, supplier, customer, idOf, balance };
}

test('financial allocation matches the reference shares', () => {
  const c = { userId: 1, userName: 'مدير', companyId: 1, role: 'manager' as const, branchId: null, via: 'web' as const };
  const out = FAB.previewAllocation(c, {
    method: 'financial', shared: '500.00',
    lines: [{ key: 'أ', direct: '1500.00' }, { key: 'ب', direct: '375.00' }],
  });
  assert.deepEqual(out.shares, [{ key: 'أ', amount: '400.00' }, { key: 'ب', amount: '100.00' }]);
});

test('an employee without the fabric grant cannot post a shipment', async () => {
  const { m } = await books('FAB0');
  const { rows: [u] } = await pool.query(`insert into users(username, password_hash, full_name) values ($1,$2,'موظف') returning id`, [`fab0-emp`, CO.hashPassword(pw)]);
  await platformTx((t) => t.query(`insert into memberships(company_id, user_id, role) values ($1,$2,'employee')`, [m.companyId, u.id]));
  const emp: Ctx = { userId: u.id, userName: 'موظف', companyId: m.companyId, role: 'employee', branchId: null, via: 'web', grants: null };
  await assert.rejects(() => T(emp, (t) => FAB.postShipment(t, emp, {})), /دورة الأقمشة/);
});

test('shipment stays in clearing until receipt, then a covered sale uses the average', async () => {
  const { m, branch, item, supplier, customer, idOf, balance } = await books('FAB1');
  const when = { date: '2026-06-01', branch_id: branch.id, party_id: supplier.id, lines: [{ item_id: item.id, metres: '100.00', amount: '1200.00' }], shared: '0.00', vat: '0.00' };
  await T(m, (t) => FAB.postShipment(t, m, when));
  assert.equal((await balance(await idOf('11701'))).debit, '1200.00');
  assert.equal((await balance(await idOf('11301'))).debit, '0.00');
  await T(m, (t) => FAB.postReceipt(t, m, { date: '2026-06-02', branch_id: branch.id, lines: [{ item_id: item.id, metres: '100.00', cost: '1200.00' }] }));
  assert.equal((await balance(await idOf('11701'))).debit, '0.00');
  assert.equal((await balance(await idOf('11301'))).debit, '1200.00');
  await T(m, (t) => FAB.postSale(t, m, {
    mode: 'direct', date: '2026-06-03', branch_id: branch.id, party_id: customer.id, item_id: item.id, metres: '10.00', net: '200.00', vat: '30.00',
  }));
  assert.equal((await balance(await idOf('11201'))).debit, '230.00');
  assert.equal((await balance(await idOf('41001'))).credit, '200.00');
  assert.equal((await balance(await idOf('21401'))).credit, '30.00');
  assert.equal((await balance(await idOf('51001'))).debit, '120.00');
  assert.equal((await balance(await idOf('11301'))).debit, '1080.00');
});

test('a sale with no stock uses the card estimate and refuses a blank card', async () => {
  const { m, branch, item, customer, idOf, balance } = await books('FAB2');
  await assert.rejects(() => T(m, (t) => FAB.postSale(t, m, {
    mode: 'direct', date: '2026-06-01', branch_id: branch.id, party_id: customer.id, item_id: item.id, metres: '20.00', net: '50.00', vat: '0.00',
  })), /التكلفة التقديرية/);
  await T(m, (t) => FAB.setEstimate(t, m, { item_id: item.id, estimate: '10.00', reason: 'تقدير أول', version: 0 }));
  await T(m, (t) => FAB.postSale(t, m, {
    mode: 'direct', date: '2026-06-01', branch_id: branch.id, party_id: customer.id, item_id: item.id, metres: '20.00', net: '50.00', vat: '0.00',
  }));
  assert.equal((await balance(await idOf('51092'))).debit, '200.00');
  assert.equal((await balance(await idOf('11301'))).credit, '200.00');
  const val = await T(m, (t) => FAB.valuationOf(t, m, item.id));
  assert.equal(val.pending_qty, '20.00');
  assert.equal(val.average, '0.00');
});
