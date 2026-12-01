// Direct e-invoicing with the authority (2026-11-03): onboarding, the device chain and every answer the gateway can
// give, against a local double of the Fatoora gateway. The double checks what the real one checks first: the hash in
// the body is the hash of the XML as sent (without the signature block, cac:Signature and the QR), and each
// document's PIH is the previous document's hash. The live sandbox run is server/scripts/zatca-sandbox.ts.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';

process.env.PG_DATABASE = `daftar_einv_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-einv-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx, adminPool } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const P = await import('../src/trader/products.ts');
const VAT = await import('../src/trader/vat.ts');
const COM = await import('../src/trader/sales-commercial.ts');
const FIN = await import('../src/trader/sales-finance.ts');
const EINV = await import('../src/einvoice/service.ts');
const API = await import('../src/einvoice/zatca/api.ts');
const PLAT = await import('../src/platform.ts');
const { buildApp } = await import('../src/http/app.ts');
const { INITIAL_PIH } = await import('../src/core/zatca.ts');
type Ctx = import('../src/core/types.ts').Ctx;

// a certificate the developer portal issued (public test material); the double hands it out as every CSID
const CERT = 'MIICQTCCAeagAwIBAgIGAaGiOBTkMAoGCCqGSM49BAMCMBUxEzARBgNVBAMMCmVJbnZvaWNpbmcwHhcNMjYxMTAzMTYyMjIxWhcNMzExMTAyMjEwMDAwWjB1MQswCQYDVQQGEwJTQTEWMBQGA1UECwwNUml5YWRoIEJyYW5jaDEmMCQGA1UECgwdTWF4aW11bSBTcGVlZCBUZWNoIFN1cHBseSBMVEQxJjAkBgNVBAMMHVRTVC04ODY0MzExNDUtMzk5OTk5OTk5OTAwMDAzMFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEMTSxY8mscXHu4YWN7V5GT2Ym2nzIQ2kRP+NhB2oyxLXhO/HEvm32wNWV63vxQKnosT6AEXTYt3dbbCnf7uQ1AKOBxDCBwTAMBgNVHRMBAf8EAjAAMIGwBgNVHREEgagwgaWkgaIwgZ8xPjA8BgNVBAQMNTEtRGFmdGFyfDItMS4wfDMtZWQyMmYxZDgtZTZhMi0xMTE4LTliNTgtZDlhOGYxMWU0NDVmMR8wHQYKCZImiZPyLGQBAQwPMzk5OTk5OTk5OTAwMDAzMQ0wCwYDVQQMDAQxMTAwMREwDwYDVQQaDAhSUlJEMjkyOTEaMBgGA1UEDwwRU3VwcGx5IGFjdGl2aXRpZXMwCgYIKoZIzj0EAwIDSQAwRgIhANyhqsWV1RrczdPA2UocpQwmO8dk9tMuQKvDsGj1R6tnAiEA9VFdWbzapuoLbQqhS2KBS8PcDjyCn2Wx503KCIn/1tc=';
const TOKEN = Buffer.from(CERT).toString('base64');

let adminId = 0, tpl = 0, server: Server;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);
const day = '2026-11-03';

// ---------------------------------------------------------------- the gateway double
type Seen = { path: string; otp?: string; auth?: string; hash: string; uuid: string; icv: number; pih: string; xml: string };
const seen: Seen[] = [];
let mode: Record<string, 'drop' | 'reject' | 'busy' | undefined> = {}; // by the document number in the XML
const hashOf = (xml: string) => createHash('sha256').update(xml.replace(/^<\?xml[^>]*\?>\n/, '').replace(/<ext:UBLExtensions>.*<\/ext:UBLExtensions>/s, '')
  .replace(/<cac:AdditionalDocumentReference><cbc:ID>QR<\/cbc:ID>.*?<\/cac:AdditionalDocumentReference>/s, '').replace(/<cac:Signature>.*?<\/cac:Signature>/s, '')).digest('base64');
before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const body = raw ? JSON.parse(raw) : {};
      const path = req.url!.replace(/^\/sandbox/, '');
      if (path === '/compliance') return req.headers.otp === '123345' && body.csr ? send(200, { requestID: 1, binarySecurityToken: TOKEN, secret: 'c-secret', dispositionMessage: 'ISSUED' })
        : send(400, { errors: [{ code: 'Invalid-OTP', message: 'OTP is not valid' }] });
      if (path === '/production/csids') return send(200, { requestID: 2, binarySecurityToken: TOKEN, secret: 'p-secret', dispositionMessage: 'ISSUED' });
      const xml = Buffer.from(body.invoice, 'base64').toString('utf8');
      const number = xml.match(/<cbc:ID>([^<]+)<\/cbc:ID><cbc:UUID>/)?.[1] ?? '';
      const s: Seen = { path, auth: Buffer.from(String(req.headers.authorization).slice(6), 'base64').toString(), hash: body.invoiceHash, uuid: body.uuid, xml,
        icv: Number(xml.match(/<cbc:ID>ICV<\/cbc:ID><cbc:UUID>(\d+)/)?.[1]), pih: xml.match(/<cbc:ID>PIH<\/cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text\/plain">([^<]+)/)?.[1] ?? '' };
      seen.push(s);
      const v = (errs: any[] = []) => ({ validationResults: { infoMessages: [], warningMessages: [], errorMessages: errs, status: errs.length ? 'ERROR' : 'PASS' } });
      if (hashOf(xml) !== body.invoiceHash) return send(400, { ...v([{ code: 'invalid-invoice-hash', message: 'hash mismatch' }]) });
      const m = mode[number];
      if (m === 'drop') { mode[number] = undefined; return req.socket.destroy(); }
      if (m === 'busy') { mode[number] = undefined; return send(503, { message: 'busy' }); }
      if (m === 'reject') return send(400, { ...v([{ code: 'BR-KSA-XX', message: 'rejected by rule' }]), clearanceStatus: 'NOT_CLEARED' });
      if (path === '/compliance/invoices') return send(200, { ...v(), clearanceStatus: xml.includes('name="0100000"') ? 'CLEARED' : null, reportingStatus: xml.includes('name="0200000"') ? 'REPORTED' : null });
      if (path === '/invoices/clearance/single') return send(200, { ...v(), clearanceStatus: 'CLEARED', clearedInvoice: Buffer.from(xml.replace('</Invoice>', '<!--stamped--></Invoice>')).toString('base64') });
      if (path === '/invoices/reporting/single') return send(200, { ...v(), reportingStatus: 'REPORTED' });
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  API.setBase((env) => `http://127.0.0.1:${port}/${env}`);
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tpl = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { server.close(); await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function books(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, vat_number: '399999999900003', manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير', seat_limit: 3 }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id!, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tpl, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  await T(c, (t) => VAT.seedTaxes(t, c));
  const branch = (await T(c, (t) => t.query('select id from branches where company_id = $1 order by id limit 1', [c.companyId]))).rows[0].id as number;
  const tax = async (code: string) => (await T(c, (t) => t.query('select id from tax_definitions where company_id = $1 and code = $2', [c.companyId, code]))).rows[0].id as number;
  const vatS = await tax('VAT-S'), vatZ = await tax('VAT-Z');
  const service = ((await T(c, (t) => P.saveProduct(t, c, { kind: 'service', sku: `${code}-S1`, name_ar: 'قص وتجهيز', service_unit: 'خدمة', sale_tax_id: vatS } as any))) as any).card;
  const consumer = (await T(c, (t) => COM.saveCustomer(t, c, { name: 'مستهلك', billing: { entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered' }, credit_limit: '100000.00' }))).card;
  const firm = (await T(c, (t) => COM.saveCustomer(t, c, { name: 'منشأة مشترية', credit_limit: '100000.00', billing: { entityType: 'company', dealing: 'business', country: 'SA', vatStatus: 'registered',
    legalName: 'شركة المشتري المحدودة', taxNumber: '399999999800003', city: 'الرياض', district: 'العليا', street: 'التحلية', buildingNumber: '1234', postalCode: '12345' } }))).card;
  const invoice = async (type: 'standard' | 'simplified', over: any = {}) => (await T(c, (t) => FIN.postInvoice(t, c, { date: day, path: 'direct', branch_id: branch, invoice_type: type,
    party_id: type === 'standard' ? firm.id : consumer.id, lines: [{ item_id: service.id, qty: '3', price: '33.33', tax_definition_id: vatS }], ...over }))) as any;
  const taxId = async (documentId: number) => (await T(c, (t) => t.query('select id from sales_tax_documents where document_id = $1', [documentId]))).rows[0].id as number;
  const row = async (id: number) => (await T(c, (t) => t.query('select * from sales_tax_documents where id = $1', [id]))).rows[0];
  // the platform admin onboards the company (as at company creation)
  const connect = (otp = '123345') => EINV.onboard({ id: adminId, full_name: 'مدير المنصة' }, c.companyId,
    { otp, cr_number: '1010010000', address: { street: 'الأمير سلطان', building: '2322', district: 'المربع', city: 'الرياض', postal_code: '23333' } });
  return { c, branch, vatS, vatZ, service, consumer, firm, invoice, taxId, row, connect };
}

describe('الربط المباشر مع الهيئة', () => {
  test('بدون ربط يرفض الإرسال بسبب صريح، ورمز OTP الخاطئ يرفض الربط', async () => {
    const x = await books('EA');
    const inv = await x.invoice('simplified');
    const id = await x.taxId(inv.invoice.id);
    await assert.rejects(T(x.c, (t) => EINV.submit(t, x.c, id)), /غير مربوطة/);
    await assert.rejects(x.connect('111111'), /رفضت الهيئة طلب الشهادة/);
    // an employee cannot link the company; its manager can (see the platform test)
    await assert.rejects(T({ ...x.c, role: 'employee' }, (t) => EINV.connect(t, { ...x.c, role: 'employee' }, { otp: '123345' })), /لمدير المنشأة فقط/);
    assert.equal((await T(x.c, (t) => EINV.status(t, x.c)) as any).sandbox_otp, null);
    assert.equal((await T(x.c, (t) => EINV.status(t, x.c))).connected, false);
  });

  test('الربط: شهادة امتثال ثم 6 فحوص (3 عادية و3 مبسطة) ثم شهادة الإنتاج؛ المفتاح والسر مشفران', async () => {
    const x = await books('EB');
    const before = seen.length;
    const st: any = await x.connect();
    const checks = seen.slice(before);
    assert.equal(checks.length, 6);
    assert.ok(checks.every((s) => s.path === '/compliance/invoices' && s.auth === `${TOKEN}:c-secret`));
    assert.deepEqual(checks.map((s) => s.icv), [1, 2, 3, 4, 5, 6]);
    assert.equal(checks[0].pih, INITIAL_PIH);
    for (let i = 1; i < 6; i++) assert.equal(checks[i].pih, checks[i - 1].hash);
    assert.deepEqual([st.connected, st.environment, st.chain.counter, st.summary.compliance_checks], [true, 'sandbox', 0, 6]);
    const conn = (await T(x.c, (t) => t.query('select credentials, connected_by from einvoice_connections where company_id = $1', [x.c.companyId]))).rows[0];
    assert.equal(conn.connected_by, adminId);
    const cr = (await T(x.c, (t) => t.query('select cr_number from companies where id = $1', [x.c.companyId]))).rows[0].cr_number;
    assert.equal(cr, '1010010000');
    assert.match(conn.credentials.key, /^v1:/); assert.match(conn.credentials.secret, /^v1:/);
    assert.ok(!JSON.stringify(st).includes('BEGIN EC PRIVATE KEY') && !JSON.stringify(st).includes('p-secret'));
  });

  test('التخليص والإبلاغ: العادية تُخلّص والمبسطة يُبلّغ عنها؛ العداد والبصمة السابقة متسلسلة؛ رمز QR المرحلة الثانية', async () => {
    const x = await books('EC');
    await x.connect();
    const a = await x.taxId((await x.invoice('standard')).invoice.id);
    const b = await x.taxId((await x.invoice('simplified')).invoice.id);
    const ra: any = await T(x.c, (t) => EINV.submit(t, x.c, a));
    const sa = seen.at(-1)!;
    const rb: any = await T(x.c, (t) => EINV.submit(t, x.c, b));
    const sb = seen.at(-1)!;
    assert.deepEqual([ra.status, rb.status, sa.path, sb.path], ['cleared', 'reported', '/invoices/clearance/single', '/invoices/reporting/single']);
    assert.equal(sa.auth, `${TOKEN}:p-secret`);
    assert.deepEqual([sa.icv, sb.icv, sa.pih, sb.pih], [1, 2, INITIAL_PIH, sa.hash]);
    const A = await x.row(a), B = await x.row(b);
    assert.ok(A.cleared_xml.includes('<!--stamped-->'));
    assert.equal(B.cleared_xml, null);
    // Phase 2 QR: tags 1–8 for standard, 1–9 for simplified
    const tags = (qr: string) => { const buf = Buffer.from(qr, 'base64'); const out: number[] = []; for (let i = 0; i < buf.length; i += 2 + buf[i + 1]) out.push(buf[i]); return out; };
    assert.deepEqual(tags(B.qr), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(tags(A.qr), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(sa.xml.includes('<cbc:PayableAmount currencyID="SAR">114.99</cbc:PayableAmount>'));
    // sending again is a no-op
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, a)) as any).already, true);
    const list: any[] = await T(x.c, (t) => FIN.listTaxDocuments(t, x.c));
    assert.deepEqual(list.map((r) => r.status_label).sort(), ['تم الإبلاغ للهيئة', 'مخلصة من الهيئة']);
    assert.ok(!('signed_xml' in list[0]));
  });

  test('بلا رد (انقطاع أو 503): تبقى «غير محسومة» وتُعاد بنفس المستند الموقع دون تقدم العداد', async () => {
    const x = await books('ED');
    await x.connect();
    const inv = await x.invoice('simplified');
    const id = await x.taxId(inv.invoice.id);
    mode[`INV-${inv.invoice.number}`] = 'drop';
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, id)) as any).status, 'unknown');
    const first = seen.at(-1)!;
    mode[`INV-${inv.invoice.number}`] = 'busy';
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, id)) as any).status, 'unknown');
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, id)) as any).status, 'reported');
    const last = seen.at(-1)!;
    assert.deepEqual([last.hash, last.icv, last.uuid], [first.hash, 1, first.uuid]);
    assert.equal((await x.row(id)).attempts.length, 3);
    assert.equal((await T(x.c, (t) => EINV.status(t, x.c)) as any).chain.counter, 1);
  });

  test('رفض الهيئة يُسجل بأسبابه ولا يُعاد؛ والمستند التالي يكمل السلسلة بعد المرفوض', async () => {
    const x = await books('EE');
    await x.connect();
    const bad = await x.invoice('standard');
    const id = await x.taxId(bad.invoice.id);
    mode[`INV-${bad.invoice.number}`] = 'reject';
    const r: any = await T(x.c, (t) => EINV.submit(t, x.c, id));
    assert.equal(r.status, 'rejected');
    assert.match(r.errors.join(), /BR-KSA-XX/);
    const rejected = seen.at(-1)!;
    await assert.rejects(T(x.c, (t) => EINV.submit(t, x.c, id)), /رفضت الهيئة هذا المستند/);
    mode = {};
    const next = await x.taxId((await x.invoice('standard')).invoice.id);
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, next)) as any).status, 'cleared');
    assert.deepEqual([seen.at(-1)!.icv, seen.at(-1)!.pih], [2, rejected.hash]);
    // the rejected one was never accepted: it is cancelled and issued again; the cleared one is not
    const nextDoc = (await x.row(next)).document_id;
    await assert.rejects(T(x.c, (t) => FIN.cancelInvoice(t, x.c, nextDoc, { reason: 'خطأ' })), /صححها بإشعار دائن/);
    const gone: any = await T(x.c, (t) => FIN.cancelInvoice(t, x.c, bad.invoice.id, { reason: 'رفضتها الهيئة — تصدر من جديد' }));
    assert.equal(gone.cancelled, true);
    assert.equal((await x.row(id)).status, 'cancelled');
  });

  test('إشعار دائن ومدين يشيران للفاتورة ويحملان السبب؛ بند صفري بلا رمز VATEX يُرفض قبل الإرسال ولا يستهلك عدادًا', async () => {
    const x = await books('EF');
    await x.connect();
    const inv = await x.invoice('standard');
    const invId = await x.taxId(inv.invoice.id);
    await T(x.c, (t) => EINV.submit(t, x.c, invId));
    const cn: any = await T(x.c, (t) => FIN.postNote(t, x.c, { kind: 'credit', date: day, reason: 'حسم جودة', lines: [{ invoice_line_id: inv.lines[0].id, net: '10.00' }] }));
    const cnId = await x.taxId(cn.id ?? cn.note?.id ?? cn.document?.id);
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, cnId)) as any).status, 'cleared');
    const s = seen.at(-1)!;
    assert.ok(s.xml.includes('<cbc:InvoiceTypeCode name="0100000">381</cbc:InvoiceTypeCode>'));
    assert.ok(s.xml.includes(`<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>INV-${inv.invoice.number}</cbc:ID>`));
    assert.ok(s.xml.includes('<cbc:InstructionNote>حسم جودة</cbc:InstructionNote>'));
    assert.ok(s.xml.includes('<cbc:PayableAmount currencyID="SAR">11.50</cbc:PayableAmount>'));
    // zero-rated without a reason code: refused here, nothing sent, the counter stays
    const zero = await x.invoice('standard', { tax_reason: 'تصدير', lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatZ }] });
    const zid = await x.taxId(zero.invoice.id);
    const count = seen.length;
    const r: any = await T(x.c, (t) => EINV.submit(t, x.c, zid));
    assert.equal(r.status, 'rejected');
    assert.match(r.errors[0], /VATEX/);
    assert.equal(seen.length, count);
    assert.equal((await T(x.c, (t) => EINV.status(t, x.c)) as any).chain.counter, 2);
    // with the code in the reason it goes
    const ok = await x.invoice('standard', { tax_reason: 'VATEX-SA-32 صادرات السلع', lines: [{ item_id: x.service.id, qty: '1', price: '100.00', tax_definition_id: x.vatZ }] });
    const okId = await x.taxId(ok.invoice.id);
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, okId)) as any).status, 'cleared');
    assert.ok(seen.at(-1)!.xml.includes('<cbc:TaxExemptionReasonCode>VATEX-SA-32</cbc:TaxExemptionReasonCode><cbc:TaxExemptionReason>صادرات السلع</cbc:TaxExemptionReason>'));
  });

  test('BR-KSA-14: معرّف مشترٍ بنوع غير صالح (كما كُتب «u» يدويًا) — المبسطة تُرسل بدونه، والعادية تُرفض قبل الإرسال دون عداد؛ والتسمية العربية تُقرأ رمزًا', async () => {
    const x = await books('EK');
    await x.connect();
    // an older card's stray value, written past the guards as it was before they existed
    const billing = async (docId: number, b: any) => {
      const admin = adminPool(process.env.PG_DATABASE);
      try {
        const cl = await admin.connect();
        try {
          await cl.query('begin'); await cl.query('set local session_replication_role = replica');
          await cl.query(`update sal_documents set payload = jsonb_set(payload, '{billing}', coalesce(payload->'billing', '{}'::jsonb) || $2::jsonb) where id = $1`, [docId, JSON.stringify(b)]);
          await cl.query('commit');
        } finally { cl.release(); }
      } finally { await admin.end(); }
    };
    const bad = { identifierType: 'u', identifierNumber: '111111111', legalName: 'عميل نقدية', city: 'الرياض', street: 'جاكرتا', district: 'التعاون', buildingNumber: '1111', postalCode: '11111', taxField: null };
    const simple = await x.invoice('simplified');
    await billing(simple.invoice.id, bad);
    const simpleId = await x.taxId(simple.invoice.id);
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, simpleId)) as any).status, 'reported');
    assert.ok(!seen.at(-1)!.xml.includes('schemeID="u"'));
    // a tax invoice to a buyer without a VAT number (as the cash customer in production was)
    const person = (await T(x.c, (t) => COM.saveCustomer(t, x.c, { name: 'عميل نقدية', credit_limit: '100000.00', billing: { entityType: 'individual', dealing: 'consumer', country: 'SA', vatStatus: 'unregistered',
      legalName: 'عميل نقدية', identifierType: 'NAT', identifierNumber: '1012345678', city: 'الرياض', district: 'التعاون', street: 'جاكرتا', buildingNumber: '1111', postalCode: '11111' } }))).card;
    const std = await x.invoice('standard', { party_id: person.id });
    await billing(std.invoice.id, bad);
    const stdId = await x.taxId(std.invoice.id);
    const count = seen.length;
    const r: any = await T(x.c, (t) => EINV.submit(t, x.c, stdId));
    assert.equal(r.status, 'rejected');
    assert.match(r.errors[0], /معرّف المشتري/);
    assert.equal(seen.length, count);
    assert.equal((await T(x.c, (t) => EINV.status(t, x.c)) as any).chain.counter, 1);
    // a label typed in Arabic is read as the authority's code
    const named = await x.invoice('simplified');
    await billing(named.invoice.id, { ...bad, identifierType: 'هوية وطنية', identifierNumber: '1012 345 678' });
    const namedId = await x.taxId(named.invoice.id);
    assert.equal((await T(x.c, (t) => EINV.submit(t, x.c, namedId)) as any).status, 'reported');
    assert.ok(seen.at(-1)!.xml.includes('<cbc:ID schemeID="NAT">1012345678</cbc:ID>'));
  });

  test('إدارة المنصة: إنشاء شركة مع الربط بالهيئة في نفس الخطوة؛ والرفض لا يلغي الإنشاء ويُعاد من صف الشركة؛ ومدير الشركة لا يصل لمسارات الربط', async () => {
    const app = buildApp();
    const token = PLAT.newToken();
    await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + interval '1 hour')`, [PLAT.sha256(token), adminId]);
    const call = (method: string, url: string, payload?: unknown) => app.inject({ method: method as any, url, headers: { cookie: `daftar_session=${token}` }, ...(payload ? { payload: payload as any } : {}) });
    const zatca = (otp: string) => ({ otp, unit_name: 'الفرع الرئيسي', types: 'both', address: { street: 'العليا', building: '1234', district: 'الورود', city: 'الرياض', postal_code: '12345' } });
    const ok = await call('POST', '/api/admin/companies', { code: 'EH', name: 'شركة EH', vat_number: '399999999900003', cr_number: '1010101010', manager_name: 'م', manager_email: 'eh@m.test', zatca: zatca('123345') });
    assert.equal(ok.statusCode, 200, ok.body);
    const okBody = ok.json();
    assert.deepEqual([okBody.einvoice?.connected, okBody.einvoice_error], [true, null]);
    const bad = (await call('POST', '/api/admin/companies', { code: 'EI', name: 'شركة EI', vat_number: '399999999900003', cr_number: '1111111111', manager_name: 'م', manager_email: 'ei@m.test', zatca: zatca('000000') })).json();
    assert.ok(bad.company.id);
    assert.match(bad.einvoice_error, /رفضت الهيئة طلب الشهادة/);
    const retry = await call('POST', `/api/admin/companies/${bad.company.id}/einvoice`, { ...zatca('123345'), cr_number: '2020202020' });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json().connected, true);
    const list = (await call('GET', '/api/admin/companies')).json().companies;
    assert.deepEqual(list.filter((c: any) => ['EH', 'EI'].includes(c.code)).map((c: any) => c.einvoice_environment), ['sandbox', 'sandbox']);
    // a company manager cannot use the platform's route, but links the company from its own settings
    const x = await books('EJ');
    const mt = PLAT.newToken();
    await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + interval '1 hour')`, [PLAT.sha256(mt), x.c.userId]);
    const m1 = await app.inject({ method: 'POST', url: `/api/admin/companies/${x.c.companyId}/einvoice`, headers: { cookie: `daftar_session=${mt}`, 'x-company-id': String(x.c.companyId) }, payload: zatca('123345') });
    assert.equal(m1.statusCode, 403);
    const m2 = await app.inject({ method: 'POST', url: '/api/einvoice/connect', headers: { cookie: `daftar_session=${mt}`, 'x-company-id': String(x.c.companyId) }, payload: { ...zatca('123345'), id_number: '3030303030' } });
    assert.equal(m2.statusCode, 200, m2.body);
    assert.equal(m2.json().connected, true);
    assert.equal(m2.json().seller.address.city, 'الرياض');
    await app.close();
  });

  test('الإرسال التلقائي يرسل المنتظر بالترتيب ويتجاوز الشركات غير المربوطة', async () => {
    const x = await books('EG');
    await x.connect();
    const ids = [await x.taxId((await x.invoice('simplified')).invoice.id), await x.taxId((await x.invoice('standard')).invoice.id)];
    await EINV.sweep();
    const rows = await Promise.all(ids.map(x.row));
    assert.deepEqual(rows.map((r) => [r.status, r.chain_icv]), [['reported', 1], ['cleared', 2]]);
  });
});
