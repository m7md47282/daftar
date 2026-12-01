import { extractText as pdfText, getDocumentProxy } from 'unpdf';
import { pool } from '../db/pools.ts';
import { getSetting } from '../platform.ts';
import { fail } from '../core/errors.ts';
import { KINDS, sniff, extractText } from './files.ts';
import { PROVIDERS, type Msg } from './providers.ts';
import { requireConfigured } from './config.ts';
import { addUsage, emptyUsage } from './credits.ts';

// The AI accountant's professional knowledge, kept by the platform admin for every company: a standing playbook that
// is always in the agent's instructions, and a library of reference sources (regulations, standards, circulars,
// guidance) the agent searches. Each source is split into sections at its own headings (الباب، الفصل، المادة، #…) and
// indexed with Arabic-normalised full-text search, so a question costs a few short sections, not whole documents.

export const PLAYBOOK_MAX = 12_000;
const MAX_FILE_MB = 12;
const TARGET = 1400; // characters per section, about 350–500 tokens
const PAGE = /^\[\[صفحة (\d+)\]\]$/;

// ---------------------------------------------------------------- Arabic-aware normalisation (index and query alike)
const STOP = new Set(('هل في من علي الي عن ما ماذا كيف لماذا متي هذا هذه ذلك تلك او ان انه هو هي هم كان يكون تكون لي لنا عند مع كل اي ايش وش لا نعم '
  + 'اذا اذ قد لم لن ثم بين بعد قبل حتي غير يجب ممكن عليه عليها فيه فيها به بها له لها منه منها the a an of to in for is are was and or on with what how does do '
  + 'be will it this that can should my our').split(' '));
function stem(w: string) {
  if (!/^[ء-ي]+$/.test(w)) return w;
  for (const p of ['وال', 'بال', 'كال', 'فال', 'لل', 'ال']) if (w.startsWith(p) && w.length - p.length >= 3) { w = w.slice(p.length); break; }
  if (w.length >= 5 && w.endsWith('ات')) w = w.slice(0, -2);
  else if (w.length >= 6 && (w.endsWith('ون') || w.endsWith('ين'))) w = w.slice(0, -2);
  else if (w.length >= 4 && w.endsWith('يه')) w = w.slice(0, -1);
  else if (w.length >= 4 && w.endsWith('ه')) w = w.slice(0, -1);
  return w;
}
export function words(s: string): string[] {
  return (s ?? '').normalize('NFKC').toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    // a paragraph number (13.10, 21أ.4) is one term as well as its parts, so "الفقرة 13.10" finds 13.10 and not 13.1
    .replace(/(\d+[a-zء-ي]?)[.٫](\d+[a-zء-ي]?)/g, '$1 $2 $1n$2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(Boolean).map(stem);
}
const norm = (s: string) => words(s).join(' ');
// Bump when words() changes, so the library is re-split and re-indexed once at start-up.
const INDEX_VERSION = '2';
function terms(q: string) {
  return [...new Set(words(q).filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w))))].slice(0, 24)
    // numbers match exactly (10 must not find 100); words match as prefixes
    .map((t) => (/^\d+(n\d+)?$|^\d+[a-zء-ي]?n/.test(t) ? t : `${t}:*`));
}

// ---------------------------------------------------------------- text out of the upload
// Many Arabic PDFs keep their glyphs in visual order, so a text layer reads backwards ("ةبيرضلا" for "الضريبة").
// A page whose words mostly end in "لا" rather than start with "ال" is turned back into reading order.
const MIRROR: Record<string, string> = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«' };
function looksVisual(text: string) {
  let lead = 0, trail = 0;
  for (const w of text.match(/[ء-ي]{3,}/g) ?? []) { if (w.startsWith('ال')) lead++; if (w.endsWith('لا')) trail++; }
  return trail >= 5 && trail > lead * 1.5;
}
const toLogical = (line: string) => [...line].reverse().join('')
  .replace(/[A-Za-z0-9][A-Za-z0-9.,:/%+\- ]*[A-Za-z0-9]|[A-Za-z0-9]/g, (m) => [...m].reverse().join(''))
  .replace(/[()[\]{}<>«»]/g, (ch) => MIRROR[ch]);

async function readPdf(data: Buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { text } = await pdfText(pdf, { mergePages: false });
  return (text as string[]).map((page, i) => {
    let t = page.normalize('NFKC');
    if (looksVisual(t)) t = t.split('\n').map(toLogical).join('\n');
    return `[[صفحة ${i + 1}]]\n${t.trim()}`;
  }).join('\n\n');
}

