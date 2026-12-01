// The in-app AI accountant: it acts as the signed-in person through the same routes, never beyond their access;
// writes are previews until the person confirms; credits are reserved and charged. The model is scripted here.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_ai_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-ai-${randomBytes(3).toString('hex')}`;
process.env.AI_LEARN = 'off'; // the background summary would take scripted model turns
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const CO = await import('../src/core/companies.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const P = await import('../src/platform.ts');
const { seedDemo } = await import('../src/demo.ts');
const { buildApp } = await import('../src/http/app.ts');
const { PROVIDERS } = await import('../src/ai/providers.ts');
const { invoke } = await import('../src/ai/gateway.ts');
const { OPS, opByName } = await import('../src/ai/catalog.ts');
const { SHAPES } = await import('../src/ai/shapes.generated.ts');
const { toolsFor, toolByName } = await import('../src/ai/tools.ts');
const credits = await import('../src/ai/credits.ts');
const { noteCard } = await import('../src/ai/agent.ts');
type Ctx = import('../src/core/types.ts').Ctx;
type Turn = import('../src/ai/providers.ts').Turn;
type Msg = import('../src/ai/providers.ts').Msg;

const pw = randomBytes(24).toString('base64url');
let adminId = 0, companyId = 0, ownerToken = '', empToken = '', adminToken = '';
let owner: Ctx, emp: Ctx;
const app = buildApp();

// The scripted model: each turn is answered by the next function in the queue.
let script: ((messages: Msg[], r: { onText: (d: string) => void; signal?: AbortSignal }) => Partial<Turn> | Promise<Partial<Turn>>)[] = [];
const seen: Msg[][] = [];
PROVIDERS.anthropic.run = async (r) => {
  seen.push(structuredClone(r.messages));
  const step = script.shift();
  if (!step) throw new Error('script exhausted');
  const t = await step(r.messages, r);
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
const headers = (token: string) => ({ cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) });
const http = async (token: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, headers: headers(token), ...(payload !== undefined ? { payload: payload as any } : {}) });
  return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.body };
};
// the chat reply is a stream of events; collect them
async function chat(token: string, message: string, extra: Record<string, unknown> = {}) {
  const r = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: headers(token), payload: { message, ...extra } });
  if (r.headers['content-type']?.toString().includes('json')) return { status: r.statusCode, error: r.json(), events: [] as any[] };
  const events = r.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  return { status: r.statusCode, events, error: null };
}
// company tables are row-secured: read them in the company's own context
const inCompany = <X>(fn: (t: any) => Promise<X>) => tx({ companyId, branchScope: 'all' }, fn);
const count = async (sql: string, args: unknown[] = []) => Number((await inCompany((t) => t.query(sql, args))).rows[0].n);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
  await P.putSetting(adminId, 'anthropic_api_key', 'sk-test');
  await P.putSetting(adminId, 'ai_model', 'claude-opus-5-5');
  const demo = await P.createDemoSession('manager', seedDemo);
  companyId = demo.companyId; ownerToken = demo.token;
  // a paying company from here on: credits are charged
  await platformTx((t) => t.query('update companies set is_demo = false, expires_at = null where id = $1', [companyId]));
  const { rows } = await platformTx((t) => t.query(`select m.user_id, m.role, m.branch_id, u.full_name from memberships m join users u on u.id = m.user_id where m.company_id = $1`, [companyId]));
  const o = rows.find((r) => r.role === 'manager'), e = rows.find((r) => r.role === 'employee');
  owner = { userId: o.user_id, userName: o.full_name, companyId, role: 'manager', branchId: null, via: 'ai' };
  emp = { userId: e.user_id, userName: e.full_name, companyId, role: 'employee', branchId: e.branch_id, via: 'ai', grants: null };
  empToken = await session(e.user_id);
  adminToken = await session(adminId);
  await credits.adjust(companyId, adminId, 500, 'رصيد اختبار');
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

