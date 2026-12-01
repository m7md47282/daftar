import type { Env } from './csr.ts';

// The authority's Fatoora gateway, directly (API version 2). Three environments share one host:
//  sandbox    — the developer portal: fixed OTP 123345, nothing counts
//  simulation — the simulation portal: OTPs from fatoora simulation, nothing counts
//  production — the core: OTPs from the real Fatoora portal; every document is the company's legal record
const HOST = 'https://gw-fatoora.zatca.gov.sa/e-invoicing';
const PATH: Record<Env, string> = { sandbox: 'developer-portal', simulation: 'simulation', production: 'core' };
const TIMEOUT = 30_000;

export type Reply = { status: number; json: any; text: string };
export type Csid = { requestID: string; token: string; secret: string }; // token = binarySecurityToken (base64 of the certificate's base64)

let base = (env: Env) => `${HOST}/${PATH[env]}`;
export const setBase = (f: (env: Env) => string) => { base = f; }; // tests point it at a local double

async function call(env: Env, path: string, init: { method?: string; body: unknown; headers?: Record<string, string>; auth?: { token: string; secret: string } }): Promise<Reply> {
  const res = await fetch(`${base(env)}${path}`, {
    method: init.method ?? 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json', 'accept-language': 'ar', 'accept-version': 'V2', ...init.headers,
      ...(init.auth ? { authorization: `Basic ${Buffer.from(`${init.auth.token}:${init.auth.secret}`).toString('base64')}` } : {}),
    },
    body: JSON.stringify(init.body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, text };
}

// what went wrong, in the authority's words
export function messages(r: Reply) {
  const v = r.json?.validationResults;
  const fmt = (a: any) => (Array.isArray(a) ? a.map((m: any) => [m.code, m.message].filter(Boolean).join(': ')) : []);
  const errors = [...fmt(v?.errorMessages), ...fmt(r.json?.errors), ...(r.json?.message ? [String(r.json.message)] : [])];
  if (!errors.length && r.status >= 400) errors.push(`HTTP ${r.status}${r.text && !r.json ? `: ${r.text.slice(0, 200)}` : ''}`);
  return { errors, warnings: fmt(v?.warningMessages) };
}

const csid = (r: Reply): Csid => ({ requestID: String(r.json.requestID), token: r.json.binarySecurityToken, secret: r.json.secret });

export async function complianceCsid(env: Env, otp: string, csrB64: string) {
  const r = await call(env, '/compliance', { body: { csr: csrB64 }, headers: { OTP: otp } });
  return { reply: r, csid: r.status === 200 && r.json?.binarySecurityToken ? csid(r) : null };
}
export const complianceCheck = (env: Env, c: Csid, doc: { hash: string; uuid: string; xml: string }) =>
  call(env, '/compliance/invoices', { auth: c, body: { invoiceHash: doc.hash, uuid: doc.uuid, invoice: Buffer.from(doc.xml).toString('base64') } });
export async function productionCsid(env: Env, c: Csid) {
  const r = await call(env, '/production/csids', { auth: c, body: { compliance_request_id: c.requestID } });
  return { reply: r, csid: r.status === 200 && r.json?.binarySecurityToken ? csid(r) : null };
}
export const clear = (env: Env, c: Csid, doc: { hash: string; uuid: string; xml: string }) =>
  call(env, '/invoices/clearance/single', { auth: c, headers: { 'Clearance-Status': '1' }, body: { invoiceHash: doc.hash, uuid: doc.uuid, invoice: Buffer.from(doc.xml).toString('base64') } });
export const report = (env: Env, c: Csid, doc: { hash: string; uuid: string; xml: string }) =>
  call(env, '/invoices/reporting/single', { auth: c, headers: { 'Clearance-Status': '0' }, body: { invoiceHash: doc.hash, uuid: doc.uuid, invoice: Buffer.from(doc.xml).toString('base64') } });