export function checkUpload(input: { name: string; data: string }) {
  const name = String(input?.name ?? '').replace(/[\\/\0]/g, '_').slice(0, 200) || 'ملف';
  const ext = name.split('.').pop()!.toLowerCase();
  const mime = KINDS[ext];
  if (!mime) fail('نوع الملف غير مدعوم. المسموح: PDF، Word (docx)، Excel (xlsx)، نص أو Markdown، CSV، صور');
  const data = Buffer.from(String(input?.data ?? ''), 'base64');
  if (!data.length) fail('الملف فارغ');
  if (data.length > MAX_FILE_MB * 1024 * 1024) fail(`حجم الملف أكبر من ${MAX_FILE_MB} ميجابايت`);
  const real = sniff(data);
  const fits = real === mime || (real === 'zip' && (ext === 'xlsx' || ext === 'docx')) || (real === 'text' && (mime.startsWith('text/') || /json|xml/.test(mime)));
  if (!fits) fail('محتوى الملف لا يطابق امتداده');
  return { name, mime, data };
}
// The readable text of a file; images and scanned PDFs have none and need reading with the AI.
async function readable(mime: string, data: Buffer) {
  if (mime.startsWith('image/')) return '';
  if (mime === 'application/pdf') { try { return await readPdf(data); } catch { fail('تعذّرت قراءة ملف PDF — قد يكون محمياً أو تالفاً'); } }
  return extractText(mime, data);
}
const thin = (body: string) => body.replace(/\[\[صفحة \d+\]\]/g, '').replace(/\s+/g, '').length < 20;

// ---------------------------------------------------------------- sections
type Chunk = { heading: string | null; page: number | null; body: string };
// \b does not see Arabic letters as word characters, so the word end is spelled out
const END = '(?=[\\s:：\\-–—(]|$)';
const LEGAL: [RegExp, number][] = [['(ال)?باب', 1], ['(ال)?فصل', 2], ['(ال)?(فرع|قسم)', 3], ['(ال)?(ماده|مادة|بند)', 4], ['(part|chapter)', 2], ['(section|article)', 4]]
  .map(([w, level]) => [new RegExp(`^${w}${END}`, 'i'), level as number]);
function headingOf(line: string): { level: number; text: string } | null {
  const md = line.match(/^(#{1,6})\s+(.+)$/);
  if (md) return { level: md[1].length, text: md[2].trim() };
  if (line.length > 120) return null;
  for (const [re, level] of LEGAL) if (re.test(line)) return { level, text: line.replace(/[:：\-–—]\s*$/, '').trim() };
  return null;
}
export function sections(body: string): Chunk[] {
  const out: Chunk[] = [];
  const path: { level: number; text: string }[] = [];
  let page: number | null = null, start: number | null = null, buf: string[] = [];
  const heading = () => path.map((h) => h.text).join(' › ') || null;
  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) out.push({ heading: heading(), page: start, body: text });
    buf = []; start = page;
  };
  const add = (line: string) => {
    if (!buf.length) start = page;
    if (buf.join('\n').length + line.length > TARGET && buf.length) flush();
    if (line.length <= TARGET) { buf.push(line); return; }
    // a very long paragraph: split at sentence ends
    let rest = line;
    while (rest.length > TARGET) {
      const cut = Math.max(...['. ', '؟', '! ', '؛', '، '].map((s) => rest.lastIndexOf(s, TARGET)));
      const at = cut > TARGET / 3 ? cut + 1 : TARGET;
      buf.push(rest.slice(0, at)); flush(); rest = rest.slice(at).trimStart();
    }
    if (rest) buf.push(rest);
  };
  for (const raw of body.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const p = line.match(PAGE);
    if (p) { page = Number(p[1]); if (!buf.length) start = page; continue; }
    if (!line) { if (buf.length && buf[buf.length - 1] !== '') buf.push(''); continue; }
    const h = headingOf(line);
    if (h) {
      flush();
      while (path.length && path[path.length - 1].level >= h.level) path.pop();
      path.push(h);
      continue;
    }
    add(line);
  }
  flush();
  return out;
}

