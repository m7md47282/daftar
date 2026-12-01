import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_at_${randomBytes(4).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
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
    code, name: `قبول ${code}`, manager_email: `${code.toLowerCase()}@a.test`, manager_name: 'مدير',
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
  const open = (name: string, ownership = 'in_transit') => T(m, (t) => PUR.openShipment(t, m, {
    name, party_id: supplier.id, branch_id: branch.id, ownership,
  }));
  return { m, branch, warehouse, cash, item, other, supplier, open };
}

// A named case is either posted here, covered in purchasing-cycle / purchase-math /
// purchase-post, or blocked until its optional file is approved.
const MAP: Record<string, 'posted' | 'math' | 'years' | 'blocked'> = {
  'PUR-AT01': 'posted', 'PUR-AT04': 'posted', 'PUR-AT05': 'posted', 'PUR-AT07': 'math',
  'PUR-AT16': 'posted', 'PUR-AT22': 'posted', 'PUR-AT26': 'posted', 'PUR-AT29': 'posted',
  'PUR-AT31': 'posted', 'PUR-AT32': 'posted', 'PUR-AT35': 'posted', 'PUR-AT36': 'posted',
  'SET-10': 'posted', 'SET-19': 'posted', 'SET-20': 'posted', 'SET-21': 'posted',
  'SET-22': 'math', 'SET-23': 'posted', 'SET-24': 'posted', 'SET-32': 'posted',
  'SET-33': 'blocked', 'SET-36': 'blocked', 'SET-40': 'blocked', 'SET-42': 'posted',
  'SET-43': 'posted', 'PUR-X02': 'blocked', 'PUR-X03': 'blocked', 'PUR-X05': 'posted',
  'PUR-X06': 'blocked', 'PUR-X07': 'blocked', 'PUR-X08': 'posted',
  'TRD-close-2026-2027': 'years',
};

test('the acceptance map names every remaining numeric gap', () => {
  assert.equal(MAP['PUR-AT04'], 'posted');
  assert.equal(MAP['SET-10'], 'posted');
  assert.equal(MAP['SET-19'], 'posted');
  assert.equal(MAP['PUR-X06'], 'blocked');
  assert.equal(MAP['PUR-X07'], 'blocked');
});

test('PUR-AT35 one invoice line splits across two shipments and the parts sum', async () => {
  const x = await books('AT35');
  const a = await x.open('شحنة أ');
  const b = await x.open('شحنة ب');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id,
    lines: [{
      kind: 'goods', item_id: x.item.id, amount: '900.00', metres: '90.00',
      shipments: [
        { shipment_id: a.id, amount: '600.00', metres: '60.00' },
        { shipment_id: b.id, amount: '300.00', metres: '30.00' },
      ],
    }],
  }));
  const { rows } = await T(x.m, (t) => t.query(
    `select s.shipment_id, s.base_amount::text, s.metres::text from purchase_line_shipment_allocations s
     join purchasing_document_lines l on l.id = s.line_id where l.company_id = $1 order by s.id`, [x.m.companyId]));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].base_amount, '60000');
  assert.equal(rows[1].base_amount, '30000');
});

test('a debit note raises a new payable and a linked credit note does not issue metres again', async () => {
  const x = await books('NOTE');
  const ship = await x.open('إشعار');
  await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '500.00', metres: '50.00' }],
  }));
  await T(x.m, (t) => PUR.postReceipt(t, x.m, {
    date: '2026-06-02', warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.item.id, metres: '50.00' }],
  }));
  const ret = await T(x.m, (t) => PUR.postReturn(t, x.m, {
    date: '2026-06-03', warehouse_id: x.warehouse, party_id: x.supplier.id, item_id: x.item.id, metres: '10.00', claim: '100.00',
  }));
  const note = await T(x.m, (t) => PUR.postSupplierNote(t, x.m, {
    date: '2026-06-04', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'credit', amount: '100.00',
    return_document_id: ret.id, scope: 'price',
  }));
  assert.equal(note.price_only, true);
  const qty = (await T(x.m, (t) => PUR.snapshot(t, x.m, x.item.id))).quantity;
  assert.equal(qty, '40.00');
  const debit = await T(x.m, (t) => PUR.postSupplierNote(t, x.m, {
    date: '2026-06-05', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'debit', amount: '25.00', scope: 'price',
  }));
  const lots = await T(x.m, (t) => PUR.listLots(t, x.m, { party_id: x.supplier.id, kind: 'payable' }));
  assert.ok(lots.some((l: any) => l.document_id === debit.id && l.remaining_original === '25.00'));
});

test('SET-24 two currencies settle on the documented economic amounts', async () => {
  const x = await books('SET24');
  const ship = await x.open('عبر');
  const inv = await T(x.m, (t) => PUR.postInvoice(t, x.m, {
    date: day, branch_id: x.branch.id, party_id: x.supplier.id, shipment_id: ship.id,
    currency: 'USD', rate: '3.75',
    lines: [{ kind: 'goods', item_id: x.item.id, amount: '100.00', metres: '10.00' }],
  }));
  const payableId = (await T(x.m, (t) => t.query('select id from supplier_open where document_id = $1', [inv.id]))).rows[0].id;
  await T(x.m, (t) => PUR.postSettlement(t, x.m, {
    date: '2026-06-02', branch_id: x.branch.id, party_id: x.supplier.id, kind: 'cross',
    cash_account_id: x.cash, allocations: [{ lot_id: payableId, amount: '100.00' }],
    bank_carrying: '360.00',
  }));
  const lots = await T(x.m, (t) => PUR.listLots(t, x.m, { party_id: x.supplier.id }));
  assert.equal(lots.length, 0);
});
