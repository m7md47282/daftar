// The little ASN.1 DER the authority's certificate request needs, by hand: Node signs with secp256k1 but has no CSR
// builder, and the server image should not depend on the openssl tool being present.

const len = (n: number) => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
export const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);

export const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
export const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
export const int = (n: number) => tlv(0x02, Buffer.from([n]));
export const octets = (b: Buffer) => tlv(0x04, b);
export const bits = (b: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
export const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
export const printable = (s: string) => tlv(0x13, Buffer.from(s, 'ascii'));
// [n] constructed, context specific
export const ctx = (n: number, body: Buffer) => tlv(0xa0 + n, body);

export function oid(dotted: string) {
  const parts = dotted.split('.').map(Number);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    for (let v = p >>> 7; v > 0; v >>>= 7) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

// Reading: the children of a constructed value (enough to take a certificate apart).
export function children(buf: Buffer) {
  const out: { tag: number; body: Buffer; whole: Buffer }[] = [];
  for (let i = 0; i < buf.length;) {
    const tag = buf[i];
    let n = buf[i + 1], head = 2;
    if (n & 0x80) { const k = n & 0x7f; n = 0; for (let j = 0; j < k; j++) n = n * 256 + buf[i + 2 + j]; head = 2 + k; }
    out.push({ tag, body: buf.subarray(i + head, i + head + n), whole: buf.subarray(i, i + head + n) });
    i += head + n;
  }
  return out;
}

// A distinguished name: one attribute per relative name, in the order given.
export const name = (attrs: [string, Buffer][]) => seq(...attrs.map(([o, v]) => set(seq(oid(o), v))));