async function reindex(db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, id: number, title: string, body: string) {
  await db.query('delete from ai_knowledge_chunks where doc_id = $1', [id]);
  const parts = sections(body);
  for (let i = 0; i < parts.length; i += 200) {
    const slice = parts.slice(i, i + 200);
    await db.query(
      `insert into ai_knowledge_chunks(doc_id, ord, heading, page, body, search)
       select $1, x.ord, x.heading, x.page, x.body, setweight(to_tsvector('simple', x.head_norm), 'A') || to_tsvector('simple', x.body_norm)
       from jsonb_to_recordset($2::jsonb) as x(ord int, heading text, page int, body text, head_norm text, body_norm text)`,
      [id, JSON.stringify(slice.map((c, k) => ({ ord: i + k, heading: c.heading, page: c.page, body: c.body,
        head_norm: norm(`${title} ${c.heading ?? ''}`), body_norm: norm(c.body) })))]);
  }
  return parts.length;
}

// ---------------------------------------------------------------- the platform admin's library
const META = 'id, title, category, source, source_url, effective_date::text, summary, file_name, file_mime, file_size, status, status_note, active, version, updated_at, length(body) as chars';
export async function listDocs() {
  // a reading interrupted by a restart is not left "processing" forever
  await pool.query(`update ai_knowledge_docs set status = 'failed', status_note = 'انقطعت القراءة — أعد المحاولة' where status = 'processing' and updated_at < now() - interval '30 minutes'`);
  const { rows } = await pool.query(`select ${META}, (select count(*)::int from ai_knowledge_chunks c where c.doc_id = d.id) as sections
    from ai_knowledge_docs d order by category, title`);
  return rows;
}
export async function getDoc(id: number) {
  const { rows: [d] } = await pool.query(`select ${META}, body, (select count(*)::int from ai_knowledge_chunks c where c.doc_id = d.id) as sections from ai_knowledge_docs d where id = $1`, [id]);
  if (!d) fail('المرجع غير موجود', 404);
  return d;
}
export async function docFile(id: number) {
  const { rows: [d] } = await pool.query('select file_name, file_mime, file_data from ai_knowledge_docs where id = $1', [id]);
  if (!d?.file_data) fail('لا يوجد ملف أصلي لهذا المرجع', 404);
  return d as { file_name: string; file_mime: string; file_data: Buffer };
}

export type DocMeta = { title?: string; category?: string; source?: string | null; source_url?: string | null; effective_date?: string | null; summary?: string | null; active?: boolean };
const audit = (userId: number, action: string, detail: unknown) => pool.query('insert into platform_audit(user_id, action, detail) values ($1,$2,$3)', [userId, action, JSON.stringify(detail)]);
const clean = (s: string) => s.replace(/[\r\u0000]/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

export async function createDoc(userId: number, meta: DocMeta, input: { file?: { name: string; data: string }; text?: string }) {
  const file = input.file ? checkUpload(input.file) : null;
  const body = clean(input.text ?? (file ? await readable(file.mime, file.data) : ''));
  if (!file && !body) fail('أرفق ملفاً أو اكتب نص المرجع');
  const title = (meta.title?.trim() || file?.name.replace(/\.[^.]+$/, '') || '').slice(0, 300);
  if (!title) fail('عنوان المرجع مطلوب');
  const status = thin(body) ? 'empty' : 'ready';
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows: [d] } = await client.query(
      `insert into ai_knowledge_docs(title, category, source, source_url, effective_date, summary, file_name, file_mime, file_size, file_data, body, status, status_note, active, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) returning id`,
      [title, meta.category?.trim() || 'عام', meta.source?.trim() || null, meta.source_url?.trim() || null, meta.effective_date || null, meta.summary?.trim() || null,
        file?.name ?? null, file?.mime ?? null, file?.data.length ?? null, file?.data ?? null, body, status,
        status === 'empty' ? 'لا يوجد نص قابل للقراءة في الملف (صورة أو PDF ممسوح) — استخدم "قراءة بالذكاء الاصطناعي" أو الصق النص' : null,
        meta.active ?? true, userId]);
    if (status === 'ready') await reindex(client, d.id, title, body);
    await client.query('commit');
    await audit(userId, 'knowledge.create', { id: d.id, title, file: file?.name ?? null });
    return getDoc(d.id);
  } catch (e) { await client.query('rollback'); throw e; } finally { client.release(); }
}

