import { createHash, createPrivateKey, sign, X509Certificate } from 'node:crypto';
import type { Document, Seller } from '../types.ts';
import { children } from './der.ts';
import { el, fmt, hashed, parts, whole, type Chain } from './ubl.ts';

// Signing a document the way the authority checks it: the invoice hash over the canonical XML, an ECDSA signature
// of that hash with the device key, the XAdES signed properties naming the device certificate, and the Phase 2 QR.
// The authority's digests of the certificate and the signed properties are base64 of the hex digest (its convention);
// the invoice hash is base64 of the raw digest.

export type Device = { key: string; certificate: string }; // PEM private key; certificate as the base64 DER the authority returned

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest();
const hexB64 = (s: string) => Buffer.from(sha256(s).toString('hex')).toString('base64');

export function certificateFacts(certB64: string) {
  const der = Buffer.from(certB64, 'base64');
  const x = new X509Certificate(der);
  // RFC 2253 order (the last name first), as the authority's own tools write it
  const issuer = x.issuer.split('\n').filter(Boolean).reverse().join(', ');
  const [, , sig] = children(children(der)[0].body);
  return { x, issuer, serial: BigInt(`0x${x.serialNumber}`).toString(), signature: sig.body.subarray(1), publicKey: x.publicKey.export({ format: 'der', type: 'spki' }) as Buffer };
}

// Phase 2 QR: TLV tags 1–9 (9 is the certificate's own signature, for simplified documents)
export function qrTlv(fields: (string | Buffer)[]) {
  return Buffer.concat(fields.map((v, i) => {
    const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
    if (b.length > 255) throw new Error(`QR field ${i + 1} too long`);
    return Buffer.concat([Buffer.from([i + 1, b.length]), b]);
  })).toString('base64');
}

const DS = 'http://www.w3.org/2000/09/xmldsig#';
const XADES = 'http://uri.etsi.org/01903/v1.3.2#';
const SHA = 'http://www.w3.org/2001/04/xmlenc#sha256';

// The XAdES signed properties exactly as the authority's validator rebuilds them to check their digest: indented as
// they sit in its pretty-printed document (four spaces a level, the block at depth eight), empty DigestMethod
// self-closed. In the document they carry no namespace declarations (inherited); the digest is taken with them
// declared on the block itself. Verified against the developer portal's reporting check (2026-11-03).
function signedProperties(time: string, certHash: string, issuer: string, serial: string, standalone: boolean) {
  const at = (n: number) => '\n' + ' '.repeat(n);
  const ds = standalone ? ` xmlns:ds="${DS}"` : '';
  return `<xades:SignedProperties${standalone ? ` xmlns:xades="${XADES}"` : ''} Id="xadesSignedProperties">`
    + `${at(36)}<xades:SignedSignatureProperties>${at(40)}<xades:SigningTime>${time}</xades:SigningTime>${at(40)}<xades:SigningCertificate>${at(44)}<xades:Cert>`
    + `${at(48)}<xades:CertDigest>${at(52)}<ds:DigestMethod${ds} Algorithm="${SHA}"/>${at(52)}<ds:DigestValue${ds}>${certHash}</ds:DigestValue>${at(48)}</xades:CertDigest>`
    + `${at(48)}<xades:IssuerSerial>${at(52)}<ds:X509IssuerName${ds}>${esc(issuer)}</ds:X509IssuerName>${at(52)}<ds:X509SerialNumber${ds}>${serial}</ds:X509SerialNumber>${at(48)}</xades:IssuerSerial>`
    + `${at(44)}</xades:Cert>${at(40)}</xades:SigningCertificate>${at(36)}</xades:SignedSignatureProperties>${at(32)}</xades:SignedProperties>`;
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export type Signed = { xml: string; hash: string; qr: string; signature: string; totals: { net: string; vat: string; gross: string } };

export function signDocument(doc: Document, seller: Seller, chain: Chain, device: Device, now = new Date()): Signed {
  const p = parts(doc, seller, chain);
  const hashBytes = sha256(hashed(p));
  const hash = hashBytes.toString('base64');
  const key = createPrivateKey(device.key);
  const signature = sign('sha256', hashBytes, key).toString('base64');
  const cert = certificateFacts(device.certificate);
  const time = new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 19);
  const certHash = hexB64(device.certificate);
  const propsHash = hexB64(signedProperties(time, certHash, cert.issuer, cert.serial, true));

  const t = p.totals;
  const qr = qrTlv([seller.name, seller.vat_number, `${p.issue.date}T${p.issue.time}`, fmt(t.gross, 2), fmt(t.vat, 2), hash, signature, cert.publicKey,
    ...(doc.type === 'simplified' ? [cert.signature] : [])]);

  const xpath = (x: string) => el('ds:Transform', el('ds:XPath', x), { Algorithm: 'http://www.w3.org/TR/1999/REC-xpath-19991116' });
  const signedInfo = el('ds:SignedInfo', el('ds:CanonicalizationMethod', '', { Algorithm: 'http://www.w3.org/2006/12/xml-c14n11' })
    + el('ds:SignatureMethod', '', { Algorithm: 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256' })
    + el('ds:Reference', el('ds:Transforms', xpath('not(//ancestor-or-self::ext:UBLExtensions)') + xpath('not(//ancestor-or-self::cac:Signature)')
      + xpath("not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])") + el('ds:Transform', '', { Algorithm: 'http://www.w3.org/2006/12/xml-c14n11' }))
      + el('ds:DigestMethod', '', { Algorithm: SHA }) + el('ds:DigestValue', hash), { Id: 'invoiceSignedData', URI: '' })
    + el('ds:Reference', el('ds:DigestMethod', '', { Algorithm: SHA }) + el('ds:DigestValue', propsHash), { Type: 'http://www.w3.org/2000/09/xmldsig#SignatureProperties', URI: '#xadesSignedProperties' }));
  const dsSignature = `<ds:Signature xmlns:ds="${DS}" Id="signature">${signedInfo}${el('ds:SignatureValue', signature)}`
    + el('ds:KeyInfo', el('ds:X509Data', el('ds:X509Certificate', device.certificate)))
    + el('ds:Object', `<xades:QualifyingProperties xmlns:xades="${XADES}" Target="signature">${signedProperties(time, certHash, cert.issuer, cert.serial, false)}</xades:QualifyingProperties>`)
    + '</ds:Signature>';
  const extensions = el('ext:UBLExtensions', el('ext:UBLExtension', el('ext:ExtensionURI', 'urn:oasis:names:specification:ubl:dsig:enveloped:xades')
    + el('ext:ExtensionContent', '<sig:UBLDocumentSignatures xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2"'
      + ' xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2" xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2">'
      + el('sac:SignatureInformation', el('cbc:ID', 'urn:oasis:names:specification:ubl:signature:1')
        + el('sbc:ReferencedSignatureID', 'urn:oasis:names:specification:ubl:signature:Invoice') + dsSignature)
      + '</sig:UBLDocumentSignatures>')));
  return { xml: whole(p, extensions, qr), hash, qr, signature, totals: { net: fmt(t.net, 2), vat: fmt(t.vat, 2), gross: fmt(t.gross, 2) } };
}
