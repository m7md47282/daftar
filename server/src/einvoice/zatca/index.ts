import { randomUUID } from 'node:crypto';
import { fail } from '../../core/errors.ts';
import { decrypt, encrypt } from '../../platform.ts';
import { INITIAL_PIH } from '../../core/zatca.ts';
import type { Chain, Connected, Document, Environment, Outcome, Provider, Seller, Signed } from '../types.ts';
import * as api from './api.ts';
import { csr, newKey } from './csr.ts';
import { certificateFacts, signDocument } from './sign.ts';
import { scaled } from './ubl.ts';

// The authority's own API, directly. Onboarding a company: a fresh device key and CSR, the compliance certificate
// for the owner's one-time password, the compliance checks (one sample of each document type the company issues,
// signed with that certificate), then the production certificate. Sending: clearance for standard documents,
// reporting for simplified ones. The private key and the secrets are kept encrypted with the platform key.

const TYPES = { standard: '1000', simplified: '0100', both: '1100' } as const;
const SAMPLE_BUYER = { name: 'عميل اختبار الامتثال', vat_number: '399999999800003', id_scheme: null, id_number: null,
  address: { street: 'الملك فهد', building: '1111', district: 'العليا', city: 'الرياض', postal_code: '12222', country: 'SA' } };

type Creds = { env: Environment; key: string; certificate: string; token: string; secret: string; request_id: string; expires: string };
const creds = (c: Record<string, unknown>) => c as unknown as Creds;
const csidOf = (c: Creds): api.Csid => ({ requestID: c.request_id, token: c.token, secret: decrypt(c.secret) });
const certText = (token: string) => Buffer.from(token, 'base64').toString('utf8');

function samples(seller: Seller): Document[] {
  const kinds: Document['type'][] = seller.types === 'both' ? ['standard', 'simplified'] : [seller.types];
  const now = new Date().toISOString();
  return kinds.flatMap((type) => (['invoice', 'credit_note', 'debit_note'] as const).map((kind, i): Document => ({
    kind, type, number: `CMP-${type === 'standard' ? 'S' : 'B'}-${i + 1}`, issued_at: now, supply_date: now.slice(0, 10), currency: 'SAR', rate: null,
    buyer: type === 'standard' ? SAMPLE_BUYER : null,
    lines: [{ name: 'صنف اختبار', quantity: '2', price: '50', discount: '0', net: '100.00', vat: '15.00', category: 'S', rate: '15' }],
    reference: kind === 'invoice' ? null : { number: `CMP-${type === 'standard' ? 'S' : 'B'}-1`, reason: 'اختبار الامتثال' },
    payment: 'cash', notes: null, expected_total: '115.00',
  })));
}

const qrOf = (xml: string) => xml.match(/<cbc:ID>QR<\/cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</)?.[1] ?? null;