// Metadata, the text (re-split when it changes) or a replacement file (read again, one version up).
export async function updateDoc(userId: number, id: number, meta: DocMeta, input: { body?: string; file?: { name: string; data: string } } = {}) {
  const cur = await getDoc(id);
  if (cur.status === 'processing') fail('المرجع قيد القراءة الآن — انتظر حتى تنتهي');
  const file = input.file ? checkUpload(input.file) : null;
  const body = file ? clean(await readable(file.mime, file.data)) : input.body !== undefined ? clean(input.body) : null;
  const title = meta.title !== undefined ? meta.title.trim().slice(0, 300) : cur.title;
  if (!title) fail('عنوان المرجع مطلوب');
  const text = body ?? cur.body;
  const status = thin(text) ? 'empty' : 'ready';
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `update ai_knowledge_docs set title = $2, category = $3, source = $4, source_url = $5, effective_date = $6, summary = $7, active = $8,
         body = $9, status = $10, status_note = $11, version = version + $12, updated_by = $13, updated_at = now()
         ${file ? ', file_name = $14, file_mime = $15, file_size = $16, file_data = $17' : ''}
       where id = $1`,
      [id, title, meta.category !== undefined ? meta.category.trim() || 'عام' : cur.category,
        meta.source !== undefined ? meta.source?.trim() || null : cur.source, meta.source_url !== undefined ? meta.source_url?.trim() || null : cur.source_url,
        meta.effective_date !== undefined ? meta.effective_date || null : cur.effective_date, meta.summary !== undefined ? meta.summary?.trim() || null : cur.summary,
        meta.active ?? cur.active, text, status, status === 'empty' ? (file ? 'لا يوجد نص قابل للقراءة في الملف — استخدم "قراءة بالذكاء الاصطناعي" أو الصق النص' : 'النص فارغ') : null,
        body !== null && body !== cur.body ? 1 : 0, userId, ...(file ? [file.name, file.mime, file.data.length, file.data] : [])]);
    if (status === 'ready' && (body !== null || title !== cur.title)) await reindex(client, id, title, text);
    if (status === 'empty') await client.query('delete from ai_knowledge_chunks where doc_id = $1', [id]);
    await client.query('commit');
  } catch (e) { await client.query('rollback'); throw e; } finally { client.release(); }
  await audit(userId, 'knowledge.update', { id, title, text: body !== null, file: file?.name ?? null });
  return getDoc(id);
}

export async function deleteDoc(userId: number, id: number) {
  const { rows: [d] } = await pool.query('delete from ai_knowledge_docs where id = $1 returning title', [id]);
  if (!d) fail('المرجع غير موجود', 404);
  await audit(userId, 'knowledge.delete', { id, title: d.title });
}

// Scanned PDFs and images: the configured model reads the original once and writes it out as text with its headings.
// This runs in the background (a long regulation takes minutes); the library shows "processing" until it ends.
const READ_SYSTEM = 'You transcribe reference documents for an accounting knowledge base. Output only the document text, faithfully and completely, '
  + 'in its original language. Keep every heading on its own line as Markdown (# for parts/chapters, ## for sections, ### for articles such as "المادة 29"). '
  + 'Keep numbers, rates, dates and article numbers exactly. Render tables as Markdown tables. Before the text of each page write a line [[صفحة N]]. '
  + 'Do not summarise, translate, comment or add anything.';
