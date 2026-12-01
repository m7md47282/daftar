import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_op_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const M = await import('../src/trader/masters.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn);
const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tplId = (await platformTx((t) => TP.publishTemplate(t, adminId, approvedFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, {
    code, name: `افتتاح ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير',
  }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const m: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(m, (t) => TP.applyTemplate(t, { ...m, role: 'platform' }, tplId, '2025-01-01', true, []));
  const year = day.slice(0, 4);
  await T(m, (t) => F.createYear(t, m, { start_date: `${year}-01-01`, end_date: `${year}-12-31`, name: year }));
  await T(m, (t) => M.createBranch(t, m, { name: 'الرياض' }));
  const warehouse = (await T(m, (t) => M.structure(t, m))).warehouses[0];
  return { m, warehouse };
}

async function sides(m: Ctx, name: string) {
  const { rows } = await T(m, (t) => t.query(
    `select d.code, l.debit::text, l.credit::text from journal_lines l
     join journal_entries e on e.id = l.entry_id
     join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where e.company_id = $1 and e.origin = 'item' and e.description like $2 order by d.code`,
    [m.companyId, `%${name}%`]));
  return rows.map((r: { code: string; debit: string; credit: string }) => [r.code, r.debit, r.credit]);
}

test('a new item takes a negative quantity, a cost, and a selling price', async () => {
  const box = await company('OP1');
  const item = await T(box.m, (t) => M.saveItem(t, box.m, {
    code: 'N1', name_ar: 'قماش ناقص', base_unit: 'متر', warehouse_id: box.warehouse.id,
    opening_qty: '-5', opening_cost: '10.00',
    units: [{ name: 'متر', factor: 1, price: 21, is_default: true }],
  }));
  assert.equal(item.qty, -5);
  assert.equal(item.avg_cost, 10);
  assert.equal(item.units[0].price, 21);
  assert.equal(item.stock[0].qty, -5);
  assert.deepEqual(await sides(box.m, 'قماش ناقص'), [['11301', '0.00', '50.00'], ['31001', '50.00', '0.00']]);
});

test('a positive opening quantity debits inventory', async () => {
  const box = await company('OP2');
  const item = await T(box.m, (t) => M.saveItem(t, box.m, {
    code: 'P1', name_ar: 'قماش موجود', base_unit: 'متر', warehouse_id: box.warehouse.id,
    opening_qty: '4', opening_cost: '12.50',
    units: [{ name: 'متر', factor: 1, price: 18, is_default: true }],
  }));
  assert.equal(item.qty, 4);
  assert.equal(item.avg_cost, 12.5);
  assert.deepEqual(await sides(box.m, 'قماش موجود'), [['11301', '50.00', '0.00'], ['31001', '0.00', '50.00']]);
});

test('opening quantity is refused after the item exists, and a third decimal is refused', async () => {
  const box = await company('OP3');
  const item = await T(box.m, (t) => M.saveItem(t, box.m, {
    code: 'Z1', name_ar: 'بدون رصيد', units: [{ name: 'متر', factor: 1, price: 1, is_default: true }],
  }));
  await assert.rejects(() => T(box.m, (t) => M.saveItem(t, box.m, {
    name_ar: 'بدون رصيد', opening_qty: -1, opening_cost: 1, warehouse_id: box.warehouse.id,
    units: [{ id: item.units[0].id, name: 'متر', factor: 1, price: 1, is_default: true }],
  }, item.id)), /عند إضافة الصنف فقط/);
  await assert.rejects(() => T(box.m, (t) => M.saveItem(t, box.m, {
    code: 'Z2', name_ar: 'جزء', warehouse_id: box.warehouse.id, opening_qty: '1.001', opening_cost: '1',
    units: [{ name: 'متر', factor: 1, price: 1, is_default: true }],
  })), /منزلتين/);
});
