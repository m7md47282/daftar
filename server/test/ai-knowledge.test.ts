// The AI accountant's professional knowledge: the platform admin's playbook and reference library. Sources are split
// into sections at their headings and searched with Arabic-normalised full text; the agent sees the playbook and a
// one-line index, and reads only the sections it finds. The model is scripted here.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

process.env.PG_DATABASE = `daftar_kb_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-kb-${randomBytes(3).toString('hex')}`;
process.env.AI_LEARN = 'off'; // the background summary would take scripted model turns
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const CO = await import('../src/core/companies.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const P = await import('../src/platform.ts');
const { seedDemo } = await import('../src/demo.ts');
const { buildApp } = await import('../src/http/app.ts');
const { PROVIDERS } = await import('../src/ai/providers.ts');
const { sections } = await import('../src/ai/knowledge.ts');
const credits = await import('../src/ai/credits.ts');
type Turn = import('../src/ai/providers.ts').Turn;
type Msg = import('../src/ai/providers.ts').Msg;

const pw = randomBytes(24).toString('base64url');
let adminId = 0, companyId = 0, ownerToken = '', adminToken = '';
const app = buildApp();

let script: ((messages: Msg[]) => Partial<Turn>)[] = [];
const systems: string[] = [];
PROVIDERS.anthropic.run = async (r) => {
  systems.push(r.system);
  const step = script.shift();
  if (!step) throw new Error('script exhausted');
  const t = step(r.messages);
  for (const p of t.parts ?? []) if (p.type === 'text') r.onText(p.text);
  return { parts: [], usage: { input: 1000, output: 200, cacheWrite: 0, cacheRead: 0 }, stop: 'end', ...t };
};
const call = (name: string, input: any) => ({ parts: [{ type: 'tool_call' as const, id: `t${randomBytes(3).toString('hex')}`, name, input }], stop: 'tool' as const });
const say = (text: string) => ({ parts: [{ type: 'text' as const, text }], stop: 'end' as const });

async function session(userId: number) {
  const token = P.newToken();
  await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + interval '2 hours')`, [P.sha256(token), userId]);
  return token;
}
const http = async (token: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, headers: { cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) }, ...(payload !== undefined ? { payload: payload as any } : {}) });
  return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.body };
};
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

const VAT = `# نظام ضريبة القيمة المضافة — اللائحة التنفيذية
## الفصل الأول: أحكام عامة
### المادة 2
تفرض الضريبة على جميع التوريدات الخاضعة للضريبة بنسبة ١٥٪ من قيمة التوريد.
## الفصل الثاني: التوريدات الخاضعة لنسبة الصفر
### المادة 32
يخضع لنسبة الصفر توريد السلع التي تُصدَّر من المملكة إلى خارج دول المجلس، بشرط الاحتفاظ بمستندات التصدير.
### المادة 33
يخضع لنسبة الصفر توريد الخدمات لعميل غير مقيم ليس له مكان إقامة في أي دولة عضو.
## الفصل الثالث: التوريدات المعفاة
### المادة 29
تعفى الخدمات المالية والتأمين على الحياة وتأجير العقارات السكنية من الضريبة.`;

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
  await P.putSetting(adminId, 'anthropic_api_key', 'sk-test');
  await P.putSetting(adminId, 'ai_model', 'claude-opus-5-5');
  const demo = await P.createDemoSession('manager', seedDemo);
  companyId = demo.companyId; ownerToken = demo.token;
  await platformTx((t) => t.query('update companies set is_demo = false, expires_at = null where id = $1', [companyId]));
  adminToken = await session(adminId);
  await credits.adjust(companyId, adminId, 500, 'رصيد اختبار');
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

describe('sections', () => {
  test('a source splits at its headings, keeping the heading path and page', () => {
    const parts = sections(`[[صفحة 1]]\nالباب الأول: أحكام عامة\nالمادة الأولى\nنص أول.\n[[صفحة 2]]\nالفصل الثاني\nالمادة 33\nنص ثانٍ.\nالفصلية ليست عنواناً`);
    assert.deepEqual(parts.map((p) => [p.heading, p.page]), [['الباب الأول: أحكام عامة › المادة الأولى', 1], ['الباب الأول: أحكام عامة › الفصل الثاني › المادة 33', 2]]);
    assert.match(parts[1].body, /الفصلية ليست عنواناً/);
  });
  test('a long paragraph is cut at sentence ends into readable sections', () => {
    const parts = sections('### المادة 1\n' + 'جملة طويلة عن الضريبة والتوريد. '.repeat(200));
    assert.ok(parts.length > 3 && parts.every((p) => p.body.length <= 1500 && p.heading === 'المادة 1'));
  });
});

describe('the library', () => {
  let vatId = 0;
  test('only the platform admin manages it', async () => {
    assert.equal((await http(ownerToken, 'GET', '/api/admin/knowledge')).status, 403);
    assert.equal((await http(ownerToken, 'POST', '/api/admin/knowledge', { title: 'x', text: 'y' })).status, 403);
  });
  test('a Markdown file becomes searchable sections; Arabic forms and digits still match', async () => {
    const r = await http(adminToken, 'POST', '/api/admin/knowledge', { category: 'ضريبة القيمة المضافة', source: 'هيئة الزكاة والضريبة والجمارك', effective_date: '2018-01-01',
      summary: 'نسبة الضريبة والتوريدات الصفرية والمعفاة', file: { name: 'vat-regs.md', data: b64(VAT) } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    vatId = r.body.id;
    assert.equal(r.body.status, 'ready');
    assert.equal(r.body.title, 'vat-regs');
    assert.equal(r.body.sections, 4);
    const hits = (await http(adminToken, 'GET', `/api/admin/knowledge/search?q=${encodeURIComponent('هل تصدير البضائع والسلع خارج المملكة خاضع للضريبة؟')}`)).body;
    assert.match(hits[0].heading, /المادة 32/);
    const exempt = (await http(adminToken, 'GET', `/api/admin/knowledge/search?q=${encodeURIComponent('إيجار سكني معفى')}`)).body;
    assert.match(exempt[0].heading, /المادة 29/);
    const rate = (await http(adminToken, 'GET', `/api/admin/knowledge/search?q=${encodeURIComponent('نسبه 15')}`)).body;
    assert.match(rate[0].heading, /المادة 2$/);
  });
  test('editing the text re-splits it and raises the version; a replaced file is read again', async () => {
    const cur = (await http(adminToken, 'GET', `/api/admin/knowledge/${vatId}`)).body;
    const r = await http(adminToken, 'PATCH', `/api/admin/knowledge/${vatId}`, { body: cur.body + '\n### المادة 40\nتطبق غرامة على التأخر في تقديم الإقرار.' });
    assert.equal(r.body.sections, 5);
    assert.equal(r.body.version, 2);
    const meta = await http(adminToken, 'PATCH', `/api/admin/knowledge/${vatId}`, { summary: 'ملخص جديد' });
    assert.equal(meta.body.version, 2, 'metadata alone keeps the version');
    const txt = await http(adminToken, 'POST', '/api/admin/knowledge', { title: 'دليل الزكاة', category: 'الزكاة', file: { name: 'z.txt', data: b64('المادة 1\nتجب الزكاة على عروض التجارة.') } });
    const replaced = await http(adminToken, 'PATCH', `/api/admin/knowledge/${txt.body.id}`, { file: { name: 'z2.txt', data: b64('المادة 1\nتحسب الزكاة على الوعاء الزكوي.\nالمادة 2\nيخصم صافي الأصول الثابتة.') } });
    assert.equal(replaced.body.file_name, 'z2.txt');
    assert.equal(replaced.body.sections, 2);
    assert.equal(replaced.body.version, 2);
  });
  test('a text-layer PDF is read page by page into reading order', async () => {
    const pdf = readFileSync(new URL('../../docs/manual/daftar-user-manual.pdf', import.meta.url));
    const r = await http(adminToken, 'POST', '/api/admin/knowledge', { title: 'دليل المستخدم', category: 'إرشادات المنصة', file: { name: 'manual.pdf', data: b64(pdf) } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'ready');
    assert.match(r.body.body, /\[\[صفحة 1\]\]/);
    const lead = (r.body.body.match(/\sال[ء-ي]{2,}/g) ?? []).length, trail = (r.body.body.match(/[ء-ي]{2,}لا\s/g) ?? []).length;
    assert.ok(lead > trail * 2, `reading order: ${lead} words start with ال, ${trail} end with لا`);
  });
  test('a scanned file has no text until the AI reads it', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const r = await http(adminToken, 'POST', '/api/admin/knowledge', { title: 'تعميم ممسوح', category: 'ضريبة القيمة المضافة', file: { name: 'scan.png', data: b64(png) } });
    assert.equal(r.body.status, 'empty');
    script = [() => say('[[صفحة 1]]\n## التعميم رقم 5\nيجب إصدار الفاتورة الضريبية خلال خمسة عشر يوماً من الشهر التالي للتوريد.')];
    const started = await http(adminToken, 'POST', `/api/admin/knowledge/${r.body.id}/read`, {});
    assert.equal(started.body.status, 'processing');
    let doc: any;
    for (let i = 0; i < 50; i++) { doc = (await http(adminToken, 'GET', `/api/admin/knowledge/${r.body.id}`)).body; if (doc.status !== 'processing') break; await new Promise((ok) => setTimeout(ok, 100)); }
    assert.equal(doc.status, 'ready', doc.status_note);
    assert.equal(doc.sections, 1);
    const hits = (await http(adminToken, 'GET', `/api/admin/knowledge/search?q=${encodeURIComponent('مهلة إصدار الفاتورة الضريبية')}`)).body;
    assert.equal(hits[0].doc_id, r.body.id);
  });
  test('a switched-off source is neither searched nor listed to the agent', async () => {
    const r = await http(adminToken, 'POST', '/api/admin/knowledge', { title: 'مسودة قديمة', category: 'الزكاة', text: 'المادة 9\nحكم الزكاة على المخزون الراكد.' });
    await http(adminToken, 'PATCH', `/api/admin/knowledge/${r.body.id}`, { active: false });
    const hits = (await http(adminToken, 'GET', `/api/admin/knowledge/search?q=${encodeURIComponent('المخزون الراكد')}`)).body;
    assert.ok(!hits.some((h: any) => h.doc_id === r.body.id));
    assert.equal((await http(adminToken, 'DELETE', `/api/admin/knowledge/${r.body.id}`)).status, 200);
    assert.equal((await http(adminToken, 'GET', `/api/admin/knowledge/${r.body.id}`)).status, 404);
  });
  test('the playbook has a size limit', async () => {
    assert.equal((await http(adminToken, 'PUT', '/api/admin/knowledge/playbook', { text: 'x'.repeat(12_001) })).status, 400);
    const r = await http(adminToken, 'PUT', '/api/admin/knowledge/playbook', { text: '- اذكر دائماً أن الحساب النهائي للزكاة يعتمد على القوائم المدققة.' });
    assert.equal(r.status, 200);
  });
});

describe('the agent as an accountant', () => {
  test('it sees the playbook and the library index, searches, and cites the section it read', async () => {
    let result = '';
    script = [
      () => call('search_knowledge', { query: 'تصدير سلع خارج المملكة نسبة الصفر' }),
      (m) => { const last = m[m.length - 1].parts.find((p) => p.type === 'tool_result') as any; result = last.content; return say('نعم، نسبة الصفر بشرط مستندات التصدير.'); },
    ];
    const r = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie: `daftar_session=${ownerToken}`, 'x-company-id': String(companyId) }, payload: { message: 'بعت بضاعة لعميل في مصر، هل عليها ضريبة؟' } });
    assert.equal(r.statusCode, 200);
    const sys = systems[systems.length - 1];
    assert.match(sys, /القوائم المدققة/, 'the playbook is in the instructions');
    assert.match(sys, /#\d+ vat-regs — هيئة الزكاة والضريبة والجمارك \(نافذ من 2018-01-01\)/, 'the index names each source');
    assert.ok(!sys.includes('مسودة قديمة'));
    assert.ok(!sys.includes('بشرط الاحتفاظ بمستندات التصدير'), 'the text itself is not sent until searched');
    const hits = JSON.parse(result);
    assert.match(hits[0].cite, /vat-regs › .*المادة 32 \[#\d+:\d+\]/);
    assert.match(hits[0].text, /مستندات التصدير/);
    assert.ok(result.length < 9500, 'a search costs a few sections');
  });
  test('it can read a source\'s contents and then the sections around a hit', async () => {
    const { rows: [d] } = await pool.query(`select id from ai_knowledge_docs where title = 'vat-regs'`);
    let toc = '', part = '';
    script = [
      () => call('read_knowledge', { doc_id: d.id }),
      (m) => { toc = (m[m.length - 1].parts[0] as any).content; return call('read_knowledge', { doc_id: d.id, section: 1, count: 2 }); },
      (m) => { part = (m[m.length - 1].parts[0] as any).content; return say('تم.'); },
    ];
    await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie: `daftar_session=${ownerToken}`, 'x-company-id': String(companyId) }, payload: { message: 'اعرض المواد' } });
    const contents = JSON.parse(toc).contents;
    assert.ok(contents.some((c: any) => /المادة 33/.test(c.heading)));
    const parts = JSON.parse(part).parts;
    assert.equal(parts.length, 2);
    assert.match(parts[0].cite, /المادة 32/);
  });
});
