import { Api, ApiError } from '../core/api';

// A chat is watched as server-sent events. Each event is one JSON object (see server/src/ai/agent.ts and live.ts).
export type Card = {
  id: string; title: string; area: string; summary: { label: string; value: string }[]; lines?: { head: string[]; rows: string[][] };
  journal: { entry: number; date: string; account: string; name: string; debit: string; credit: string; party: string | null; description: string | null }[];
  password?: boolean; note?: string; state?: 'open' | 'busy' | 'confirmed' | 'cancelled' | 'failed'; result?: any; error?: string;
};
export type Download = { label: string; url: string; kind: 'pdf' | 'csv' };
export type Question = { question: string; options: { label: string; description?: string }[]; multi?: boolean };
export type Plan = { steps: string[]; current: number; done?: boolean };
export type Job = { id: string; text: string; files: { id: string; name: string; mime: string }[] };
export type Event =
  | { type: 'sync'; title: string | null; items: any[]; running: Job | null; queue: Job[] }
  | { type: 'run'; job: Job }
  | { type: 'queue'; queue: Job[] }
  | { type: 'idle' }
  | { type: 'joined'; job: Job }
  | { type: 'start'; conversation_id: string; name: string }
  | { type: 'text'; delta: string }
  | { type: 'tool'; id: string; label: string; state: 'running' | 'done' | 'error' }
  | { type: 'card'; card: Card }
  | { type: 'card_state'; card: { id: string; state: 'confirmed'; result: any } }
  | { type: 'download'; download: Download }
  | { type: 'choices'; choices: Question[] }
  | { type: 'plan'; plan: Plan }
  | { type: 'error'; message: string }
  | { type: 'done'; credits: { available: number } | null };

// Watch a chat until it has nothing left to do. Leaving (the signal) only stops watching; the chat goes on working.
export async function watchChat(api: Api, id: string, onEvent: (e: Event) => void, signal: AbortSignal) {
  const res = await fetch(api.url(`/ai/conversations/${encodeURIComponent(id)}/live`), { credentials: api.credentials, signal, headers: api.headers() });
  if (!res.ok || !res.body) {
    const j = await res.json().catch(() => null);
    throw new ApiError(j?.error ?? 'تعذّر الاتصال بالمساعد', res.status, j?.details, j?.code);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      for (const line of chunk.split('\n')) if (line.startsWith('data: ')) { try { onEvent(JSON.parse(line.slice(6))); } catch { /* partial */ } }
    }
  }
}
