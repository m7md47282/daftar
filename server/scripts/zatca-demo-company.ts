// A ready ZATCA test company on a running server (2026-11-03): creates «شركة اختبار زاتكا» (code ZTEST) with the
// test VAT number, onboards it in the platform's current ZATCA environment (sandbox: OTP 123345), issues one standard
// and one simplified invoice and sends both. Safe to run again: an existing ZTEST company is reused.
//   node server/scripts/zatca-demo-company.ts [otp]
import { tx, pool, platformTx } from '../src/db/pools.ts';
import * as TP from '../src/core/templates.ts';
import { defaultFabricTemplate } from '../src/core/fabric-default.ts';
import * as CO from '../src/core/companies.ts';
import * as F from '../src/core/fiscal.ts';
import * as P from '../src/trader/products.ts';
import * as VAT from '../src/trader/vat.ts';
import * as COM from '../src/trader/sales-commercial.ts';
import * as FIN from '../src/trader/sales-finance.ts';
import * as EINV from '../src/einvoice/service.ts';
import type { Ctx } from '../src/core/types.ts';

const CODE = 'ZTEST';
const otp = process.argv[2] ?? '123345';
const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const year = today.slice(0, 4);
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

try {
  const { rows: [admin] } = await pool.query('select id, full_name from users where is_platform_admin order by id limit 1');
  if (!admin) throw new Error('no platform admin');
  let { rows: [co] } = await platformTx((t) => t.query('select id from companies where code = $1', [CODE]));
  const c = (id: number): Ctx => ({ userId: admin.id, userName: admin.full_name, companyId: id, role: 'platform', branchId: null, via: 'system' });
  if (!co) {
    const r = await platformTx((t) => CO.createCompany(t, admin.id, { code: CODE, name: 'شركة اختبار زاتكا', vat_number: '399999999900003', cr_number: '1010010000',
      manager_email: 'ztest@daftar.test', manager_name: 'مدير الاختبار', seat_limit: 2 }));
    co = r.company;
    const ctx = c(co.id);
    const tpl = (await platformTx((t) => TP.publishTemplate(t, admin.id, defaultFabricTemplate()))).id;
    await T(ctx, (t) => TP.applyTemplate(t, ctx, tpl, `${year}-01-01`, true));
    await T(ctx, (t) => F.createYear(t, ctx, { start_date: `${year}-01-01`, end_date: `${year}-12-31` }));
    await T(ctx, (t) => VAT.seedTaxes(t, ctx));
    console.log('created company', co.id);
  }
  const ctx = c(co.id);
  const st: any = await EINV.onboard(admin, co.id, { otp, cr_number: '1010010000', unit_name: 'الفرع الرئيسي', types: 'both',
    address: { street: 'الأمير سلطان', building: '2322', district: 'المربع', city: 'الرياض', postal_code: '23333' } });
  console.log('connected:', st.connected, st.environment, 'certificate until', st.summary?.expires?.slice(0, 10));

  const one = async (sql: string, args: unknown[]) => (await T<any>(ctx, (t) => t.query(sql, args))).rows[0];
  const branch = (await one('select id from branches where company_id = $1 order by id limit 1', [co.id])).id;
  const vatS = (await one(`select id from tax_definitions where company_id = $1 and code = 'VAT-S'`, [co.id])).id;
  let service = await one(`select id from items where company_id = $1 and code = 'ZT-S1'`, [co.id]).catch(() => null);
  if (!service) service = ((await T(ctx, (t) => P.saveProduct(t, ctx, { kind: 'service', sku: 'ZT-S1', name_ar: 'خدمة قص وتجهيز', service_unit: 'خدمة', sale_tax_id: vatS } as any))) as any).card;
  const customer = async (name: string, billing: any) => (await one('select id from parties where company_id = $1 and name = $2', [co.id, name]))
    ?? (await T(ctx, (t) => COM.saveCustomer(t, ctx, { name, billing, credit_limit: '100000.00' }))).card;
  const consumer = await customer('مستهلك اختبار', { entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' });
  const firm = await customer('منشأة اختبار', { entityType: 'company', dealing: 'business', country: 'SA', vatStatus: 'registered', legalName: 'شركة المشتري للاختبار',
    taxNumber: '399999999800003', city: 'الرياض', district: 'العليا', street: 'التحلية', buildingNumber: '1234', postalCode: '12345' });

  for (const [label, type, party] of [['فاتورة ضريبية (عادية)', 'standard', firm.id], ['فاتورة مبسطة', 'simplified', consumer.id]] as const) {
    const inv: any = await T(ctx, (t) => FIN.postInvoice(t, ctx, { date: today, path: 'direct', branch_id: branch, invoice_type: type, party_id: party,
      lines: [{ item_id: service.id, qty: '2', price: '150.00', tax_definition_id: vatS }] }));
    const taxId = (await one('select id from sales_tax_documents where document_id = $1', [inv.invoice.id])).id;
    const r: any = await T(ctx, (t) => EINV.submit(t, ctx, taxId));
    console.log(`${label} رقم ${inv.invoice.number}:`, r.status, r.errors?.length ? r.errors : '', r.warnings?.length ? r.warnings : '');
  }
} finally { await pool.end(); }
