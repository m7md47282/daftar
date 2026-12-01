import Anthropic from '@anthropic-ai/sdk';
import { randomBytes } from 'node:crypto';
import type { Usage } from './credits.ts';

// One conversation format for every provider the platform admin may choose. Messages are stored in this shape, so a
// chat started on one provider continues on another. A provider's own content (Claude's thinking blocks, Gemini's
// thought signatures) is kept beside the neutral parts and replayed only to that provider.

export type Part =
  | { type: 'text'; text: string }
  | { type: 'file'; file_id: string; name: string; mime: string }
  | { type: 'tool_call'; id: string; name: string; input: any }
  | { type: 'tool_result'; id: string; name: string; content: string; error?: boolean };
export type Msg = { role: 'user' | 'assistant'; parts: Part[]; native?: { provider: ProviderName; content: any }; note?: boolean; ui?: any; at?: string };
export type FileData = { name: string; mime: string; data: Buffer; text?: string | null };
export type ToolSpec = { name: string; description: string; schema: any };
export type Turn = { parts: Part[]; native?: any; usage: Usage; stop: 'tool' | 'end' | 'refusal' | 'max' };
export type RunInput = {
  apiKey: string; model: string; system: string; tools: ToolSpec[]; messages: Msg[]; files: Map<string, FileData>;
  onText: (delta: string) => void; signal?: AbortSignal; effort?: string | null; baseUrl?: string | null;
};
export type ProviderName = 'anthropic' | 'openai' | 'gemini';
export const PROVIDERS: Record<ProviderName, { label: string; run: (r: RunInput) => Promise<Turn>; defaultModel: string }> = {
  anthropic: { label: 'Claude (Anthropic)', run: runAnthropic, defaultModel: 'claude-opus-5-5' },
  openai: { label: 'GPT (OpenAI)', run: runOpenAI, defaultModel: 'gpt-5' },
  gemini: { label: 'Gemini (Google)', run: runGemini, defaultModel: 'gemini-2.5-pro' },
};

const IMAGE = /^image\/(png|jpeg|webp|gif)$/;
const newId = () => 'call_' + randomBytes(8).toString('hex');
const usage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
// The label that lets the model refer to an upload (attach_file takes the id).
const fileLabel = (p: { file_id: string; name: string }) => `[ملف مرفق: ${p.name} — file_id: ${p.file_id}]`;
const fileText = (p: { file_id: string; name: string }, f: FileData) => `${fileLabel(p)}\n${(f.text ?? '').slice(0, 200_000)}`;

// Consecutive messages of one role are merged (a system note after a confirmation, then the next question).
function merged(messages: Msg[]): Msg[] {
  const out: Msg[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && last.role === m.role && m.role === 'user' && !last.native && !m.native) out[out.length - 1] = { ...last, parts: [...last.parts, ...m.parts] };
    else out.push(m);
  }
  return out;
}

