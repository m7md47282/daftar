// The AI accountant learns: it keeps a person's ways and the company's habits between chats, summarises chats so the
// next one starts where the last ended, and turns an expert accountant's correction into a lesson for every company.
// It also reads the reference library before answering: the sections that bear on a message come with it, and the
// ranking favours the terms that tell sources apart. The model is scripted here.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_mem_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-mem-${randomBytes(3).toString('hex')}`;
process.env.AI_LEARN = 'off'; // switched on in the one test that scripts the summary call
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { pool, platformTx, tx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const CO = await import('../src/core/companies.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const P = await import('../src/platform.ts');
const { seedDemo } = await import('../src/demo.ts');
const { buildApp } = await import('../src/http/app.ts');
const { PROVIDERS } = await import('../src/ai/providers.ts');
const KB = await import('../src/ai/knowledge.ts');
const credits = await import('../src/ai/credits.ts');
type Turn = import('../src/ai/providers.ts').Turn;
type Msg = import('../src/ai/providers.ts').Msg;

const pw = randomBytes(24).toString('base64url');
let adminId = 0, companyId = 0, ownerId = 0, employeeId = 0, ownerToken = '', employeeToken = '', adminToken = '';
const app = buildApp();

type Seen = { system: string; tools: string[]; messages: Msg[]; effort?: string | null };
let script: ((messages: Msg[]) => Partial<Turn>)[] = [];
const seen: Seen[] = [];
PROVIDERS.anthropic.run = async (r) => {
  seen.push({ system: r.system, tools: r.tools.map((t) => t.name), messages: r.messages, effort: r.effort });
  const step = script.shift();
  if (!step) throw new Error('script exhausted');
  const t = step(r.messages);
  for (const p of t.parts ?? []) if (p.type === 'text') r.onText(p.text);
  return { parts: [], usage: { input: 1000, output: 200, cacheWrite: 0, cacheRead: 0 }, stop: 'end', ...t };
};
const call = (name: string, input: any) => ({ parts: [{ type: 'tool_call' as const, id: `t${randomBytes(3).toString('hex')}`, name, input }], stop: 'tool' as const });
const say = (text: string) => ({ parts: [{ type: 'text' as const, text }], stop: 'end' as const });
const last = () => seen[seen.length - 1];
// company tables are row-secured: read them as the company
const q = (sql: string, params: unknown[] = []) => tx({ companyId }, (t) => t.query(sql, params));

async function session(userId: number) {
  const token = P.newToken();
  await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + interval '2 hours')`, [P.sha256(token), userId]);
  return token;
}
const http = async (token: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, headers: { cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) }, ...(payload !== undefined ? { payload: payload as any } : {}) });
  return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.body };
};
// one chat request; returns the streamed events
async function chat(token: string, message: string, conversation_id?: string, effort?: string) {
  const r = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) }, payload: { message, conversation_id, effort } });
  assert.equal(r.statusCode, 200);
  const events = r.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  const err = events.find((e) => e.type === 'error');
  assert.ok(!err, err?.message);
  return { events, id: events.find((e) => e.type === 'start').conversation_id as string };
}
const until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 60; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail('timed out'); };

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
  await P.putSetting(adminId, 'anthropic_api_key', 'sk-test');
  await P.putSetting(adminId, 'ai_model', 'claude-opus-5-5');
  const demo = await P.createDemoSession('manager', seedDemo);
  companyId = demo.companyId; ownerToken = demo.token;
  await platformTx((t) => t.query('update companies set is_demo = false, expires_at = null where id = $1', [companyId]));
  const { rows } = await platformTx((t) => t.query(`select user_id, role from memberships where company_id = $1 and status = 'active'`, [companyId]));
  ownerId = rows.find((r) => r.role === 'manager').user_id;
  employeeId = rows.find((r) => r.role === 'employee').user_id;
  await platformTx((t) => t.query('update memberships set ai_access = true where company_id = $1 and user_id = $2', [companyId, employeeId]));
  employeeToken = await session(employeeId);
  adminToken = await session(adminId);
  await credits.adjust(companyId, adminId, 500, 'رصيد اختبار');
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

describe('reading the library before answering', () => {
  const STD = (n: number, body: string) => `# معيار المنشآت الصغيرة والمتوسطة 2015 - القسم ${n}\n${body}`;
  before(async () => {
    for (const [title, text] of [
      ['معيار المنشآت الصغيرة والمتوسطة 2015 - القسم 13 - المخزون', STD(13, '### الفقرة 13.1\nنطاق المخزون.\n### الفقرة 13.10\nالمنتجات المشتركة والمنتجات الفرعية: يقاس المنتج الفرعي غير المهم نسبياً بصافي قيمته البيعية ويطرح من تكلفة المنتج الرئيسي.\n### الفقرة 13.18\nتقاس تكلفة المخزون باستخدام طريقة الوارد أولاً صادر أولاً أو المتوسط المرجح للتكلفة، ولا يسمح بطريقة الوارد أخيراً صادر أولاً.')],
      ['معيار المنشآت الصغيرة والمتوسطة 2015 - القسم 20 - عقود الإيجار', STD(20, '### الفقرة 20.1\nمعيار المنشآت الصغيرة والمتوسطة 2015 القسم عقود الإيجار المخزون المنشآت الصغيرة والمتوسطة 2015 القسم.\n### الفقرة 20.2\nالإيجار التشغيلي.')],
    ]) await KB.createDoc(adminId, { title, category: 'المعايير المحاسبية', source: 'SOCPA' }, { text });
    await KB.createDoc(adminId, { title: 'مهني: ضريبة القيمة المضافة', category: 'ضريبة القيمة المضافة' },
      { text: '## مكان التوريد\nتسليم السلع داخل المملكة لعميل أجنبي توريد محلي خاضع بنسبة 15٪، ولا يعد تصديراً إلا بنقل السلع خارج المملكة مع مستندات التصدير.' });
  });

  test('the terms every section of a standard shares do not outrank the term that tells them apart', async () => {
    const hits = await KB.searchKnowledge('معيار المنشآت الصغيرة والمتوسطة 2015 القسم المخزون صيغ التكلفة الوارد أولاً المتوسط المرجح');
    assert.match(hits[0].heading ?? '', /13\.18/);
  });
  test('a paragraph number finds that paragraph, not its neighbour', async () => {
    const hits = await KB.searchKnowledge('الفقرة 13.10 المنتج الفرعي');
    assert.match(hits[0].heading ?? '', /13\.10$/);
  });
  test('a category the library does not have searches everything instead of nothing', async () => {
    const hits = await KB.searchKnowledge('عميل أجنبي استلم السلع داخل المملكة', { category: 'VAT' });
    assert.ok(hits.length && /مكان التوريد/.test(hits[0].heading ?? ''));
  });
  test('the sections that bear on the message come with it; a plain "تمام" brings nothing', async () => {
    script = [() => say('توريد محلي بنسبة 15٪.')];
    await chat(ownerToken, 'جاني زبون أجنبي وأخذ السلع من محلي داخل المملكة، يقول حط الضريبة صفر. يكفي إنه أجنبي؟');
    const asked = last().messages[last().messages.length - 1];
    const extra = asked.parts.map((p: any) => p.text ?? '').join('\n');
    assert.match(extra, /مقتطفات من المراجع المعتمدة/);
    assert.match(extra, /مكان التوريد/);
    const { rows: [conv] } = await q(`select messages from ai_conversations where company_id = $1 order by updated_at desc limit 1`, [companyId]);
    assert.ok(!JSON.stringify(conv.messages).includes('مقتطفات من المراجع'), 'the excerpts are not saved in the chat');
    script = [() => say('حاضر.')];
    await chat(ownerToken, 'تمام');
    assert.ok(!JSON.stringify(last().messages[last().messages.length - 1]).includes('مقتطفات'));
  });
});

