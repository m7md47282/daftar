// Units and pricing units (handoff step 1 of 4): the catalog, the item's fabric unit profile, exact conversions
// (§8 figures), protection once used, and the purchase line's unit snapshot. Server side of U-01..U-20.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_units_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-units-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const M = await import('../src/trader/masters.ts');
const U = await import('../src/trader/units.ts');
const SUP = await import('../src/trader/suppliers.ts');
const PUR = await import('../src/trader/purchasing.ts');
const PO = await import('../src/trader/orders.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tpl = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return c;
}
const units = async (c: Ctx) => (await T(c, (t) => U.listUnits(t, c)) as any).rows as any[];
const byKey = async (c: Ctx, k: string) => (await units(c)).find((u) => u.key === k);
const item = (c: Ctx, code = 'F1') => T(c, (t) => M.saveItem(t, c, { code, name_ar: `قماش ${code}`, units: [{ name: 'متر', factor: 1, is_default: true }] }));

describe('الوحدات ووحدات التسعير', () => {
  test('U-01/05 a company starts with metre, yard and roll; nothing else is created and a second reference is refused', async () => {
    const c = await company('UN1');
    const list = await units(c);
    assert.deepEqual(list.map((u) => [u.key, u.code, u.conversion, u.factor, u.decimals, u.active]), [
      ['metre', 'M', 'base', '1', 3, true], ['yard', 'YD', 'fixed', '0.9144', 3, true], ['roll', 'ROLL', 'variable', null, 0, true]]);
    await units(c);
    assert.equal((await units(c)).length, 3, 'reading again adds nothing');
    await assert.rejects(T(c, (t) => U.createUnit(t, c, { code: 'M2', name_ar: 'متر ثان', conversion: 'base' })), /مرجعية ثانية/);
  });

  test('U-02/03/04 a unit without reason or description; code unique in any case; name and places and factor checked', async () => {
    const c = await company('UN2');
    const cm: any = await T(c, (t) => U.createUnit(t, c, { code: 'CM', name_ar: 'سنتيمتر', factor: '0.01', decimals: 1 }));
    assert.deepEqual([cm.unit.code, cm.unit.factor, cm.unit.version, cm.unit.description, cm.unit.key.startsWith('unit-')], ['CM', '0.01', 1, null, true]);
    const renamed: any = await T(c, (t) => U.updateUnit(t, c, cm.unit.id, { name_ar: 'سم', version: 1 }));
    assert.deepEqual([renamed.unit.name_ar, renamed.unit.version], ['سم', 2]);
    const log = (await T(c, (t) => t.query(`select before->>'name_ar' as b, after->>'name_ar' as a, user_id from audit_log where entity = 'unit' and action = 'unit.update'`))).rows[0];
    assert.deepEqual([log.b, log.a, log.user_id], ['سنتيمتر', 'سم', c.userId]);
    const no = (input: any, re: RegExp) => assert.rejects(T(c, (t) => U.createUnit(t, c, { name_ar: 'وحدة', factor: '1', ...input })), re);
    await no({ code: 'cm' }, /مستخدم/);
    await no({ code: 'X1', name_ar: '  ' }, /اسم الوحدة/);
    await no({ code: 'X2', decimals: 4 }, /دقة الكمية/);
    await no({ code: '-X' }, /الرمز/);
    await no({ code: 'X3', factor: '' }, /أدخل/);
    await no({ code: 'X4', factor: '0' }, /أكبر من صفر/);
    await no({ code: 'X5', factor: '-1' }, /رقم واضح/);
    await no({ code: 'X6', factor: '1e2' }, /رقم واضح/);
    await no({ code: 'X7', factor: '0.123456789' }, /8 منازل/);
    await no({ code: 'X8', factor: '1,000' }, /رقم واضح/);
    const ok: any = await T(c, (t) => U.createUnit(t, c, { code: 'FT', name_ar: 'قدم', factor: '٠٫٣٠٤٨' }));
    assert.equal(ok.unit.factor, '0.3048');
  });

  test('U-06/07/08 exact conversions: 100 yd = 91.44 m, 1 yd = 0.9144 m, 100 cm = 1 m; quantities read Arabic digits; rolls are whole', () => {
    assert.equal(U.toMetres('100', '0.9144'), '91.44');
    assert.equal(U.toMetres('1', '0.9144'), '0.9144');
    assert.equal(U.toMetres('100', '0.01'), '1');
    assert.equal(U.toMetres('١٠٠', '0.9144'), '91.44');
    assert.equal(U.toMetres('۲٫۵', '0.9144'), '2.286');
    assert.throws(() => U.toMetres('1,000', '0.9144'), /فواصل/);
    assert.throws(() => U.toMetres('1e3', '0.9144'), /صيغة أسية/);
    assert.throws(() => U.readDecimal('2.5', 'q', 'عدد اللفات', { places: 0 }), /عدد صحيح/);
    assert.throws(() => U.readDecimal('2.0', 'q', 'عدد اللفات', { places: 0 }), /عدد صحيح/);
    assert.throws(() => U.readDecimal('1.2345', 'q', 'الكمية', { places: 3 }), /3 منازل/);
    assert.throws(() => U.readDecimal('1234567890123', 'q', 'الكمية', { places: 3 }), /12/);
  });

  test('U-05/13 the metre and the yard are protected; a used unit keeps its structure but can be renamed or stopped', async () => {
    const c = await company('UN3');
    const metre = await byKey(c, 'metre'), yard = await byKey(c, 'yard');
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, metre.id, { factor: '2', version: metre.version })), /المتر مرجع ثابت/);
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, metre.id, { active: false, version: metre.version })), /نشطًا دائمًا/);
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, yard.id, { factor: '0.91', version: yard.version })), /0.9144/);
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, yard.id, { code: 'YRD', name_ar: 'ياردة', version: yard.version })), /ثابت/);
    const cm: any = await T(c, (t) => U.createUnit(t, c, { code: 'CM', name_ar: 'سنتيمتر', factor: '0.1' }));
    // unused: the factor can still be corrected
    const fixed: any = await T(c, (t) => U.updateUnit(t, c, cm.unit.id, { factor: '0.01', version: 1 }));
    assert.equal(fixed.unit.factor, '0.01');
    const it = await item(c);
    const p: any = await T(c, (t) => U.itemUnitProfile(t, c, it.id));
    await T(c, (t) => U.saveItemUnitProfile(t, c, it.id, { ...p, allowed_unit_ids: [...p.allowed_unit_ids, cm.unit.id], version: 0 }));
    // once allowed by an item it is used; removing it from the item does not lift the protection
    const p2: any = await T(c, (t) => U.itemUnitProfile(t, c, it.id));
    await T(c, (t) => U.saveItemUnitProfile(t, c, it.id, { ...p2, allowed_unit_ids: p.allowed_unit_ids, version: p2.version }));
    const cur: any = await T(c, (t) => U.readUnit(t, c, cm.unit.id));
    assert.equal(cur.protected, true);
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, cm.unit.id, { factor: '0.02', version: cur.unit.version })), /مستخدمة/);
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, cm.unit.id, { decimals: 2, version: cur.unit.version })), /مستخدمة/);
    const ok: any = await T(c, (t) => U.updateUnit(t, c, cm.unit.id, { name_ar: 'سنتي', description: 'جزء من المتر', active: false, version: cur.unit.version }));
    assert.deepEqual([ok.unit.name_ar, ok.unit.active, ok.unit.factor], ['سنتي', false, '0.01']);
  });

  test('U-09/10 item profiles: a new unit is offered but not added to items; the metre is required; defaults must be allowed and active', async () => {
    const c = await company('UN4');
    const a = await item(c, 'A'), b = await item(c, 'B');
    const fresh: any = await T(c, (t) => U.itemUnitProfile(t, c, a.id));
    const metre = await byKey(c, 'metre'), yard = await byKey(c, 'yard'), roll = await byKey(c, 'roll');
    assert.deepEqual([fresh.saved, fresh.allowed_unit_ids, fresh.purchase_unit_id, fresh.wholesale_unit_id, fresh.retail_unit_id],
      [false, [metre.id, yard.id, roll.id], yard.id, yard.id, metre.id]);
    const cm: any = await T(c, (t) => U.createUnit(t, c, { code: 'CM', name_ar: 'سنتيمتر', factor: '0.01' }));
    const saved: any = await T(c, (t) => U.saveItemUnitProfile(t, c, a.id, { allowed_unit_ids: [metre.id, yard.id, cm.unit.id], purchase_unit_id: yard.id, wholesale_unit_id: yard.id, retail_unit_id: cm.unit.id, version: 0 }));
    assert.equal(saved.version, 1);
    assert.ok(!(await T(c, (t) => U.itemUnitProfile(t, c, b.id)) as any).allowed_unit_ids.includes(cm.unit.id), 'not added to other items');
    const no = (input: any, re: RegExp) => assert.rejects(T(c, (t) => U.saveItemUnitProfile(t, c, b.id, { allowed_unit_ids: [metre.id, yard.id], purchase_unit_id: yard.id, wholesale_unit_id: yard.id, retail_unit_id: metre.id, version: 0, ...input })), re);
    await no({ allowed_unit_ids: [yard.id] }, /المتر مرجع القماش/);
    await no({ retail_unit_id: roll.id }, /وحدة بيع التجزئة/);
    await assert.rejects(T(c, (t) => U.saveItemUnitProfile(t, c, a.id, { allowed_unit_ids: [metre.id], purchase_unit_id: metre.id, wholesale_unit_id: metre.id, retail_unit_id: metre.id, version: 0 })), /جلسة أخرى/);
    // a stopped unit: the yard default falls back to the metre for an item not set up, and a stopped unit cannot be saved as allowed
    await T(c, (t) => U.updateUnit(t, c, yard.id, { active: false, version: yard.version }));
    const fb: any = await T(c, (t) => U.itemUnitProfile(t, c, b.id));
    assert.deepEqual([fb.allowed_unit_ids.includes(yard.id), fb.wholesale_unit_id], [false, metre.id]);
    const stale: any = await T(c, (t) => U.itemUnitProfile(t, c, a.id));
    assert.deepEqual(stale.stopped, [yard.id], 'a saved profile shows its stopped unit for review');
    await assert.rejects(T(c, (t) => U.saveItemUnitProfile(t, c, a.id, { ...stale, version: stale.version })), /موقوفة/);
  });

  test('a purchase invoice fills itself in: the supplier\'s currency and days, the item\'s purchase unit and this supplier\'s last price for it', async () => {
    const c = await company('UN9');
    const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    const it = await item(c);
    const sup: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد', terms_mode: 'custom', terms_days: 30 }));
    const other: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND002', name: 'مورد آخر' }));
    const yard = await byKey(c, 'yard');
    const p: any = await T(c, (t) => U.itemUnitProfile(t, c, it.id));
    await T(c, (t) => U.saveItemUnitProfile(t, c, it.id, { ...p, purchase_unit_id: yard.id, version: 0 }));
    const s: any = await T(c, (t) => PO.supplierDefaults(t, c, { party_id: sup.card.id }));
    assert.deepEqual([s.currency, s.scope, s.terms_days, s.terms_source], ['SAR', 'local', 30, 'supplier']);
    const first: any = await T(c, (t) => PO.lineDefaults(t, c, { item_id: it.id, party_id: sup.card.id, currency: 'SAR' }));
    assert.equal(first.unit_id, yard.id, 'the purchase unit');
    assert.equal(first.source, null, 'nothing bought yet and no card price');
    assert.ok(first.units.some((u: any) => u.key === 'yard' && Number(u.factor) === 0.9144), 'the metres a yard makes');
    const ship = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش', party_id: sup.card.id, branch_id: branch.id, ownership: 'in_transit' }));
    await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: it.id, unit_id: yard.id, quantity: '200', amount: '4572.00' }] } as any));
    const again: any = await T(c, (t) => PO.lineDefaults(t, c, { item_id: it.id, party_id: sup.card.id, currency: 'SAR' }));
    assert.deepEqual([again.price, again.source, again.last.date], ['22.86', 'last', '2026-10-18']);
    // asked in metres: the yard price converted by length (22.86 a yard is 25.00 a metre)
    const metre = await byKey(c, 'metre');
    const inMetres: any = await T(c, (t) => PO.lineDefaults(t, c, { item_id: it.id, unit_id: metre.id, party_id: sup.card.id, currency: 'SAR' }));
    assert.deepEqual([inMetres.price, inMetres.source, inMetres.converted], ['25.00', 'last', yard.name_ar]);
    // another supplier, or another currency, does not get this supplier's price
    assert.equal((await T(c, (t) => PO.lineDefaults(t, c, { item_id: it.id, party_id: other.card.id, currency: 'SAR' })) as any).source, null);
    assert.equal((await T(c, (t) => PO.lineDefaults(t, c, { item_id: it.id, party_id: sup.card.id, currency: 'USD' })) as any).source, null);
  });

  test('a purchase with no shipment can put its goods straight into stock, in one step', async () => {
    const c = await company('UN10');
    const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    const it = await item(c);
    const sup: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد' }));
    const yard = await byKey(c, 'yard');
    const p: any = await T(c, (t) => U.itemUnitProfile(t, c, it.id));
    await T(c, (t) => U.saveItemUnitProfile(t, c, it.id, { ...p, version: 0 }));
    const body = { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, external_ref: 'S-1', receive_now: true, request_id: 'direct-1',
      lines: [{ kind: 'goods', item_id: it.id, unit_id: yard.id, quantity: '100', amount: '1000.00' }] };
    // without it, goods still need a shipment
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { ...body, receive_now: false, request_id: undefined } as any)), /شحنة/);
    const inv: any = await T(c, (t) => PUR.postInvoice(t, c, body as any));
    assert.ok(inv.shipment_id && inv.received_into, 'its own shipment, received');
    const stock = (await T(c, (t) => t.query('select coalesce(sum(qty), 0)::text as q from stock_events where item_id = $1', [it.id]))).rows[0].q;
    const line = (await T(c, (t) => t.query('select metres::text from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0].metres;
    assert.equal(stock, line, 'the invoice\'s metres are in stock');
    const ship = (await T(c, (t) => t.query('select ownership, name from shipments where id = $1', [inv.shipment_id]))).rows[0];
    assert.deepEqual([ship.ownership, ship.name], ['received', 'شراء مباشر — S-1']);
    // the same request again is the same invoice, received once
    const again: any = await T(c, (t) => PUR.postInvoice(t, c, body as any));
    assert.equal(again.id, inv.id);
    assert.equal((await T(c, (t) => t.query('select coalesce(sum(qty), 0)::text as q from stock_events where item_id = $1', [it.id]))).rows[0].q, line);
  });

  test('U-11/12/17/18 a purchase line in yards keeps quantity, price and an exact snapshot; posts the metres; later changes do not rewrite it', async () => {
    const c = await company('UN5');
    const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
    const it = await item(c);
    const sup: any = await T(c, (t) => SUP.createSupplier(t, c, { reference: 'VND001', name: 'مورد' }));
    const yard = await byKey(c, 'yard'), roll = await byKey(c, 'roll');
    const counts = async () => (await T(c, (t) => t.query(`select (select count(*) from journal_entries)::int as e, (select count(*) from stock_events)::int as s`))).rows[0];
    const before = await counts();
    const p: any = await T(c, (t) => U.itemUnitProfile(t, c, it.id));
    await T(c, (t) => U.saveItemUnitProfile(t, c, it.id, { ...p, version: 0 }));
    assert.deepEqual(await counts(), before, 'saving units posts nothing');
    const ship = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش', party_id: sup.card.id, branch_id: branch.id, ownership: 'in_transit' }));
    const inv: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship.id,
      lines: [{ kind: 'goods', item_id: it.id, unit_id: yard.id, quantity: '100', amount: '1000.00' }] } as any));
    const line = (await T(c, (t) => t.query('select metres::text, pricing_unit, unit_snapshot from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0];
    assert.deepEqual([line.metres, line.pricing_unit, line.unit_snapshot.quantity, line.unit_snapshot.metres, line.unit_snapshot.unit.code], ['914400', 'metre', '100', '91.44', 'YD']);
    // one yard: the engine keeps 0.91 m, the snapshot keeps 0.9144 exactly
    const ship2 = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش2', party_id: sup.card.id, branch_id: branch.id, ownership: 'in_transit' }));
    const one: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship2.id,
      lines: [{ kind: 'goods', item_id: it.id, unit_id: yard.id, quantity: '1', amount: '10.00' }] } as any));
    const l1 = (await T(c, (t) => t.query('select metres::text, unit_snapshot from purchasing_document_lines where document_id = $1', [one.id]))).rows[0];
    // the engine keeps metre ten-thousandths: one yard posts exactly 0.9144 m (it was rounded to 0.91 before)
    assert.deepEqual([l1.metres, l1.unit_snapshot.metres, l1.unit_snapshot.engine_metres], ['9144', '0.9144', '0.9144']);
    // three rolls: a count, no invented length
    const ship3 = await T(c, (t) => PUR.openShipment(t, c, { name: 'ش3', party_id: sup.card.id, branch_id: branch.id, ownership: 'in_transit' }));
    const rolls: any = await T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship3.id,
      lines: [{ kind: 'goods', item_id: it.id, unit_id: roll.id, quantity: '3', amount: '600.00' }] } as any));
    const lr = (await T(c, (t) => t.query('select metres::text, rolls, pricing_unit, unit_snapshot from purchasing_document_lines where document_id = $1', [rolls.id]))).rows[0];
    assert.deepEqual([lr.metres, lr.rolls, lr.pricing_unit, lr.unit_snapshot.metres], ['0', 3, 'roll', null]);
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship3.id,
      lines: [{ kind: 'goods', item_id: it.id, unit_id: roll.id, quantity: '2.5', amount: '1.00' }] } as any)), /عدد صحيح/);
    // rename and stop the yard: the old line still says ياردة; new lines in yards are refused
    const y: any = await T(c, (t) => U.readUnit(t, c, yard.id));
    await T(c, (t) => U.updateUnit(t, c, yard.id, { name_ar: 'يارد', active: false, version: y.unit.version }));
    const again = (await T(c, (t) => t.query('select unit_snapshot from purchasing_document_lines where document_id = $1', [inv.id]))).rows[0];
    assert.equal(again.unit_snapshot.unit.name_ar, 'ياردة');
    await assert.rejects(T(c, (t) => PUR.postInvoice(t, c, { date: '2026-10-18', branch_id: branch.id, party_id: sup.card.id, shipment_id: ship3.id,
      lines: [{ kind: 'goods', item_id: it.id, unit_id: yard.id, quantity: '5', amount: '50.00' }] } as any)), /موقوفة|غير مسموحة/);
    const use: any = await T(c, (t) => U.readUnit(t, c, yard.id));
    assert.ok(use.usage.documents >= 2 && use.protected);
  });

  test('U-14/16 a stale version is refused without a partial write; rights and company bounds are enforced', async () => {
    const c = await company('UN6');
    const other = await company('UN6B');
    const cm: any = await T(c, (t) => U.createUnit(t, c, { code: 'CM', name_ar: 'سنتيمتر', factor: '0.01' }));
    await T(c, (t) => U.updateUnit(t, c, cm.unit.id, { name_ar: 'أ', version: 1 }));
    await assert.rejects(T(c, (t) => U.updateUnit(t, c, cm.unit.id, { name_ar: 'ب', version: 1 })), /أعد قراءة/);
    assert.equal((await T(c, (t) => U.readUnit(t, c, cm.unit.id)) as any).unit.name_ar, 'أ');
    const viewer: Ctx = { ...c, role: 'employee', grants: ['view'] };
    await T(viewer, (t) => U.listUnits(t, viewer));
    await assert.rejects(T(viewer, (t) => U.createUnit(t, viewer, { code: 'Z', name_ar: 'z', factor: '1' })), /صلاحية/);
    await assert.rejects(T(viewer, (t) => U.updateUnit(t, viewer, cm.unit.id, { name_ar: 'z', version: 2 })), /صلاحية/);
    await assert.rejects(T(other, (t) => U.readUnit(t, other, cm.unit.id)), /غير موجودة/);
    const none: Ctx = { ...c, role: 'employee', grants: [] };
    await assert.rejects(T(none, (t) => U.listUnits(t, none)), /صلاحية/);
  });
});
