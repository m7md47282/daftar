import { fail } from '../core/errors.ts';
import { getSetting } from '../platform.ts';
import type { Environment, Provider } from './types.ts';
import { zatca } from './zatca/index.ts';

// The system talks to the authority's Fatoora gateway directly (zatca/). The registry stays so tests can put a
// scripted provider in; a company keeps the provider and environment it was connected with.
const PROVIDERS = new Map<string, Provider>([[zatca.key, zatca]]);

export const register = (p: Provider) => { PROVIDERS.set(p.key, p); };
export function provider(key: string) {
  const p = PROVIDERS.get(key);
  if (!p) fail(`مزود الفوترة الإلكترونية «${key}» غير متاح`, 503, { code: 'not_configured' });
  return p!;
}
export async function current() { return provider('zatca'); }
// sandbox (the developer portal) until the platform admin moves new connections to simulation or production
export async function environment(): Promise<Environment> {
  const v = (await getSetting('zatca_environment')) || 'sandbox';
  return v === 'production' || v === 'simulation' ? v : 'sandbox';
}