export async function startReading(userId: number, id: number) {
  const cfg = await requireConfigured();
  const { rows: [d] } = await pool.query('select title, file_name, file_mime, file_data, status from ai_knowledge_docs where id = $1', [id]);
  if (!d) fail('المرجع غير موجود', 404);
  if (!d.file_data || !/^image\/|pdf$/.test(d.file_mime)) fail('القراءة بالذكاء الاصطناعي لملفات PDF والصور فقط');
  if (d.status === 'processing') fail('المرجع قيد القراءة الآن');
  await pool.query(`update ai_knowledge_docs set status = 'processing', status_note = $2, updated_at = now() where id = $1`, [id, `يقرؤه ${cfg.provider} / ${cfg.model}`]);
  void (async () => {
    const usage = emptyUsage();
    try {
      const files = new Map([['src', { name: d.file_name, mime: d.file_mime, data: d.file_data as Buffer }]]);
      const messages: Msg[] = [{ role: 'user', parts: [{ type: 'file', file_id: 'src', name: d.file_name, mime: d.file_mime }, { type: 'text', text: 'انسخ نص هذا المستند كاملاً.' }] }];
      let text = '';
      for (let round = 0; round < 8; round++) {
        let out = '';
        const turn = await PROVIDERS[cfg.provider].run({ apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl, effort: cfg.provider === 'anthropic' ? 'low' : null,
          system: READ_SYSTEM, tools: [], messages, files, onText: (x) => { out += x; }, signal: AbortSignal.timeout(15 * 60_000) });
        addUsage(usage, turn.usage);
        text += out;
        if (turn.stop !== 'max') break;
        messages.push({ role: 'assistant', parts: [{ type: 'text', text: out }] }, { role: 'user', parts: [{ type: 'text', text: 'تابع النسخ من حيث توقفت بالضبط، دون تكرار ما سبق.' }] });
      }
      const body = clean(text);
      if (thin(body)) throw new Error('لم يُستخرج نص من الملف');
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(`update ai_knowledge_docs set body = $2, status = 'ready', status_note = null, version = version + 1, updated_by = $3, updated_at = now() where id = $1`, [id, body, userId]);
        await reindex(client, id, d.title, body);
        await client.query('commit');
      } catch (e) { await client.query('rollback'); throw e; } finally { client.release(); }
      await audit(userId, 'knowledge.read', { id, model: cfg.model, usage });
    } catch (e: any) {
      await pool.query(`update ai_knowledge_docs set status = 'failed', status_note = $2, updated_at = now() where id = $1`, [id, `تعذّرت القراءة: ${String(e?.message ?? e).slice(0, 300)}`]).catch(() => {});
    }
  })();
  return getDoc(id);
}

export async function playbook() { return (await getSetting('ai_playbook')) ?? ''; }
export async function putPlaybook(userId: number, text: string) {
  const v = clean(String(text ?? ''));
  if (v.length > PLAYBOOK_MAX) fail(`التعليمات أطول من ${PLAYBOOK_MAX} حرف — انقل التفاصيل إلى مرجع في المكتبة`);
  if (!v) await pool.query(`delete from platform_settings where key = 'ai_playbook'`);
  else await pool.query(`insert into platform_settings(key, value, is_secret, updated_at) values ('ai_playbook', $1, false, now())
    on conflict (key) do update set value = $1, updated_at = now()`, [v]);
  await audit(userId, 'knowledge.playbook', { chars: v.length });
  return v;
}