describe('remembering the person and the company', () => {
  test('what it learns in one chat is in the next one: the person\'s ways for them, the company\'s for everyone there', async () => {
    script = [
      () => ({ parts: [
        { type: 'tool_call', id: 'm1', name: 'remember', input: { about: 'user', text: 'يقصد بـ"الطاقة" لفة القماش كاملة، ويحب الردود القصيرة' } },
        { type: 'tool_call', id: 'm2', name: 'remember', input: { about: 'company', text: 'مصاريف التسويق تُسجل على حساب مصروفات الدعاية والإعلان' } },
      ], stop: 'tool' }),
      () => say('تمام، حفظت ذلك.'),
    ];
    const { events } = await chat(ownerToken, 'لما أقول طاقة أقصد اللفة كاملة، واختصر ردودك');
    assert.ok(events.some((e) => e.type === 'tool' && e.label === 'يحفظ في الذاكرة'));
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.match(last().system, /ما تعرفه عن[^\n]*\n- \[#\d+\] يقصد بـ"الطاقة" لفة القماش/);
    assert.match(last().system, /مصاريف التسويق تُسجل على حساب مصروفات الدعاية/);
    script = [() => say('أهلاً.')];
    await chat(employeeToken, 'السلام عليكم');
    assert.ok(!last().system.includes('الطاقة'), 'the owner\'s own ways stay theirs');
    assert.match(last().system, /مصاريف التسويق تُسجل/, 'the company\'s habits are shared');
  });
  test('a changed memory is replaced, not contradicted; a repeated one is not duplicated', async () => {
    const { rows: [m] } = await q(`select id from ai_memories where text like 'مصاريف التسويق%'`);
    script = [
      () => call('remember', { about: 'company', text: 'مصاريف التسويق تُسجل على حساب التسويق الرقمي', replaces: m.id }),
      () => call('remember', { about: 'company', text: 'مصاريف التسويق تُسجل على حساب التسويق الرقمي' }),
      () => say('حدّثتها.'),
    ];
    await chat(ownerToken, 'غيّرنا الحساب، التسويق صار على حساب التسويق الرقمي');
    const { rows } = await q(`select text from ai_memories where company_id = $1 and user_id is null`, [companyId]);
    assert.deepEqual(rows.map((r) => r.text), ['مصاريف التسويق تُسجل على حساب التسويق الرقمي']);
  });
  test('the person sees what it remembers and removes it; only the owner removes the company\'s', async () => {
    const mine = (await http(employeeToken, 'GET', '/api/ai/memories')).body;
    assert.equal(mine.can_edit_company, false);
    assert.ok(!mine.items.some((m: any) => m.about === 'user'));
    const company = mine.items.find((m: any) => m.about === 'company');
    assert.equal((await http(employeeToken, 'DELETE', `/api/ai/memories/${company.id}`)).status, 403);
    const owner = (await http(ownerToken, 'GET', '/api/ai/memories')).body;
    const personal = owner.items.find((m: any) => m.about === 'user');
    assert.equal((await http(employeeToken, 'DELETE', `/api/ai/memories/${personal.id}`)).status, 403, 'not someone else\'s');
    assert.equal((await http(ownerToken, 'DELETE', `/api/ai/memories/${personal.id}`)).status, 200);
    assert.ok(!(await http(ownerToken, 'GET', '/api/ai/memories')).body.items.some((m: any) => m.id === personal.id));
  });
  test('after a few exchanges the chat is summarised and the person\'s ways are noted, then the next chat knows them', async () => {
    script = [() => say('جهزت لك الفاتورة.')];
    const { id } = await chat(ownerToken, 'أبي فاتورة آجل لمؤسسة النور، دايم أعطيهم ثلاثين يوم');
    script = [
      () => say('تم.'),
      () => say('{"summary": "طلب فاتورة آجل لمؤسسة النور وجُهزت.", "learned": [{"about": "company", "text": "مؤسسة النور تتعامل بالآجل ثلاثين يوماً"}]}'),
    ];
    delete process.env.AI_LEARN;
    try {
      await chat(ownerToken, 'خلها بنفس السعر حق المرة الماضية', id);
      await until(async () => !!(await q('select summary from ai_conversations where id = $1', [id])).rows[0]?.summary);
      await until(async () => (await q(`select status from ai_runs where company_id = $1 order by id desc limit 1`, [companyId])).rows[0].status !== 'running');
    } finally { process.env.AI_LEARN = 'off'; }
    const { rows: [run] } = await q(`select status, request from ai_runs where company_id = $1 order by id desc limit 1`, [companyId]);
    assert.deepEqual([run.status, run.request], ['done', 'ملخص المحادثة والذاكرة'], 'the summary is a billed run of its own');
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'صباح الخير');
    assert.match(last().system, /آخر محادثاتك معه\n- \d{4}-\d\d-\d\d — [^\n]*: طلب فاتورة آجل لمؤسسة النور/);
    assert.match(last().system, /مؤسسة النور تتعامل بالآجل ثلاثين يوماً/);
  });
});

describe('expert accountants teach every company', () => {
  test('only an expert has the teach tool', async () => {
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.ok(!last().tools.includes('teach'));
    assert.ok(last().tools.includes('remember') && last().tools.includes('show_steps'));
    script = [() => call('teach', { text: 'درس لا يحق لهذا المستخدم حفظه أبداً' }), () => say('لا أستطيع.')];
    await chat(ownerToken, 'احفظ هذا للجميع');
    assert.equal((await pool.query('select count(*)::int as n from ai_lessons')).rows[0].n, 0);
  });
  test('an expert\'s instruction applies at once in every company, steps and all; a change updates the same lesson', async () => {
    const { rows: [emp] } = await pool.query('select username from users where id = $1', [employeeId]);
    assert.equal((await http(ownerToken, 'PUT', '/api/admin/ai/experts', { login: emp.username, expert: true })).status, 403);
    assert.equal((await http(adminToken, 'PUT', '/api/admin/ai/experts', { login: emp.username, expert: true })).status, 200);
    script = [() => say('الضريبة صفر لأن العميل أجنبي.')];
    const first = await chat(employeeToken, 'زبون أجنبي استلم القماش من محلي، الضريبة صفر؟');
    const steps = 'تسليم السلع داخل المملكة لعميل أجنبي توريد محلي:\n1. اسأل أين استلم البضاعة.\n2. إن كان داخل المملكة فالضريبة 15٪.\n3. لا صفر إلا بمستندات تصدير.';
    script = [() => call('teach', { topic: 'ضريبة القيمة المضافة', trigger: 'عندما يسأل المستخدم عن ضريبة عميل أجنبي', text: steps }), () => say('حفظته.')];
    await chat(employeeToken, 'تصحيح: كونه أجنبي ما يكفي للصفر. اتبع هذه الخطوات', first.id);
    assert.ok(last().tools.includes('teach'));
    assert.match(last().system, /هذا المستخدم محاسب خبير/);
    const [fb] = (await http(adminToken, 'GET', '/api/admin/ai/lessons')).body.lessons;
    assert.deepEqual([fb.rating, fb.active, fb.text], ['bad', true, steps], 'live at once, the steps kept on their lines');
    assert.deepEqual([fb.question, fb.answer], ['زبون أجنبي استلم القماش من محلي، الضريبة صفر؟', 'الضريبة صفر لأن العميل أجنبي.'], 'kept with what it corrects');
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.ok(last().system.includes(`درس #${fb.id} — ضريبة القيمة المضافة\nمتى: عندما يسأل المستخدم عن ضريبة عميل أجنبي\n${steps}`), 'the owner\'s assistant follows it, steps in order');
    assert.ok(!last().system.includes('هذا المستخدم محاسب خبير'));
    // the expert adds a step: the same lesson changes, no second one
    script = [() => call('teach', { replaces: fb.id, topic: 'ضريبة القيمة المضافة', text: `${steps}\n4. اذكر المادة من اللائحة.` }), () => say('حدّثته.')];
    await chat(employeeToken, 'وأضف خطوة: اذكر المادة', first.id);
    const all = (await http(adminToken, 'GET', '/api/admin/ai/lessons')).body.lessons;
    assert.equal(all.length, 1);
    assert.match(all[0].text, /4\. اذكر المادة/);
    assert.equal(all[0].trigger, 'عندما يسأل المستخدم عن ضريبة عميل أجنبي', 'the trigger stays');
    // the training company's made-up data is not kept as the company's memory
    script = [() => call('remember', { about: 'company', text: 'لدينا مورد تجريبي اسمه روافد' }), () => say('تم.')];
    await chat(employeeToken, 'لدينا مورد اسمه روافد', first.id);
    assert.equal((await q(`select count(*)::int as n from ai_memories where company_id = $1 and text like '%روافد%'`, [companyId])).rows[0].n, 0);
    // the platform admin can still switch it off
    assert.equal((await http(ownerToken, 'PATCH', `/api/admin/ai/lessons/${fb.id}`, { active: false })).status, 403);
    assert.equal((await http(adminToken, 'PATCH', `/api/admin/ai/lessons/${fb.id}`, { active: false })).status, 200);
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.ok(!last().system.includes('تسليم السلع داخل المملكة لعميل أجنبي'), 'switched off');
  });
  test('an instruction the assistant did not save in the chat is saved after it, as a lesson, never as company memory', async () => {
    script = [() => say('أبشر.')];
    const { id } = await chat(employeeToken, 'إذا قال لك أحد عندي موديل جديد: 1. اقترح الاسم 2. اختر التصنيف 3. جهّز البطاقة');
    const json = { summary: 'درّب المساعد على إضافة موديل.', learned: [{ about: 'company', text: 'لدينا موديل كريب كحلي' }],
      lessons: [{ trigger: 'عندما يقول المستخدم: عندي موديل جديد', topic: 'الأقمشة', text: '1. اقترح الاسم من وصفه.\n2. اختر التصنيف.\n3. جهّز بطاقة الصنف للتأكيد.' }] };
    script = [() => say('تم.'), () => say(JSON.stringify(json))];
    delete process.env.AI_LEARN;
    try {
      await chat(employeeToken, 'كريب ياباني كحلي', id);
      await until(async () => !!(await q('select summary from ai_conversations where id = $1', [id])).rows[0]?.summary);
    } finally { process.env.AI_LEARN = 'off'; }
    const { rows: [l] } = await pool.query(`select active, trigger, text from ai_lessons where topic = 'الأقمشة'`);
    assert.deepEqual(l, { active: true, trigger: 'عندما يقول المستخدم: عندي موديل جديد', text: json.lessons[0].text });
    assert.equal((await q(`select count(*)::int as n from ai_memories where text like '%كريب%'`)).rows[0].n, 0);
    await pool.query(`update ai_lessons set active = false where topic = 'الأقمشة'`);
  });
  test('an expert rates a reply; a correction applies at once for that question, a bare 👍 teaches nothing', async () => {
    script = [() => say('ضريبة الاستقطاع على الخدمات من غير مقيم 5٪ للإيجار.')];
    const { id } = await chat(employeeToken, 'كم ضريبة الاستقطاع على إيجار من غير مقيم؟');
    assert.equal((await http(ownerToken, 'POST', '/api/ai/feedback', { conversation_id: id, item: 0, rating: 'good' })).status, 403, 'experts only');
    assert.equal((await http(employeeToken, 'POST', '/api/ai/feedback', { conversation_id: id, item: 0, rating: 'bad', note: 'غلط' })).status, 400, 'a "wrong" needs the right answer');
    assert.equal((await http(employeeToken, 'POST', '/api/ai/feedback', { conversation_id: id, item: 3, rating: 'good' })).status, 404);
    const r = await http(employeeToken, 'POST', '/api/ai/feedback', { conversation_id: id, item: 0, rating: 'good' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const lessons = () => http(adminToken, 'GET', '/api/admin/ai/lessons').then((x) => x.body.lessons);
    const fb = (await lessons()).find((l: any) => l.id === r.body.id);
    assert.deepEqual([fb.rating, fb.question, fb.answer, fb.active], ['good', 'كم ضريبة الاستقطاع على إيجار من غير مقيم؟', 'ضريبة الاستقطاع على الخدمات من غير مقيم 5٪ للإيجار.', false]);
    const bad = await http(employeeToken, 'POST', '/api/ai/feedback', { conversation_id: id, item: 0, rating: 'bad', note: 'ضريبة الاستقطاع على الإيجار المدفوع لغير مقيم 5٪.' });
    const lb = (await lessons()).find((l: any) => l.id === bad.body.id);
    assert.deepEqual([lb.active, lb.trigger], [true, 'عندما يقول المستخدم: كم ضريبة الاستقطاع على إيجار من غير مقيم؟']);
    await http(adminToken, 'PATCH', `/api/admin/ai/lessons/${lb.id}`, { active: false });
  });
});

describe('step by step', () => {
  test('a longer task shows a stepper that moves along and stays in the chat', async () => {
    const steps = ['قراءة الفاتورة', 'المورد', 'الأصناف', 'تجهيز الفاتورة'];
    script = [
      () => call('show_steps', { steps, current: 0 }),
      () => call('show_steps', { steps, current: 1 }),
      () => say('قرأت الفاتورة، والآن المورد.'),
    ];
    const { events, id } = await chat(ownerToken, 'دخل فاتورة المورد الجديد');
    const plans = events.filter((e) => e.type === 'plan');
    assert.deepEqual(plans.map((e) => e.plan.current), [0, 1]);
    assert.ok(!events.some((e) => e.type === 'tool' && /خطوات/.test(e.label)), 'not shown as a tool step');
    const conv = (await http(ownerToken, 'GET', `/api/ai/conversations/${id}`)).body;
    assert.deepEqual(conv.items.find((i: any) => i.role === 'assistant').plan, { steps, current: 1, done: false });
  });
});

describe('thinking level', () => {
  test('deep by default; a person\'s choice is kept for their next chats, and each run records its level', async () => {
    assert.equal((await http(employeeToken, 'GET', '/api/ai/status')).body.effort, 'high');
    script = [() => say('أهلاً.')];
    await chat(employeeToken, 'السلام عليكم');
    assert.equal(last().effort, 'high');
    script = [() => say('تم.')];
    await chat(employeeToken, 'كم الكاش', undefined, 'low');
    assert.equal(last().effort, 'low');
    script = [() => say('تم.')];
    await chat(employeeToken, 'وكم البنك');
    assert.equal(last().effort, 'low', 'the choice sticks');
    assert.equal((await http(employeeToken, 'GET', '/api/ai/status')).body.effort, 'low');
    assert.equal((await http(ownerToken, 'GET', '/api/ai/status')).body.effort, 'high', 'it is per person');
    assert.equal((await http(employeeToken, 'PATCH', '/api/ai/preferences', { effort: 'medium' })).body.effort, 'medium');
    assert.equal((await http(employeeToken, 'PATCH', '/api/ai/preferences', { effort: 'max' })).status, 400);
    const { rows } = await q(`select effort from ai_runs where company_id = $1 and user_id = $2 order by id`, [companyId, employeeId]);
    assert.deepEqual(rows.slice(-3).map((r) => r.effort), ['high', 'low', 'low']);
  });
  test('the platform default applies to whoever has not chosen', async () => {
    await P.putSetting(adminId, 'ai_effort', 'medium');
    try {
      script = [() => say('أهلاً.')];
      await chat(ownerToken, 'السلام عليكم');
      assert.equal(last().effort, 'medium');
    } finally { await P.putSetting(adminId, 'ai_effort', ''); }
  });
});

describe('the expert accountant trains in every company', () => {
  test('joins every real company as an employee with the assistant, switches between them, and takes no seat', async () => {
    const { ensureTrainer } = await import('../src/trainer.ts');
    const { userId: trainerId, companyId: home } = await ensureTrainer();
    const later = (await platformTx((t) => CO.createCompany(t, adminId, { code: 'LATER', name: 'شركة لاحقة', manager_email: '', manager_name: '' }))).company.id;
    const demo = (await P.createDemoSession('manager', seedDemo)).companyId;
    const { rows } = await platformTx((t) => t.query(
      `select m.company_id, m.role, m.ai_access, m.branch_id, c.ai_enabled from memberships m join companies c on c.id = m.company_id
       where m.user_id = $1 and m.status = 'active'`, [trainerId]));
    const at = (id: number) => rows.find((r) => r.company_id === id);
    assert.equal(at(home)?.role, 'manager');
    for (const id of [companyId, later]) {
      assert.deepEqual({ ...at(id), company_id: undefined }, { company_id: undefined, role: 'employee', ai_access: true, branch_id: null, ai_enabled: true }, `company ${id}`);
    }
    assert.equal(at(demo), undefined, 'demos are left out');
    const token = await session(trainerId);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `daftar_session=${token}` } });
    assert.ok(me.json().companies.length >= 3, 'the switcher shows');
    const status = await app.inject({ method: 'GET', url: '/api/ai/status', headers: { cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) } });
    assert.equal(status.json().available, true);
    assert.equal((await platformTx((t) => CO.seatUsage(t, later))).used, 0);
    // an owner who removes the trainer is not overruled at the next start
    await platformTx((t) => t.query(`update memberships set status = 'inactive' where company_id = $1 and user_id = $2`, [later, trainerId]));
    await platformTx(async (t) => { await t.query(`select set_config('app.company_id', $1, true)`, [String(later)]); await CO.joinTrainer(t, later); });
    assert.equal((await platformTx((t) => t.query('select status from memberships where company_id = $1 and user_id = $2', [later, trainerId]))).rows[0].status, 'inactive');
  });
});

