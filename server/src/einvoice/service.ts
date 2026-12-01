import { platformTx, tx, type Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { isManager, requireOp } from '../core/types.ts';
import { DomainError, fail } from '../core/errors.ts';
import { audit } from '../core/audit.ts';
import { INITIAL_PIH as INITIAL_PIH_TEXT } from '../core/zatca.ts';
import { readInvoice } from '../trader/sales-finance.ts';
import { current, environment, provider } from './provider.ts';
import type { Address, Document, Line, Seller } from './types.ts';

// The system's side of e-invoicing: a company's connection (its device with the authority), the sales documents as
// Documents, and sending them — by hand, or by the sweep that picks up whatever is still waiting. The device's chain
// (its own counter and previous-invoice hash) lives on the connection and advances only when a document is signed,
// under a row lock, so two senders never sign with the same counter.

const SENT = new Set(['cleared', 'reported']);
const KINDS = new Set(['invoice', 'credit_note', 'debit_note']);
const MAX_TRIES = 6;
const VAT_NO = /^3\d{13}3$/;
const SANDBOX_OTP = '123345';
// the solution provider name as registered with the authority; it goes into every device serial (1-<name>|2-<version>|3-<serial>)
const SOLUTION_NAME = (process.env.ZATCA_SOLUTION_NAME || 'Trenaza').replace(/[|]/g, '').trim();

// ---------------------------------------------------------------- the company's connection
export async function connectionOf(t: Tx, companyId: number, lock = false) {
  const { rows: [r] } = await t.query(`select * from einvoice_connections where company_id = $1${lock ? ' for update' : ''}`, [companyId]);
  return r ?? null;
}
// what the owner sees (never the device's key or secrets)
export async function status(t: Tx, c: Ctx) {
  requireOp(c, 'view');
  const conn = await connectionOf(t, c.companyId);
  const { rows: [co] } = await t.query('select name, vat_number, cr_number, activity from companies where id = $1', [c.companyId]);
  const env = await environment();
  const { rows: [counts] } = await t.query(
    `select count(*) filter (where status in ('internal','unknown'))::int as waiting, count(*) filter (where status = 'rejected')::int as rejected,
            count(*) filter (where status in ('cleared','reported'))::int as sent from sales_tax_documents where company_id = $1`, [c.companyId]);
  return {
    connected: !!conn, provider: (conn ? provider(conn.provider) : await current()).label,
    environment: conn?.environment ?? env, platform_environment: env, sandbox_otp: env === 'sandbox' && c.role === 'platform' ? SANDBOX_OTP : null,
    connected_at: conn?.connected_at ?? null, seller: conn?.seller ?? null, summary: conn?.summary ?? null,
    chain: conn ? { counter: conn.chain_icv } : null, counts,
    company: { name: co.name, vat_number: co.vat_number, cr_number: co.cr_number, activity: co.activity },
  };
}

type ConnectInput = { otp?: string; address?: Partial<Address>; id_scheme?: string; id_number?: string; types?: Seller['types']; unit_name?: string };
// the company's manager links the company's own Fatoora account (the OTP is theirs); the platform admin can do
// the same for support (see onboard). Employees cannot.
export async function connect(t: Tx, c: Ctx, input: ConnectInput) {
  if (!isManager(c)) fail('ربط المنشأة بالهيئة لمدير المنشأة فقط', 403);
  const { rows: [co] } = await t.query('select id, code, name, vat_number, cr_number, activity from companies where id = $1', [c.companyId]);
  const env = await environment();
  const otp = String(input.otp ?? (env === 'sandbox' ? SANDBOX_OTP : '')).trim();
  if (!/^\d{6}$/.test(otp)) fail('أدخل رمز التحقق (6 أرقام) من بوابة فاتورة', 400, { field: 'otp' });
  if (!VAT_NO.test(String(co.vat_number ?? ''))) fail('سجّل الرقم الضريبي للمنشأة (15 رقمًا يبدأ وينتهي بـ 3) في بيانات المنشأة أولًا', 400, { field: 'vat_number' });
  const a = input.address ?? {};
  const need = (v: unknown, field: string, label: string) => { if (!String(v ?? '').trim()) fail(`أدخل ${label} في العنوان الوطني`, 400, { field: `address.${field}` }); };
  need(a.street, 'street', 'اسم الشارع'); need(a.building, 'building', 'رقم المبنى'); need(a.district, 'district', 'الحي');
  need(a.city, 'city', 'المدينة'); need(a.postal_code, 'postal_code', 'الرمز البريدي');
  if (!/^\d{4}$/.test(String(a.building).trim())) fail('رقم المبنى 4 أرقام', 400, { field: 'address.building' });
  if (!/^\d{5}$/.test(String(a.postal_code).trim())) fail('الرمز البريدي 5 أرقام', 400, { field: 'address.postal_code' });
  const idNumber = String(input.id_number ?? co.cr_number ?? '').trim();
  if (!idNumber) fail('أدخل رقم السجل التجاري (أو معرّف البائع الآخر)', 400, { field: 'id_number' });
  const types = input.types === 'standard' || input.types === 'simplified' ? input.types : 'both';
  const prior = await connectionOf(t, c.companyId, true);
  const p = await current();
  const seller: Seller = {
    vat_number: co.vat_number, name: co.name, unit_name: String(input.unit_name ?? '').trim() || co.name,
    common_name: `${co.code}-${c.companyId}`,
    // the device serial stays the same when a company connects again (a renewed certificate, the same chain)
    serial: prior?.seller?.serial ?? `1-${SOLUTION_NAME}|2-1.0|3-${co.code}-${c.companyId}-${Date.now().toString(36)}`,
    industry: co.activity || 'تجارة', id_scheme: input.id_scheme && /^(CRN|MOM|MLS|700|SAG|OTH)$/.test(input.id_scheme) ? input.id_scheme : 'CRN', id_number: idNumber,
    address: { street: String(a.street).trim(), additional_street: a.additional_street || null, building: String(a.building).trim(), plot: a.plot || null,
      district: String(a.district).trim(), city: String(a.city).trim(), postal_code: String(a.postal_code).trim(), region: a.region || null, country: 'SA' },
    types,
  };
  const done = await p.connect(seller, otp, env);
  // a company moved to another environment starts a fresh chain there
  const restart = !prior || prior.environment !== env;
  await t.query(
    `insert into einvoice_connections(company_id, provider, environment, credentials, seller, summary, connected_by) values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (company_id) do update set provider = $2, environment = $3, credentials = $4, seller = $5, summary = $6, connected_by = $7, connected_at = now()
       ${restart ? ", chain_icv = 0, chain_hash = null, since = now()" : ''}`,
    [c.companyId, p.key, env, JSON.stringify(done.credentials), JSON.stringify(seller), JSON.stringify(done.summary), c.userId]);
  await audit(t, c, 'einvoice.connect', 'company', c.companyId, { after: { provider: p.key, environment: env, restart } });
  return status(t, c);
}

// The platform admin onboards a company (at creation, or later to retry or renew the certificate). The company's
// VAT and CR numbers can be set in the same step; the owner only sees the result.
export type OnboardInput = ConnectInput & { vat_number?: string; cr_number?: string };
const platformCtx = (admin: { id: number; full_name?: string }, companyId: number): Ctx =>
  ({ userId: admin.id, userName: admin.full_name ?? 'إدارة المنصة', companyId, role: 'platform', branchId: null, via: 'web' });
export function onboard(admin: { id: number; full_name?: string }, companyId: number, input: OnboardInput) {
  return tx({ companyId, branchScope: 'all', userId: admin.id }, async (t) => {
    const vat = String(input.vat_number ?? '').trim(), cr = String(input.cr_number ?? '').trim();
    if (vat && !VAT_NO.test(vat)) fail('الرقم الضريبي 15 رقمًا يبدأ وينتهي بـ 3', 400, { field: 'vat_number' });
    if (vat || cr) await t.query('update companies set vat_number = coalesce($2, vat_number), cr_number = coalesce($3, cr_number) where id = $1', [companyId, vat || null, cr || null]);
    return connect(t, platformCtx(admin, companyId), { ...input, id_number: input.id_number || cr || undefined });
  });
}
export const statusFor = (admin: { id: number; full_name?: string }, companyId: number) =>
  tx({ companyId, branchScope: 'all', userId: admin.id }, (t) => status(t, platformCtx(admin, companyId)));

// ---------------------------------------------------------------- a sales document, as a Document
const dec = (v: unknown) => String(v ?? '0');
const addressOf = (b: any): Address | null => (b && (b.city || b.street) ? {
  street: b.street || null, building: b.buildingNumber || null, district: b.district || null, city: b.city || null, postal_code: b.postalCode || null, country: b.country || 'SA',
} : null);
// the exemption reason code written in the document's tax reason (VATEX-SA-…); out of scope has only one
function exemption(category: string, reason: string | null) {
  if (category === 'S') return { exemption_code: null, exemption_text: null };
  const code = String(reason ?? '').toUpperCase().match(/VATEX-SA-[A-Z0-9.-]+/)?.[0] ?? (category === 'O' ? 'VATEX-SA-OOS' : null);
  const text = String(reason ?? '').replace(/VATEX-SA-[A-Z0-9.-]+/i, '').replace(/^[\s:—-]+/, '').trim();
  return { exemption_code: code, exemption_text: text || null };
}

export async function documentOf(t: Tx, c: Ctx, taxId: number): Promise<Document> {
  const { rows: [td] } = await t.query(
    `select t.*, d.kind as sal_kind, d.number, d.date, d.payload, d.created_at as issued, d.party_id, p.name as party_name, p.vat_number as party_vat,
            inv.number as invoice_number, inv.payload as invoice_payload
     from sales_tax_documents t join sal_documents d on d.id = t.document_id left join parties p on p.id = d.party_id
     left join sal_documents inv on inv.id = (d.payload->>'invoice_id')::int where t.id = $1 and t.company_id = $2`, [taxId, c.companyId]);
  if (!td) fail('السجل غير موجود', 404);
  const kind = td.doc_kind;
  if (!KINDS.has(kind)) fail('هذا النوع من المستندات لا يُرسل للهيئة من هنا بعد (الدفعات المقدمة وإشعارات ردها)', 409, { code: 'not_supported' });
  const p = td.payload ?? {};
  // a note names the buyer of the invoice it corrects
  const billing = p.billing ?? td.invoice_payload?.billing ?? {};
  const buyer = td.party_id ? { name: billing.legalName || td.party_name, vat_number: billing.taxField ?? td.party_vat ?? null,
    id_scheme: billing.identifierType || null, id_number: billing.identifierNumber || null, address: addressOf(billing) } : null;
  const base = {
    type: (td.invoice_type === 'simplified' ? 'simplified' : 'standard') as Document['type'],
    issued_at: new Date(td.issued).toISOString(), supply_date: String(td.date instanceof Date ? td.date.toISOString() : td.date).slice(0, 10),
    buyer, notes: p.notes ?? null,
  };
  if (kind === 'invoice') {
    const r = await readInvoice(t, c, td.document_id);
    const reason = p.tax_reason ?? null;
    const lines: Line[] = r.lines.map((l: any) => {
      const tax = l.tax_snapshot ?? {};
      const category = (tax.category ?? 'S') as Line['category'];
      return { name: l.item_name ?? 'صنف', quantity: dec(l.qty), price: dec(l.price), discount: (Number(l.discount) + Number(l.header_share)).toFixed(2),
        net: dec(l.net), vat: dec(l.vat), category, rate: dec(tax.rate ?? 0), ...exemption(category, reason) };
    });
    return { ...base, kind: 'invoice', number: `INV-${td.number}`, currency: r.invoice.currency ?? 'SAR', rate: r.invoice.rate ?? null,
      lines, reference: null, payment: r.invoice.due_date ? 'credit' : 'cash', expected_total: dec(r.invoice.gross) };
  }
  const { rows: noteLines } = await t.query(
    `select n.net::text, n.vat::text, il.tax_snapshot, il.item_snapshot, inv.payload->>'tax_reason' as tax_reason
     from sales_note_lines n left join sales_invoice_lines il on il.id = n.invoice_line_id left join sal_documents inv on inv.id = il.document_id
     where n.document_id = $1 order by n.id`, [td.document_id]);
  const h = (v: string | number) => (Number(v) / 100).toFixed(2);
  const lines: Line[] = noteLines.map((n) => {
    const tax = n.tax_snapshot ?? {}, net = Number(n.net), vat = Number(n.vat);
    const category = (tax.category ?? (vat ? 'S' : 'O')) as Line['category'];
    return { name: n.item_snapshot?.name_ar ?? (kind === 'credit_note' ? 'إشعار دائن' : 'إشعار مدين'), quantity: '1', price: h(net), discount: '0', net: h(net), vat: h(vat),
      category, rate: dec(tax.rate ?? (net ? ((vat / net) * 100).toFixed(2) : 0)), ...exemption(category, n.tax_reason) };
  });
  const total = noteLines.reduce((s, n) => s + Number(n.net) + Number(n.vat), 0);
  return { ...base, kind: kind as Document['kind'], number: `${kind === 'credit_note' ? 'CN' : 'DN'}-${td.number}`, currency: 'SAR', rate: null, lines,
    reference: { number: td.invoice_number ? `INV-${td.invoice_number}` : String(p.invoice_id ?? ''), reason: p.reason ?? (kind === 'credit_note' ? 'تصحيح' : 'تعديل') },
    payment: null, expected_total: h(total) };
}

// ---------------------------------------------------------------- sending
async function record(t: Tx, c: Ctx, taxId: number, provider: string, out: { status: string; qr?: string | null; xml?: string | null; warnings: string[]; errors: string[] }) {
  const attempt = { at: new Date().toISOString(), status: out.status, errors: out.errors, warnings: out.warnings, by: c.userId };
  await t.query(
    `update sales_tax_documents set status = $3, provider = $4, qr = coalesce($5, qr), cleared_xml = coalesce($6, cleared_xml), warnings = $7, errors = $8,
       submitted_at = now(), attempts = attempts || $9::jsonb where id = $1 and company_id = $2`,
    [taxId, c.companyId, out.status, provider, out.qr ?? null, out.xml ?? null, JSON.stringify(out.warnings), JSON.stringify(out.errors), JSON.stringify([attempt])]);
}

export async function submit(t: Tx, c: Ctx, taxId: number) {
  requireOp(c, 'view');
  const { rows: [row] } = await t.query('select * from sales_tax_documents where id = $1 and company_id = $2 for update', [taxId, c.companyId]);
  if (!row) fail('السجل غير موجود', 404);
  if (SENT.has(row.status)) return { id: taxId, status: row.status, already: true };
  if (row.status === 'rejected') fail('رفضت الهيئة هذا المستند؛ يُصحَّح بمستند جديد (إشعار أو فاتورة بديلة) ولا يُعاد إرساله', 409, { code: 'rejected' });
  const conn = await connectionOf(t, c.companyId, true); // the lock that orders the chain
  if (!conn) fail('المنشأة غير مربوطة بالفوترة الإلكترونية بعد؛ يربطها المالك من شاشة متابعة الفوترة الإلكترونية', 409, { code: 'not_configured' });
  const p = provider(conn.provider);
  const doc = await documentOf(t, c, taxId);
  let signed = row.signed_xml ? { xml: row.signed_xml as string, hash: row.chain_hash as string, qr: row.qr as string } : null;
  if (!signed) {
    // signed once, in the device's chain; a resend after no answer sends the very same document
    try {
      signed = p.sign(conn.credentials, conn.seller, doc, { uuid: row.uuid, icv: conn.chain_icv + 1, previous_hash: conn.chain_hash ?? INITIAL_PIH_TEXT });
    } catch (e) {
      // a document that cannot be valid is never sent; it is recorded as refused here with the reason
      if (!(e instanceof DomainError)) throw e;
      await record(t, c, taxId, conn.provider, { status: 'rejected', warnings: [], errors: [`رفض قبل الإرسال: ${e.message}`] });
      return { id: taxId, status: 'rejected', errors: [e.message], warnings: [] };
    }
    await t.query('update einvoice_connections set chain_icv = chain_icv + 1, chain_hash = $2 where company_id = $1', [c.companyId, signed.hash]);
    await t.query(`update sales_tax_documents set signed_xml = $2, chain_icv = $3, chain_hash = $4, chain_previous = $5, qr = $6 where id = $1`,
      [taxId, signed.xml, conn.chain_icv + 1, signed.hash, conn.chain_hash ?? INITIAL_PIH_TEXT, signed.qr]);
  }
  const out = await p.send(conn.credentials, doc, { ...signed, uuid: row.uuid });
  await record(t, c, taxId, conn.provider, out);
  return { id: taxId, status: out.status, errors: out.errors, warnings: out.warnings };
}
// The signed (or, once cleared, the authority's stamped) XML of a document, for download.
export async function xmlOf(t: Tx, c: Ctx, taxId: number) {
  requireOp(c, 'view');
  const { rows: [r] } = await t.query('select uuid, signed_xml, cleared_xml from sales_tax_documents where id = $1 and company_id = $2', [taxId, c.companyId]);
  if (!r) fail('السجل غير موجود', 404);
  if (!r.signed_xml) fail('لم يُوقّع المستند بعد', 409, { code: 'not_signed' });
  return { uuid: r.uuid, xml: r.cleared_xml ?? r.signed_xml, stamped: !!r.cleared_xml };
}

// Whatever a connected company issued since it was first connected (in this environment) and is not yet with the authority goes, oldest first.
// Each document is its own transaction, so one refusal never holds up the rest.
export async function sweep() {
  const { rows: conns } = await platformTx((t) => t.query('select company_id, connected_by, since from einvoice_connections'));
  let sent = 0;
  for (const k of conns) {
    const c: Ctx = { userId: k.connected_by, userName: 'الإرسال التلقائي', companyId: k.company_id, role: 'manager', branchId: null, via: 'system' };
    const { rows } = await tx({ companyId: k.company_id }, (t) => t.query(
      `select id from sales_tax_documents where company_id = $1 and status in ('internal','unknown') and created_at >= $2
         and jsonb_array_length(attempts) < $3 and doc_kind = any($4::text[]) order by icv limit 20`,
      [k.company_id, k.since, MAX_TRIES, [...KINDS]]));
    for (const r of rows) {
      try { await tx({ companyId: k.company_id, userId: k.connected_by, branchScope: 'all' }, (t) => submit(t, c, r.id)); sent++; }
      catch (e) { console.error('e-invoice sweep', k.company_id, r.id, (e as Error).message); }
    }
  }
  return sent;
}
export const startSweep = (everyMs = 60_000) => setInterval(() => { void sweep().catch((e) => console.error('e-invoice sweep', e)); }, everyMs).unref();