// ---------------------------------------------------------------- what the agent reads
// The index sits in the agent's instructions (stable, so providers cache it); it names each source in one line.
export async function libraryIndex(max = 6000) {
  const { rows } = await pool.query(`select id, title, category, source, effective_date::text, summary,
      (select count(*)::int from ai_knowledge_chunks c where c.doc_id = d.id) as sections
    from ai_knowledge_docs d where active and status = 'ready' order by category, effective_date desc nulls last, title`);
  if (!rows.length) return '';
  const lines = rows.map((r) => `- #${r.id} ${r.title}${r.source ? ` — ${r.source}` : ''}${r.effective_date ? ` (نافذ من ${r.effective_date})` : ''} [${r.category}، ${r.sections} قسم]${r.summary ? `: ${r.summary.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
  let out = '', cat = '';
  for (let i = 0; i < rows.length; i++) {
    const add = (rows[i].category !== cat ? `\n${(cat = rows[i].category)}:\n` : '') + lines[i] + '\n';
    if (out.length + add.length > max) {
      const rest = rows.slice(i).reduce((m: Record<string, number>, r) => (m[r.category] = (m[r.category] ?? 0) + 1, m), {});
      return `${out}\n…و${rows.length - i} مرجعاً آخر (${Object.entries(rest).map(([k, n]) => `${k}: ${n}`).join('، ')}) — ابحث عنها بـ search_knowledge.`.trim();
    }
    out += add;
  }
  return out.trim();
}

type Hit = { doc_id: number; section: number; title: string; source: string | null; effective_date: string | null; heading: string | null; page: number | null; text: string; score: number };
// Ranked by how rare each matched term is across the library (a term every section of a standard shares, like its
// title, counts for almost nothing), with a heading match worth more than the body. Plain ts_rank over OR terms let
// long queries pick whichever section repeated the common words most.
export async function searchKnowledge(query: string, opts: { category?: string; limit?: number; docId?: number } = {}): Promise<Hit[]> {
  const t = terms(query);
  if (!t.length) return [];
  // a category the library does not have (the model's own label, "VAT") searches everything instead of nothing
  let category = opts.category?.trim() || null;
  if (category) {
    const { rows } = await pool.query(`select distinct category from ai_knowledge_docs where active and status = 'ready'`);
    const want = norm(category);
    category = rows.map((r) => r.category as string).find((c) => norm(c) === want || norm(c).includes(want) || want.includes(norm(c))) ?? null;
  }
  const run = async (cat: string | null) => (await pool.query(
    `with live as (
       select c.doc_id, c.ord, c.heading, c.page, c.body, c.search from ai_knowledge_chunks c
         join ai_knowledge_docs d on d.id = c.doc_id and d.active and d.status = 'ready'
        where ($2::text is null or d.category = $2) and ($4::int is null or d.id = $4)),
     n as (select greatest(count(*), 1)::float as n from live),
     q as (select x.term, to_tsquery('simple', x.term) as tq, to_tsquery('simple', x.term || case when x.term like '%:*' then 'A' else ':A' end) as hq
             from unnest($1::text[]) as x(term)),
     w as (select q.term, q.tq, q.hq, ln(1 + (n.n + 1) / ((select count(*) from live l where l.search @@ q.tq) + 0.5)) as idf from q, n),
     scored as (
       select l.doc_id, l.ord, l.heading, l.page, l.body,
              sum(w.idf * (1 + case when l.search @@ w.hq then 1.5 else 0 end)) as score, count(*) as matched
         from live l join w on l.search @@ w.tq
        group by l.doc_id, l.ord, l.heading, l.page, l.body)
     select s.doc_id, s.ord as section, d.title, d.source, d.effective_date::text, s.heading, s.page, s.body as text, round(s.score::numeric, 2)::float as score
       from scored s join ai_knowledge_docs d on d.id = s.doc_id
      order by s.score desc, s.matched desc, d.effective_date desc nulls last limit $3`,
    [t, cat, Math.min(opts.limit ?? 6, 12), opts.docId ?? null])).rows as Hit[];
  const hits = await run(category);
  return hits.length || !category ? hits : run(null);
}

// What the agent is handed before it answers: the few sections that clearly bear on the person's message. A hit must
// beat a floor and stand near the best one, so a short "تمام" or an order to post a voucher brings nothing.
export async function recall(message: string, budget = 6000) {
  if (words(message).filter((w) => !STOP.has(w)).length < 3) return [];
  const hits = await searchKnowledge(message, { limit: 6 });
  if (!hits.length || hits[0].score < 6) return [];
  const out: Hit[] = [];
  for (const h of hits) {
    if (h.score < hits[0].score * 0.55 || out.length >= 4) break;
    const text = h.text.length > 1500 ? h.text.slice(0, 1500) + ' …' : h.text;
    if ((budget -= text.length) < 0) break;
    out.push({ ...h, text });
  }
  return out;
}

// Re-split every source once when the indexing rules change (INDEX_VERSION).
export async function ensureIndex() {
  if ((await getSetting('ai_kb_index_version')) === INDEX_VERSION) return;
  const { rows } = await pool.query(`select id, title, body from ai_knowledge_docs where status = 'ready'`);
  for (const d of rows) {
    const client = await pool.connect();
    try { await client.query('begin'); await reindex(client, d.id, d.title, d.body); await client.query('commit'); }
    catch (e) { await client.query('rollback'); throw e; } finally { client.release(); }
  }
  await pool.query(`insert into platform_settings(key, value, is_secret, updated_at) values ('ai_kb_index_version', $1, false, now())
    on conflict (key) do update set value = $1, updated_at = now()`, [INDEX_VERSION]);
}
export async function readSections(docId: number, from = 0, count = 4) {
  const { rows: [d] } = await pool.query(`select id, title, source, source_url, effective_date::text, summary,
      (select count(*)::int from ai_knowledge_chunks c where c.doc_id = d.id) as sections from ai_knowledge_docs d where id = $1 and active and status = 'ready'`, [docId]);
  if (!d) return null;
  const { rows } = await pool.query('select ord as section, heading, page, body as text from ai_knowledge_chunks where doc_id = $1 and ord >= $2 order by ord limit $3',
    [docId, Math.max(0, from), Math.min(Math.max(1, count), 8)]);
  return { ...d, parts: rows };
}
// The section headings of a source: a table of contents the agent can jump around in without reading the text.
export async function outline(docId: number) {
  const { rows } = await pool.query(`select min(ord) as section, heading, min(page) as page from ai_knowledge_chunks where doc_id = $1 group by heading order by 1 limit 400`, [docId]);
  return rows;
}
