// The review of 2026-10-22 (R01–R09): rolls out of step from exits posted before rolls followed them, each saved
// allocation version read from its own snapshot, scenario prices as the only reference revenue, supplier notes
// classified by the line they correct, entries resolved to the operation that owns them, the reversal of an isolated
// advance allocation, and the shipment reconciliation still readable after close.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_review_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-review-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx, adminPool } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const M = await import('../src/trader/masters.ts');
const P = await import('../src/trader/products.ts');
const U = await import('../src/trader/units.ts');
const SUP = await import('../src/trader/suppliers.ts');
const VAT = await import('../src/trader/vat.ts');
const PUR = await import('../src/trader/purchasing.ts');
const PO = await import('../src/trader/orders.ts');
const SAL = await import('../src/trader/sales.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = '2026-10-20';
const READY = { vat_status: 'registered' as const, address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } };

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

const FABRICS: [string, string, string][] = [['F101', 'أوكسفورد سماوي', '13.00'], ['F102', 'كتان بيج', '18.00']];

async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  await T(c, (t) => VAT.seedTaxes(t, c));
  const branch = (await T(c, (t) => t.query('select id, cash_account_id from branches where company_id = $1 order by id limit 1', [c.companyId]))).rows[0];
  const warehouse = (await T(c, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branch.id]))).rows[0].id as number;
  const vatS = (await T(c, (t) => t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]))).rows[0].id as number;
  const yard = (((await T(c, (t) => U.listUnits(t, c))) as any).rows as any[]).find((u) => u.key === 'yard');
  const sup: any = (await T(c, (t) => SUP.createSupplier(t, c, { reference: `${code}-SUP`, name: `مورد ${code}`, legal_name: `مؤسسة ${code}`, tax_number: '300000000000003', ...READY }))).card;
  const svc: any = (await T(c, (t) => SUP.createSupplier(t, c, { reference: `${code}-SVC`, name: `خدمات ${code}`, legal_name: `خدمات ${code}`, tax_number: '300000000000013', ...READY }))).card;
  const items: any[] = [];
  for (const [sku, name] of FABRICS) items.push(((await T(c, (t) => P.saveProduct(t, c, { sku: `${code}-${sku}`, name_ar: name, purchase_tax_id: vatS }))) as any).card);
  const moved = async (account: string) => (await T(c, (t) => t.query(
    `select coalesce(sum(l.debit - l.credit), 0)::numeric(20,2)::text as n from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where l.company_id = $1 and d.code = $2`, [c.companyId, account]))).rows[0].n as string;
  const tax = { definition_id: vatS, deductible_percent: '100', deductible_confirmed: true };
  return { c, branch: branch.id as number, warehouse, cash: branch.cash_account_id as number, vatS, yard, sup, svc, items, moved, tax };
}
type Books = Awaited<ReturnType<typeof books>>;

// an approved order of 100 yd of each fabric, billed whole on one invoice, on one shipment
async function billed(x: Books, ref: string) {
  const draft: any = await T(x.c, (t) => PO.saveOrder(t, x.c, { reference: ref, date: day, party_id: x.sup.id, branch_id: x.branch, currency: 'SAR',
    lines: FABRICS.map(([, , price], i) => ({ kind: 'fabric', item_id: x.items[i].id, unit_id: x.yard.id, quantity: '100', price, discount: '0', tax_definition_id: x.vatS })) }));
  const order: any = await T(x.c, (t) => PO.approveOrder(t, x.c, draft.order.id));
  const ship: any = await T(x.c, (t) => PUR.openShipment(t, x.c, { name: `${ref} شحنة`, branch_id: x.branch, party_id: x.sup.id, ownership: 'in_transit' }));
  await T(x.c, (t) => PO.linkOrderShipment(t, x.c, { order_id: order.order.id, shipment_id: ship.id }));
  const inv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, order_id: order.order.id, external_ref: `${ref}-INV`, tax: x.tax,
    lines: FABRICS.map(([, , price], i) => ({ kind: 'goods', item_id: x.items[i].id, unit_id: x.yard.id, quantity: '100', amount: (100 * Number(price)).toFixed(2), order_line_id: order.lines[i].id })) } as any));
  return { ship, inv };
}

