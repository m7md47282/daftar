// A shipment groups many invoices and shows their total as its costs. It never posts or moves stock.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_cargo_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-cargo-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { fabricTemplateContent } = await import('../src/core/template-fabric.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const M = await import('../src/trader/masters.ts');
const INV = await import('../src/trader/invoices.ts');
const CG = await import('../src/trader/cargo.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tplId = (await platformTx((t) => TP.publishTemplate(t, adminId, fabricTemplateContent()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string): Promise<Ctx> {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: `مدير ${code}`, seat_limit: 2 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const m: Ctx = { userId: user_id, userName: `مدير ${code}`, companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(m, (t) => TP.applyTemplate(t, { ...m, userId: adminId, role: 'platform' }, tplId, '2026-01-01', true));
  await T(m, (t) => F.createYear(t, m, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return m;
}

describe('الشحنات — فواتير متعددة وتكاليفها', () => {
  test('CG-01 one shipment holds the goods and freight invoices and totals them as its costs', async () => {
    const c = await company('CG1');
    const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
    const fabric = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مصنع الأقمشة' }));
    const carrier = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'شركة الشحن' }));
    const cus = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل' }));
    const crepe = await T(c, (t) => M.saveItem(t, c, { code: 'CRP', name_ar: 'كريب', base_unit: 'متر', vat_rate_pct: 15, units: [{ name: 'متر', factor: 1, price: 21, is_default: true }] }));
    const freight = await T(c, (t) => M.saveItem(t, c, { code: 'FRT', name_ar: 'أجور شحن', base_unit: 'خدمة', vat_rate_pct: 15, units: [{ name: 'خدمة', factor: 1, price: 0, is_default: true }] }));
    const doc = (i: any) => T(c, (t) => INV.createInvoice(t, c, { branch_id: branch.id, date: '2026-03-01', payment_method: 'credit', ...i }));
    // 100 m × 13.00 = 1,300.00 + VAT 195.00; freight 200.00 + VAT 30.00 from a different supplier
    const goods = await doc({ kind: 'purchase', party_id: fabric.id, lines: [{ item_id: crepe.id, qty: 100, price: '13' }] });
    const fr = await doc({ kind: 'purchase', party_id: carrier.id, lines: [{ item_id: freight.id, qty: 1, price: '200' }] });
    const sale = await doc({ kind: 'sale', party_id: cus.id, lines: [{ item_id: crepe.id, qty: 5 }] });

    const s1 = await T(c, (t) => CG.createCargo(t, c, { direction: 'purchase', party_id: fabric.id, invoice_id: goods.id, carrier: 'بحري' }));
    assert.equal(s1.status, 'open');
    const entriesBefore = Number((await T(c, (t) => t.query('select count(*) from journal_entries'))).rows[0].count);
    const linked = await T(c, (t) => CG.linkCargo(t, c, s1.id, { invoice_id: fr.id }));
    assert.equal(linked.invoice_count, 2);
    assert.deepEqual([linked.costs_net_exact, linked.costs_vat_exact, linked.costs_total_exact], ['1500.00', '225.00', '1725.00']);
    assert.deepEqual(linked.invoices.map((i: any) => [i.number, i.party_name, i.net]), [[goods.number, 'مصنع الأقمشة', 1300], [fr.number, 'شركة الشحن', 200]]);

    // a return lowers the shipment's costs: 10 m back = 130.00 + VAT 19.50
    const ret = await doc({ kind: 'purchase_return', party_id: fabric.id, original_invoice_number: goods.number, lines: [{ item_id: crepe.id, qty: 10 }] });
    const afterReturn = await T(c, (t) => CG.linkCargo(t, c, s1.id, { invoice_kind: 'purchase_return', invoice_number: ret.number }));
    assert.deepEqual([afterReturn.invoice_count, afterReturn.costs_net_exact, afterReturn.costs_total_exact], [3, '1370.00', '1575.50']);

    // a sale invoice does not belong in a purchase shipment
    await assert.rejects(T(c, (t) => CG.linkCargo(t, c, s1.id, { invoice_id: sale.id })), /شحنة المشتريات/);

    // an invoice sits in one shipment: picking another shipment moves it
    const s2 = await T(c, (t) => CG.createCargo(t, c, { direction: 'purchase' }));
    await T(c, (t) => CG.linkCargo(t, c, s2.id, { invoice_id: fr.id }));
    const one = await T(c, (t) => CG.getCargo(t, c, s1.id));
    const two = await T(c, (t) => CG.getCargo(t, c, s2.id));
    assert.deepEqual([one.invoice_count, one.costs_net_exact, two.invoice_count, two.costs_net_exact], [2, '1170.00', 1, '200.00']);
    assert.deepEqual((await T(c, (t) => CG.listCargo(t, c, { invoice_id: fr.id }))).map((s: any) => s.id), [s2.id]);

    // taking an invoice out only works from the shipment it sits in
    await assert.rejects(T(c, (t) => CG.unlinkCargo(t, c, s1.id, { invoice_id: fr.id })), /ليست ضمن/);
    assert.equal((await T(c, (t) => CG.unlinkCargo(t, c, s2.id, { invoice_id: fr.id }))).invoice_count, 0);

    // closing says all the costs are in: the shipment then takes no invoice in or out until reopened
    const closed = await T(c, (t) => CG.updateCargo(t, c, s1.id, { status: 'closed' }));
    assert.deepEqual([closed.status, closed.costs_net_exact], ['closed', '1170.00']);
    await assert.rejects(T(c, (t) => CG.linkCargo(t, c, s1.id, { invoice_id: fr.id })), /مغلقة/);
    await assert.rejects(T(c, (t) => CG.unlinkCargo(t, c, s1.id, { invoice_id: ret.id })), /مغلقة/);
    await assert.rejects(T(c, (t) => CG.linkCargo(t, c, s2.id, { invoice_id: goods.id })), /المغلقة/);
    await assert.rejects(T(c, (t) => CG.updateCargo(t, c, s1.id, { status: 'delivered' })), /حالة الشحنة/);
    await T(c, (t) => CG.updateCargo(t, c, s1.id, { status: 'open' }));

    // none of it posted anything; deleting the shipment frees its invoices
    const entriesAfter = Number((await T(c, (t) => t.query('select count(*) from journal_entries'))).rows[0].count);
    assert.equal(entriesAfter, entriesBefore + 1); // only the purchase return itself
    await T(c, (t) => CG.deleteCargo(t, c, s1.id));
    assert.deepEqual(await T(c, (t) => CG.listCargo(t, c, { invoice_id: goods.id })), []);
  });

  test('CG-02 the shipment finds its own invoices, links them together, and compares the six methods', async () => {
    const c = await company('CG2');
    const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
    const fabric = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مصنع الأقمشة' }));
    const carrier = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'شركة الشحن' }));
    const cus = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل' }));
    const unit = (name: string, price: number) => [{ name, factor: 1, price, is_default: true }];
    const crepe = await T(c, (t) => M.saveItem(t, c, { code: 'CRP', name_ar: 'كريب', base_unit: 'متر', vat_rate_pct: 15, units: unit('متر', 21) }));
    const silk = await T(c, (t) => M.saveItem(t, c, { code: 'SLK', name_ar: 'حرير', base_unit: 'متر', vat_rate_pct: 15, units: unit('متر', 30) }));
    const freight = await T(c, (t) => M.saveItem(t, c, { code: 'FRT', name_ar: 'أجور شحن', base_unit: 'خدمة', vat_rate_pct: 15, units: unit('خدمة', 0) }));
    const doc = (i: any) => T(c, (t) => INV.createInvoice(t, c, { branch_id: branch.id, date: '2026-03-01', payment_method: 'credit', ...i }));
    // 100 m × 13.00 = 1,300.00 and 50 m × 20.00 = 1,000.00 of goods, then 200.00 of freight
    const goods = await doc({ kind: 'purchase', party_id: fabric.id, lines: [{ item_id: crepe.id, qty: 100, price: '13' }, { item_id: silk.id, qty: 50, price: '20' }] });
    const fr = await doc({ kind: 'purchase', party_id: carrier.id, lines: [{ item_id: freight.id, qty: 1, price: '200' }] });
    await doc({ kind: 'sale', party_id: cus.id, lines: [{ item_id: crepe.id, qty: 5 }] });

    const ship = await T(c, (t) => CG.createCargo(t, c, { direction: 'purchase', party_id: fabric.id }));
    // the search offers the purchase invoices only, and filters by party, kind and text
    const free = await T(c, (t) => CG.listCargoCandidates(t, c, ship.id, {}));
    assert.deepEqual(free.map((r: any) => [r.number, r.party_name, r.shipment_number]), [[fr.number, 'شركة الشحن', null], [goods.number, 'مصنع الأقمشة', null]]);
    assert.deepEqual((await T(c, (t) => CG.listCargoCandidates(t, c, ship.id, { party_id: carrier.id }))).map((r: any) => r.number), [fr.number]);
    assert.deepEqual((await T(c, (t) => CG.listCargoCandidates(t, c, ship.id, { q: 'مصنع' }))).map((r: any) => r.number), [goods.number]);
    assert.deepEqual(await T(c, (t) => CG.listCargoCandidates(t, c, ship.id, { from: '2026-04-01' })), []);
    await assert.rejects(T(c, (t) => CG.listCargoCandidates(t, c, ship.id, { kind: 'sale' })), /شحنة المشتريات/);

    // both invoices are linked in one go, and are then no longer offered
    const linked = await T(c, (t) => CG.linkCargo(t, c, ship.id, { invoice_ids: [goods.id, fr.id] }));
    assert.deepEqual([linked.invoice_count, linked.costs_net_exact], [2, '2500.00']);
    assert.deepEqual(await T(c, (t) => CG.listCargoCandidates(t, c, ship.id, {})), []);
    const other = await T(c, (t) => CG.createCargo(t, c, { direction: 'purchase' }));
    assert.deepEqual((await T(c, (t) => CG.listCargoCandidates(t, c, other.id, {}))).map((r: any) => r.shipment_number), [ship.number, ship.number]);

    // with freight marked shared, the goods invoice carries the two beneficiaries
    const costs = await T(c, (t) => CG.cargoCosts(t, c, ship.id, { shared_invoice_ids: [fr.id] }));
    assert.equal(costs.shared_exact, '200.00');
    assert.equal(costs.accounting_effect, false);
    assert.deepEqual(costs.items.map((i: any) => [i.item_code, i.measure, i.direct_exact]), [['CRP', 100, '1300.00'], ['SLK', 50, '1000.00']]);
    const method = (id: string, body: any = {}) => T(c, (t) => CG.cargoCosts(t, c, ship.id, { shared_invoice_ids: [fr.id], ...body }))
      .then((r: any) => r.methods.find((x: any) => x.id === id));
    const shown = (m: any) => m.shares.map((s: any) => [s.share_exact, s.landed_exact, s.unit_cost_exact]);
    assert.deepEqual(shown(await method('financial')), [['113.04', '1413.04', '14.13'], ['86.96', '1086.96', '21.74']]);
    assert.deepEqual(shown(await method('metres')), [['133.33', '1433.33', '14.33'], ['66.67', '1066.67', '21.33']]);

    // the methods that need a reference sale price say so instead of guessing one
    assert.match((await method('ability')).reason, /ربحًا موجبًا/);
    assert.match((await method('manual')).reason, /لا يساوي المصدر/);
    const revenue = [{ item_id: crepe.id, amount: '2800.00' }, { item_id: silk.id, amount: '2000.00' }];
    assert.deepEqual(shown(await method('margin', { revenue })), [['158.33', '1458.33', '14.58'], ['41.67', '1041.67', '20.83']]);
    // a reference price that would leave one item carrying a negative share is refused, not nudged
    assert.match((await method('margin', { revenue: [{ item_id: crepe.id, amount: '2500.00' }, { item_id: silk.id, amount: '1500.00' }] })).reason, /سالبة/);
    const byHand = await method('manual', { manual: { [crepe.id]: '150.00', [silk.id]: '50.00' } });
    assert.deepEqual(shown(byHand), [['150.00', '1450.00', '14.50'], ['50.00', '1050.00', '21.00']]);

    // turnover is planning: it is listed, and it never leaves a journal entry behind
    assert.equal((await method('turnover', { revenue })).planning_only, true);
    await assert.rejects(T(c, (t) => CG.cargoCosts(t, c, ship.id, { shared_invoice_ids: [goods.id, fr.id] })), /فاتورة بضاعة واحدة/);
    await assert.rejects(T(c, (t) => CG.cargoCosts(t, c, other.id, {})), /اربط فواتير/);
    const sales = await T(c, (t) => CG.createCargo(t, c, { direction: 'sale' }));
    await assert.rejects(T(c, (t) => CG.cargoCosts(t, c, sales.id, {})), /شحنات المشتريات/);
  });
});
