import { getSetting } from '../platform.ts';
import { fail } from '../core/errors.ts';
import { PROVIDERS, type ProviderName } from './providers.ts';

// What the platform admin configured for the AI accountant. Owners and users never see or supply a key.
export type AiConfig = {
  provider: ProviderName; apiKey: string | null; model: string; baseUrl: string | null; effort: Effort; name: string;
  maxSteps: number; maxFileMb: number; demoDailyLimit: number;
};
// How hard the model thinks. The platform admin sets the default (high when unset: answer quality comes first);
// each person can pick another level in the chat.
export const EFFORTS = ['low', 'medium', 'high'] as const;
export type Effort = typeof EFFORTS[number];
export const isEffort = (v: unknown): v is Effort => EFFORTS.includes(v as Effort);
const KEY_OF: Record<ProviderName, string> = { anthropic: 'anthropic_api_key', openai: 'openai_api_key', gemini: 'gemini_api_key' };
const BASE_OF: Record<ProviderName, string | null> = { anthropic: null, openai: 'openai_base_url', gemini: null };

export async function aiConfig(): Promise<AiConfig> {
  const chosen = ((await getSetting('ai_provider')) || 'anthropic').trim().toLowerCase();
  const provider = (chosen in PROVIDERS ? chosen : 'anthropic') as ProviderName;
  const effort = (await getSetting('ai_effort'))?.trim().toLowerCase();
  const num = async (k: string, d: number) => { const v = Number(await getSetting(k)); return Number.isFinite(v) && v > 0 ? v : d; };
  return {
    provider, apiKey: await getSetting(KEY_OF[provider]), baseUrl: BASE_OF[provider] ? await getSetting(BASE_OF[provider]!) : null,
    model: ((await getSetting('ai_model')) || PROVIDERS[provider].defaultModel).trim(),
    effort: isEffort(effort) ? effort : 'high',
    name: ((await getSetting('ai_agent_name')) || 'أحمد').trim(),
    maxSteps: Math.min(await num('ai_max_steps', 20), 60), maxFileMb: Math.min(await num('ai_max_file_mb', 10), 15), demoDailyLimit: await num('ai_daily_limit_demo', 20),
  };
}
export async function requireConfigured() {
  const cfg = await aiConfig();
  if (!cfg.apiKey) fail('المساعد الذكي غير مفعّل على المنصة بعد — لم يضبط مدير المنصة مفتاح مزود الذكاء الاصطناعي', 503);
  return cfg as AiConfig & { apiKey: string };
}