// the state an exit posted before migration 0032 left: the stock went down, the rolls kept their length
async function forgetRollMoves(companyId: number) {
  const admin = adminPool(process.env.PG_DATABASE);
  try {
    const cl = await admin.connect();
    try {
      await cl.query('begin'); await cl.query('set local session_replication_role = replica');
      await cl.query(`delete from roll_moves where company_id = $1 and reason in ('sale','legacy_sale')`, [companyId]);
      await cl.query(`update rolls set remaining_length = original_length, status = 'available' where company_id = $1`, [companyId]);
      await cl.query('commit');
    } finally { cl.release(); }
  } finally { await admin.end(); }
}

describe('R01 — متبقي اللفات يطابق رصيد الصنف', () => {
  test('a historical exit is traced to its rolls once, with no stock, value or entry; later exits keep both in step', async () => {
    const x = await books('R01');
    const { ship } = await billed(x, 'R01-PO');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id,
      lines: [{ item_id: x.items[0].id, rolls: [{ metres: '45.72' }, { metres: '45.72' }] }] }));
    const customer: any = await T(x.c, (t) => M.createParty(t, x.c, { kind: 'customer', name: 'عميل R01',
      billing: { legalName: 'فرد', entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' } }));
    await T(x.c, (t) => SAL.postSale(t, x.c, { mode: 'direct', date: day, branch_id: x.branch, warehouse_id: x.warehouse, party_id: customer.id, item_id: x.items[0].id,
      invoice_type: 'simplified', metres: '9.144', net: '220.00', vat: '33.00' }));
    await forgetRollMoves(x.c.companyId);
    const stockValue = await x.moved('11301');

    const [g] = await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[0].id })) as any[];
    assert.deepEqual([g.received, g.rolls, g.available, g.stock, g.excess, g.out_of_step], ['91.44', '91.44', '91.44', '82.296', '9.144', true]);
    assert.deepEqual(g.exits.map((e: any) => [e.kind, e.metres, e.untracked]), [['issue', '9.144', '9.144']]);
    assert.deepEqual(g.suggested.map((p: any) => p.metres), ['9.144']);

    // a preview runs the same repair and keeps nothing
    await assert.rejects(T(x.c, async (t) => {
      const pv: any = await PUR.reconcileRolls(t, x.c, { item_id: x.items[0].id, warehouse_id: x.warehouse, reason: 'معاينة' });
      assert.deepEqual([pv.before.excess, pv.after.excess], ['9.144', '0.00']);
      throw new Error('rollback');
    }), /rollback/);
    assert.equal((await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[0].id })) as any[])[0].excess, '9.144');

    const done: any = await T(x.c, (t) => PUR.reconcileRolls(t, x.c, { item_id: x.items[0].id, warehouse_id: x.warehouse, reason: 'التقاط البيع', evidence: 'PK-1', request_id: 'R01-REPAIR' }));
    assert.deepEqual([done.reconciled, done.after.rolls, done.after.excess, done.rolls[0].exit_event], ['9.144', '82.296', '0.00', g.exits[0].event_id]);
    // the exit now reads as tracked; the same request answers what it did; nothing is left to repair twice
    const again: any = await T(x.c, (t) => PUR.reconcileRolls(t, x.c, { item_id: x.items[0].id, warehouse_id: x.warehouse, reason: 'التقاط البيع', request_id: 'R01-REPAIR' }));
    assert.deepEqual([again.replayed, again.reconciled], [true, '9.144']);
    await assert.rejects(T(x.c, (t) => PUR.reconcileRolls(t, x.c, { item_id: x.items[0].id, warehouse_id: x.warehouse, reason: 'مرة ثانية' })), /مطابقة للمخزون/);
    assert.equal((await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[0].id })) as any[])[0].out_of_step, false);
    assert.equal(await x.moved('11301'), stockValue);
    const rolls: any[] = await T(x.c, (t) => PUR.listRolls(t, x.c, { shipment_id: ship.id }));
    assert.deepEqual(rolls.map((r) => [r.original_length, r.remaining_length, r.available_length]).sort(), [['45.72', '36.576', '36.576'], ['45.72', '45.72', '45.72']]);

    // a hold keeps the metres owned but not available; a new exit moves rolls and stock by the same metres once
    const second = rolls.find((r) => r.remaining_length === '45.72');
    await T(x.c, (t) => PUR.setRollStatus(t, x.c, { roll_id: second.id, status: 'quarantine', reason: 'فحص' } as any));
    const held: any = (await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[0].id })) as any[])[0];
    assert.deepEqual([held.rolls, held.held, held.available, held.stock], ['82.296', '45.72', '36.576', '82.296']);
    await assert.rejects(T(x.c, (t) => SAL.postSale(t, x.c, { mode: 'direct', date: day, branch_id: x.branch, warehouse_id: x.warehouse, party_id: customer.id, item_id: x.items[0].id,
      invoice_type: 'simplified', metres: '40', net: '100.00', vat: '15.00' })), /معزولة/);
    await T(x.c, (t) => SAL.postSale(t, x.c, { mode: 'direct', date: day, branch_id: x.branch, warehouse_id: x.warehouse, party_id: customer.id, item_id: x.items[0].id,
      invoice_type: 'simplified', metres: '5', net: '100.00', vat: '15.00' }));
    const after: any = (await T(x.c, (t) => PUR.rollGaps(t, x.c, { item_id: x.items[0].id })) as any[])[0];
    assert.deepEqual([after.rolls, after.stock, after.out_of_step], ['77.296', '77.296', false]);
  });
});

