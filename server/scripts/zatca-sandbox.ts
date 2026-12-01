// LIVE run against the authority's developer-portal sandbox (no double): node server/scripts/zatca-sandbox.ts
// Onboards a throwaway company with OTP 123345, posts a standard invoice, a simplified invoice and a credit note, and
// sends them through the same service the app uses. A scratch database is created and dropped.
// Was: Direct e-invoicing with the authority (2026-11-03): onboarding, the device chain and every answer the gateway can
// give, against a local double of the Fatoora gateway. The double checks what the real one checks first: the hash in
// the body is the hash of the XML as sent (without the signature block, cac:Signature and the QR), and each
// document's PIH is the previous document's hash. The live sandbox run is server/scripts/zatca-sandbox.ts.
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.PG_DATABASE = `daftar_einv_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-einv-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const P = await import('../src/trader/products.ts');
const VAT = await import('../src/trader/vat.ts');
const COM = await import('../src/trader/sales-commercial.ts');
const FIN = await import('../src/trader/sales-finance.ts');
const EINV = await import('../src/einvoice/service.ts');
const M = await import('../src/trader/masters.ts');
const { writeXlsx } = await import('../src/core/xlsx.ts');
const { invoiceHtml, htmlToPdf, closeBrowser } = await import('../src/pdf/render.ts');
type Ctx = import('../src/core/types.ts').Ctx;


let adminId = 0, tpl = 0; // books() reads these
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = new Date().toISOString().slice(0, 10);
async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: 'مؤسسة العينة للتجارة', vat_number: '399999999900003', manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  await T(c, (t) => VAT.seedTaxes(t, c));
  const branch = (await T<any>(c, (t) => t.query('select id from branches where company_id = $1 order by id limit 1', [c.companyId]))).rows[0].id as number;
  const tax = async (code: string) => (await T<any>(c, (t) => t.query('select id from tax_definitions where company_id = $1 and code = $2', [c.companyId, code]))).rows[0].id as number;
  const vatS = await tax('VAT-S'), vatZ = await tax('VAT-Z');
  const service = ((await T(c, (t) => P.saveProduct(t, c, { kind: 'service', sku: `${code}-S1`, name_ar: 'قص وتجهيز', service_unit: 'خدمة', sale_tax_id: vatS } as any))) as any).card;
  const consumer = (await T(c, (t) => COM.saveCustomer(t, c, { name: 'مستهلك', billing: { entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' }, credit_limit: '100000.00' }))).card;
  const firm = (await T(c, (t) => COM.saveCustomer(t, c, { name: 'منشأة مشترية', credit_limit: '100000.00', billing: { entityType: 'company', dealing: 'business', country: 'SA', vatStatus: 'registered',
    legalName: 'شركة المشتري المحدودة', taxNumber: '399999999800003', city: 'الرياض', district: 'العليا', street: 'التحلية', buildingNumber: '1234', postalCode: '12345' } }))).card;
  const invoice = async (type: 'standard' | 'simplified', over: any = {}) => (await T(c, (t) => FIN.postInvoice(t, c, { date: day, path: 'direct', branch_id: branch, invoice_type: type,
    party_id: type === 'standard' ? firm.id : consumer.id, lines: [{ item_id: service.id, qty: '3', price: '33.33', tax_definition_id: vatS }, { item_id: service.id, qty: '2', price: '150.00', tax_definition_id: vatS }], ...over }))) as any;
  const taxId = async (documentId: number) => (await T<any>(c, (t) => t.query('select id from sales_tax_documents where document_id = $1', [documentId]))).rows[0].id as number;
  const row = async (id: number) => (await T<any>(c, (t) => t.query('select * from sales_tax_documents where id = $1', [id]))).rows[0];
  // the platform admin onboards the company (as at company creation)
  const connect = (otp = '123345') => EINV.onboard({ id: adminId, full_name: 'مدير المنصة' }, c.companyId,
    { otp, cr_number: '1010010000', address: { street: 'الأمير سلطان', building: '2322', district: 'المربع', city: 'الرياض', postal_code: '23333' } });
  return { c, branch, vatS, vatZ, service, consumer, firm, invoice, taxId, row, connect };
}

await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
try {
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
  const x = await books('LIVE');
  console.log('connect:', JSON.stringify((await x.connect() as any).summary));
  const std = await x.invoice('standard'), simp = await x.invoice('simplified');
  const cn: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'حسم جودة', lines: [{ invoice_line_id: std.lines[0].id, net: '10.00' }] }));
  const dn: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'debit', date: day, reason: 'فرق سعر متفق عليه', lines: [{ invoice_line_id: std.lines[0].id, net: '5.00' }] }));
  const scn: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'حسم', lines: [{ invoice_line_id: simp.lines[0].id, net: '10.00' }] }));
  const sdn: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'debit', date: day, reason: 'فرق سعر', lines: [{ invoice_line_id: simp.lines[0].id, net: '5.00' }] }));
  const idOf = (n: any) => n.id ?? n.note?.id ?? n.document?.id;
  let bad = 0;
  for (const [label, docId] of [['standard invoice', std.invoice.id], ['simplified invoice', simp.invoice.id], ['credit note', idOf(cn)],
    ['debit note', idOf(dn)], ['simplified credit', idOf(scn)], ['simplified debit', idOf(sdn)]] as const) {
    const id = await x.taxId(docId);
    const r: any = await T(x.c, (t) => EINV.submit(t, x.c, id));
    console.log(label.padEnd(20), r.status, r.errors?.length ? r.errors : '', r.warnings?.length ? r.warnings : '');
    if (!['cleared', 'reported'].includes(r.status)) bad++;
    // node server/scripts/zatca-sandbox.ts <dir>: keep what was sent (and the authority's stamped copy)
    if (process.argv[2]) {
      const saved = await x.row(id), name = label.replace(/ /g, '-');
      mkdirSync(process.argv[2], { recursive: true });
      writeFileSync(join(process.argv[2], `${name}.signed.xml`), saved.signed_xml);
      if (saved.cleared_xml) writeFileSync(join(process.argv[2], `${name}.cleared-by-zatca.xml`), saved.cleared_xml);
      // the printed copy the buyer receives, with the QR of the signed document
      const invoice = label.endsWith('invoice');
      const pdf = await T(x.c, async (t) => htmlToPdf(await invoiceHtml(invoice ? await FIN.invoicePrint(t, x.c, docId) : await FIN.notePrint(t, x.c, docId), await M.getCompany(t, x.c)), 'A4'));
      writeFileSync(join(process.argv[2], `${name}.pdf`), pdf);
    }
  }
  // the onboarded device that signed these samples, as the authority asks for it (serial, common name, provider)
  if (process.argv[2]) {
    const conn = (await T<any>(x.c, (t) => t.query('select seller, summary, environment, connected_at from einvoice_connections where company_id = $1', [x.c.companyId]))).rows[0];
    const serial = String(conn.seller.serial);
    writeFileSync(join(process.argv[2], 'onboarded-device.xlsx'), writeXlsx([{ name: 'Devices', widths: [34, 44, 22, 26, 20, 18, 14, 50],
      rows: [['Taxpayer name', 'Serial number of the onboarded device', 'Common name', 'Solution Provider name', 'VAT number', 'Environment', 'Onboarded on', 'Certificate serial'],
        [conn.seller.name, serial, conn.seller.common_name, serial.split('|')[0].replace(/^1-/, ''), conn.seller.vat_number, conn.environment,
          new Date(conn.connected_at).toISOString().slice(0, 10), conn.summary?.certificate_serial ?? '']] }]));
    console.log('device:', serial, conn.seller.common_name);
  }
  process.exitCode = bad ? 1 : 0;
} finally { await closeBrowser(); await pool.end(); await dropDatabase(process.env.PG_DATABASE!); }

