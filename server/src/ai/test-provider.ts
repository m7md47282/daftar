import { PROVIDERS } from './providers.ts';
import { aiConfig } from './config.ts';

// The platform admin's "test connection": one short request to the configured provider and model, no tools.
export async function testProvider() {
  const cfg = await aiConfig();
  if (!cfg.apiKey) return { ok: false, provider: cfg.provider, model: cfg.model, message: 'لم يُضبط مفتاح هذا المزود بعد' };
  const started = Date.now();
  try {
    let text = '';
    const turn = await PROVIDERS[cfg.provider].run({
      apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl, effort: cfg.provider === 'anthropic' ? 'low' : null, tools: [], files: new Map(),
      system: 'Reply with one short Arabic sentence.', messages: [{ role: 'user', parts: [{ type: 'text', text: `عرّف بنفسك باسم ${cfg.name} في جملة واحدة.` }] }],
      onText: (d) => { text += d; }, signal: AbortSignal.timeout(60_000),
    });
    return { ok: true, provider: cfg.provider, model: cfg.model, ms: Date.now() - started, reply: text.slice(0, 300), usage: turn.usage };
  } catch (e: any) {
    return { ok: false, provider: cfg.provider, model: cfg.model, ms: Date.now() - started, message: String(e?.message ?? e).slice(0, 400) };
  }
}
