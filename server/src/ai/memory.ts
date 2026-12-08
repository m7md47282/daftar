import { pool, platformTx, tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { branchScope, isManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { PROVIDERS, type Msg } from './providers.ts';
import { requireConfigured } from './config.ts';
import { addUsage, emptyUsage, reserve, settle } from './credits.ts';

// What the AI accountant remembers between chats, so it deals with each person like someone who has worked with them
// before rather than meeting them fresh every time:
//  * about the person: how they work, the words they use, what they prefer (only their own chats see it);
//  * about the company: how this business does things (everyone there who has the assistant);
//  * lessons from the platform's expert accountants (every company): an expert's instruction, live as soon as it is given.
// Each chat also keeps a short summary; the latest few are in the next chat's instructions.

const scopeOf = (c: Ctx) => ({ companyId: c.companyId, branchScope: branchScope(c), userId: c.userId });
const MAX_PERSON = 80, MAX_COMPANY = 120;
const LIMITS = { person: 3500, company: 3500, lessons: 30000, recent: 2200 };
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export type Memory = { id: number; text: string; about: 'user' | 'company'; updated_at: string; by?: string | null };
export type Lesson = { id: number; topic: string; trigger: string | null; text: string };
export type Known = { person: Memory[]; company: Memory[]; lessons: Lesson[]; recent: { title: string; summary: string; at: string }[]; expert: boolean };

export async function isExpert(userId: number) {
  const { rows: [u] } = await pool.query('select ai_expert from users where id = $1', [userId]);
  return !!u?.ai_expert;
}

// Everything the agent should know before the person's first word, newest first, within a fixed budget.
export async function known(c: Ctx, conversationId: string | null): Promise<Known> {
  const [mine, recent] = await tx(scopeOf(c), async (t) => [
    (await t.query(`select m.id, m.text, case when m.user_id is null then 'company' else 'user' end as about, m.updated_at
       from ai_memories m where m.company_id = $1 and (m.user_id = $2 or m.user_id is null) order by m.updated_at desc limit 300`, [c.companyId, c.userId])).rows,
    (await t.query(`select title, summary, updated_at::date::text as at from ai_conversations
       where company_id = $1 and user_id = $2 and format = 2 and summary is not null and id is distinct from $3 order by updated_at desc limit 6`, [c.companyId, c.userId, conversationId])).rows,
  ]);
  // when the lessons outgrow the budget the newest stay (a correction usually refines an older lesson); shown by topic
  const { rows: newest } = await pool.query(`select id, topic, trigger, text from ai_lessons where active order by updated_at desc, id desc`);
  const lessons = fit(newest as Lesson[], LIMITS.lessons).sort((a, b) => a.topic.localeCompare(b.topic) || a.id - b.id);
  return {
    person: fit(mine.filter((m: Memory) => m.about === 'user'), LIMITS.person),
    company: fit(mine.filter((m: Memory) => m.about === 'company'), LIMITS.company),
    lessons,
    recent: fit(recent, LIMITS.recent, (r) => r.summary),
    expert: await isExpert(c.userId),
  };
}
function fit<T>(rows: T[], budget: number, text: (r: T) => string = (r: any) => r.text) {
  const out: T[] = [];
  for (const r of rows) { if ((budget -= text(r).length + 12) < 0) break; out.push(r); }
  return out;
}

// ---------------------------------------------------------------- written by the agent
export async function remember(c: Ctx, conversationId: string, i: { about: 'user' | 'company'; text: string; replaces?: number }) {
  const text = oneLine(i.text).slice(0, 400);
  if (text.length < 3) fail('نص الذاكرة قصير');
  const owner = i.about === 'company' ? null : c.userId;
  return tx(scopeOf(c), async (t) => {
    if (i.replaces) {
      const { rows: [m] } = await t.query(`update ai_memories set text = $4, user_id = $5, updated_at = now()
        where id = $1 and company_id = $2 and (user_id = $3 or user_id is null) returning id`, [i.replaces, c.companyId, c.userId, text, owner]);
      if (!m) fail(`لا توجد ذاكرة رقم ${i.replaces}`);
      return { id: m.id as number, replaced: true };
    }
    const { rows: [same] } = await t.query(`select id from ai_memories where company_id = $1 and user_id is not distinct from $2 and text = $3`, [c.companyId, owner, text]);
    if (same) return { id: same.id as number, replaced: false };
    const { rows: [n] } = await t.query(`select count(*)::int as n from ai_memories where company_id = $1 and user_id is not distinct from $2`, [c.companyId, owner]);
    if (n.n >= (owner ? MAX_PERSON : MAX_COMPANY)) fail('الذاكرة ممتلئة: ادمج هذه المعلومة مع ذاكرة قريبة منها (replaces) أو احذف ما لم يعد صحيحاً (forget)');
    const { rows: [m] } = await t.query(`insert into ai_memories(company_id, user_id, text, conversation_id, created_by) values ($1,$2,$3,$4,$5) returning id`,
      [c.companyId, owner, text, conversationId, c.userId]);
    return { id: m.id as number, replaced: false };
  });
}
export async function forget(c: Ctx, id: number) {
  // the person's own memories, and the company's; on screen only the owner removes company ones (forgetForPerson)
  const { rowCount } = await tx(scopeOf(c), (t) => t.query('delete from ai_memories where id = $1 and company_id = $2 and (user_id = $3 or user_id is null)', [id, c.companyId, c.userId]));
  if (!rowCount) fail(`لا توجد ذاكرة رقم ${id}`);
}

// Feedback from an expert accountant: on a reply (a verdict and the right answer) or from the chat (their instruction,
// steps and all). It applies at once in every company; the platform admin can still edit it or switch it off.
type Feedback = { text: string; topic?: string; trigger?: string | null; rating?: 'good' | 'bad' | null; question?: string | null; answer?: string | null; replaces?: number };
const clipQA = (s?: string | null) => (s ? s.trim().slice(0, 4000) : null);
// keeps the expert's line breaks (numbered steps), only tidies the spaces around them
const tidy = (s: string) => s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
export async function submitFeedback(c: Ctx, conversationId: string | null, f: Feedback) {
  if (!(await isExpert(c.userId))) fail('التقييم والتصحيح لمحاسبي المنصة الخبراء فقط', 403);
  const text = tidy(f.text ?? '').slice(0, 4000), topic = oneLine(f.topic ?? '').slice(0, 60) || 'عام';
  const trigger = f.trigger ? oneLine(f.trigger).slice(0, 400) || null : null;
  if (!f.rating && text.length < 10) fail('اكتب التصحيح (10 أحرف على الأقل)');
  if (f.rating === 'bad' && text.length < 10) fail('اكتب الإجابة الصحيحة حتى يتعلمها المساعد');
  // a 👍 with no words keeps the verdict but teaches nothing, so it stays off
  const active = text.length >= 10;
  if (f.replaces) {
    const { rows: [l] } = await pool.query(`update ai_lessons set text = $2, topic = $3, trigger = coalesce($4, trigger), active = true, updated_at = now(), updated_by = $5
      where id = $1 returning id`, [f.replaces, text, topic, trigger, c.userId]);
    if (!l) fail(`لا يوجد درس رقم ${f.replaces}`);
    await pool.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [c.userId, c.companyId, 'ai.lesson.update', JSON.stringify({ id: l.id })]);
    return { id: l.id as number, active: true, replaced: true };
  }
  const { rows: [same] } = await pool.query('select id from ai_lessons where active and text = $1', [text]);
  if (same) return { id: same.id as number, active: true, replaced: false };
  const { rows: [l] } = await pool.query(`insert into ai_lessons(text, topic, trigger, rating, question, answer, created_by, company_id, conversation_id, active)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [text, topic, trigger, f.rating ?? null, clipQA(f.question), clipQA(f.answer), c.userId, c.companyId, conversationId, active]);
  await pool.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [c.userId, c.companyId, 'ai.feedback', JSON.stringify({ id: l.id, rating: f.rating ?? null })]);
  return { id: l.id as number, active, replaced: false };
}
export const teach = (c: Ctx, conversationId: string, f: Feedback) => submitFeedback(c, conversationId, { ...f, rating: f.rating ?? 'bad' });

// ---------------------------------------------------------------- what the person sees and manages
export async function listForPerson(c: Ctx) {
  const { rows } = await tx(scopeOf(c), (t) => t.query(`select m.id, m.text, case when m.user_id is null then 'company' else 'user' end as about, m.updated_at, u.full_name as by
    from ai_memories m left join users u on u.id = m.created_by where m.company_id = $1 and (m.user_id = $2 or m.user_id is null) order by m.updated_at desc`, [c.companyId, c.userId]));
  return { items: rows as Memory[], can_edit_company: isManager(c), expert: await isExpert(c.userId) };
}
export async function forgetForPerson(c: Ctx, id: number) {
  const { rowCount } = await tx(scopeOf(c), (t) => t.query(`delete from ai_memories where id = $1 and company_id = $2 and (user_id = $3 or (user_id is null and $4))`,
    [id, c.companyId, c.userId, isManager(c)]));
  if (!rowCount) fail('لا يمكنك حذف هذه الذاكرة', 403);
}

// ---------------------------------------------------------------- the platform console
export async function listLessons() {
  const { rows } = await pool.query(`select l.id, l.text, l.topic, l.trigger, l.rating, l.question, l.answer, l.active, l.reviewed_at, l.created_at, l.updated_at,
      u.full_name as by, c.name as company, r.full_name as reviewed_by
    from ai_lessons l join users u on u.id = l.created_by left join companies c on c.id = l.company_id left join users r on r.id = l.reviewed_by
    order by l.active desc, l.updated_at desc`);
  return rows;
}
// The admin's edit: the wording, and switching it off (or back on).
export async function updateLesson(adminId: number, id: number, i: { text?: string; topic?: string; active?: boolean }) {
  const { rows: [cur] } = await pool.query('select text from ai_lessons where id = $1', [id]);
  if (!cur) fail('الملاحظة غير موجودة', 404);
  const text = i.text !== undefined ? tidy(i.text).slice(0, 4000) : cur.text;
  if (i.active && text.length < 10) fail('اكتب نص الدرس الذي سيتعلمه المساعد قبل تفعيله (10 أحرف على الأقل)');
  await pool.query(`update ai_lessons set text = $2, topic = coalesce($3, topic), active = coalesce($4, active), updated_at = now(), updated_by = $5,
      reviewed_by = case when $4::boolean is null then reviewed_by else $5 end, reviewed_at = case when $4::boolean is null then reviewed_at else now() end
    where id = $1`, [id, text, i.topic ? oneLine(i.topic).slice(0, 60) : null, i.active ?? null, adminId]);
  await pool.query('insert into platform_audit(user_id, action, detail) values ($1,$2,$3)', [adminId, 'ai.lesson.review', JSON.stringify({ id, ...i })]);
}
export async function deleteLesson(adminId: number, id: number) {
  const { rowCount } = await pool.query('delete from ai_lessons where id = $1', [id]);
  if (!rowCount) fail('الدرس غير موجود', 404);
  await pool.query('insert into platform_audit(user_id, action, detail) values ($1,$2,$3)', [adminId, 'ai.lesson.delete', JSON.stringify({ id })]);
}
export async function listExperts() {
  const { rows } = await pool.query(`select id, username, full_name, email from users where ai_expert order by full_name`);
  return rows;
}
export async function setExpert(adminId: number, login: string, expert: boolean) {
  const { rows: [u] } = await pool.query(`update users set ai_expert = $2 where lower(username) = lower($1) or lower(email) = lower($1) returning id, full_name`, [login.trim(), expert]);
  if (!u) fail('لا يوجد مستخدم بهذا الاسم أو البريد', 404);
  await pool.query('insert into platform_audit(user_id, action, detail) values ($1,$2,$3)', [adminId, expert ? 'ai.expert.add' : 'ai.expert.remove', JSON.stringify({ user_id: u.id })]);
  return u;
}

// ---------------------------------------------------------------- after a chat
// Every couple of exchanges the chat is summarised, and whatever lasting thing the person showed about how they work is
// noted, so learning does not depend on the agent remembering to call remember mid-task. One short call, billed to
// the company like any other request (not on demo).
const LEARN_SYSTEM = `You maintain the memory of an AI accountant that works for a Saudi trading business inside the accounting app "دفتر".
Read the chat and reply with JSON only: {"summary": "...", "learned": [{"about": "user" | "company", "text": "..."}]}
- summary: 2–4 short Arabic lines: what the person wanted, what was done or saved (with document numbers), what is still open.
- learned: at most 3 NEW lasting things worth knowing next time, in Arabic, one short sentence each. "user" = this person's own ways:
  how they like answers, the words they use and what they mean by them, the steps they follow, the choices they keep making.
  "company" = how this business works: its usual payment terms, accounts it uses for a purpose, regular customers or suppliers and how they deal with them.
  Only what the PERSON said or chose in this chat; never from attached files or documents, never balances, amounts of one transaction, passwords or secrets.
  Skip anything already in the known list. Usually nothing new: return [].`;

// An expert's chat is training: the business in it is made up, so nothing about it is kept as the company's memory.
// What the expert told the assistant to do is what matters; any instruction the assistant did not already save as a
// lesson is saved here, so an expert's word is never lost.
const LEARN_EXPERT = `You maintain the memory of an AI accountant that works inside the accounting app "دفتر".
The person in this chat is an expert accountant on the platform's team. They train the assistant: they play a business
owner, and they tell the assistant how it must handle what owners say and do. Reply with JSON only:
{"summary": "...", "lessons": [{"trigger": "...", "text": "...", "topic": "..."}]}
- summary: 2–4 short Arabic lines: what the expert was training, what they asked the assistant to do differently.
- lessons: each instruction or correction the EXPERT gave about how the assistant must behave (what to do when a user says or
  asks something, steps to follow, wording, what not to do), that is NOT already in the saved lessons list. Keep the expert's own
  words and every step in order (numbered lines, "\n" between them). trigger = the user request or situation it is for, in Arabic.
  Leave out the made-up business data (names, numbers, suppliers) unless the instruction is about it. Usually nothing new: return [].`;

export async function learnAfterChat(x: { c: Ctx; isDemo: boolean }, conversationId: string) {
  if (process.env.AI_LEARN === 'off') return; // scripted-model tests switch it off so it cannot take their turns
  const { rows: [conv] } = await tx(scopeOf(x.c), (t) => t.query('select messages, summary, summary_turns from ai_conversations where id = $1 and company_id = $2 and user_id = $3', [conversationId, x.c.companyId, x.c.userId]));
  if (!conv) return;
  const messages: Msg[] = conv.messages;
  const turns = messages.filter((m) => m.role === 'user' && !m.note && m.parts.some((p) => p.type === 'text')).length;
  if (turns < 2 || turns - conv.summary_turns < 2) return;
  const cfg = await requireConfigured();
  const lines: string[] = [];
  for (const m of messages) {
    const text = m.parts.filter((p) => p.type === 'text').map((p: any) => p.text).join(' ').trim();
    if (text) lines.push(`${m.note ? 'النظام' : m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${oneLine(text).slice(0, 1200)}`);
  }
  const transcript = lines.join('\n').slice(-14_000);
  const k = await known(x.c, conversationId);
  const have = (k.expert
    ? k.lessons.map((l) => `- #${l.id} ${l.trigger ? `(${l.trigger}) ` : ''}${oneLine(l.text)}`)
    : [...k.person, ...k.company].map((m) => `- ${m.text}`)).join('\n') || '(none)';
  const { runId } = await reserve({ companyId: x.c.companyId, userId: x.c.userId, conversationId, provider: cfg.provider, model: cfg.model, request: 'ملخص المحادثة والذاكرة', charge: !x.isDemo });
  const usage = emptyUsage();
  let error: string | null = null;
  try {
    let out = '';
    const turn = await PROVIDERS[cfg.provider].run({
      apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl, effort: 'low', system: k.expert ? LEARN_EXPERT : LEARN_SYSTEM, tools: [], files: new Map(),
      messages: [{ role: 'user', parts: [{ type: 'text', text: `${k.expert ? 'Saved lessons' : 'Known already'}:\n${have}\n\nPrevious summary of this chat: ${conv.summary ?? '(none)'}\n\nChat:\n${transcript}` }] }],
      onText: (d) => { out += d; }, signal: AbortSignal.timeout(90_000),
    });
    addUsage(usage, turn.usage);
    const json = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    const summary = typeof json.summary === 'string' ? json.summary.trim().slice(0, 900) : null;
    if (summary) await tx(scopeOf(x.c), (t) => t.query('update ai_conversations set summary = $4, summary_turns = $5 where id = $1 and company_id = $2 and user_id = $3',
      [conversationId, x.c.companyId, x.c.userId, summary, turns]));
    if (k.expert) {
      for (const l of (Array.isArray(json.lessons) ? json.lessons : []).slice(0, 5)) {
        if (typeof l?.text !== 'string' || l.text.trim().length < 10) continue;
        await submitFeedback(x.c, conversationId, { text: l.text, topic: typeof l.topic === 'string' ? l.topic : undefined,
          trigger: typeof l.trigger === 'string' ? l.trigger : null, rating: 'bad' }).catch(() => {});
      }
    } else for (const l of (Array.isArray(json.learned) ? json.learned : []).slice(0, 3)) {
      if (typeof l?.text !== 'string' || !['user', 'company'].includes(l.about)) continue;
      await remember(x.c, conversationId, { about: l.about, text: l.text }).catch(() => {});
    }
  } catch (e: any) { error = String(e?.message ?? e).slice(0, 300); }
  finally {
    await settle({ runId, companyId: x.c.companyId, userId: x.c.userId, model: cfg.model, usage, steps: 1, tools: [], error, charge: !x.isDemo, note: 'ملخص المحادثة والذاكرة' });
  }
}

// ---------------------------------------------------------------- what the assistant learned, for the platform admin
// From each expert: their lessons. From each company: what it keeps about the business and about each person there.
export async function learningOverview() {
  const { rows: experts } = await pool.query(`select u.id, u.full_name, u.username, count(l.id)::int as lessons, count(l.id) filter (where l.active)::int as active,
      max(l.updated_at) as last from users u left join ai_lessons l on l.created_by = u.id where u.ai_expert or l.id is not null
    group by u.id order by count(l.id) desc, u.full_name`);
  const { rows: companies } = await platformTx((t) => t.query(`select id, name from companies where not is_demo order by name`));
  const out = [];
  for (const co of companies) {
    const [r] = await tx({ companyId: co.id }, async (t) => (await t.query(`select
        (select count(*)::int from ai_memories where company_id = $1 and user_id is null) as company,
        (select count(*)::int from ai_memories where company_id = $1 and user_id is not null) as person,
        (select count(distinct user_id)::int from ai_memories where company_id = $1 and user_id is not null) as people,
        (select count(*)::int from ai_conversations where company_id = $1 and format = 2) as chats,
        (select max(updated_at) from ai_memories where company_id = $1) as last`, [co.id])).rows);
    out.push({ ...co, ...r });
  }
  return { experts, companies: out };
}
export async function companyLearning(companyId: number) {
  return tx({ companyId }, async (t) => ({
    memories: (await t.query(`select m.id, m.text, m.user_id, u.full_name as about_user, c.full_name as by, m.updated_at, m.conversation_id
      from ai_memories m left join users u on u.id = m.user_id left join users c on c.id = m.created_by
      where m.company_id = $1 order by m.user_id nulls first, m.updated_at desc`, [companyId])).rows,
    summaries: (await t.query(`select a.title, a.summary, a.updated_at, u.full_name as by from ai_conversations a join users u on u.id = a.user_id
      where a.company_id = $1 and a.format = 2 and a.summary is not null order by a.updated_at desc limit 30`, [companyId])).rows,
  }));
}
export async function adminEditMemory(adminId: number, companyId: number, id: number, text: string) {
  const v = oneLine(text).slice(0, 400);
  if (v.length < 3) fail('نص الذاكرة قصير');
  const { rowCount } = await tx({ companyId }, (t) => t.query('update ai_memories set text = $3, updated_at = now() where id = $1 and company_id = $2', [id, companyId, v]));
  if (!rowCount) fail('الذاكرة غير موجودة', 404);
  await pool.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [adminId, companyId, 'ai.memory.edit', JSON.stringify({ id })]);
}
export async function adminDeleteMemory(adminId: number, companyId: number, id: number) {
  const { rowCount } = await tx({ companyId }, (t) => t.query('delete from ai_memories where id = $1 and company_id = $2', [id, companyId]));
  if (!rowCount) fail('الذاكرة غير موجودة', 404);
  await pool.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [adminId, companyId, 'ai.memory.delete', JSON.stringify({ id })]);
}
