import { randomBytes } from 'node:crypto';
import { tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { branchScope } from '../core/types.ts';
import { DomainError, fail } from '../core/errors.ts';
import { runAgent, transcript, type Added, type AgentCtx, type Event } from './agent.ts';
import { claimFiles } from './files.ts';

// A chat works on the server whatever the page does: closing it, opening another chat or losing the connection only
// stops watching. A message sent while the chat is busy waits in the chat's queue: the running reply takes it in at its
// next step (an addition to the task, like Claude Code), or, when the reply is already final, it runs next. Whoever
// watches gets the chat as it stands, then the running reply from its start, then everything as it happens.

export type Job = Added;
export type LiveEvent = Event
  | { type: 'sync'; title: string | null; items: unknown[]; running: Job | null; queue: Job[] }
  | { type: 'run'; job: Job }
  | { type: 'queue'; queue: Job[] }
  | { type: 'idle' };
type Input = { message: string; file_ids: string[]; effort?: string };
type Queued = Job & { x: AgentCtx; input: Input };
type Chat = {
  owner: string; queue: Queued[]; current: Queued | null; base?: number;
  events: Event[]; watchers: Set<(e: LiveEvent) => void>; abort: AbortController | null;
};

const chats = new Map<string, Chat>(); // only chats with a run or a queue; one API process holds them
const MAX_BUSY = 3, MAX_QUEUE = 5;
const ownerOf = (c: Ctx) => `${c.companyId}:${c.userId}`;
const scopeOf = (c: Ctx) => ({ companyId: c.companyId, branchScope: branchScope(c), userId: c.userId });
const shown = ({ id, text, files }: Queued): Job => ({ id, text, files });
const mine = (c: Ctx, id: string) => { const chat = chats.get(id); return chat?.owner === ownerOf(c) ? chat : null; };
const tell = (chat: Chat, e: LiveEvent) => { for (const w of chat.watchers) w(e); };
const owns = async (c: Ctx, id: string) => !!(await tx(scopeOf(c), (t) => t.query(
  'select 1 from ai_conversations where id = $1 and company_id = $2 and user_id = $3 and format = 2', [id, c.companyId, c.userId]))).rows.length;

// The person's message joins the chat's queue (a new chat when there is no id, or the id is not theirs).
export async function submit(x: AgentCtx, input: Input & { conversation_id?: string }, log: (e: unknown) => void) {
  const owner = ownerOf(x.c);
  let id = input.conversation_id;
  if (id && !mine(x.c, id) && !(await owns(x.c, id))) id = undefined;
  const chat = id ? mine(x.c, id) : null;
  if (chat && chat.queue.length >= MAX_QUEUE) fail(`في انتظار هذه المحادثة ${MAX_QUEUE} رسائل — انتظر حتى ينتهي بعضها`, 429);
  if (!chat && [...chats.values()].filter((v) => v.owner === owner).length >= MAX_BUSY) fail(`يعمل المساعد الآن في ${MAX_BUSY} محادثات لك — انتظر حتى تنتهي إحداها، أو أرسل رسالتك في إحداها`, 429);
  id ??= randomBytes(9).toString('base64url');
  const files = (await claimFiles(x.c, input.file_ids, id)).map(({ id, name, mime }) => ({ id, name, mime }));
  const job: Queued = { id: randomBytes(6).toString('base64url'), text: input.message, files, x, input };
  let live = mine(x.c, id);
  if (live) { live.queue.push(job); tell(live, { type: 'queue', queue: live.queue.map(shown) }); }
  else {
    live = { owner, queue: [job], current: null, events: [], watchers: new Set(), abort: null };
    chats.set(id, live);
    void pump(id, live, log);
  }
  return { conversation_id: id, job: shown(job) };
}

// The id is this person's (checked above) or new, so the run keeps it even before the chat is first stored.
async function pump(id: string, chat: Chat, log: (e: unknown) => void) {
  while (chat.queue.length) {
    const job = chat.current = chat.queue.shift()!;
    chat.base = undefined; chat.events = []; chat.abort = new AbortController();
    tell(chat, { type: 'run', job: shown(job) });
    tell(chat, { type: 'queue', queue: chat.queue.map(shown) });
    const emit = (e: Event) => {
      if (e.type === 'start') chat.base = e.base;
      const last = chat.events[chat.events.length - 1];
      if (e.type === 'text' && last?.type === 'text') chat.events[chat.events.length - 1] = { type: 'text', delta: last.delta + e.delta };
      else chat.events.push(e);
      tell(chat, e);
    };
    const take = () => {
      const added = chat.queue.splice(0).map(shown);
      if (added.length) tell(chat, { type: 'queue', queue: [] });
      return added;
    };
    try { await runAgent(job.x, { ...job.input, conversation_id: id, fresh: true, take }, emit, chat.abort.signal); }
    catch (e) {
      emit({ type: 'error', message: e instanceof DomainError ? e.message : 'حدث خطأ غير متوقع' });
      emit({ type: 'done', credits: null });
      if (!(e instanceof DomainError)) log(e);
    }
  }
  chat.current = null; chat.abort = null;
  chats.delete(id);
  tell(chat, { type: 'idle' });
}

// Watch a chat: `see` gets the chat as stored, then the running reply so far, then each event until 'idle'.
// The returned function stops watching; it never stops the work.
export async function watch(c: Ctx, id: string, see: (e: LiveEvent) => void): Promise<() => void> {
  const { rows: [conv] } = await tx(scopeOf(c), (t) => t.query(
    'select title, messages from ai_conversations where id = $1 and company_id = $2 and user_id = $3 and format = 2', [id, c.companyId, c.userId]));
  const chat = mine(c, id);
  if (!conv && !chat) fail('المحادثة غير موجودة', 404);
  // the stored chat may already hold the running reply's first steps: show it up to where the run began
  const messages = conv?.messages ?? [];
  const run = chat?.current ?? null;
  see({ type: 'sync', title: conv?.title ?? null, items: transcript(run && chat!.base !== undefined ? messages.slice(0, chat!.base) : messages),
    running: run && shown(run), queue: chat ? chat.queue.map(shown) : [] });
  if (!chat) { see({ type: 'idle' }); return () => {}; }
  for (const e of chat.events) see(e);
  chat.watchers.add(see);
  return () => { chat.watchers.delete(see); };
}

// Stop: the running reply ends where it is and the waiting messages are dropped (handed back to put in the composer).
export function stop(c: Ctx, id: string) {
  const chat = mine(c, id);
  if (!chat) return [];
  const dropped = chat.queue.splice(0).map(shown);
  chat.abort?.abort();
  tell(chat, { type: 'queue', queue: [] });
  return dropped;
}
export function unqueue(c: Ctx, id: string, jobId: string) {
  const chat = mine(c, id);
  const at = chat?.queue.findIndex((j) => j.id === jobId) ?? -1;
  if (at < 0) fail('الرسالة لم تعد في الانتظار', 404);
  chat!.queue.splice(at, 1);
  tell(chat!, { type: 'queue', queue: chat!.queue.map(shown) });
  return { ok: true };
}
// This person's chats that are working now, for the chat list.
export function busy(c: Ctx) {
  const out = new Map<string, number>();
  for (const [id, chat] of chats) if (chat.owner === ownerOf(c)) out.set(id, chat.queue.length);
  return out;
}
