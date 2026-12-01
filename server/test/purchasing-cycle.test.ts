import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { FEATURES } from '../src/core/features.ts';

// these cover the «transfer of control» rules, which are switched off in the product for now
FEATURES.control = true;
FEATURES.receivedCheck = true; // the closing quantity check, off in the product for now

process.env.PG_DATABASE = `daftar_pur_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const B = await import('../src/core/books.ts');
const A = await import('../src/core/accounts.ts');
const M = await import('../src/trader/masters.ts');
const PUR = await import('../src/trader/purchasing.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, userId: c.userId, branchScope: 'all' }, fn);
const day = '2026-06-01';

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
  const warehouse = (await T(m, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [m.companyId, branch.id]))).rows[0].id as number;
  const cash = (await T(m, (t) => t.query('select cash_account_id from branches where id = $1', [branch.id]))).rows[0].cash_account_id as number;
  const item = await T(m, (t) => M.saveItem(t, m, { code: 'A1', name_ar: 'قماش أ', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const other = await T(m, (t) => M.saveItem(t, m, { code: 'B1', name_ar: 'قماش ب', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const supplier = await T(m, (t) => M.createParty(t, m, { kind: 'supplier', name: 'مورد' }));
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
  const snap = (itemId: number) => T(m, (t) => PUR.snapshot(t, m, itemId));
  const open = (name: string, ownership = 'in_transit') => T(m, (t) => PUR.openShipment(t, m, {
    name, party_id: supplier.id, branch_id: branch.id, ownership,
  }));
  return { m, branch, warehouse, cash, item, other, supplier, idOf, balance, snap, open };
}

test('an employee without the fabric grant cannot open a shipment', async () => {
  const { m } = await books('P00');
  const { rows: [u] } = await pool.query(`insert into users(username, password_hash, full_name) values ($1,$2,'موظف') returning id`, ['p00-emp', CO.hashPassword(pw)]);
  await platformTx((t) => t.query(`insert into memberships(company_id, user_id, role) values ($1,$2,'employee')`, [m.companyId, u.id]));
  const emp: Ctx = { userId: u.id, userName: 'موظف', companyId: m.companyId, role: 'employee', branchId: null, via: 'web', grants: null };
  await assert.rejects(() => T(emp, (t) => PUR.openShipment(t, emp, { name: 'ش', branch_id: 1 })), /دورة الأقمشة/);
});

test('financial receipt posts inventory 2375.00 with no rounding (the value is kept exactly)', async () => {
  const x = await books('P01');
  const ship = await x.open('مرجعية');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1500.00', metres: '500.00' },
      { kind: 'goods', item_id: x.other.id, amount: '375.00', metres: '150.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  }));
  const alloc = await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  const byItem = new Map(alloc.shares.map((s: { item_id: number; amount: string }) => [s.item_id, s.amount]));
  assert.equal(byItem.get(x.item.id), '400.00');
  assert.equal(byItem.get(x.other.id), '100.00');
  const body = {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, request_id: 'rec-fin',
    lines: [{ item_id: x.item.id, metres: '500.00' }, { item_id: x.other.id, metres: '150.00' }],
  };
  await T(x.m, (t) => PUR.postReceipt(t, x.m, body));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, body));
  await assert.rejects(() => T(x.m, (t) => PUR.postReceipt(t, x.m, { ...body, lines: [{ item_id: x.item.id, metres: '1.00' }] })), /مستخدم/);
  const docs = await T(x.m, (t) => t.query(`select count(*)::int as n from pur_documents where company_id = $1 and kind = 'receipt'`, [x.m.companyId]));
  assert.equal(docs.rows[0].n, 1);
  const a = await x.snap(x.item.id);
  const b = await x.snap(x.other.id);
  assert.equal(a.value, '1900.00');
  assert.equal(a.average, '3.80');
  assert.equal(b.value, '475.00');
  assert.equal(b.average, '3.17');
  assert.equal((await x.balance(await x.idOf('11301'))).debit, '2375.00');
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '0.00');
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '2375.00');
  await T(x.m, (t) => PUR.closeShipment(t, x.m, ship.id));
});

test('manual shares that do not add up are refused and turnover is not a cost', async () => {
  const x = await books('P02');
  const ship = await x.open('يدوي');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1500.00', metres: '500.00' },
      { kind: 'goods', item_id: x.other.id, amount: '375.00', metres: '150.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  }));
  await assert.rejects(() => T(x.m, (t) => PUR.approveAllocation(t, x.m, {
    shipment_id: ship.id, method: 'manual', manual: { [x.item.id]: '300.00', [x.other.id]: '100.00' },
  })), /لا يساوي المصدر/);
  await assert.rejects(() => T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'turnover' })), /تخطيط/);
  const versions = await T(x.m, (t) => t.query(`select count(*)::int as n from allocation_versions where company_id = $1`, [x.m.companyId]));
  assert.equal(versions.rows[0].n, 0);
});

test('an invoice before ownership does not post', async () => {
  const x = await books('P03');
  const ship = await x.open('قبل', 'before_control');
  await assert.rejects(() => T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }],
  })), /لم تنتقل السيطرة/);
  const docs = await T(x.m, (t) => t.query(`select count(*)::int as n from pur_documents where company_id = $1`, [x.m.companyId]));
  assert.equal(docs.rows[0].n, 0);
});

test('recoverable VAT stays out of inventory and a non-recoverable VAT enters it', async () => {
  const x = await books('P04');
  const ship = await x.open('ضريبة');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', vat: '150.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  assert.equal((await x.snap(x.item.id)).value, '1000.00');
  assert.equal((await x.balance(await x.idOf('11501'))).debit, '150.00');
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '1150.00');

  const y = await books('P05');
  const ship2 = await y.open('ضريبة غير مستردة');
  await T(y.m, (t) => PUR.postInvoice(t, y.m, {
    date: day, branch_id: y.branch.id, party_id: y.supplier.id, shipment_id: ship2.id,
    lines: [{ kind: 'goods', item_id: y.item.id, amount: '1000.00', vat: '150.00', recoverable: false, metres: '100.00' }],
  }));
  await T(y.m, (t) => PUR.postReceipt(t, y.m, {
    date: '2026-06-02', warehouse_id: y.warehouse, shipment_id: ship2.id, lines: [{ item_id: y.item.id, metres: '100.00' }],
  }));
  assert.equal((await y.snap(y.item.id)).value, '1150.00');
  assert.equal((await y.balance(await y.idOf('11501'))).debit, '0.00');
});

test('a CNY rate of 0.526700 posts 52.67 and is not rounded to 0.53', async () => {
  const x = await books('P06');
  const ship = await x.open('يوان');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    currency: 'CNY', rate: '0.526700',
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }],
  }));
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '52.67');
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '52.67');
});

test('energy rolls keep 150 each, then the company average becomes 2.81', async () => {
  const x = await books('P07');
  const ship = await x.open('طاقة');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '300.00', metres: '0', rolls: 2, pricing_unit: 'roll' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, rolls: [{ metres: '40.00', barcode: 'R1' }] }],
  }));
  let snap = await x.snap(x.item.id);
  assert.equal(snap.value, '150.00');
  assert.equal(snap.average, '3.75');
  await T(x.m, (t) => PUR.postIssue(t, x.m, { date: '2026-06-03', warehouse_id: x.warehouse, item_id: x.item.id, metres: '20.00' }));
  assert.equal((await x.balance(await x.idOf('51001'))).debit, '75.00');
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, rolls: [{ metres: '60.00', barcode: 'R2' }] }],
  }));
  snap = await x.snap(x.item.id);
  assert.equal(snap.quantity, '80.00');
  assert.equal(snap.value, '225.00');
  assert.equal(snap.average, '2.81');
  assert.equal(snap.rounding, '0.00');
});

test('an existing 40 metres at 400.40 joins 60 metres at 601: value 1001.40, shown average 10.01', async () => {
  const x = await books('P08');
  const ship = await x.open('رصيد');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '400.40', metres: '40.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '40.00' }],
  }));
  // the first receipt locked the first shipment's cost; the next lot comes on its own shipment
  const ship2 = await x.open('رصيد 2');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship2.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '601.00', metres: '60.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: x.warehouse, shipment_id: ship2.id, lines: [{ item_id: x.item.id, metres: '60.00' }],
  }));
  const snap = await x.snap(x.item.id);
  assert.equal(snap.average, '10.01');
  assert.equal(snap.value, '1001.40');
  assert.equal(snap.rounding, '0.00');
  assert.equal((await x.balance(await x.idOf('11301'))).debit, '1001.40');
});

test('an estimate receipt before the invoice is refused; no unbilled line or quantity is made', async () => {
  // final fix file 2026-10-22 §3.3: a stock receipt at an estimate before the actual cost is no longer a path
  const x = await books('P09');
  await assert.rejects(() => T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل أمر الشراء',
    lines: [{ item_id: x.item.id, metres: '100.00', cost: '1000.00' }],
  })), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
  assert.equal((await T(x.m, (t) => t.query('select count(*)::int as n from grni_lines where company_id = $1', [x.m.companyId]))).rows[0].n, 0);
  assert.equal((await x.snap(x.item.id)).quantity, '0.00');
});

test('a late cost on a received shipment is refused; stock and cost of goods stay as received and sold', async () => {
  const x = await books('P11');
  const first = await x.open('أول');
  const second = await x.open('ثان');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: first.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: first.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: second.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '2000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: x.warehouse, shipment_id: second.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postIssue(t, x.m, { date: '2026-06-05', warehouse_id: x.warehouse, item_id: x.item.id, metres: '100.00' }));
  // the first shipment's receipt locked its cost: a later cost on it is refused and nothing moves (final fix file §3.3)
  const before = await x.snap(x.item.id);
  await assert.rejects(() => T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-06', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: first.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '0', rolls: 0 }],
  })), /تكلفة هذه الشحنة مقفلة/);
  const snap = await x.snap(x.item.id);
  assert.equal(snap.value, before.value);
  assert.equal(snap.cogs, '1500.00');
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '0.00');
});

test('a warehouse can go negative while the company stays positive at the live average', async () => {
  const x = await books('P12');
  const jeddah = await T(x.m, (t) => M.createBranch(t, x.m, { name: 'جدة' }));
  const jeddahWh = (await T(x.m, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2', [x.m.companyId, jeddah.id]))).rows[0].id as number;
  const ship = await x.open('مستودعات');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  const ship2 = await x.open('مستودعات 2');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship2.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '2000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: jeddahWh, shipment_id: ship2.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postIssue(t, x.m, { date: '2026-06-05', warehouse_id: x.warehouse, item_id: x.item.id, metres: '150.00' }));
  const snap = await x.snap(x.item.id);
  assert.equal(snap.quantity, '50.00');
  assert.equal(snap.value, '750.00');
  assert.equal(snap.average, '15.00');
  assert.equal(snap.cogs, '2250.00');
  const riyadh = snap.places.find((p: { warehouse_id: number }) => p.warehouse_id === x.warehouse);
  const west = snap.places.find((p: { warehouse_id: number }) => p.warehouse_id === jeddahWh);
  assert.equal(riyadh.qty, '-50.00');
  assert.equal(riyadh.value, '-750.00');
  assert.equal(west.qty, '100.00');
  assert.equal(west.value, '1500.00');
});

test('a sale below zero uses the card, then covering receipts replace the estimate', async () => {
  const x = await books('P13');
  await T(x.m, (t) => PUR.setCard(t, x.m, { item_id: x.item.id, estimate: '10.00', reason: 'تقدير أول', date: day, branch_id: x.branch.id }));
  await T(x.m, (t) => PUR.postIssue(t, x.m, { date: '2026-06-02', warehouse_id: x.warehouse, item_id: x.item.id, metres: '20.00' }));
  assert.equal((await x.snap(x.item.id)).pending_value, '200.00');
  assert.equal((await x.balance(await x.idOf('51092'))).debit, '200.00');
  const ship = await x.open('تغطية');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '240.00', metres: '20.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '10.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-05', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '10.00' }],
  }));
  const snap = await x.snap(x.item.id);
  assert.equal(snap.quantity, '0.00');
  assert.equal(snap.value, '0.00');
  assert.equal(snap.cogs, '240.00');
  assert.equal(snap.pending_qty, '0.00');
  assert.equal((await x.balance(await x.idOf('51092'))).debit, '0.00');
});

test('a supplier advance keeps its historical rate and the settlement difference is exchange loss', async () => {
  const x = await books('P14');
  const ship = await x.open('مقدم');
  const adv = await T(x.m, (t) => PUR.postAdvance(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, currency: 'EUR', rate: '4', amount: '600.00', cash_account_id: x.cash,
  }));
  const invoice = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    currency: 'EUR', rate: '4.1', lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  const advanceId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [adv.id]))).rows[0].id;
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [invoice.id]))).rows[0].id;
  await T(x.m, (t) => PUR.applyAdvance(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, advance_id: advanceId, payable_id: payableId, amount: '600.00',
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  assert.equal((await x.snap(x.item.id)).value, '4040.00');
  await T(x.m, (t) => PUR.postPayment(t, x.m, {
    date: '2026-06-05', branch_id: x.branch.id, party_id: x.supplier.id, payable_id: payableId,
    currency: 'EUR', rate: '4.2', amount: '400.00', cash_account_id: x.cash,
  }));
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '0.00');
  assert.equal((await x.balance(await x.idOf('11401'))).debit, '0.00');
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '0.00');
  assert.equal((await x.balance(await x.idOf('57001'))).debit, '40.00');
  assert.equal((await x.balance(await x.idOf('11301'))).debit, '4040.00');
});

test('a supplier return at the average against a lower claim posts the variance', async () => {
  const x = await books('P15');
  const ship = await x.open('مرتجع');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1200.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReturn(t, x.m, {
    date: '2026-06-03', warehouse_id: x.warehouse, party_id: x.supplier.id, item_id: x.item.id, metres: '20.00', claim: '200.00',
  }));
  const snap = await x.snap(x.item.id);
  assert.equal(snap.value, '960.00');
  assert.equal(snap.variance, '40.00');
  assert.equal((await x.balance(await x.idOf('51093'))).debit, '40.00');
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '1000.00');
});

test('an internal transfer is revalued when a later receipt changes the average', async () => {
  const x = await books('P16');
  const ship = await x.open('تحويل');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postTransfer(t, x.m, { date: '2026-06-03', warehouse_id: x.warehouse, item_id: x.item.id, metres: '40.00' }));
  assert.equal((await x.balance(await x.idOf('11303'))).debit, '400.00');
  const ship2 = await x.open('تحويل 2');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-04', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship2.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '2000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-05', warehouse_id: x.warehouse, shipment_id: ship2.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  assert.equal((await x.balance(await x.idOf('11303'))).debit, '600.00');
  assert.equal((await x.balance(await x.idOf('11301'))).debit, '2400.00');
  const snap = await x.snap(x.item.id);
  assert.equal(snap.value, '3000.00');
  assert.equal(snap.average, '15.00');
});

test('a writedown allowance is released against cost of goods when the metres are issued', async () => {
  const x = await books('P17');
  const ship = await x.open('هبوط');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postWriteDown(t, x.m, { date: '2026-06-03', branch_id: x.branch.id, item_id: x.item.id, target: '500.00' }));
  await T(x.m, (t) => PUR.postIssue(t, x.m, { date: '2026-06-04', warehouse_id: x.warehouse, item_id: x.item.id, metres: '40.00' }));
  const snap = await x.snap(x.item.id);
  assert.equal(snap.value, '600.00');
  assert.equal(snap.average, '10.00');
  assert.equal(snap.allowance, '300.00');
  assert.equal((await x.balance(await x.idOf('51001'))).debit, '200.00');
  assert.equal((await x.balance(await x.idOf('11309'))).credit, '300.00');
  assert.equal((await x.balance(await x.idOf('52002'))).debit, '500.00');
});

test('a foreign estimate receipt before the invoice is refused like any other', async () => {
  // final fix file 2026-10-22 §3.3: a stock receipt at an estimate before the actual cost is no longer a path
  const x = await books('P18');
  await assert.rejects(() => T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل أمر الشراء',
    lines: [{ item_id: x.item.id, metres: '100.00', cost: '1000.00' }],
  })), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
  assert.equal((await T(x.m, (t) => t.query('select count(*)::int as n from grni_lines where company_id = $1', [x.m.companyId]))).rows[0].n, 0);
  assert.equal((await x.snap(x.item.id)).quantity, '0.00');
});

test('the result accounts report as unready, and an exact receipt never touches the rounding role', async () => {
  const x = await books('P19');
  const before = await T(x.m, (t) => PUR.roleReadiness(t, x.m, day));
  const seen = new Map(before.roles.map((r: any) => [r.role_key, r]));
  assert.equal(seen.get('inventory').ready, true);
  assert.equal(seen.get('inventory').bound, false);
  assert.equal(seen.get('inventory').code, '11301');
  assert.equal(seen.get('rounding').ready, false);
  assert.equal(seen.get('rounding').result_account, true);
  assert.equal(seen.get('rounding').account_id, null);
  assert.deepEqual(before.missing, []);
  assert.deepEqual(before.unbound, ['fx_gain', 'fx_loss', 'rounding', 'pending_cogs', 'return_variance', 'count_gain']);

  const ship = await x.open('أدوار');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1500.00', metres: '500.00' },
      { kind: 'goods', item_id: x.other.id, amount: '375.00', metres: '150.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  }));
  await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, metres: '500.00' }, { item_id: x.other.id, metres: '150.00' }],
  }));
  assert.equal((await x.balance(await x.idOf('11301'))).debit, '2375.00');

  // BLOCK-03: the value is kept, so nothing needed the rounding account and the role stays unbound
  const after = await T(x.m, (t) => PUR.roleReadiness(t, x.m, day));
  const still = after.roles.find((r: any) => r.role_key === 'rounding');
  assert.equal(still.bound, false);
  assert.deepEqual(after.unbound, ['fx_gain', 'fx_loss', 'rounding', 'pending_cogs', 'return_variance', 'count_gain']);
});

test('a bound rounding account stays untouched by an exact receipt and no suggested code is created', async () => {
  const x = await books('P20');
  const parent = (await T(x.m, (t) => t.query(
    `select a.parent_id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = '51001'`, [x.m.companyId]))).rows[0].parent_id;
  const chosen = await T(x.m, (t) => A.createAccount(t, x.m, {
    parent_id: parent, code: '51099', name: 'فروق تقريب مختارة', is_group: false, nature: 'debit', closing: 'temporary', start_date: '2025-01-01',
  }));
  await T(x.m, (t) => PUR.bindRole(t, x.m, { role_key: 'rounding', account_id: chosen.id, date: '2025-01-01' }));
  const ship = await x.open('ربط');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1500.00', metres: '500.00' },
      { kind: 'goods', item_id: x.other.id, amount: '375.00', metres: '150.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  }));
  await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, metres: '500.00' }, { item_id: x.other.id, metres: '150.00' }],
  }));
  assert.equal((await x.balance(chosen.id)).credit, '0.00');
  assert.equal((await x.balance(chosen.id)).debit, '0.00');
  const { rowCount } = await T(x.m, (t) => t.query(
    `select 1 from account_definitions d join accounts a on a.id = d.account_id
     where a.company_id = $1 and d.code = '51091' and d.valid_to is null`, [x.m.companyId]));
  assert.equal(rowCount, 0);
});

test('a shipment carries its own logistics and the statuses move apart', async () => {
  const x = await books('P21');
  const ship = await x.open('لوجستيات', 'before_control');
  const moved = await T(x.m, (t) => PUR.updateShipment(t, x.m, ship.id, {
    carrier: 'ميرسك', bill_of_lading: 'BL-4471', from_place: 'شنغهاي', to_place: 'جدة',
    etd: '2026-06-01', eta: '2026-06-28', logistics_status: 'shipped',
  }));
  assert.equal(moved.carrier, 'ميرسك');
  assert.equal(moved.bill_of_lading, 'BL-4471');
  assert.equal(moved.logistics_status, 'shipped');
  assert.equal(moved.ownership, 'before_control');
  assert.equal(moved.cost_status, 'open');
  await assert.rejects(() => T(x.m, (t) => PUR.updateShipment(t, x.m, ship.id, { logistics_status: 'سافرت' })), /حالة النقل/);
  await assert.rejects(() => T(x.m, (t) => PUR.updateShipment(t, x.m, ship.id, { eta: '2026-13-01' })), /غير صالح/);

  await T(x.m, (t) => PUR.updateShipment(t, x.m, ship.id, { ownership: 'in_transit', ownership_reason: 'بوليصة الشحن BL-4471', arrived_on: '2026-06-25', logistics_status: 'arrived' }));
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  const listed = (await T(x.m, (t) => PUR.listShipments(t, x.m))).find((r: any) => r.id === ship.id);
  assert.equal(listed.supplier_name, 'مورد');
  assert.equal(listed.carrier, 'ميرسك');
  assert.equal(listed.document_count, 1);
  assert.equal(listed.cost_base, '1000.00');
  assert.equal(listed.cost_taken, '0.00');
  assert.equal(listed.receipt_status, 'partial');
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-26', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, metres: '100.00' }],
  }));
  const done = (await T(x.m, (t) => PUR.listShipments(t, x.m))).find((r: any) => r.id === ship.id);
  assert.equal(done.receipt_status, 'matched');
  await T(x.m, (t) => PUR.closeShipment(t, x.m, ship.id));
  await assert.rejects(() => T(x.m, (t) => PUR.updateShipment(t, x.m, ship.id, { carrier: 'آخر' })), /مقفلة/);
});

test('a preview computes the same numbers and leaves nothing behind', async () => {
  const x = await books('P22');
  const ship = await x.open('معاينة');
  const invoice = {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1500.00', metres: '500.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  };
  const preview = await tx({ companyId: x.m.companyId, userId: x.m.userId, branchScope: 'all' },
    (t) => PUR.postInvoice(t, x.m, invoice), { rollback: true });
  assert.ok(preview.id);
  const none = await T(x.m, (t) => t.query(`select count(*)::int as n from pur_documents where company_id = $1`, [x.m.companyId]));
  assert.equal(none.rows[0].n, 0);
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '0.00');

  const posted = await T(x.m, (t) => PUR.postInvoice(t, x.m, invoice));
  assert.equal(posted.total, preview.total);
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '2000.00');
});

test('an invoice keeps its lines, its tax component and the supplier as it was billed', async () => {
  const x = await books('P23');
  const ship = await x.open('بنود');
  const saved = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    issue_date: '2026-05-28', supply_date: '2026-05-30', due_date: '2026-07-30', external_ref: 'INV-771',
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1100.00', discount: '100.00', metres: '500.00', vat: '150.00' },
      { kind: 'shared', amount: '500.00', description: 'شحن بحري' },
      { kind: 'ineligible', amount: '80.00', description: 'غرامة تأخير' },
    ],
  }));
  const doc = await T(x.m, (t) => PUR.readDocument(t, x.m, saved.id));
  assert.equal(doc.external_ref, 'INV-771');
  assert.equal(doc.supplier_snapshot.name, 'مورد');
  assert.equal(String(doc.issue_date).slice(0, 10), '2026-05-28');
  assert.equal(String(doc.due_date).slice(0, 10), '2026-07-30');
  assert.equal(doc.lines.length, 3);
  const goods = doc.lines[0];
  assert.equal(goods.original_net, '1100.00');
  assert.equal(goods.original_discount, '100.00');
  assert.equal(goods.net_base, '1000.00');
  assert.equal(goods.tax_base, '150.00');
  assert.equal(goods.shipments.length, 1);
  assert.equal(goods.shipments[0].base_amount, '1000.00');
  assert.equal(doc.lines[1].description, 'شحن بحري');
  assert.equal(doc.lines[2].kind, 'ineligible');
  assert.equal(doc.lines[2].shipments[0].shipment_id, null);
  assert.equal(doc.taxes.length, 1);
  assert.equal(doc.taxes[0].amount_base, '150.00');
  assert.equal(doc.taxes[0].recoverable_base, '150.00');
  // the discount leaves the supplier, the clearing and the stock all at 1,500
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '1730.00');
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '1500.00');
  assert.equal((await x.balance(await x.idOf('57003'))).debit, '80.00');
});

test('one freight line splits across two shipments and refuses a total that does not add up', async () => {
  const x = await books('P24');
  const first = await x.open('أولى');
  const second = await x.open('ثانية');
  for (const [ship, metres, amount] of [[first, '400.00', '1200.00'], [second, '200.00', '600.00']] as const) {
    await T(x.m, (t) => PUR.postInvoice(t, x.m, {
      date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount, metres }],
    }));
  }
  await assert.rejects(() => T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id,
    lines: [{ kind: 'shared', amount: '300.00', shipments: [
      { shipment_id: first.id, amount: '200.00' }, { shipment_id: second.id, amount: '80.00' },
    ] }],
  })), /لا يساوي البند/);
  const saved = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id,
    lines: [{ kind: 'shared', amount: '300.00', shipments: [
      { shipment_id: first.id, amount: '200.00' }, { shipment_id: second.id, amount: '100.00' },
    ] }],
  }));
  const doc = await T(x.m, (t) => PUR.readDocument(t, x.m, saved.id));
  assert.deepEqual(doc.lines[0].shipments.map((s: any) => [s.shipment_id, s.base_amount]),
    [[first.id, '200.00'], [second.id, '100.00']]);
  const a = await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: first.id, method: 'financial' }));
  const b = await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: second.id, method: 'financial' }));
  assert.equal(a.shared, '200.00');
  assert.equal(b.shared, '100.00');
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '2100.00');
});

test('eligible cost with no shipment waits in its own scope and reclasses once', async () => {
  const x = await books('P25');
  const first = await x.open('أ');
  const second = await x.open('ب');
  for (const [ship, metres, amount] of [[first, '300.00', '900.00'], [second, '100.00', '300.00']] as const) {
    await T(x.m, (t) => PUR.postInvoice(t, x.m, {
      date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount, metres }],
    }));
  }
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id,
    lines: [{ kind: 'shared', amount: '400.00', description: 'تخليص مشترك', shipments: [{ scope: 'unallocated', amount: '400.00' }] }],
  }));
  const open = await T(x.m, (t) => PUR.listUnallocated(t, x.m));
  assert.equal(open.length, 1);
  assert.equal(open[0].remaining_base, '400.00');
  assert.equal(open[0].description, 'تخليص مشترك');
  const payableBefore = (await x.balance(await x.idOf('21101'))).credit;
  await assert.rejects(() => T(x.m, (t) => PUR.reclassUnallocated(t, x.m, {
    date: '2026-06-05', branch_id: x.branch.id, scope_id: open[0].id,
    shares: [{ shipment_id: first.id, amount: '250.00' }],
  })), /لا يساوي المتبقي/);
  await T(x.m, (t) => PUR.reclassUnallocated(t, x.m, {
    date: '2026-06-05', branch_id: x.branch.id, scope_id: open[0].id,
    shares: [{ shipment_id: first.id, amount: '300.00' }, { shipment_id: second.id, amount: '100.00' }],
  }));
  assert.deepEqual(await T(x.m, (t) => PUR.listUnallocated(t, x.m)), []);
  // a reclass moves cost inside clearing: no new liability and no new tax
  assert.equal((await x.balance(await x.idOf('21101'))).credit, payableBefore);
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '1600.00');
  const a = await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: first.id, method: 'financial' }));
  assert.equal(a.shared, '300.00');
});

test('two shared sources take different methods and the margin pool is measured once', async () => {
  const x = await books('P26');
  const ship = await x.open('خطة');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1600.00', metres: '400.00' },
      { kind: 'goods', item_id: x.other.id, amount: '400.00', metres: '100.00' },
      { kind: 'shared', amount: '500.00', description: 'نقل' },
      { kind: 'shared', amount: '200.00', description: 'تأمين' },
    ],
  }));
  const compare = await T(x.m, (t) => PUR.compareAllocations(t, x.m, {
    shipment_id: ship.id, revenue: [{ item_id: x.item.id, amount: '2800.00' }, { item_id: x.other.id, amount: '900.00' }],
  }));
  assert.equal(compare.shared, '700.00');
  const financial = compare.methods.find((m: any) => m.method === 'financial');
  assert.deepEqual(financial.rows.map((r: any) => [r.amount, r.landed, r.unit_cost]),
    [['560.00', '2160.00', '5.40000000'], ['140.00', '540.00', '5.40000000']]);
  assert.deepEqual(financial.rows.map((r: any) => r.difference), ['0.00', '0.00']);
  const metres = compare.methods.find((m: any) => m.method === 'metres');
  assert.deepEqual(metres.rows.map((r: any) => [r.amount, r.difference]), [['560.00', '0.00'], ['140.00', '0.00']]);
  const rolls = compare.methods.find((m: any) => m.method === 'rolls');
  assert.equal(rolls.available, false);
  assert.match(rolls.reason, /أساس التوزيع/);
  // clearance planning needs its own inputs (normal and clearance rolls); without them it says what is missing
  assert.equal(compare.clearance.ok, false);
  assert.match(compare.clearance.reason, /أكمل المدخلات/);

  const sources = await T(x.m, (t) => t.query(
    `select id, base_amount::text from shipment_sources where shipment_id = $1 and kind = 'shared' order by id`, [ship.id]));
  const [freight, insurance] = sources.rows;
  await assert.rejects(() => T(x.m, (t) => PUR.approveAllocation(t, x.m, {
    shipment_id: ship.id, pools: [{ source_id: freight.id, method: 'financial' }],
  })), /كل مصدر مشترك/);
  await assert.rejects(() => T(x.m, (t) => PUR.approveAllocation(t, x.m, {
    shipment_id: ship.id,
    pools: [{ source_id: freight.id, method: 'financial' }, { source_id: insurance.id, method: 'margin' }],
  })), /مبرر سياسة التحميل/);
  const plan = await T(x.m, (t) => PUR.approveAllocation(t, x.m, {
    shipment_id: ship.id, policy_reason: 'التأمين يغطي قيمة البيع المتوقعة لكل صنف وفق عقد التأمين',
    pools: [{ source_id: freight.id, method: 'financial' }, { source_id: insurance.id, method: 'margin' }],
  }));
  assert.equal(plan.method, 'plan');
  // 500 financial gives 400/100, then 200 margin is measured on D' = 2000/500:
  // every item lands at revenue × 2700/3700, so 2800 → 2043.24 and 900 → 656.76
  assert.deepEqual(plan.shares.map((r: any) => [r.amount, r.landed]), [['443.24', '2043.24'], ['256.76', '656.76']]);
  assert.equal(plan.plan.by_source.length, 2);
  const split = plan.plan.by_source.find((s: any) => s.source_id === insurance.id);
  assert.equal(split.rows.reduce((t: number, r: any) => t + Number(r.amount), 0), 200);
});

test('an allocation draft changes nothing and a new shared source stales the approval', async () => {
  const x = await books('P27');
  const ship = await x.open('مسودة');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1500.00', metres: '500.00' },
      { kind: 'goods', item_id: x.other.id, amount: '375.00', metres: '150.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  }));
  const draft = await T(x.m, (t) => PUR.draftAllocation(t, x.m, { shipment_id: ship.id, method: 'metres', label: 'بالأمتار' }));
  assert.equal(draft.status, 'draft');
  const caps = await T(x.m, (t) => t.query('select shared_base::text from item_caps where shipment_id = $1 order by item_id', [ship.id]));
  assert.deepEqual(caps.rows.map((r: any) => r.shared_base), ['0', '0']);

  await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  const after = await T(x.m, (t) => t.query(
    `select status from allocation_versions where shipment_id = $1 order by id`, [ship.id]));
  assert.deepEqual(after.rows.map((r: any) => r.status), ['draft', 'approved']);

  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'shared', amount: '100.00', description: 'تخليص متأخر' }],
  }));
  const stale = await T(x.m, (t) => t.query(
    `select status from allocation_versions where shipment_id = $1 order by id`, [ship.id]));
  assert.deepEqual(stale.rows.map((r: any) => r.status), ['draft', 'stale']);
  const re = await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  assert.equal(re.shared, '600.00');
});

test('a draft invoice posts nothing until it is approved, then posts through the same service', async () => {
  const x = await books('P28');
  const ship = await x.open('مسودة فاتورة');
  const body = {
    lines: [
      { kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' },
      { kind: 'shared', amount: '200.00' },
    ],
  };
  const draft = await T(x.m, (t) => PUR.saveDraft(t, x.m, {
    kind: 'invoice', date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id, body,
  }));
  assert.equal(draft.state, 'draft');
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '0.00');
  await assert.rejects(() => T(x.m, (t) => PUR.postDraft(t, x.m, draft.id)), /بعد اعتمادها/);
  await assert.rejects(() => T(x.m, (t) => PUR.moveDraft(t, x.m, draft.id, 'approved')), /من draft إلى approved/);

  const edited = await T(x.m, (t) => PUR.saveDraft(t, x.m, {
    id: draft.id, date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    body: { lines: [{ kind: 'goods', item_id: x.item.id, amount: '1200.00', metres: '100.00' }, { kind: 'shared', amount: '200.00' }] },
  }));
  assert.equal(edited.id, draft.id);
  await T(x.m, (t) => PUR.moveDraft(t, x.m, draft.id, 'review'));
  await T(x.m, (t) => PUR.moveDraft(t, x.m, draft.id, 'approved'));
  await assert.rejects(() => T(x.m, (t) => PUR.saveDraft(t, x.m, { id: draft.id, body })), /معتمدة/);

  const posted = await T(x.m, (t) => PUR.postDraft(t, x.m, draft.id));
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '1400.00');
  assert.deepEqual(await T(x.m, (t) => PUR.listDrafts(t, x.m)), []);
  await assert.rejects(() => T(x.m, (t) => PUR.postDraft(t, x.m, draft.id)), /مرحّلة بالفعل/);
  const doc = await T(x.m, (t) => PUR.readDocument(t, x.m, posted.id));
  assert.equal(doc.lines[0].net_base, '1200.00');
});

test('a barcode is unique, a cut keeps two rolls, and quarantine does not issue', async () => {
  const x = await books('P29');
  const ship = await x.open('لفات');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '200.00', metres: '100.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, rolls: [{ metres: '100.00', barcode: 'A-1', supplier_roll_no: 'SUP-9' }] }],
  }));
  const other = await x.open('تكرار');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: other.id,
    lines: [{ kind: 'goods', item_id: x.other.id, amount: '10.00', metres: '10.00' }],
  }));
  await assert.rejects(() => T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-03', warehouse_id: x.warehouse, shipment_id: other.id,
    lines: [{ item_id: x.other.id, rolls: [{ metres: '10.00', barcode: 'A-1' }] }],
  })), /باركود اللفة A-1 مستخدم/);
  const [roll] = await T(x.m, (t) => PUR.listRolls(t, x.m, { item_id: x.item.id }));
  assert.equal(roll.supplier_roll_no, 'SUP-9');
  assert.equal(roll.remaining_length, '100.00');
  const cut = await T(x.m, (t) => PUR.cutRoll(t, x.m, {
    date: '2026-06-04', branch_id: x.branch.id, roll_id: roll.id, metres: '40.00', barcode: 'A-1-B',
  }));
  const after = await T(x.m, (t) => PUR.listRolls(t, x.m, { item_id: x.item.id }));
  assert.equal(after.length, 2);
  assert.equal(after.find((r: any) => r.id === roll.id).remaining_length, '60.00');
  assert.equal(after.find((r: any) => r.id === cut.child_id).remaining_length, '40.00');
  assert.equal((await x.snap(x.item.id)).quantity, '100.00');
  await T(x.m, (t) => PUR.setRollStatus(t, x.m, { roll_id: cut.child_id, status: 'quarantine' }));
  assert.equal((await T(x.m, (t) => PUR.listRolls(t, x.m, { status: 'quarantine' }))).length, 1);
});

test('PUR-X08 keeps the source price on a shorter measurement and bills extra metres separately', async () => {
  const x = await books('P30');
  const ship = await x.open('قياس');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '150.00', metres: '50.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id,
    lines: [{ item_id: x.item.id, rolls: [{ metres: '50.00', barcode: 'M-1' }] }],
  }));
  const [roll] = await T(x.m, (t) => PUR.listRolls(t, x.m, { item_id: x.item.id }));
  await T(x.m, (t) => PUR.adjustRoll(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, roll_id: roll.id, actual: '48.00', reason: 'measured',
  }));
  let snap = await x.snap(x.item.id);
  assert.equal(snap.quantity, '48.00');
  assert.equal(snap.average, '3.13');
  assert.equal(snap.value, '150.00');
  const other = await x.open('زيادة');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-04', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: other.id,
    lines: [{ kind: 'goods', item_id: x.other.id, amount: '150.00', metres: '50.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-04', warehouse_id: x.warehouse, shipment_id: other.id,
    lines: [{ item_id: x.other.id, rolls: [{ metres: '50.00', barcode: 'B-1' }] }],
  }));
  const [bill] = await T(x.m, (t) => PUR.listRolls(t, x.m, { item_id: x.other.id }));
  const extra = await T(x.m, (t) => PUR.adjustRoll(t, x.m, {
    date: '2026-06-05', branch_id: x.branch.id, roll_id: bill.id, actual: '53.00', reason: 'billable', extra_price: '3.00',
    party_id: x.supplier.id,
  }));
  assert.equal(extra.extra, '9.00');
  snap = await x.snap(x.other.id);
  assert.equal(snap.quantity, '53.00');
  assert.equal(snap.value, '159.00');
});

test('no new unbilled receipt exists to match: the estimate receipt is refused', async () => {
  // final fix file 2026-10-22 §3.3: a stock receipt at an estimate before the actual cost is no longer a path
  const x = await books('P31');
  await assert.rejects(() => T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: day, warehouse_id: x.warehouse, mode: 'grni', exception_reason: 'استلام موثق قبل أمر الشراء',
    lines: [{ item_id: x.item.id, metres: '100.00', cost: '1000.00' }],
  })), /لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها/);
  assert.equal((await T(x.m, (t) => t.query('select count(*)::int as n from grni_lines where company_id = $1', [x.m.companyId]))).rows[0].n, 0);
  assert.equal((await x.snap(x.item.id)).quantity, '0.00');
});

test('a dated estimate retargets only the still-provisional metres, and a replay posts the difference', async () => {
  const x = await books('P32');
  await T(x.m, (t) => PUR.setCard(t, x.m, {
    date: day, branch_id: x.branch.id, item_id: x.item.id, estimate: '10.00', reason: 'بطاقة افتتاح',
  }));
  await T(x.m, (t) => PUR.postIssue(t, x.m, { date: '2026-06-02', warehouse_id: x.warehouse, item_id: x.item.id, metres: '20.00' }));
  assert.equal((await x.snap(x.item.id)).pending_value, '200.00');
  await T(x.m, (t) => PUR.setCard(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, item_id: x.item.id, estimate: '15.00', reason: 'تحديث البطاقة',
  }));
  assert.equal((await x.snap(x.item.id)).pending_value, '300.00');
  const rows = await T(x.m, (t) => t.query(
    'select estimate::text, effective_from from item_estimates where item_id = $1 order by id', [x.item.id]));
  assert.equal(rows.rows.length, 2);
  const replay = await tx({ companyId: x.m.companyId, userId: x.m.userId, branchScope: 'all' },
    (t) => PUR.recalculateCost(t, x.m, { date: '2026-06-04', branch_id: x.branch.id, item_id: x.item.id }), { rollback: true });
  assert.equal(replay.journal, false);
});

test('SET-10 a statutory tax amount opens a conversion difference outside inventory', async () => {
  const x = await books('P33');
  const ship = await x.open('ضريبة نظامية');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    currency: 'EUR', rate: '4.10', tax_amount_base: '63.00',
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00', vat: '15.00' }],
  }));
  assert.equal((await x.balance(await x.idOf('11701'))).debit, '410.00');
  assert.equal((await x.balance(await x.idOf('11501'))).debit, '63.00');
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '471.50');
  assert.equal((await x.balance(await x.idOf('44004'))).credit, '1.50');
});

test('SET-19 a discount after a paid invoice opens a credit lot', async () => {
  const x = await books('P34');
  const ship = await x.open('إشعار');
  const inv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
  await T(x.m, (t) => PUR.postPayment(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, payable_id: payableId,
    amount: '1000.00', cash_account_id: x.cash,
  }));
  const note = await T(x.m, (t) => PUR.postSupplierNote(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'credit', amount: '100.00',
    source_document_id: inv.id, scope: 'price',
  }));
  assert.equal(note.lot_kind, 'credit');
  const lots = await T(x.m, (t) => PUR.listLots(t, x.m, { party_id: x.supplier.id, kind: 'credit' }));
  assert.equal(lots.length, 1);
  assert.equal(lots[0].remaining_original, '100.00');
  assert.equal(lots[0].carrying_base, '100.00');
});

test('SET-20 collecting a credit lot measures FX on its own carrying value', async () => {
  const x = await books('P35');
  const ship = await x.open('تحصيل');
  const inv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    currency: 'EUR', rate: '4.10',
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }],
  }));
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
  await T(x.m, (t) => PUR.postPayment(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, payable_id: payableId,
    currency: 'EUR', rate: '4.10', amount: '100.00', cash_account_id: x.cash,
  }));
  const note = await T(x.m, (t) => PUR.postSupplierNote(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'credit', amount: '20.00',
    currency: 'EUR', rate: '4.10', source_document_id: inv.id, scope: 'price',
  }));
  const creditId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1 and kind = $2', [note.id, 'credit']))).rows[0].id;
  await T(x.m, (t) => PUR.collectCreditLot(t, x.m, {
    date: '2026-06-04', branch_id: x.branch.id, party_id: x.supplier.id, credit_id: creditId,
    currency: 'EUR', rate: '4.00', amount: '20.00', cash_account_id: x.cash,
  }));
  assert.equal((await x.balance(await x.idOf('57001'))).debit, '2.00');
  const lots = await T(x.m, (t) => PUR.listLots(t, x.m, { party_id: x.supplier.id, kind: 'credit' }));
  assert.equal(lots.length, 0);
});

test('SET-21 an offset closes a right against a debt with no bank movement', async () => {
  const x = await books('P36');
  const first = await x.open('تقاص-أ');
  const paid = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: first.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '400.00', metres: '40.00' }],
  }));
  const paidId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [paid.id]))).rows[0].id;
  await T(x.m, (t) => PUR.postPayment(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, payable_id: paidId,
    amount: '400.00', cash_account_id: x.cash,
  }));
  const note = await T(x.m, (t) => PUR.postSupplierNote(t, x.m, {
    date: '2026-06-03', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'credit', amount: '50.00', scope: 'price',
  }));
  const second = await x.open('تقاص-ب');
  const openInv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: '2026-06-04', branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: second.id,
    lines: [{ kind: 'goods', item_id: x.other.id, amount: '80.00', metres: '8.00' }],
  }));
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [openInv.id]))).rows[0].id;
  const creditId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1 and kind = $2', [note.id, 'credit']))).rows[0].id;
  await T(x.m, (t) => PUR.offsetLots(t, x.m, {
    date: '2026-06-05', branch_id: x.branch.id, party_id: x.supplier.id,
    payable_id: payableId, credit_id: creditId, amount: '50.00',
  }));
  const lots = await T(x.m, (t) => PUR.listLots(t, x.m, { party_id: x.supplier.id }));
  const payable = lots.find((l: any) => l.id === payableId);
  assert.equal(payable.remaining_original, '30.00');
  assert.equal(lots.filter((l: any) => l.kind === 'credit').length, 0);
});

test('a settlement document allocates several lots and keeps the bank fee off FX', async () => {
  const x = await books('P37');
  const ship = await x.open('تسوية');
  const a = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '300.00', metres: '30.00' }],
  }));
  const b = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.other.id, amount: '200.00', metres: '20.00' }],
  }));
  const aId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [a.id]))).rows[0].id;
  const bId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [b.id]))).rows[0].id;
  const feeAcc = await x.idOf('57003');
  await T(x.m, (t) => PUR.postSettlement(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'payment',
    cash_account_id: x.cash, fee: '5.00', fee_account_id: feeAcc,
    allocations: [{ lot_id: aId, amount: '300.00' }, { lot_id: bId, amount: '200.00' }],
  }));
  assert.equal((await x.balance(await x.idOf('21101'))).credit, '0.00');
  assert.equal((await x.balance(feeAcc)).debit, '5.00');
  const { rows: [row] } = await T(x.m, (t) => t.query(
    'select fee_base::text, kind from settlement_documents where company_id = $1', [x.m.companyId]));
  assert.equal(row.fee_base, '500');
  assert.equal(row.kind, 'payment');
});

test('withholding stays off until an approved dated file is named', async () => {
  const x = await books('P38');
  const ship = await x.open('استقطاع');
  const inv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }],
  }));
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
  const draft = await T(x.m, (t) => PUR.saveTaxFile(t, x.m, {
    kind: 'withholding', name: 'استقطاع تجريبي', effective_from: '2026-01-01', rate_ppm: 50_000,
  }));
  await assert.rejects(() => T(x.m, (t) => PUR.postSettlement(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'payment',
    cash_account_id: x.cash, withholding_file_id: draft.id,
    allocations: [{ lot_id: payableId, amount: '1000.00' }],
  })), /غير معتمد/);
  await T(x.m, (t) => PUR.approveTaxFile(t, x.m, draft.id));
  await T(x.m, (t) => PUR.postSettlement(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'payment',
    cash_account_id: x.cash, withholding_file_id: draft.id,
    allocations: [{ lot_id: payableId, amount: '1000.00' }],
  }));
  assert.equal((await x.balance(await x.idOf('21405'))).credit, '50.00');
});

test('an as-of statement reads the allocation history, not only remaining_original', async () => {
  const x = await books('P39');
  const ship = await x.open('كشف');
  const inv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '800.00', metres: '80.00' }],
  }));
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
  const before = await T(x.m, (t) => PUR.asOfStatement(t, x.m, { party_id: x.supplier.id, date: '2026-06-10' }));
  assert.equal(before.carrying_base, '800.00');
  assert.equal(before.items[0].bucket, '0-30');
  await T(x.m, (t) => PUR.postPayment(t, x.m, {
    date: '2026-06-20', branch_id: x.branch.id, party_id: x.supplier.id, payable_id: payableId,
    amount: '500.00', cash_account_id: x.cash,
  }));
  const mid = await T(x.m, (t) => PUR.asOfStatement(t, x.m, { party_id: x.supplier.id, date: '2026-06-10' }));
  assert.equal(mid.carrying_base, '800.00');
  const after = await T(x.m, (t) => PUR.asOfStatement(t, x.m, { party_id: x.supplier.id, date: '2026-06-20' }));
  assert.equal(after.carrying_base, '300.00');
});

test('an unused advance cancels at its historical base', async () => {
  const x = await books('P40');
  const adv = await T(x.m, (t) => PUR.postAdvance(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, amount: '250.00', cash_account_id: x.cash,
  }));
  const advanceId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [adv.id]))).rows[0].id;
  await T(x.m, (t) => PUR.cancelAdvance(t, x.m, {
    date: '2026-06-08', branch_id: x.branch.id, party_id: x.supplier.id, advance_id: advanceId, cash_account_id: x.cash,
  }));
  assert.equal((await x.balance(await x.idOf('11401'))).debit, '0.00');
  const lots = await T(x.m, (t) => PUR.listLots(t, x.m, { party_id: x.supplier.id, kind: 'advance' }));
  assert.equal(lots.length, 0);
});

test('with the control rule off, shipments open in transit and an old «before control» one no longer blocks the invoice', async () => {
  FEATURES.control = false;
  try {
    const x = await books('P0C');
    const fresh = await x.open('جديدة', 'before_control');
    assert.equal(fresh.ownership, 'in_transit');
    await T(x.m, (t) => t.query(`update shipments set ownership = 'before_control' where id = $1`, [fresh.id]));
    const inv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
      date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: fresh.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }],
    }));
    assert.ok(inv.id);
    await assert.rejects(() => T(x.m, (t) => PUR.updateShipment(t, x.m, fresh.id, { ownership: 'before_control', ownership_reason: 'تجربة' })), /غير متاحة/);
  } finally { FEATURES.control = true; }
});

test('a cost on one item is for goods of this purchase: the shipment\'s items or this invoice\'s goods, not any fabric', async () => {
  const x = await books('P0D');
  const ship = await x.open('بضاعة أ');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }] }));
  // on the shipment: its own item takes the cost, another fabric is refused
  await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'direct', item_id: x.item.id, amount: '50.00' }] }));
  await assert.rejects(() => T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'direct', item_id: x.other.id, amount: '50.00' }] })), /ليس من بضاعة الشحنة/);
  // the same invoice bringing that fabric as goods makes it eligible
  await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.other.id, amount: '200.00', metres: '20.00' }, { kind: 'direct', item_id: x.other.id, amount: '20.00' }] }));
});

test('a draft allocation can be put aside: it leaves the lists, the approved one cannot', async () => {
  const x = await books('P0E');
  const ship = await x.open('مسودات');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }, { kind: 'goods', item_id: x.other.id, amount: '500.00', metres: '100.00' }, { kind: 'shared', amount: '150.00' }] }));
  const draft: any = await T(x.m, (t) => PUR.draftAllocation(t, x.m, { shipment_id: ship.id, method: 'metres' } as any));
  const approved: any = await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  await T(x.m, (t) => PUR.discardAllocation(t, x.m, draft.id));
  const read: any = await T(x.m, (t) => PUR.readShipment(t, x.m, ship.id));
  assert.deepEqual(read.allocations.map((a: any) => a.status), ['approved']);
  await assert.rejects(() => T(x.m, (t) => PUR.discardAllocation(t, x.m, approved.version_id ?? approved.id ?? read.allocations[0].id)), /المعتمدة/);
});

test('a distribution difference on a fully received item goes to an expense and clears the shipment', async () => {
  const x = await books('P0F');
  const ship = await x.open('فروقات');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }, { kind: 'shared', amount: '100.00' }] }));
  await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '100.00' }] } as any));
  assert.deepEqual((await T(x.m, (t) => PUR.shipmentResidues(t, x.m, ship.id))).rows, [], 'a clean receipt leaves nothing');
  // a cost left on the item after all its stock is in (as rounding between receipts would leave)
  await T(x.m, (t) => t.query('update item_caps set shared_base = shared_base + 37 where shipment_id = $1', [ship.id]));
  const left: any = await T(x.m, (t) => PUR.shipmentResidues(t, x.m, ship.id));
  assert.equal(left.total, '0.37');
  assert.equal((await T(x.m, (t) => PUR.closeChecklist(t, x.m, ship.id))).items.find((i: any) => i.key === 'clearing').ok, false);
  const posted: any = await T(x.m, (t) => PUR.expenseResidues(t, x.m, { shipment_id: ship.id, date: day, reason: 'تقريب' }));
  assert.equal(posted.amount, '0.37');
  const lines = (await T(x.m, (t) => t.query(
    `select d.code, l.debit::text, l.credit::text from journal_lines l join journal_entries e on e.id = l.entry_id join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where e.number = $1 and e.company_id = $2 order by d.code`, [posted.entry_number, x.m.companyId]))).rows;
  assert.deepEqual(lines.map((r: any) => [r.code, r.debit ?? '0.00', r.credit ?? '0.00']).map((r: any) => [r[0], Number(r[1]), Number(r[2])]), [['11701', 0, 0.37], ['57003', 0.37, 0]]);
  assert.deepEqual((await T(x.m, (t) => PUR.shipmentResidues(t, x.m, ship.id))).rows, []);
  assert.equal((await T(x.m, (t) => PUR.closeChecklist(t, x.m, ship.id))).items.find((i: any) => i.key === 'clearing').ok, true);
  await assert.rejects(() => T(x.m, (t) => PUR.expenseResidues(t, x.m, { shipment_id: ship.id, date: day })), /لا فروقات/);
});

test('with the received check off, closing does not ask for the quantity; the cost must still leave the shipment', async () => {
  FEATURES.receivedCheck = false;
  try {
    const x = await books('P0G');
    const ship = await x.open('بلا فحص كمية');
    await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }] }));
    await T(x.m, (t) => PUR.approveAllocation(t, x.m, { shipment_id: ship.id, method: 'financial' }));
    const list: any = await T(x.m, (t) => PUR.closeChecklist(t, x.m, ship.id));
    assert.ok(!list.items.some((i: any) => i.key === 'quantity'), 'no quantity item');
    await assert.rejects(() => T(x.m, (t) => PUR.closeShipment(t, x.m, ship.id)), /تكلفة غير مستلمة/);
  } finally { FEATURES.receivedCheck = true; }
});

test('approving from the screen receives what is open, so the shipment account clears at once', async () => {
  const x = await books('P0H');
  const ship = await x.open('استلام تلقائي');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, { date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '1000.00', metres: '100.00' }, { kind: 'goods', item_id: x.other.id, amount: '500.00', metres: '50.00' }, { kind: 'shared', amount: '150.00' }] }));
  const r: any = await T(x.m, (t) => PUR.approveAndReceive(t, x.m, { shipment_id: ship.id, method: 'financial' }));
  assert.equal(r.received.items, 2);
  const list: any = await T(x.m, (t) => PUR.closeChecklist(t, x.m, ship.id));
  assert.equal(list.items.find((i: any) => i.key === 'clearing').ok, true, 'nothing left on the shipment account');
  const caps = (await T(x.m, (t) => t.query('select item_id, metres::text, taken_metres::text from item_caps where shipment_id = $1 order by item_id', [ship.id]))).rows;
  assert.ok(caps.every((k: any) => k.metres === k.taken_metres), 'all of it received');
  await T(x.m, (t) => PUR.closeShipment(t, x.m, ship.id));
});