describe('R02/R03/R07 — نسخ التوزيع والأسعار المرجعية', () => {
  test('a version keeps its metres and display roll count; units convert from it; scenario prices are the only revenue', async () => {
    const x = await books('R02');
    const { ship } = await billed(x, 'R02-PO');
    await T(x.c, (t) => PUR.postCashCost(t, x.c, { date: day, branch_id: x.branch, shipment_id: ship.id, cost_type: 'freight', scope: 'shared', reference: 'R02-F',
      amount: '30.00', cash_account_id: x.cash, description: 'نقل', eligibility_confirmed: true, not_previously_recorded_confirmed: true, no_recoverable_vat_confirmed: true } as any));
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial', display_rolls: { [x.items[0].id]: '1.5' } })), /عدد صحيح موجب/);
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial', display_rolls: { [x.items[0].id]: '0' } })), /عدد صحيح موجب/);
    const ok: any = await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial', display_rolls: { [x.items[0].id]: '2' } }));
    const cmp: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id, prices: [] }));
    const v = cmp.versions.find((r: any) => r.id === ok.id);
    const f101 = v.unit_costs.find((r: any) => r.item_id === x.items[0].id);
    const live = cmp.methods.find((m: any) => m.method === 'financial').rows.find((r: any) => r.item_id === x.items[0].id);
    // the saved column converts like the live one: metre, yard (cost per metre × 0.9144) and the documented roll count
    assert.deepEqual([f101.metres, f101.metres_source, f101.unit_cost, f101.unit_cost_yard], ['91.44', 'version', live.unit_cost, live.unit_cost_yard]);
    assert.equal(f101.display_rolls, 2);
    assert.equal(f101.roll_avg, (Math.round(Number(f101.landed) * 100 / 2) / 100).toFixed(2));
    const f102 = v.unit_costs.find((r: any) => r.item_id === x.items[1].id);
    assert.deepEqual([f102.display_rolls, f102.roll_avg], [null, null]);

    // R07: the screen's prices are the only R. With yard prices the ability method has R; once the screen sends no
    // price, the earlier R is not used behind the empty field
    const priced: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id,
      prices: [{ item_id: x.items[0].id, price: '22', unit: 'yard' }, { item_id: x.items[1].id, price: '30', unit: 'yard' }] }));
    const ab = priced.methods.find((m: any) => m.method === 'ability');
    assert.deepEqual([ab.available, ab.rows.map((r: any) => r.revenue)], [true, ['2200.00', '3000.00']]);
    const empty: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id, prices: [] }));
    const none = empty.methods.find((m: any) => m.method === 'ability');
    assert.equal(none.available, false);
    assert.match(none.reason, /سعر البيع المرجعي/);
    const one: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id, prices: [{ item_id: x.items[0].id, price: '22', unit: 'yard' }] }));
    assert.equal(one.methods.find((m: any) => m.method === 'margin').available, false);
    await assert.rejects(T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'ability', prices: [], policy_reason: 'سياسة' })), /سعر البيع المرجعي/);
    // per metre, R = metres × price
    const metre: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id,
      prices: [{ item_id: x.items[0].id, price: '24', unit: 'metre' }, { item_id: x.items[1].id, price: '33', unit: 'metre' }] }));
    assert.deepEqual(metre.methods.find((m: any) => m.method === 'ability').rows.map((r: any) => r.revenue), ['2194.56', '3017.52']);
  });
});