describe('catalog', () => {
  test('every operation is a real route, and names are unique', () => {
    for (const op of OPS) assert.ok(SHAPES[`${op.method} ${op.path}`], `${op.method} ${op.path}`);
    assert.equal(new Set(OPS.map((o) => o.name)).size, OPS.length);
    // nothing that signs in, manages people, or touches AI or platform settings is offered
    assert.ok(!OPS.some((o) => /\/api\/(auth|members|invitations|reauth|admin|ai)\b/.test(o.path)));
  });
  test('a read can never commit, even when the route writes', async () => {
    const before = await count('select count(*)::int as n from cost_centers where company_id = $1', [companyId]);
    const r = await invoke({ token: ownerToken, companyId }, 'POST', '/api/cost-centers', { name: 'مركز من قراءة' }, 'read');
    assert.equal(r.status, 200);
    assert.equal(await count('select count(*)::int as n from cost_centers where company_id = $1', [companyId]), before);
  });
});

describe('the agent is the person, never more', () => {
  test('an employee is not offered what their menu hides, and the route refuses it anyway', async () => {
    const names = toolsFor(emp).map((t) => t.name);
    assert.ok(names.includes('create_invoice'));
    const find = await toolByName('find_operations')!.run({ c: emp, session: { token: empToken, companyId }, conversationId: 'x' }, { query: 'shipment' });
    assert.ok(!/open_shipment|list_shipments/.test(find.content), 'fabric operations hidden without the fabric grant');
    const direct = await toolByName('write_operation')!.run({ c: emp, session: { token: empToken, companyId }, conversationId: 'x' }, { operation: 'open_shipment', body: {} });
    assert.equal(direct.error, true);
    assert.match(direct.content, /REFUSED/);
  });
  test('removing a grant removes it from the agent too (route-level refusal)', async () => {
    await platformTx((t) => t.query(`update memberships set operation_grants = '{view}' where company_id = $1 and user_id = $2`, [companyId, emp.userId]));
    try {
      const empView = { ...emp, grants: ['view'] };
      assert.ok(!toolsFor(empView).some((t) => t.name === 'create_invoice'));
      // even when called by name, the route itself refuses the person
      const party = (await invoke({ token: empToken, companyId }, 'GET', '/api/parties?kind=customer', undefined, 'read')).body[0];
      const item = (await invoke({ token: empToken, companyId }, 'GET', '/api/items', undefined, 'read')).body[0];
      const r = await invoke({ token: empToken, companyId }, 'POST', '/api/invoices', { kind: 'sale', party_id: party.id, payment_method: 'cash', lines: [{ item_id: item.id, qty: 1 }] }, 'preview');
      assert.equal(r.status, 403);
    } finally {
      await platformTx((t) => t.query(`update memberships set operation_grants = null where company_id = $1 and user_id = $2`, [companyId, emp.userId]));
    }
  });
  test('a branch accountant reads only their branch, exactly like their screen', async () => {
    const mine = (await invoke({ token: empToken, companyId }, 'GET', '/api/vouchers', undefined, 'read')).body;
    const all = (await invoke({ token: ownerToken, companyId }, 'GET', '/api/vouchers', undefined, 'read')).body;
    assert.ok(mine.length > 0 && all.length > mine.length);
    const { rows: [b] } = await inCompany((t) => t.query('select name from branches where id = $1', [emp.branchId]));
    assert.ok(mine.every((v: any) => v.branch_name === b.name));
  });
  test('platform support access cannot run the assistant; an employee needs the owner to allow it', async () => {
    const status = await http(adminToken, 'GET', '/api/ai/status');
    assert.equal(status.body.reason, 'support');
    assert.equal((await chat(adminToken, 'مرحبا')).status, 403);
    await platformTx((t) => t.query('update memberships set ai_access = false where company_id = $1 and user_id = $2', [companyId, emp.userId]));
    assert.equal((await chat(empToken, 'مرحبا')).status, 403);
    const members = (await http(ownerToken, 'GET', '/api/ai/members')).body;
    const m = members.find((x: any) => x.role === 'employee');
    assert.equal((await http(empToken, 'PATCH', `/api/ai/members/${m.id}`, { ai_access: true })).status, 403, 'only the owner grants it');
    assert.equal((await http(ownerToken, 'PATCH', `/api/ai/members/${m.id}`, { ai_access: true })).status, 200);
    script = [() => say('أهلاً')];
    const r = await chat(empToken, 'مرحبا');
    assert.equal(r.status, 200);
    assert.ok(r.events.some((e) => e.type === 'done'));
  });
});

