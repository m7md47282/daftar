// One id per attempt of a posting, so a retry after a lost reply replays the same operation instead of repeating it.
// crypto.randomUUID exists only in secure contexts (HTTPS or localhost); the demo is served over plain HTTP, where
// calling it throws and blanks the screen. getRandomValues is available everywhere.
export function requestId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function' && globalThis.isSecureContext) return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