describe('the assistant\'s instructions, open to the platform admin', () => {
  test('it speaks plainly and checks before each job; an edit, a new procedure and a restore reach the next chat', async () => {
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.match(last().system, /## كيف تتكلم مع صاحب العمل[^]*لا "ذمم مدينة"/);
    assert.match(last().system, /## إجراءات العمل[^]*### فاتورة بيع\nمتى: عندما يقول: بعت[^]*customer_credit_check/);
    assert.ok(!last().system.includes('عندما يدرّبك المحاسب الخبير'), 'the trainer rules are for experts only');
    const list = (await http(adminToken, 'GET', '/api/admin/ai/brain')).body;
    assert.equal((await http(ownerToken, 'GET', '/api/admin/ai/brain')).status, 403);
    const sale = list.find((s: any) => s.key === 'sale');
    assert.equal(sale.edited, false);
    assert.equal((await http(adminToken, 'PUT', '/api/admin/ai/brain/sale', { body: `${sale.body}\n8. اسأله هل يرسل الفاتورة للزبون واتساب.` })).status, 200);
    assert.equal((await http(adminToken, 'POST', '/api/admin/ai/brain', { title: 'نقل بضاعة بين الفروع', trigger: 'عندما يقول: انقل للفرع', body: '1. اسأل من أي فرع لأي فرع.\n2. افحص الكمية.' })).status, 200);
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.match(last().system, /8\. اسأله هل يرسل الفاتورة للزبون واتساب/);
    assert.match(last().system, /### نقل بضاعة بين الفروع\nمتى: عندما يقول: انقل للفرع\n1\. اسأل/);
    const custom = (await http(adminToken, 'GET', '/api/admin/ai/brain')).body.find((s: any) => s.custom);
    // switched off, then back to the original; every change is in the history
    await http(adminToken, 'PUT', `/api/admin/ai/brain/${custom.key}`, { active: false });
    await http(adminToken, 'DELETE', '/api/admin/ai/brain/sale');
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.ok(!last().system.includes('واتساب') && !last().system.includes('نقل بضاعة بين الفروع'));
    const hist = (await http(adminToken, 'GET', '/api/admin/ai/brain/sale/history')).body;
    assert.deepEqual(hist.map((h: any) => h.note), ['استعادة الأصل', 'تعديل']);
    await http(adminToken, 'DELETE', `/api/admin/ai/brain/${custom.key}`);
    assert.ok(!(await http(adminToken, 'GET', '/api/admin/ai/brain')).body.some((s: any) => s.custom));
  });
  test('the admin sees exactly what one person\'s chat is told, and what it learned in each company', async () => {
    const r = await http(adminToken, 'GET', `/api/admin/ai/preview?company_id=${companyId}&user_id=${ownerId}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.system, /## من تخدم\n- المنشأة: /);
    assert.match(r.body.system, /### ما تعرفه عن طريقة عمل المنشأة/);
    assert.ok(r.body.tools.includes('create_invoice'));
    assert.equal((await http(ownerToken, 'GET', `/api/admin/ai/preview?company_id=${companyId}&user_id=${ownerId}`)).status, 403);
    const L = (await http(adminToken, 'GET', '/api/admin/ai/learning')).body;
    const mine = L.companies.find((c: any) => c.id === companyId);
    assert.ok(mine.company + mine.person > 0 && mine.chats > 0);
    assert.ok(L.experts.some((e: any) => e.id === employeeId && e.lessons > 0));
    const C = (await http(adminToken, 'GET', `/api/admin/ai/learning/${companyId}`)).body;
    const m = C.memories[0];
    assert.equal((await http(adminToken, 'PATCH', `/api/admin/ai/learning/${companyId}/${m.id}`, { text: 'نص صححته الإدارة' })).status, 200);
    script = [() => say('أهلاً.')];
    await chat(m.user_id === employeeId ? employeeToken : ownerToken, 'السلام عليكم');
    assert.match(last().system, /نص صححته الإدارة/);
    assert.equal((await http(adminToken, 'DELETE', `/api/admin/ai/learning/${companyId}/${m.id}`)).status, 200);
  });
});

describe('getting to know a new company', () => {
  test('the owner of a new company is offered it, it runs as easy questions, and closes when done', async () => {
    await platformTx((t) => t.query('update companies set ai_onboarded_at = null where id = $1', [companyId]));
    assert.equal((await http(ownerToken, 'GET', '/api/ai/status')).body.onboarding, true);
    assert.equal((await http(employeeToken, 'GET', '/api/ai/status')).body.onboarding, false, 'the owner\'s, not an employee\'s');
    script = [() => call('finish_onboarding', {}), () => say('تشرفت بمعرفة شغلك.')];
    await chat(ownerToken, 'يلا نبدأ، تعرّف على شغلي');
    assert.match(seen[seen.length - 2].system, /## التعرّف على المنشأة أول مرة[^]*purpose = opening/);
    assert.ok(seen[seen.length - 2].tools.includes('finish_onboarding'));
    assert.equal((await http(ownerToken, 'GET', '/api/ai/status')).body.onboarding, false);
    script = [() => say('أهلاً.')];
    await chat(ownerToken, 'السلام عليكم');
    assert.ok(!last().system.includes('التعرّف على المنشأة أول مرة') && !last().tools.includes('finish_onboarding'));
    // asked again, then left for later
    assert.equal((await http(ownerToken, 'POST', '/api/ai/onboarding', { done: false })).body.onboarding, true);
    assert.equal((await http(employeeToken, 'POST', '/api/ai/onboarding', { done: true })).status, 403);
    assert.equal((await http(ownerToken, 'POST', '/api/ai/onboarding', { done: true })).body.onboarding, false);
  });
});

describe('what was read before is not taken for what is there now', () => {
  test('a read from an earlier turn is marked as possibly changed, and after a save as out of date', async () => {
    const tr = (m: Msg[]) => m.flatMap((x) => x.parts).filter((p: any) => p.type === 'tool_result' && p.name === 'search_parties').map((p: any) => p.content);
    script = [() => call('search_parties', { kind: 'customer' }), () => say('عندك هؤلاء.')];
    const { id } = await chat(ownerToken, 'مين زبايني؟');
    script = [() => say('نفسهم.')];
    await chat(ownerToken, 'ومين بعد؟', id);
    assert.match(tr(last().messages)[0], /Read earlier in this chat; it may have changed since/);
    // the person saves something the assistant prepared: what was read before it is out of date
    script = [() => call('create_party', { kind: 'customer', name: 'زبون التحديث' }), () => say('جهزت البطاقة.')];
    const r = await chat(ownerToken, 'ضيف زبون التحديث', id);
    const card = r.events.find((e) => e.type === 'card').card;
    assert.equal((await http(ownerToken, 'POST', `/api/ai/confirm/${card.id}`, {})).status, 200);
    script = [() => say('تمام.')];
    await chat(ownerToken, 'كم زبون عندي الحين؟', id);
    assert.match(tr(last().messages)[0], /OUT OF DATE: something was saved after this was read/);
    assert.match(last().system, /ما قرأته من النظام قبل الحفظ صار قديماً/);
  });
});