describe('preview, confirm, download', () => {
  let party: any, item: any, branch = 0;
  before(async () => {
    branch = (await invoke({ token: ownerToken, companyId }, 'GET', '/api/structure', undefined, 'read')).body.branches[0].id;
    party = (await invoke({ token: ownerToken, companyId }, 'GET', '/api/parties?kind=customer', undefined, 'read')).body.find((p: any) => p.name === 'عميل عام') ?? null;
    item = (await invoke({ token: ownerToken, companyId }, 'GET', '/api/items', undefined, 'read')).body.find((i: any) => Number(i.stock ?? i.qty ?? 1) > 0);
  });

  test('a chat that creates an invoice: nothing saved until the owner confirms, then a PDF', async () => {
    const before = await count(`select count(*)::int as n from invoices where company_id = $1 and kind = 'sale'`, [companyId]);
    script = [
      () => call('search_parties', { kind: 'customer', q: 'عميل عام' }),
      () => call('create_invoice', { kind: 'sale', party_id: party.id, branch_id: branch, payment_method: 'cash', lines: [{ item_id: item.id, qty: 2 }] }),
      () => say('جهزت الفاتورة، اضغط تأكيد.'),
    ];
    const r = await chat(ownerToken, 'أصدر فاتورة نقدية لعميل عام: 2 متر');
    assert.equal(r.status, 200);
    const card = r.events.find((e) => e.type === 'card')?.card;
    assert.ok(card, 'a confirmation card was streamed: ' + JSON.stringify(seen.at(-1)?.at(-1)?.parts));
    assert.ok(card.journal.length >= 2, 'the card carries the journal it will post');
    assert.ok(r.events.some((e) => e.type === 'tool' && e.state === 'done'));
    assert.equal(await count(`select count(*)::int as n from invoices where company_id = $1 and kind = 'sale'`, [companyId]), before, 'preview saved nothing');
    const conversationId = r.events.find((e) => e.type === 'start').conversation_id;

    const ok = await http(ownerToken, 'POST', `/api/ai/confirm/${card.id}`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(await count(`select count(*)::int as n from invoices where company_id = $1 and kind = 'sale'`, [companyId]), before + 1);
    assert.match(ok.body.downloads[0].url, /^\/api\/invoices\/id\/\d+\/pdf$/);
    // single use
    assert.equal((await http(ownerToken, 'POST', `/api/ai/confirm/${card.id}`, {})).status, 410);
    // the history shows the card as confirmed, and the model reads a note next turn
    const conv = (await http(ownerToken, 'GET', `/api/ai/conversations/${conversationId}`)).body;
    const shown = conv.items.flatMap((i: any) => i.cards ?? []).find((c: any) => c.id === card.id);
    assert.equal(shown.state, 'confirmed');
    assert.ok(conv.items.some((i: any) => i.role === 'note'));
    // the audit trail labels the agent
    assert.ok(await count(`select count(*)::int as n from invoices where company_id = $1 and via = 'ai'`, [companyId]) >= 1);
  });

  test('if the accounting effect changes after the preview, the confirmation is refused and nothing is saved', async () => {
    const x = { c: owner, session: { token: ownerToken, companyId }, conversationId: 'fp' };
    const out = await toolByName('post_journal_entry')!.run(x, toolByName('post_journal_entry')!.input.parse({
      date: new Date().toISOString().slice(0, 10), description: 'قيد اختبار البصمة',
      lines: [{ account_id: await acct('111201'), debit: '10' }, { account_id: await acct('31001'), credit: '10' }] }));
    assert.ok(out.card);
    // someone changes the confirmed amount behind the card (simulated by editing the stored request)
    await inCompany((t) => t.query(`update ai_pending set input = jsonb_set(jsonb_set(input, '{body,lines,0,debit}', '"11"'), '{body,lines,1,credit}', '"11"') where id = $1`, [out.card!.id]));
    const before = await count('select count(*)::int as n from journal_entries where company_id = $1', [companyId]);
    const r = await http(ownerToken, 'POST', `/api/ai/confirm/${out.card!.id}`, {});
    assert.equal(r.status, 409, 'a tampered request is refused before running: ' + JSON.stringify(r.body));
    assert.equal(await count('select count(*)::int as n from journal_entries where company_id = $1', [companyId]), before);
  });

  test('a commit whose effect differs from the confirmed preview rolls back', async () => {
    const body = { date: new Date().toISOString().slice(0, 10), description: 'قيد البصمة', purpose: 'normal',
      lines: [{ account_id: await acct('111201'), debit: '5' }, { account_id: await acct('31001'), credit: '5' }] };
    const preview = await invoke({ token: ownerToken, companyId }, 'POST', '/api/entries', body, 'preview');
    assert.equal(preview.status, 200);
    assert.equal(preview.effects.length, 1);
    assert.equal(preview.effects[0].journal.length, 2);
    const before = await count('select count(*)::int as n from journal_entries where company_id = $1', [companyId]);
    const changed = await invoke({ token: ownerToken, companyId }, 'POST', '/api/entries', { ...body, lines: [{ ...body.lines[0], debit: '6' }, { ...body.lines[1], credit: '6' }] },
      'commit', preview.effects.map((e) => e.fingerprint));
    assert.equal(changed.status, 409);
    assert.equal(await count('select count(*)::int as n from journal_entries where company_id = $1', [companyId]), before);
    const same = await invoke({ token: ownerToken, companyId }, 'POST', '/api/entries', body, 'commit', preview.effects.map((e) => e.fingerprint));
    assert.equal(same.status, 200, JSON.stringify(same.body));
    assert.equal(await count('select count(*)::int as n from journal_entries where company_id = $1', [companyId]), before + 1);
  });

  test('a password-gated action asks for the password at confirmation', async () => {
    const year = (await invoke({ token: ownerToken, companyId }, 'GET', '/api/years', undefined, 'read')).body[0];
    const period = year.periods[0];
    const x = { c: owner, session: { token: ownerToken, companyId }, conversationId: 'pw' };
    const out = await toolByName('write_operation')!.run(x, { operation: 'lock_period', params: { id: period.id }, body: { to: 'adjustments_only' } });
    assert.equal(out.card?.password, true);
    assert.equal((await http(ownerToken, 'POST', `/api/ai/confirm/${out.card!.id}`, { password: 'wrong' })).status, 401);
    // the owner's demo password is unknown here: set one, then confirm with it
    await pool.query('update users set password_hash = $2 where id = $1', [owner.userId, CO.hashPassword(pw)]);
    const ok = await http(ownerToken, 'POST', `/api/ai/confirm/${out.card!.id}`, { password: pw });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const { rows: [p] } = await inCompany((t) => t.query('select status from periods where id = $1', [period.id]));
    assert.equal(p.status, 'adjustments_only');
  });

  test('a cancelled card saves nothing and tells the model', async () => {
    script = [() => call('create_party', { kind: 'customer', name: 'عميل من المساعد' }), () => say('راجع البطاقة.')];
    const r = await chat(ownerToken, 'أضف عميلاً اسمه عميل من المساعد');
    const card = r.events.find((e) => e.type === 'card').card;
    assert.equal((await http(ownerToken, 'POST', `/api/ai/reject/${card.id}`, {})).status, 200);
    assert.equal(await count(`select count(*)::int as n from parties where company_id = $1 and name = 'عميل من المساعد'`, [companyId]), 0);
    assert.equal((await http(ownerToken, 'POST', `/api/ai/confirm/${card.id}`, {})).status, 410);
  });

  test('after the person confirms on the card, the model reads it as saved, number and all', async () => {
    const invoice = { kind: 'sale', party_id: party.id, branch_id: branch, payment_method: 'cash', lines: [{ item_id: item.id, qty: 1 }] };
    script = [() => call('create_invoice', invoice), () => say('اضغط تأكيد.')];
    const r = await chat(ownerToken, 'فاتورة نقدية لعميل عام: متر واحد');
    const card = r.events.find((e) => e.type === 'card').card;
    const conversation_id = r.events.find((e) => e.type === 'start').conversation_id;
    const ok = await http(ownerToken, 'POST', `/api/ai/confirm/${card.id}`, {});
    assert.equal(ok.status, 200);
    script = [() => say('نعم، حُفظت.')];
    await chat(ownerToken, 'هل حُفظت الفاتورة؟', { conversation_id });
    const view = JSON.stringify(seen.at(-1));
    assert.ok(view.includes(`CARD STATUS NOW: CONFIRMED and SAVED, number ${ok.body.result.number}`), 'the card result carries its saved state');
    assert.ok(view.includes('[ملاحظة من النظام]'), 'and the note is there too');
  });

  test('the agent saves a card the person told it to save, and only then', async () => {
    const before = await count(`select count(*)::int as n from invoices where company_id = $1 and kind = 'sale'`, [companyId]);
    const invoice = { kind: 'sale', party_id: party.id, branch_id: branch, payment_method: 'cash', lines: [{ item_id: item.id, qty: 1 }] };
    let id = '';
    // not in the turn that made the card: the person has not seen it yet
    script = [() => call('create_invoice', invoice), (m) => {
      id = JSON.stringify(m).match(/confirmation card \(id ([\w-]+)\)/)![1];
      return call('confirm_card', { card_id: id, user_words: 'واحفظها' });
    }, () => say('اضغط تأكيد.')];
    const r = await chat(ownerToken, 'فاتورة نقدية لعميل عام واحفظها');
    const conversation_id = r.events.find((e) => e.type === 'start').conversation_id;
    assert.match(JSON.stringify(seen.at(-1)), /REFUSED: the user has not seen this card/);
    // words the person did not write are refused
    script = [() => call('confirm_card', { card_id: id, user_words: 'نعم احفظها' }), () => say('اضغط تأكيد.')];
    await chat(ownerToken, 'كم المجموع؟', { conversation_id });
    assert.match(JSON.stringify(seen.at(-1)), /REFUSED: user_words is not in/);
    assert.equal(await count(`select count(*)::int as n from invoices where company_id = $1 and kind = 'sale'`, [companyId]), before);
    // the person says so: saved, the page is told, the chat and the model know
    script = [() => call('confirm_card', { card_id: id, user_words: 'نعم أكّد، احفظها' }), () => say('حُفظت.')];
    const s = await chat(ownerToken, 'تمام نعم أكّد، احفظها', { conversation_id });
    assert.equal(await count(`select count(*)::int as n from invoices where company_id = $1 and kind = 'sale'`, [companyId]), before + 1);
    const settled = s.events.find((e) => e.type === 'card_state')?.card;
    assert.equal(settled?.id, id);
    assert.match(settled.result.downloads[0].url, /\/pdf$/);
    assert.match(JSON.stringify(seen.at(-1)), /SAVED at the user's request/);
    const conv = (await http(ownerToken, 'GET', `/api/ai/conversations/${conversation_id}`)).body;
    assert.equal(conv.items.flatMap((i: any) => i.cards ?? []).find((c: any) => c.id === id).state, 'confirmed');
    assert.ok(conv.items.some((i: any) => i.role === 'note' && i.text.includes('بطلب صريح من المستخدم')));
    // single use: the button now finds it gone
    assert.equal((await http(ownerToken, 'POST', `/api/ai/confirm/${id}`, {})).status, 410);
  });

  test('a clarifying question becomes buttons; the turn stops and the pick returns as the next message', async () => {
    script = [() => call('ask_user', { questions: [{ question: 'طريقة الدفع؟', options: [{ label: 'نقدي' }, { label: 'آجل' }] }] })];
    const r = await chat(ownerToken, 'أصدر فاتورة لعميل عام');
    const choices = r.events.find((e) => e.type === 'choices')?.choices;
    assert.deepEqual(choices?.[0].options.map((o: any) => o.label), ['نقدي', 'آجل']);
    assert.ok(!r.events.some((e) => e.type === 'tool'), 'a question is not shown as a step');
    assert.equal(script.length, 0, 'the agent stopped after asking');
    const conversation_id = r.events.find((e) => e.type === 'start').conversation_id;
    const conv = (await http(ownerToken, 'GET', `/api/ai/conversations/${conversation_id}`)).body;
    assert.equal(conv.items.at(-1).choices[0].question, 'طريقة الدفع؟');
    seen.length = 0;
    script = [() => say('حسناً، نقدي.')];
    assert.equal((await chat(ownerToken, 'نقدي', { conversation_id })).status, 200);
    const [results, answer] = seen[0].slice(-2);
    assert.ok(results.parts.some((p) => p.type === 'tool_result' && p.name === 'ask_user'), 'the question stays answered in the history');
    assert.ok(answer.parts.some((p) => p.type === 'text' && p.text === 'نقدي'), 'the pick is the next message');
  });

  test('exports become download buttons, after the same access check', async () => {
    script = [() => call('export_report_csv', { type: 'trial_balance', from: `${new Date().getFullYear()}-01-01`, to: new Date().toISOString().slice(0, 10) }), () => say('تفضل الملف.')];
    const r = await chat(ownerToken, 'أعطني ميزان المراجعة Excel');
    const d = r.events.find((e) => e.type === 'download')?.download;
    assert.match(d.url, /^\/api\/export\/trial_balance\?/);
    const file = await app.inject({ method: 'GET', url: d.url, headers: headers(ownerToken) });
    assert.equal(file.statusCode, 200);
    assert.match(String(file.headers['content-type']), /text\/csv/);
  });
});

// A gate the scripted model waits at, so a test can act while a chat is still working.
const gate = () => { let open = () => {}; const shut = new Promise<void>((ok) => { open = ok; }); return { open, shut }; };
const until = async (ok: () => Promise<boolean> | boolean) => { for (let i = 0; i < 100; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail('timed out'); };
const working = async (id: string) => !!(await http(ownerToken, 'GET', '/api/ai/conversations')).body.find((c: any) => c.id === id)?.running;
const stored = async (id: string) => (await http(ownerToken, 'GET', `/api/ai/conversations/${id}`)).body;
const events = (body: string) => body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));

describe('a chat works on its own', () => {
  before(() => P.putSetting(adminId, 'ai_daily_limit_demo', '500'));

  test('leaving does not stop it; a message sent meanwhile waits its turn; watching later shows the run from its start', async () => {
    const g = gate();
    script = [async () => { await g.shut; return say('الجواب الأول'); }, () => say('الجواب الثاني')];
    seen.length = 0;
    const first = await http(ownerToken, 'POST', '/api/ai/chat', { message: 'السؤال الأول', detach: true });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const id = first.body.conversation_id;
    const second = await http(ownerToken, 'POST', '/api/ai/chat', { message: 'السؤال الثاني', conversation_id: id, detach: true });
    assert.equal(second.status, 200);
    assert.equal((await http(ownerToken, 'GET', '/api/ai/conversations')).body.find((c: any) => c.id === id).queued, 1);
    // nobody is watching; then someone opens the chat mid-run and watches to the end
    const watching = app.inject({ method: 'GET', url: `/api/ai/conversations/${id}/live`, headers: headers(ownerToken) });
    await new Promise((r) => setTimeout(r, 50));
    g.open();
    const ev = events((await watching).body);
    const sync = ev[0];
    assert.equal(sync.type, 'sync');
    assert.equal(sync.items.length, 0, 'the running message is not repeated in the stored part');
    assert.equal(sync.running.text, 'السؤال الأول');
    assert.deepEqual(sync.queue.map((j: any) => j.text), ['السؤال الثاني']);
    assert.deepEqual(ev.filter((e) => e.type === 'run').map((e) => e.job.text), ['السؤال الثاني']);
    assert.equal(ev.at(-1).type, 'idle');
    assert.ok(ev.some((e) => e.type === 'text' && e.delta.includes('الجواب الأول')) && ev.some((e) => e.type === 'text' && e.delta.includes('الجواب الثاني')));
    // the second message ran after the first reply, in the same chat
    assert.equal(seen.length, 2);
    assert.ok(seen[1].some((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'text' && p.text === 'الجواب الأول')));
    const conv = await stored(id);
    assert.deepEqual(conv.items.filter((i: any) => i.role === 'user').map((i: any) => i.text), ['السؤال الأول', 'السؤال الثاني']);
    assert.equal(await working(id), false);
  });

  test('a message sent between steps joins the running task as an addition, instead of waiting for a new turn', async () => {
    const g = gate();
    script = [async () => { await g.shut; return call('show_steps', { steps: ['قراءة', 'تجهيز'], current: 0 }); }, () => say('أكملت مع إضافتك')];
    seen.length = 0;
    const id = (await http(ownerToken, 'POST', '/api/ai/chat', { message: 'جهّز التقرير', detach: true })).body.conversation_id;
    await http(ownerToken, 'POST', '/api/ai/chat', { message: 'وأضف عمود الفرع', conversation_id: id, detach: true });
    const watching = app.inject({ method: 'GET', url: `/api/ai/conversations/${id}/live`, headers: headers(ownerToken) });
    await new Promise((r) => setTimeout(r, 50));
    g.open();
    const ev = events((await watching).body);
    assert.deepEqual(ev.filter((e) => e.type === 'joined').map((e) => e.job.text), ['وأضف عمود الفرع']);
    assert.equal(ev.filter((e) => e.type === 'run').length, 0, 'no second turn: it joined the first');
    // the model read it right after the step's results, in the same run
    assert.equal(seen.length, 2);
    const after = seen[1].filter((m) => m.role === 'user').flatMap((m) => m.parts);
    assert.ok(after.some((p) => p.type === 'tool_result') && after.at(-1)!.type === 'text' && (after.at(-1) as any).text === 'وأضف عمود الفرع');
    const items = (await stored(id)).items;
    assert.deepEqual(items.map((i: any) => i.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(items[3].text, 'أكملت مع إضافتك');
  });

  test('stop ends the reply where it is, keeps what was said, and hands back the waiting messages', async () => {
    let started = false;
    script = [(_, r) => new Promise((_ok, bad) => { r.onText('نصف الرد'); started = true; r.signal?.addEventListener('abort', () => bad(Object.assign(new Error('aborted'), { name: 'AbortError' }))); })];
    const id = (await http(ownerToken, 'POST', '/api/ai/chat', { message: 'رد طويل', detach: true })).body.conversation_id;
    await http(ownerToken, 'POST', '/api/ai/chat', { message: 'رسالة تنتظر', conversation_id: id, detach: true });
    await until(() => started);
    const stopped = await http(ownerToken, 'POST', `/api/ai/conversations/${id}/stop`);
    assert.deepEqual(stopped.body.queue.map((j: any) => j.text), ['رسالة تنتظر']);
    await until(async () => !(await working(id)));
    assert.equal(script.length, 0);
    const items = (await stored(id)).items;
    assert.ok(items.at(-1).role === 'assistant' && items.at(-1).text.startsWith('نصف الرد'), JSON.stringify(items));
    assert.equal(items.filter((i: any) => i.role === 'user').length, 1);
  });

  test('a waiting message can be taken back; another person cannot touch the chat', async () => {
    const g = gate();
    script = [async () => { await g.shut; return say('تم'); }];
    const id = (await http(ownerToken, 'POST', '/api/ai/chat', { message: 'أولى', detach: true })).body.conversation_id;
    const q = (await http(ownerToken, 'POST', '/api/ai/chat', { message: 'لا داعي', conversation_id: id, detach: true })).body;
    assert.equal((await http(empToken, 'DELETE', `/api/ai/conversations/${id}/queue/${q.job.id}`)).status, 404);
    assert.equal((await http(empToken, 'GET', `/api/ai/conversations/${id}/live`)).status, 404);
    assert.deepEqual((await http(empToken, 'POST', `/api/ai/conversations/${id}/stop`)).body.queue, []);
    // the employee's message with this chat's id goes to a new chat of their own
    const theirs = await http(empToken, 'POST', '/api/ai/chat', { message: 'محادثتي', conversation_id: id, detach: true });
    assert.notEqual(theirs.body.conversation_id, id);
    assert.equal((await http(ownerToken, 'DELETE', `/api/ai/conversations/${id}/queue/${q.job.id}`)).status, 200);
    script.push(() => say('للموظف'));
    g.open();
    await until(async () => !(await working(id)));
    assert.deepEqual((await stored(id)).items.filter((i: any) => i.role === 'user').map((i: any) => i.text), ['أولى']);
  });

  test('two chats work at the same time, and a card confirmed mid-run keeps its note', async () => {
    const g = gate();
    script = [async () => { await g.shut; return say('أ'); }, () => say('ب')];
    const a = (await http(ownerToken, 'POST', '/api/ai/chat', { message: 'محادثة أ', detach: true })).body.conversation_id;
    const b = await chat(ownerToken, 'محادثة ب');
    assert.ok(b.events.some((e) => e.type === 'text' && e.delta === 'ب'), 'B answered while A is still working');
    assert.equal(await working(a), true);
    await until(async () => !!(await stored(a)).items.length); // A has stored its first message
    await noteCard(owner, a, 'none', 'confirmed', 'أكّد المستخدم عملية أثناء العمل.');
    g.open();
    await until(async () => !(await working(a)));
    assert.ok((await stored(a)).items.some((i: any) => i.role === 'note' && i.text.includes('أثناء العمل')), 'the run did not write over the note');
  });
});

describe('files and credits', () => {
  test('uploads: images and text are accepted; a renamed file is refused; the model receives the file', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const up = await http(ownerToken, 'POST', '/api/ai/files', { name: 'فاتورة.png', data: png.toString('base64') });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal((await http(ownerToken, 'POST', '/api/ai/files', { name: 'fake.png', data: Buffer.from('hello').toString('base64') })).status, 400);
    const csv = await http(ownerToken, 'POST', '/api/ai/files', { name: 'مصاريف.csv', data: Buffer.from('البند,المبلغ\nكهرباء,450').toString('base64') });
    script = [() => say('قرأت الملفين.')];
    seen.length = 0;
    const r = await chat(ownerToken, 'اقرأ المرفقات', { file_ids: [up.body.id, csv.body.id] });
    assert.equal(r.status, 200);
    const parts = seen[0].at(-1)!.parts;
    assert.ok(parts.some((p) => p.type === 'file' && p.mime === 'image/png'));
    // another user can never read someone's upload
    assert.equal((await http(empToken, 'GET', `/api/ai/files/${up.body.id}`)).status, 404);
  });

  test('credits: the monthly allowance is spent first, every run is recorded, and an empty balance stops the agent', async () => {
    await credits.setMonthly(companyId, adminId, 3);
    const b0 = await credits.balance(companyId);
    assert.equal(b0.plan, 3);
    script = [() => say('تم.')];
    const r = await chat(ownerToken, 'سؤال قصير');
    const done = r.events.find((e) => e.type === 'done');
    assert.ok(done.credits.plan < 3, 'charged from the plan bucket');
    assert.equal(done.credits.extra, b0.extra);
    const usage = (await http(ownerToken, 'GET', '/api/ai/usage')).body;
    assert.ok(usage.runs.length > 0 && usage.ledger.some((l: any) => l.kind === 'plan'));
    // nothing left: refused before the model is called
    await platformTx((t) => t.query('update companies set ai_plan_credits_milli = 0, ai_credits_milli = 0 where id = $1', [companyId]));
    const empty = await chat(ownerToken, 'سؤال');
    assert.equal(empty.status, 402);
  });
});

async function acct(code: string) {
  return (await inCompany((t) => t.query('select account_id from account_definitions where company_id = $1 and code = $2 and valid_to is null', [companyId, code]))).rows[0].account_id as number;
}
