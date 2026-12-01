import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { bits, ctx, name, octets, oid, printable, seq, set, utf8, int } from './der.ts';

// The device's key and its certificate signing request, in the shape the authority's onboarding asks for
// (secp256k1, ECDSA-SHA256, the template name extension and the EGS facts in the subject alternative name).

export type Env = 'sandbox' | 'simulation' | 'production';
const TEMPLATE: Record<Env, string> = { sandbox: 'TSTZATCA-Code-Signing', simulation: 'PREZATCA-Code-Signing', production: 'ZATCA-Code-Signing' };

const OID = {
  C: '2.5.4.6', OU: '2.5.4.11', O: '2.5.4.10', CN: '2.5.4.3',
  SN: '2.5.4.4', UID: '0.9.2342.19200300.100.1.1', title: '2.5.4.12', registeredAddress: '2.5.4.26', businessCategory: '2.5.4.15',
  extensionRequest: '1.2.840.113549.1.9.14', templateName: '1.3.6.1.4.1.311.20.2', subjectAltName: '2.5.29.17', ecdsaSha256: '1.2.840.10045.4.3.2',
};

export type CsrInput = {
  env: Env;
  common_name: string;    // CN
  serial: string;         // 1-<solution>|2-<model>|3-<serial>
  vat_number: string;     // 15 digits
  unit_name: string;      // OU: the branch; a VAT group's member TIN
  organization: string;   // O
  types: '1000' | '0100' | '1100'; // standard, simplified, both
  address: string;        // registered address (short form)
  industry: string;
};

export function newKey() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  return privateKey.export({ format: 'pem', type: 'sec1' }).toString();
}

export function csr(keyPem: string, i: CsrInput) {
  const key = createPrivateKey(keyPem);
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer;
  const subject = name([[OID.C, printable('SA')], [OID.OU, utf8(i.unit_name)], [OID.O, utf8(i.organization)], [OID.CN, utf8(i.common_name)]]);
  const egs = name([[OID.SN, utf8(i.serial)], [OID.UID, utf8(i.vat_number)], [OID.title, utf8(i.types)],
    [OID.registeredAddress, utf8(i.address)], [OID.businessCategory, utf8(i.industry)]]);
  const extensions = seq(
    seq(oid(OID.templateName), octets(printable(TEMPLATE[i.env]))),
    seq(oid(OID.subjectAltName), octets(seq(ctx(4, egs)))), // GeneralName directoryName [4]
  );
  const attributes = ctx(0, seq(oid(OID.extensionRequest), set(extensions)));
  const info = seq(int(0), subject, spki, attributes);
  const signature = sign('sha256', info, key); // DER ECDSA signature
  const der = seq(info, seq(oid(OID.ecdsaSha256)), bits(signature));
  const pem = `-----BEGIN CERTIFICATE REQUEST-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE REQUEST-----\n`;
  return { der, pem, base64: Buffer.from(pem).toString('base64') };
}
