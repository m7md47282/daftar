// Builds the QA20 acceptance starting state (spec 2026-10-20 «سيناريو إعادة القبول») in a fresh, non-demo company
// on the 253 chart: a manager login, five fabrics bought by the yard, one approved order of 100 yd each, and a
// shipment opened from that order. Nothing is billed, received or paid. The browser walk takes it from there.
// Usage: node server/scripts/seed-qa20.ts <code> <password>    (prints the company id and the login)
import { platformTx, tx, pool } from '../src/db/pools.ts';
import * as CO from '../src/core/companies.ts';
import * as F from '../src/core/fiscal.ts';
import * as TP from '../src/core/templates.ts';
import * as P from '../src/trader/products.ts';
import * as SUP from '../src/trader/suppliers.ts';
import * as U from '../src/trader/units.ts';
import * as VAT from '../src/trader/vat.ts';
import * as PO from '../src/trader/orders.ts';
import * as PUR from '../src/trader/purchasing.ts';
import type { Ctx } from '../src/core/types.ts';

const code = process.argv[2] ?? 'QA20';
const password = process.argv[3];
if (!password) throw new Error('usage: seed-qa20.ts <code> <password>');

const { rows: [admin] } = await pool.query('select id from users where is_platform_admin order by id limit 1');
const { rows: [tpl] } = await pool.query(`select id from chart_templates where slug = 'fabric-trading' and version = '3.0.0'`);
const { company, manager_invite_token } = await platformTx((t) => CO.createCompany(t, admin.id, {
  code, name: `شركة مراجعة ${code}`, manager_email: `${code.toLowerCase()}@qa.test`, manager_name: 'مدير المراجعة', seat_limit: 3 }));
const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password }));
const c: Ctx = { userId: user_id!, userName: 'مدير المراجعة', companyId: company.id, role: 'manager', branchId: null, via: 'web' };
const T = <X>(fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

await T((t) => TP.applyTemplate(t, { ...c, userId: admin.id, role: 'platform' }, tpl.id, '2026-01-01', true));
await T((t: any) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
await T((t) => VAT.seedTaxes(t, c));
const branch = ((await T((t) => t.query('select id from branches where company_id = $1 order by id limit 1', [c.companyId]))) as any).rows[0].id as number;
const vatS = ((await T((t) => t.query(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [c.companyId]))) as any).rows[0].id as number;
const yard = ((await T((t) => U.listUnits(t, c))) as any).rows.find((u: any) => u.key === 'yard');

const sup: any = await T((t) => SUP.createSupplier(t, c, { reference: 'QA20-SUP01', name: 'مورد مراجعة دورة QA20 — اختبار',
  legal_name: 'مؤسسة مراجعة دورة QA20 التجريبية', vat_status: 'registered', tax_number: '300000000000003',
  address: { country: 'SA', city: 'الرياض', street: 'العليا', building: '1234', postal_code: '12345' } }));
const service: any = await T((t) => SUP.createSupplier(t, c, { reference: 'QA20-SVC01', name: 'مورد خدمات QA20 — اختبار',
  legal_name: 'مؤسسة خدمات الشحن التجريبية', vat_status: 'registered', tax_number: '300000000000013',
  address: { country: 'SA', city: 'جدة', street: 'الميناء', building: '4321', postal_code: '23456' } }));

const fabrics = [['QA20-F101', 'أوكسفورد سماوي', '13.00'], ['QA20-F102', 'كتان بيج', '18.00'], ['QA20-F103', 'بطانة رمادية', '8.00'],
  ['QA20-F104', 'مخمل كحلي', '25.00'], ['QA20-F105', 'قطن أبيض', '12.00']];
const items: number[] = [];
for (const [sku, name] of fabrics) items.push(((await T((t) => P.saveProduct(t, c, { sku, name_ar: `${name} — مراجعة QA20`, purchase_tax_id: vatS }))) as any).card.id);

const draft: any = await T((t) => PO.saveOrder(t, c, {
  reference: `${code}-PO01`, date: '2026-10-20', party_id: sup.card.id, branch_id: branch, currency: 'SAR',
  description: 'مراجعة تنفيذ المبرمج — خمسة أقمشة بالياردة',
  lines: fabrics.map(([, , price], i) => ({ kind: 'fabric', item_id: items[i], unit_id: yard.id, quantity: '100', price, discount: '0', tax_definition_id: vatS })),
}));
await T((t) => PO.approveOrder(t, c, draft.order.id));
const ship: any = await T((t) => PUR.openShipment(t, c, { name: `${code} شحنة مراجعة خمسة أقمشة`, branch_id: branch, party_id: sup.card.id, ownership: 'in_transit' }));
await T((t) => PO.linkOrderShipment(t, c, { order_id: draft.order.id, shipment_id: ship.id }));

console.log(JSON.stringify({ company_id: c.companyId, username: `${code.toLowerCase()}-mgr`, order_id: draft.order.id, shipment_id: ship.id,
  supplier_id: sup.card.id, service_supplier_id: service.card.id, items }));
await pool.end();
