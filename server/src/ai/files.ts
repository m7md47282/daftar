import { randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { branchScope } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import type { FileData } from './providers.ts';

// Files a person hands the AI accountant in a chat. Images and PDFs go to the model as they are; spreadsheets,
// Word documents and text files are turned into text here, so every provider can read them.

const scopeOf = (c: Ctx) => ({ companyId: c.companyId, branchScope: branchScope(c), userId: c.userId });
export const KINDS: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', json: 'application/json', xml: 'application/xml', tsv: 'text/tab-separated-values',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
export const ACCEPTED = Object.keys(KINDS);
export const sniff = (b: Buffer) =>
  b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
  : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp'
  : b.subarray(0, 4).toString('latin1') === 'GIF8' ? 'image/gif'
  : b.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf'
  : b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ? 'zip' : 'text';

export async function saveFile(c: Ctx, input: { name: string; data: string }, maxMb: number) {
  const name = String(input.name ?? '').replace(/[\\/\0]/g, '_').slice(0, 200) || 'ملف';
  const ext = name.split('.').pop()!.toLowerCase();
  const mime = KINDS[ext];
  if (!mime) fail(`نوع الملف غير مدعوم. المسموح: صور، PDF، Excel (xlsx)، Word (docx)، CSV، نص`);
  const data = Buffer.from(String(input.data ?? ''), 'base64');
  if (!data.length) fail('الملف فارغ');
  if (data.length > maxMb * 1024 * 1024) fail(`حجم الملف أكبر من ${maxMb} ميجابايت`);
  // the content must match the extension: a renamed file is refused rather than sent to the model as something else
  const real = sniff(data);
  const fits = real === mime || (real === 'zip' && (ext === 'xlsx' || ext === 'docx')) || (real === 'text' && mime.startsWith('text/') || real === 'text' && /json|xml/.test(mime));
  if (!fits) fail('محتوى الملف لا يطابق امتداده');
  if (ext === 'xlsx' || ext === 'docx') extractText(mime, data); // refuse an unreadable archive now, not mid-chat
  const id = randomBytes(12).toString('base64url');
  await tx(scopeOf(c), (t) => t.query('insert into ai_files(id, company_id, user_id, name, mime, size, data) values ($1,$2,$3,$4,$5,$6,$7)',
    [id, c.companyId, c.userId, name, mime, data.length, data]));
  return { id, name, mime, size: data.length };
}

export async function readFile(c: Ctx, id: string) {
  const { rows: [f] } = await tx(scopeOf(c), (t) => t.query('select name, mime, data from ai_files where id = $1 and company_id = $2 and user_id = $3', [id, c.companyId, c.userId]));
  if (!f) fail('الملف غير موجود', 404);
  return f as { name: string; mime: string; data: Buffer };
}

// Files of this person, with readable text for the formats a model cannot take directly.
export async function loadFiles(c: Ctx, ids: string[]): Promise<Map<string, FileData>> {
  const out = new Map<string, FileData>();
  if (!ids.length) return out;
  const { rows } = await tx(scopeOf(c), (t) => t.query('select id, name, mime, data from ai_files where company_id = $1 and user_id = $2 and id = any($3)', [c.companyId, c.userId, ids]));
  for (const r of rows) out.set(r.id, { name: r.name, mime: r.mime, data: r.data, text: /^image\/|pdf$/.test(r.mime) ? null : extractText(r.mime, r.data) });
  return out;
}

export async function claimFiles(c: Ctx, ids: string[], conversationId: string) {
  if (!ids.length) return [];
  const { rows } = await tx(scopeOf(c), (t) => t.query(
    `update ai_files set conversation_id = coalesce(conversation_id, $4) where company_id = $1 and user_id = $2 and id = any($3) returning id, name, mime, size`,
    [c.companyId, c.userId, ids, conversationId]));
  if (rows.length !== new Set(ids).size) fail('أحد الملفات المرفقة غير موجود — أعد رفعه');
  return rows as { id: string; name: string; mime: string; size: number }[];
}

// ---------------------------------------------------------------- text from office files
export function extractText(mime: string, data: Buffer): string {
  if (mime.includes('spreadsheetml')) return xlsxToCsv(data);
  if (mime.includes('wordprocessingml')) return docxToText(data);
  return data.toString('utf8');
}

// Minimal ZIP reader: the central directory gives each entry's offset; entries are stored or deflated.
function unzip(data: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_558); i--) if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) fail('ملف Office تالف أو غير مقروء');
  const count = data.readUInt16LE(eocd + 10);
  let p = data.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (data.readUInt32LE(p) !== 0x02014b50) break;
    const method = data.readUInt16LE(p + 10), size = data.readUInt32LE(p + 20), nameLen = data.readUInt16LE(p + 28);
    const extraLen = data.readUInt16LE(p + 30), commentLen = data.readUInt16LE(p + 32), local = data.readUInt32LE(p + 42);
    const name = data.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const raw = data.subarray(start, start + size);
    if (/\.(xml|rels)$/.test(name)) files.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}
const unescapeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function xlsxToCsv(data: Buffer): string {
  const z = unzip(data);
  const shared: string[] = [];
  const sst = z.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  for (const si of sst.match(/<si>[\s\S]*?<\/si>/g) ?? []) shared.push(unescapeXml((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  const wb = z.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rels = z.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const sheets = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map(([, name, rid]) => {
    const target = rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]*)"|Target="([^"]*)"[^>]*Id="${rid}"`));
    const path = (target?.[1] ?? target?.[2] ?? '').replace(/^\/?(xl\/)?/, 'xl/');
    return { name: unescapeXml(name), xml: z.get(path)?.toString('utf8') ?? '' };
  });
  const colIndex = (ref: string) => [...ref.replace(/\d+/g, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const parts: string[] = [];
  for (const s of sheets.slice(0, 10)) {
    const rows: string[] = [];
    for (const row of (s.xml.match(/<row[\s\S]*?<\/row>/g) ?? []).slice(0, 5000)) {
      const cells: string[] = [];
      for (const [, attrs, body] of row.matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1];
        const type = attrs.match(/t="(\w+)"/)?.[1];
        const v = body?.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const inline = body?.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1];
        const value = type === 's' && v !== undefined ? shared[+v] ?? '' : type === 'inlineStr' ? unescapeXml(inline ?? '') : unescapeXml(v ?? '');
        if (ref) cells[colIndex(ref)] = value; else cells.push(value);
      }
      if (cells.some((x) => x)) rows.push(Array.from(cells, (x) => csvCell(x ?? '')).join(','));
    }
    parts.push(`### ${s.name}\n${rows.join('\n')}`);
  }
  return parts.join('\n\n') || '(جدول فارغ)';
}

function docxToText(data: Buffer): string {
  const xml = unzip(data).get('word/document.xml')?.toString('utf8') ?? '';
  return unescapeXml(xml.replace(/<\/w:p>/g, '\n').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim() || '(مستند فارغ)';
}