describe('R05 — تصنيف الإشعار حسب البند الذي يصححه', () => {
  test('a note on goods corrects P, a note on a direct cost corrects D; the note page names its invoice and lines', async () => {
    const x = await books('R05');
    const { ship, inv } = await billed(x, 'R05-PO');
    const svcInv: any = await T(x.c, (t) => PUR.postInvoice(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, shipment_id: ship.id, external_ref: 'R05-SVC', tax: x.tax,
      lines: [{ kind: 'direct', item_id: x.items[0].id, amount: '350.00' }] } as any));
    const before: any = await T(x.c, (t) => PUR.shipmentReconciliation(t, x.c, ship.id));
    assert.deepEqual([before.totals.goods, before.totals.direct], ['3100.00', '350.00']);
    const goodsNote: any = await T(x.c, (t) => PUR.postSupplierNote(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, kind: 'credit', amount: '1.00', vat: '0.15',
      source_document_id: inv.id, scope: 'price', external_ref: 'R05-CN01' } as any));
    await T(x.c, (t) => PUR.postSupplierNote(t, x.c, { date: day, branch_id: x.branch, party_id: x.svc.id, kind: 'credit', amount: '10.00', vat: '1.50',
      source_document_id: svcInv.id, scope: 'price', external_ref: 'R05-CN02' } as any));
    const rec: any = await T(x.c, (t) => PUR.shipmentReconciliation(t, x.c, ship.id));
    assert.deepEqual([rec.totals.goods, rec.totals.direct, rec.totals.eligible], ['3099.00', '340.00', '3439.00']);
    assert.deepEqual(rec.corrections.map((k: any) => [k.goods, k.direct]), [['-1.00', '0.00'], ['0.00', '-10.00']]);
    const cmp: any = await T(x.c, (t) => PUR.compareAllocations(t, x.c, { shipment_id: ship.id }));
    // the price note on the two-line goods invoice spreads over its lines by their net (0.42 / 0.58), all of it P
    assert.deepEqual(cmp.items.map((i: any) => [i.purchase, i.direct_cost]), [['1299.58', '340.00'], ['1799.42', '0.00']]);
    const page: any = await T(x.c, (t) => PUR.readDocument(t, x.c, goodsNote.id));
    assert.deepEqual([page.note.source.id, page.note.items.map((i: any) => i.component), page.note.net, page.note.supplier_total, page.note.deductible_vat],
      [inv.id, ['goods', 'goods'], '1.00', '1.15', '0.15']);
    assert.ok(page.note.source_lines.every((l: any) => l.kind === 'goods'));
  });
});