// ---------------------------------------------------------------- Claude (official SDK)
// Server-side refusal fallback is accepted by these models only.
const FALLBACK_MODELS = new Set(['claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

async function runAnthropic(r: RunInput): Promise<Turn> {
  const client = new Anthropic({ apiKey: r.apiKey, ...(r.baseUrl ? { baseURL: r.baseUrl } : {}) });
  const messages: Anthropic.Beta.BetaMessageParam[] = merged(r.messages).map((m) => {
    if (m.role === 'assistant') {
      if (m.native?.provider === 'anthropic') return { role: 'assistant', content: m.native.content };
      return { role: 'assistant', content: m.parts.flatMap((p): Anthropic.Beta.BetaContentBlockParam[] =>
        p.type === 'text' && p.text ? [{ type: 'text', text: p.text }] : p.type === 'tool_call' ? [{ type: 'tool_use', id: p.id, name: p.name, input: p.input }] : []) };
    }
    // tool results first, as the API requires after a tool call
    const results = m.parts.filter((p) => p.type === 'tool_result');
    const rest = m.parts.filter((p) => p.type !== 'tool_result');
    const content: Anthropic.Beta.BetaContentBlockParam[] = [
      ...results.map((p: any): Anthropic.Beta.BetaContentBlockParam => ({ type: 'tool_result', tool_use_id: p.id, content: p.content, ...(p.error ? { is_error: true } : {}) })),
      ...rest.flatMap((p): Anthropic.Beta.BetaContentBlockParam[] => {
        if (p.type === 'text') return p.text ? [{ type: 'text', text: p.text }] : [];
        if (p.type !== 'file') return [];
        const f = r.files.get(p.file_id);
        if (!f) return [{ type: 'text', text: `${fileLabel(p)} (لم يعد متاحاً)` }];
        const b64 = f.data.toString('base64');
        if (IMAGE.test(f.mime)) return [{ type: 'text', text: fileLabel(p) }, { type: 'image', source: { type: 'base64', media_type: f.mime as any, data: b64 } }];
        if (f.mime === 'application/pdf') return [{ type: 'text', text: fileLabel(p) }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 }, title: f.name }];
        return [{ type: 'text', text: fileText(p, f) }];
      }),
    ];
    return { role: 'user', content };
  });
  const tools: Anthropic.Beta.BetaTool[] = r.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
  const stream = client.beta.messages.stream({
    model: r.model, max_tokens: 32000, system: r.system, tools, messages,
    cache_control: { type: 'ephemeral' },
    ...(r.effort ? { output_config: { effort: r.effort as any } } : {}),
    ...(FALLBACK_MODELS.has(r.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
  } as any, { signal: r.signal });
  for await (const event of stream as any) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') r.onText(event.delta.text);
  }
  const msg = await stream.finalMessage();
  const u = usage();
  u.input = msg.usage.input_tokens ?? 0; u.output = msg.usage.output_tokens ?? 0;
  u.cacheWrite = msg.usage.cache_creation_input_tokens ?? 0; u.cacheRead = msg.usage.cache_read_input_tokens ?? 0;
  const parts: Part[] = msg.content.flatMap((b: any): Part[] => b.type === 'text' ? [{ type: 'text', text: b.text }]
    : b.type === 'tool_use' ? [{ type: 'tool_call', id: b.id, name: b.name, input: b.input }] : []);
  const stop = msg.stop_reason === 'tool_use' ? 'tool' : msg.stop_reason === 'refusal' ? 'refusal' : msg.stop_reason === 'max_tokens' ? 'max' : 'end';
  return { parts, native: msg.content, usage: u, stop };
}

// ---------------------------------------------------------------- server-sent events over fetch
async function* sse(res: Response): AsyncGenerator<any> {
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 400);
    try { const j = JSON.parse(text); msg = j.error?.message ?? j.error ?? msg; } catch { /* plain text */ }
    throw Object.assign(new Error(`${res.status}: ${msg}`), { status: res.status });
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { yield JSON.parse(data); } catch { /* keep-alive or partial line */ }
    }
  }
}

// ---------------------------------------------------------------- GPT (OpenAI Chat Completions)
async function runOpenAI(r: RunInput): Promise<Turn> {
  const messages: any[] = [{ role: 'system', content: r.system }];
  for (const m of merged(r.messages)) {
    if (m.role === 'assistant') {
      const text = m.parts.filter((p) => p.type === 'text').map((p: any) => p.text).join('');
      const calls = m.parts.filter((p) => p.type === 'tool_call').map((p: any) => ({ id: p.id, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.input ?? {}) } }));
      messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const p of m.parts) if (p.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: p.id, content: p.content });
    const content: any[] = [];
    for (const p of m.parts) {
      if (p.type === 'text' && p.text) content.push({ type: 'text', text: p.text });
      if (p.type !== 'file') continue;
      const f = r.files.get(p.file_id);
      if (!f) { content.push({ type: 'text', text: `${fileLabel(p)} (لم يعد متاحاً)` }); continue; }
      const url = `data:${f.mime};base64,${f.data.toString('base64')}`;
      if (IMAGE.test(f.mime)) content.push({ type: 'text', text: fileLabel(p) }, { type: 'image_url', image_url: { url } });
      else if (f.mime === 'application/pdf') content.push({ type: 'text', text: fileLabel(p) }, { type: 'file', file: { filename: f.name, file_data: url } });
      else content.push({ type: 'text', text: fileText(p, f) });
    }
    if (content.length) messages.push({ role: 'user', content });
  }
  const res = await fetch(`${(r.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal: r.signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${r.apiKey}` },
    body: JSON.stringify({
      model: r.model, messages, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 32000,
      ...(r.tools.length ? { tools: r.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) } : {}),
      ...(r.effort ? { reasoning_effort: r.effort } : {}),
    }),
  });
  let text = '';
  const calls: { id: string; name: string; args: string }[] = [];
  let finish = '';
  const u = usage();
  for await (const chunk of sse(res)) {
    const choice = chunk.choices?.[0];
    const d = choice?.delta;
    if (d?.content) { text += d.content; r.onText(d.content); }
    for (const tc of d?.tool_calls ?? []) {
      const slot = (calls[tc.index] ??= { id: '', name: '', args: '' });
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.name += tc.function.name;
      if (tc.function?.arguments) slot.args += tc.function.arguments;
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (chunk.usage) {
      const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
      u.input = (chunk.usage.prompt_tokens ?? 0) - cached; u.cacheRead = cached; u.output = chunk.usage.completion_tokens ?? 0;
    }
  }
  const parts: Part[] = [];
  if (text) parts.push({ type: 'text', text });
  for (const c of calls.filter(Boolean)) {
    let input: any = {};
    try { input = c.args ? JSON.parse(c.args) : {}; } catch { input = { __invalid_json: c.args }; }
    parts.push({ type: 'tool_call', id: c.id || newId(), name: c.name, input });
  }
  const stop = calls.length ? 'tool' : finish === 'content_filter' ? 'refusal' : finish === 'length' ? 'max' : 'end';
  return { parts, usage: u, stop };
}