export const zatca: Provider = {
  key: 'zatca',
  label: 'هيئة الزكاة والضريبة والجمارك (ربط مباشر)',

  async connect(seller: Seller, otp: string, env: Environment): Promise<Connected> {
    const key = newKey();
    const a = seller.address;
    const request = csr(key, { env, common_name: seller.common_name, serial: seller.serial, vat_number: seller.vat_number, unit_name: seller.unit_name,
      organization: seller.name, types: TYPES[seller.types], address: `${a.building} ${a.street}, ${a.district}, ${a.city} ${a.postal_code}`.slice(0, 120),
      industry: seller.industry });
    const step1 = await api.complianceCsid(env, otp, request.base64);
    if (!step1.csid) fail(`رفضت الهيئة طلب الشهادة (تحقق من رمز OTP وصلاحيته وبيانات المنشأة): ${api.messages(step1.reply).errors.join('، ')}`, 400, { code: 'authority_refused', field: 'otp' });
    const compliance = step1.csid!;
    const device = { key, certificate: certText(compliance.token) };
    // the compliance checks have their own short chain; they never count towards the company's
    let chain: Chain = { uuid: '', icv: 0, previous_hash: INITIAL_PIH };
    for (const doc of samples(seller)) {
      chain = { uuid: randomUUID(), icv: chain.icv + 1, previous_hash: chain.previous_hash };
      const s = signDocument(doc, seller, chain, device);
      const r = await api.complianceCheck(env, compliance, { hash: s.hash, uuid: chain.uuid, xml: s.xml });
      if (r.status !== 200 && r.status !== 202) fail(`لم تجتز ${doc.number} فحص الامتثال لدى الهيئة: ${api.messages(r).errors.join('، ')}`, 400, { code: 'authority_refused' });
      chain.previous_hash = s.hash;
    }
    const step2 = await api.productionCsid(env, compliance);
    if (!step2.csid) fail(`لم تصدر الهيئة شهادة الإنتاج: ${api.messages(step2.reply).errors.join('، ')}`, 400, { code: 'authority_refused' });
    const prod = step2.csid!;
    const facts = certificateFacts(certText(prod.token));
    return {
      credentials: { env, key: encrypt(key), certificate: certText(prod.token), token: prod.token, secret: encrypt(prod.secret), request_id: prod.requestID,
        expires: new Date(facts.x.validTo).toISOString() } satisfies Creds,
      summary: { environment: env, certificate_serial: facts.serial, issuer: facts.issuer, expires: new Date(facts.x.validTo).toISOString(), compliance_checks: samples(seller).length },
    };
  },

  sign(credentials, seller, doc, chain): Signed {
    const c = creds(credentials);
    const s = signDocument(doc, seller, chain, { key: decrypt(c.key), certificate: c.certificate });
    // what is signed is what was booked, to the halala
    if (scaled(s.totals.gross, 2) !== scaled(doc.expected_total, 2))
      fail(`إجمالي الفاتورة الإلكترونية ${s.totals.gross} لا يطابق المقيد ${doc.expected_total}؛ لم تُوقّع`, 409, { code: 'total_mismatch' });
    return { xml: s.xml, hash: s.hash, qr: s.qr };
  },

  async send(credentials, doc, signed): Promise<Outcome> {
    const c = creds(credentials);
    const auth = csidOf(c);
    const body = { hash: signed.hash, uuid: signed.uuid, xml: signed.xml };
    let r: api.Reply;
    try {
      r = doc.type === 'standard' ? await api.clear(c.env, auth, body) : await api.report(c.env, auth, body);
      // the authority switched clearance off for now: a standard document is reported instead
      if (r.status === 303 && doc.type === 'standard') r = await api.report(c.env, auth, body);
    } catch (e: any) {
      // no answer: it may or may not have arrived; the same signed document is sent again, never shown as done
      return { status: 'unknown', qr: null, xml: null, warnings: [], errors: [String(e?.message ?? e).slice(0, 300)] };
    }
    const m = api.messages(r);
    if (r.status === 200 || r.status === 202) {
      const cleared = r.json?.clearanceStatus === 'CLEARED', reported = r.json?.reportingStatus === 'REPORTED';
      const xml = cleared && r.json?.clearedInvoice ? Buffer.from(r.json.clearedInvoice, 'base64').toString('utf8') : null;
      return { status: cleared ? 'cleared' : reported ? 'reported' : 'unknown', qr: xml ? qrOf(xml) ?? signed.qr : signed.qr, xml, warnings: m.warnings, errors: m.errors };
    }
    // already received earlier (an answer lost on the way back): the document is with the authority
    if (r.status === 409) return { status: doc.type === 'standard' ? 'cleared' : 'reported', qr: signed.qr, xml: null, warnings: [...m.warnings, ...m.errors], errors: [] };
    if (r.status === 400) return { status: 'rejected', qr: null, xml: null, warnings: m.warnings, errors: m.errors };
    if (r.status === 401) return { status: 'unknown', qr: null, xml: null, warnings: [], errors: ['رفضت الهيئة شهادة الجهاز (منتهية أو ملغاة)؛ يعيد المالك ربط المنشأة', ...m.errors] };
    return { status: 'unknown', qr: null, xml: null, warnings: m.warnings, errors: m.errors }; // 429, 5xx: tried again
  },
};
