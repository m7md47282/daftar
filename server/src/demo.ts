import { tx, type Tx } from './db/pools.ts';
import type { Ctx } from './core/types.ts';
import { today, addDays } from './core/audit.ts';
import { applyTemplate } from './core/templates.ts';
import { createYear } from './core/fiscal.ts';
import { postEntry, saveDraft } from './core/journal.ts';
import { createCycle, createBatch } from './core/review.ts';
import * as M from './trader/masters.ts';
import { createCategory, suggestCode } from './trader/categories.ts';
import { createInvoice } from './trader/invoices.ts';
import { createVoucher } from './trader/vouchers.ts';
import { createSupplier } from './trader/suppliers.ts';
import { seedTaxes } from './trader/vat.ts';
import { listUnits } from './trader/units.ts';
import * as PO from './trader/orders.ts';
import * as PUR from './trader/purchasing.ts';

// Fills one demo company: a fictional fabric trader with three branches and ~3 months of activity, on the 253-account
// default chart. Everything goes through the same functions as real work: purchases run on the purchasing engine
// (order → shipment → invoice → allocation → receipt → payment) and sales on the invoice screen, whose stock and cost
// move through the same engine.
let seed = 20261014;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const between = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

const FABRICS: [string, string, number, number, number][] = [
  // name, category, roll length (m), cost/m, sale/m
  ['قماش ثياب ياباني أبيض', 'أقمشة ثياب', 50, 21, 32], ['قماش ثياب كوري أبيض', 'أقمشة ثياب', 50, 14, 22],
  ['قماش ثياب صيني اقتصادي', 'أقمشة ثياب', 60, 7.5, 12], ['قماش ثياب شتوي صوف رمادي', 'أقمشة ثياب', 40, 26, 39],
  ['قطن مصري سادة', 'قطن', 50, 16, 25], ['قطن مطبوع ورود', 'قطن', 50, 12, 19], ['كتان طبيعي بيج', 'كتان', 40, 28, 44],
  ['حرير طبيعي سادة', 'حرير', 30, 55, 85], ['ساتان لامع', 'حرير', 50, 11, 18], ['شيفون سادة', 'شيفون', 50, 8, 14],
  ['كريب عبايات أسود', 'أقمشة عبايات', 50, 13, 21], ['نده عبايات ملكي', 'أقمشة عبايات', 50, 19, 30],
  ['دانتيل فرنسي', 'دانتيل', 20, 45, 72], ['مخمل ناعم', 'مخمل', 30, 24, 38], ['بطانة بوليستر', 'بطانات', 100, 3.5, 6],
];
const CUSTOMERS: [string, string | null, string, 'all' | 0 | 1 | 2][] = [
  ['خياطة الأناقة الرجالية', '310987654300003', '0551234567', 'all'], ['مشغل لمسة للخياطة النسائية', null, '0559876543', 0],
  ['مؤسسة الثوب الأبيض للخياطة', '311223344500003', '0503344556', 1], ['محلات الراقي للأقمشة', '310556677800003', '0565566778', 1],
  ['عبايات الفخامة', null, '0547788990', 2], ['مؤسسة الذوق الرفيع للتجارة', '310111222300003', '0574455667', 'all'],
];
const SUPPLIERS: [string, string, string, string][] = [
  // display name, legal name, VAT number, city
  ['شركة الشرق للمنسوجات', 'شركة الشرق للمنسوجات المحدودة', '300111222300003', 'الرياض'],
  ['مؤسسة النسيج الآسيوي للاستيراد', 'مؤسسة النسيج الآسيوي للاستيراد', '300444555600003', 'جدة'],
  ['شركة الحرير الذهبي للاستيراد', 'شركة الحرير الذهبي للاستيراد المحدودة', '300777888900003', 'الدمام'],
];
const money = (n: number) => n.toFixed(2);

async function quiet(t: Tx, fn: () => Promise<unknown>) {
  await t.query('savepoint ev');
  try { await fn(); await t.query('release savepoint ev'); }
  catch (e: any) { await t.query('rollback to savepoint ev'); if (!/الكمية غير كافية/.test(e.message)) throw e; }
}