// ---------------------------------------------------------------- Gemini (Google Generative Language API)
// Gemini 3 takes a thinking level (low or high); Gemini 2.5 takes a token budget for its thinking.
function geminiThinking(model: string, effort: string) {
  if (/^gemini-[3-9]/.test(model)) return { thinkingLevel: effort === 'low' ? 'low' : 'high' };
  return { thinkingBudget: effort === 'low' ? 2048 : effort === 'medium' ? 8192 : 24576 };
}
async function runGemini(r: RunInput): Promise<Turn> {
  const contents: any[] = [];
  for (const m of merged(r.messages)) {
    if (m.role === 'assistant') {
      if (m.native?.provider === 'gemini') { contents.push({ role: 'model', parts: m.native.content }); continue; }
      const parts = m.parts.flatMap((p: any): any[] => p.type === 'text' && p.text ? [{ text: p.text }] : p.type === 'tool_call' ? [{ functionCall: { name: p.name, args: p.input ?? {}, id: p.id } }] : []);
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }
    const parts: any[] = [];
    for (const p of m.parts) {
      if (p.type === 'tool_result') parts.push({ functionResponse: { name: p.name, id: p.id, response: p.error ? { error: p.content } : { content: p.content } } });
      if (p.type === 'text' && p.text) parts.push({ text: p.text });
      if (p.type !== 'file') continue;
      const f = r.files.get(p.file_id);
      if (!f) { parts.push({ text: `${fileLabel(p)} (لم يعد متاحاً)` }); continue; }
      if (IMAGE.test(f.mime) || f.mime === 'application/pdf') parts.push({ text: fileLabel(p) }, { inlineData: { mimeType: f.mime, data: f.data.toString('base64') } });
      else parts.push({ text: fileText(p, f) });
    }
    if (parts.length) contents.push({ role: 'user', parts });
  }
  const base = (r.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
  const res = await fetch(`${base}/models/${encodeURIComponent(r.model)}:streamGenerateContent?alt=sse`, {
    method: 'POST', signal: r.signal,
    headers: { 'content-type': 'application/json', 'x-goog-api-key': r.apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: r.system }] }, contents,
      ...(r.tools.length ? { tools: [{ functionDeclarations: r.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })) }] } : {}),
      generationConfig: { maxOutputTokens: 32000, ...(r.effort ? { thinkingConfig: geminiThinking(r.model, r.effort) } : {}) },
    }),
  });
  const raw: any[] = [];
  let finish = '';
  const u = usage();
  for await (const chunk of sse(res)) {
    const cand = chunk.candidates?.[0];
    for (const p of cand?.content?.parts ?? []) {
      raw.push(p);
      if (typeof p.text === 'string' && !p.thought) r.onText(p.text);
    }
    if (cand?.finishReason) finish = cand.finishReason;
    if (chunk.promptFeedback?.blockReason) finish = 'SAFETY';
    if (chunk.usageMetadata) {
      const m = chunk.usageMetadata, cached = m.cachedContentTokenCount ?? 0;
      u.input = (m.promptTokenCount ?? 0) - cached; u.cacheRead = cached; u.output = (m.candidatesTokenCount ?? 0) + (m.thoughtsTokenCount ?? 0);
    }
  }
  const parts: Part[] = [];
  let text = '';
  for (const p of raw) {
    if (typeof p.text === 'string' && !p.thought) text += p.text;
    if (p.functionCall) {
      if (!p.functionCall.id) p.functionCall.id = newId();
      parts.push({ type: 'tool_call', id: p.functionCall.id, name: p.functionCall.name, input: p.functionCall.args ?? {} });
    }
  }
  if (text) parts.unshift({ type: 'text', text });
  const hasCalls = parts.some((p) => p.type === 'tool_call');
  const stop = hasCalls ? 'tool' : /SAFETY|BLOCK|PROHIBITED|RECITATION/.test(finish) ? 'refusal' : finish === 'MAX_TOKENS' ? 'max' : 'end';
  return { parts, native: raw.filter((p) => !(typeof p.text === 'string' && p.thought && !p.thoughtSignature)), usage: u, stop };
}