describe('R06 — مصدر القيد ومسار تصحيحه', () => {
  test('each entry names its operation; an isolated advance allocation reverses advance and payable only', async () => {
    const x = await books('R06');
    const { ship, inv } = await billed(x, 'R06-PO');
    await T(x.c, (t) => PUR.approveAllocation(t, x.c, { shipment_id: ship.id, method: 'financial' }));
    const rc: any = await T(x.c, (t) => PUR.postReceipt(t, x.c, { date: day, warehouse_id: x.warehouse, shipment_id: ship.id, lines: [{ item_id: x.items[0].id, rolls: [{ metres: '91.44' }] }] }));
    const adv: any = await T(x.c, (t) => PUR.postAdvance(t, x.c, { date: day, branch_id: x.branch, party_id: x.sup.id, amount: '20.00', cash_account_id: x.cash } as any));
    const lot = async (docId: number) => (await T(x.c, (t) => t.query('select id, remaining_original::text as r from supplier_open where document_id = $1', [docId]))).rows[0];
    const advLot = await lot(adv.id), apLot = await lot(inv.id);
    const applied: any = await T(x.c, (t) => PUR.applyAdvance(t, x.c, { date: day, branch_id: x.branch, advance_id: advLot.id, payable_id: apLot.id, amount: '12.00' } as any));
    const source = async (doc: any) => (await T(x.c, (t) => J.readEntry(t, x.c, doc.entry_id)) as any).source;
    assert.deepEqual([(await source(inv)).kind, (await source(rc)).kind, (await source(rc)).shipment_id, (await source(adv)).id, (await source(applied)).kind],
      ['invoice', 'receipt', ship.id, adv.id, 'apply_advance']);
    const bank = (await T(x.c, (t) => t.query(`select account_id from account_definitions where company_id = $1 and code = '111201' and valid_to is null`, [x.c.companyId]))).rows[0].account_id;
    const manual: any = await T(x.c, (t) => J.postEntry(t, x.c, { date: day, description: 'يدوي', purpose: 'normal', lines: [
      { account_id: bank, debit: '5.00' }, { account_id: x.cash, credit: '5.00' }] } as any));
    assert.equal((await T(x.c, (t) => J.readEntry(t, x.c, manual.id)) as any).source, null);

    const cash = await x.moved('111101'), stock = await x.moved('11301'), vat = await x.moved('11501');
    await assert.rejects(T(x.c, (t) => PUR.reverseApplication(t, x.c, inv.id, { reason: 'خطأ' })), /تخصيص مقدم أو مقاصة/);
    await assert.rejects(T(x.c, (t) => PUR.reverseApplication(t, x.c, applied.id, {})), /سبب/);
    const rev: any = await T(x.c, (t) => PUR.reverseApplication(t, x.c, applied.id, { reason: 'خصص على فاتورة خطأ', date: day }));
    assert.ok(rev.entry_number);
    assert.deepEqual([(await lot(adv.id)).r, (await lot(inv.id)).r], ['2000', apLot.r]);
    assert.deepEqual([await x.moved('111101'), await x.moved('11301'), await x.moved('11501'), await x.moved('11401')], [cash, stock, vat, '20.00']);
    await assert.rejects(T(x.c, (t) => PUR.reverseApplication(t, x.c, applied.id, { reason: 'مرة ثانية' })), /معكوس سابقًا/);
    // the reversal's own entry resolves to the reversal document
    const revEntry = (await T(x.c, (t) => t.query(`select id from journal_entries where company_id = $1 and reference = $2`, [x.c.companyId, `reversal:${rev.number}`]))).rows[0].id;
    assert.equal((await T(x.c, (t) => J.readEntry(t, x.c, revEntry)) as any).source.role, 'reversal');
  });
});

describe('R09 — مطابقة الشحنة بعد الإقفال', () => {
  test('the reconciliation reads a closed shipment without a lock or a write', async () => {
    const x = await books('R09');
    const { ship } = await billed(x, 'R09-PO');
    await T(x.c, (t) => t.query('update shipments set closed = true where id = $1', [ship.id]));
    const rec: any = await T(x.c, (t) => PUR.shipmentReconciliation(t, x.c, ship.id));
    assert.deepEqual([rec.shipment.closed, rec.totals.goods], [true, '3100.00']);
  });
});