export async function seedDemo(c: Ctx) {
  const year = Number(today().slice(0, 4));
  // about ten weeks of history, never before the start of the year
  const back = addDays(today(), -70);
  const start = back.slice(0, 4) === String(year) ? back.slice(0, 8) + '01' : `${year}-01-01`;
  await tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, async (t) => {
    const { rows: [tpl] } = await t.query(`select id from chart_templates where slug = 'fabric-trading' and version = '3.0.0' and status = 'published'`);
    await applyTemplate(t, { ...c, role: 'platform' }, tpl.id, `${year}-01-01`, true);
    await createYear(t, c, { start_date: `${year}-01-01`, end_date: `${year}-12-31` });
    await M.updateCompany(t, c, { vat_number: '310123456700003', cr_number: '1010654321', address: 'الرياض - طريق الملك فهد', phone: '0112345678',
      invoice_footer: 'البضاعة المباعة لا ترد بعد القص — شكراً لتعاملكم معنا', name_en: 'Golden Textile Fabrics Est.' });
    await t.query(`update branches set name = 'المركز الرئيسي - الرياض' where company_id = $1`, [c.companyId]);
    await t.query(`update warehouses set name = 'مستودع الرياض' where company_id = $1`, [c.companyId]);
    await M.createBranch(t, c, { name: 'فرع جدة' });
    await M.createBranch(t, c, { name: 'فرع الدمام' });
    const st = await M.structure(t, c);
    const branches = st.branches.map((b: any) => b.id);
    for (const n of ['مبيعات الجملة', 'مبيعات التجزئة']) await M.createSimple(t, c, 'cost_centers', { name: n });
    for (const [i, n] of ['أحمد السالم', 'خالد العمري', 'فهد القحطاني'].entries()) await M.createSimple(t, c, 'sales_reps', { name: n, branch_id: branches[i] });
    const reps = (await M.structure(t, c)).sales_reps.map((r: any) => r.id);
    const ccs = (await M.structure(t, c)).cost_centers.map((r: any) => r.id);

    // the demo's categories are real categories, linked to the items by identity
    const catIds = new Map<string, number>();
    for (const [, cat] of FABRICS) if (!catIds.has(cat as string))
      catIds.set(cat as string, (await createCategory(t, c, { code: await suggestCode(t, c), name: cat as string })).category.id);
    const items: any[] = [];
    for (const [i, [name, cat, roll, , sale]] of FABRICS.entries())
      items.push(await M.saveItem(t, c, { code: String(1001 + i), name_ar: name, category_id: catIds.get(cat as string), base_unit: 'متر', reorder_level: roll * 2,
        units: [{ name: 'متر', factor: 1, price: sale, barcode: `62810000${1001 + i}1`, is_default: true }, { name: 'رول', factor: roll, price: Math.round(sale * roll * 0.92), barcode: `62810000${1001 + i}2` }] }));
    const customers: any[] = [];
    // each demo customer has a complete billing profile and a credit limit, so its sales documents can be issued as they are
    for (const [i, [name, vat, phone, br]] of CUSTOMERS.entries()) customers.push({ ...(await M.createParty(t, c, { kind: 'customer', name, vat_number: vat ?? undefined, phone,
      branch_id: br === 'all' ? null : branches[br], credit_limit: '250000.00',
      billing: { legalName: name, entityType: 'establishment', dealing: 'business', country: 'SA', vatStatus: vat ? 'registered' : 'unregistered', taxNumber: vat ?? '',
        identifierType: vat ? '' : 'CRN', identifierNumber: vat ? '' : `10100${String(i + 1).padStart(5, '0')}`, city: 'الرياض', district: 'العليا', street: 'شارع التحلية',
        buildingNumber: String(1200 + i), postalCode: '12241' } })), br });
    // suppliers with complete registration, so their invoices can claim input VAT
    const suppliers: any[] = [];
    for (const [i, [name, legal, vat, city]] of SUPPLIERS.entries()) suppliers.push((await createSupplier(t, c, {
      reference: `VND${String(i + 1).padStart(3, '0')}`, name, legal_name: legal, vat_status: 'registered', tax_number: vat,
      address: { country: 'SA', city, district: 'الصناعية', street: 'طريق الملك فهد', building: String(2100 + i), postal_code: String(12210 + i) },
    }) as any).card);
    await seedTaxes(t, c, { effective_from: `${year}-01-01` });
    const { rows: [vatS] } = await t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]);
    const metre = ((await listUnits(t, c)) as any).rows.find((u: any) => u.key === 'metre');
    const { rows: [general] } = await t.query(`select id from parties where company_id = $1 and kind = 'customer' and name = 'عميل عام'`, [c.companyId]);
    // the walk-in customer is an individual consumer: a simplified invoice is its ordinary path
    if (general) await t.query(`update parties set billing = billing || $2::jsonb where id = $1`, [general.id, JSON.stringify({ entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' })]);
    const acct = async (code: string) => (await t.query(`select account_id from account_definitions where company_id = $1 and code = $2`, [c.companyId, code])).rows[0].account_id;

    // owner's capital: the one-time setup opening, classified as a contribution
    await postEntry(t, c, { date: start, description: 'قيد افتتاح التأسيس — رأس المال', purpose: 'opening', equity_class: 'contribution',
      lines: [{ account_id: await acct('111201'), debit: '400000' }, { account_id: await acct('31001'), credit: '400000' }] });
    const cashOf = async (b: number) => (await t.query('select cash_account_id from branches where id = $1', [b])).rows[0].cash_account_id;
    for (const b of branches) await postEntry(t, c, { date: start, description: 'تغذية صندوق الفرع من البنك', purpose: 'normal', branch_id: b,
      lines: [{ account_id: await cashOf(b), debit: '25000' }, { account_id: await acct('111201'), credit: '25000' }] });

    // stock: per branch, three purchase orders, each on its own shipment, billed from the order, the shared freight
    // allocated by value, and received roll by roll. The last shipment of each branch stays open.
    let poNo = 0;
    const warehouseOf = async (b: number) => (await t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, b])).rows[0].id;
    for (const [bi, b] of branches.entries()) for (let k = 0; k < 3; k++) {
      const date = addDays(start, k * 25 + bi + 1);
      const supplier = suppliers[(bi + k) % 3];
      const bought = items.filter((_, i) => (i + bi + k) % 2 === 0).map((it) => { const f = FABRICS[items.indexOf(it)]; return { it, f, rolls: between(5, 9) }; });
      const order: any = await PO.saveOrder(t, c, {
        reference: `PO-${String(++poNo).padStart(4, '0')}`, date, party_id: supplier.id, branch_id: b, currency: 'SAR', route: 'shipment',
        lines: bought.map(({ it, f, rolls }) => ({ kind: 'fabric', item_id: it.id, unit_id: metre.id, quantity: String(rolls * f[2]), price: money(f[3]), tax_definition_id: vatS.id })),
      });
      await PO.approveOrder(t, c, order.order.id);
      const ship = await PUR.openShipment(t, c, { name: `شحنة ${order.order.reference}`, party_id: supplier.id, branch_id: b, ownership: 'in_transit' });
      await PUR.updateShipment(t, c, ship.id, { date, carrier: 'النقل البري السريع', logistics_status: 'delivered', arrived_on: date });
      await PO.linkOrderShipment(t, c, { order_id: order.order.id, shipment_id: ship.id });
      const goods = bought.reduce((sum, x) => sum + x.rolls * x.f[2] * x.f[3], 0);
      await PUR.postInvoice(t, c, {
        date, branch_id: b, party_id: supplier.id, order_id: order.order.id, external_ref: `SUP-${bi + 1}${k + 1}-${1000 + poNo}`,
        lines: [
          ...bought.map(({ it, f, rolls }, i) => ({ kind: 'goods' as const, item_id: it.id, unit_id: metre.id, quantity: String(rolls * f[2]),
            amount: money(rolls * f[2] * f[3]), order_line_id: order.lines[i].id })),
          { kind: 'shared' as const, amount: money(Math.round(goods * 0.02)), description: 'نقل وتحميل الشحنة' },
        ],
        tax: { definition_id: vatS.id, deductible_percent: '100', deductible_confirmed: true },
      });
      await PUR.approveAllocation(t, c, { shipment_id: ship.id, method: 'financial' });
      await PUR.postReceipt(t, c, { date, warehouse_id: await warehouseOf(b), shipment_id: ship.id,
        lines: bought.map(({ it, f, rolls }) => ({ item_id: it.id, rolls: Array.from({ length: rolls }, () => ({ metres: money(f[2]) })) })) });
      if (k < 2) await PUR.closeShipment(t, c, ship.id);
    }
    // one approved order still waiting for its shipment
    const waiting: any = await PO.saveOrder(t, c, { reference: `PO-${String(++poNo).padStart(4, '0')}`, date: addDays(today(), -3), party_id: suppliers[0].id,
      branch_id: branches[0], currency: 'SAR', expected_date: addDays(today(), 20),
      lines: items.slice(0, 2).map((it, i) => ({ kind: 'fabric', item_id: it.id, unit_id: metre.id, quantity: String(FABRICS[i][2] * 6), price: money(FABRICS[i][3]), tax_definition_id: vatS.id })) });
    await PO.approveOrder(t, c, waiting.order.id);
    // daily sales and collections
    const end = today();
    for (let d = addDays(start, 6); d <= end; d = addDays(d, 1)) {
      if (new Date(d + 'T12:00:00Z').getUTCDay() === 5) continue;
      for (const [bi, b] of branches.entries()) {
        for (let s = 0; s < between(2, 3); s++) {
          const walkIn = rnd() < 0.5;
          const cust = walkIn ? null : pick(customers.filter((x) => x.br === 'all' || x.br === bi));
          const credit = !walkIn && rnd() < 0.6;
          await quiet(t, () => createInvoice(t, c, { kind: 'sale', branch_id: b, date: d, party_id: cust ? cust.id : general.id, sales_rep_id: reps[bi],
            cost_center_id: walkIn ? ccs[2] : ccs[1], payment_method: credit ? 'credit' : 'cash', paid: credit ? 0 : undefined,
            lines: Array.from({ length: between(1, 3) }, () => { const it = pick(items); const roll = !walkIn && rnd() < 0.3; return { item_id: it.id, unit_name: roll ? 'رول' : 'متر', qty: roll ? 1 : between(3, 30) }; }) }));
        }
      }
      if (Number(d.slice(8)) % 6 === 0) for (const cu of customers.filter(() => rnd() < 0.5)) {
        const { rows: [{ v }] } = await t.query('select coalesce(sum(debit - credit),0)::float8 as v from journal_lines where party_id = $1', [cu.id]);
        if (v < 300) continue;
        const b = cu.br === 'all' ? branches[0] : branches[cu.br];
        await createVoucher(t, c, { kind: 'receipt', branch_id: b, date: d, counterparty: cu.name, about: 'دفعة من الحساب', lines: [{ party_id: cu.id, amount: Math.round(v * 0.5), description: 'سداد فواتير' }] });
      }
      if (d.slice(8) === '01') for (const [bi, b] of branches.entries())
        await createVoucher(t, c, { kind: 'payment', branch_id: b, date: d, counterparty: 'مصروفات شهرية', about: 'مصروفات تشغيل الفرع', lines: [
          { account_id: await acct('54001'), amount: bi === 0 ? 3500 : 2500, description: 'إيجار المعرض' },
          { account_id: await acct('5400201'), amount: bi === 0 ? 5000 : 3500, description: 'رواتب فريق المبيعات' },
          { account_id: await acct('54003'), amount: between(800, 1500), description: 'كهرباء ومياه' }] });
      // mid-month: half of each open supplier invoice, paid against that invoice from the bank
      if (d.slice(8) === '15') for (const s of suppliers) {
        const lots = await PUR.listLots(t, c, { party_id: s.id, kind: 'payable' });
        for (const lot of lots.filter((l: any) => l.date <= d)) {
          const half = Math.round(Number(lot.remaining_original) * 50) / 100;
          if (half < 1) continue;
          await PUR.postPayment(t, c, { date: d, branch_id: branches[0], party_id: s.id, payable_id: lot.id, amount: money(half), cash_account_id: await acct('111201'),
            external_ref: `CHQ-${between(100000, 999999)}` });
        }
      }
    }
    // a review cycle for the quarter with one accrual, and a draft waiting for approval
    const { rows: [y] } = await t.query('select id from fiscal_years where company_id = $1', [c.companyId]);
    const qEnd = addDays(end, -10);
    const cy = await createCycle(t, c, { year_id: y.id, name: `مراجعة الفترة حتى ${qEnd}`, start_date: start, end_date: qEnd });
    const bt = await createBatch(t, c, { cycle_id: cy.id, name: 'تسويات نهاية الربع' });
    await postEntry(t, c, { date: qEnd, description: 'استحقاق أتعاب مراجعة الفترة', purpose: 'adjustment', batch_id: bt.id,
      lines: [{ account_id: await acct('54008'), debit: '4500' }, { account_id: await acct('21201'), credit: '4500' }] });
    await saveDraft(t, c, { purpose: 'normal', date: end, description: 'إهلاك أثاث المعرض — مسودة للمراجعة', lines: [
      { account_id: await acct('54014'), debit: '1250' }, { account_id: await acct('12201'), credit: '1250' }] });
  });
}
