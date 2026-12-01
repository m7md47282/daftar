// The phone app (docs/workflows/mobile-chat-app.md): it signs in with the same account, gets a token in the answer
// (no cookie), sends it as a bearer header, and may call the API only from the app's own origins.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_mobile_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-mobile-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { pool, platformTx, tx } = await import('../src/db/pools.ts');
const CO = await import('../src/core/companies.ts');
const { buildApp } = await import('../src/http/app.ts');

const pw = randomBytes(24).toString('base64url');
let username = '', companyId = 0, userId = 0;

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  const adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  const { company, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code: 'MOB', name: 'شركة الجوال', manager_email: 'mob@m.test', manager_name: 'مدير', seat_limit: 3 }));
  username = 'mob-mgr'; companyId = company.id;
  userId = (await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username, password: pw }))).user_id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

test('mobile login answers with a token and no cookie; the bearer header opens the same account', async () => {
  const app = buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pw, client: 'mobile' } });
  assert.equal(login.statusCode, 200);
  const { token, companies } = login.json();
  assert.match(token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(login.cookies.length, 0, 'the phone gets no cookie');
  assert.deepEqual(companies.map((c: any) => c.id), [companyId]);

  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.username, username);
  const co = await app.inject({ method: 'GET', url: '/api/company', headers: { authorization: `Bearer ${token}`, 'x-company-id': String(companyId) } });
  assert.equal(co.statusCode, 200);

  // the token lasts 30 days, the website's session 12 hours
  const { rows: [s] } = await pool.query(`select extract(epoch from expires_at - created_at)::int / 3600 as h from sessions order by created_at desc limit 1`);
  assert.ok(s.h >= 719 && s.h <= 720, `mobile session hours ${s.h}`);

  // a malformed or unknown token, or the token without the Bearer scheme, is no one
  for (const bad of ['Bearer nope', `Bearer ${'x'.repeat(43)}`, token]) {
    const r = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: bad } });
    assert.equal(r.statusCode, 401, bad);
  }
  await app.close();
});

test('logging out on the phone ends that token on the server', async () => {
  const app = buildApp();
  const { token } = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pw, client: 'mobile' } })).json();
  const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${token}` } });
  assert.equal(out.statusCode, 200);
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  assert.equal(me.statusCode, 401);
  await app.close();
});

test('the website login is unchanged: a cookie, no token in the answer, 12 hours', async () => {
  const app = buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pw } });
  assert.equal(login.statusCode, 200);
  assert.equal(login.json().token, undefined);
  assert.equal(login.cookies[0]?.name, 'daftar_session');
  const { rows: [s] } = await pool.query(`select extract(epoch from expires_at - created_at)::int / 3600 as h from sessions order by created_at desc limit 1`);
  assert.equal(s.h, 12);
  await app.close();
});

test('only the app origins may call across sites', async () => {
  const app = buildApp();
  const pre = await app.inject({ method: 'OPTIONS', url: '/api/auth/login', headers: { origin: 'https://localhost', 'access-control-request-method': 'POST' } });
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers['access-control-allow-origin'], 'https://localhost');
  assert.match(String(pre.headers['access-control-allow-headers']), /authorization/);
  const other = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { origin: 'https://evil.example' } });
  assert.equal(other.headers['access-control-allow-origin'], undefined);
  await app.close();
});

test('the live chat stream keeps the app origin header (a hijacked reply writes its own headers)', async () => {
  await platformTx((t) => t.query('update companies set ai_enabled = true where id = $1', [companyId]));
  await tx({ companyId, branchScope: 'all', userId }, (t) => t.query(
    `insert into ai_conversations(id, company_id, user_id, messages, format, title) values ('mob-chat-1', $1, $2, '[]', 2, 'تجربة')`, [companyId, userId]));
  const app = buildApp();
  const { token } = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pw, client: 'mobile' } })).json();
  const res = await app.inject({ method: 'GET', url: '/api/ai/conversations/mob-chat-1/live', headers: { origin: 'https://localhost', authorization: `Bearer ${token}`, 'x-company-id': String(companyId) } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], 'https://localhost');
  assert.match(String(res.headers['content-type']), /text\/event-stream/);
  assert.match(res.body, /"type":"sync"/);
  await app.close();
});

test('voice notes: bad recordings are refused before any provider call, and a missing key says so plainly', async () => {
  const app = buildApp();
  const { token } = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pw, client: 'mobile' } })).json();
  const h = { authorization: `Bearer ${token}`, 'x-company-id': String(companyId) };
  const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/ai/transcribe', headers: h, payload });
  const audio = Buffer.alloc(4000, 1).toString('base64');
  assert.equal((await post({ data: audio, mime: 'video/mp4' })).statusCode, 400);          // not audio
  assert.equal((await post({ data: '', mime: 'audio/webm' })).statusCode, 400);            // empty
  assert.equal((await post({ data: 'AAAA', mime: 'audio/webm' })).statusCode, 400);        // too short
  assert.equal((await post({ data: 'not base64!', mime: 'audio/webm' })).statusCode, 400);
  const noKey = await post({ data: audio, mime: 'audio/webm;codecs=opus' });                // no provider key in tests
  assert.equal(noKey.statusCode, 503);
  assert.match(noKey.json().error, /غير مفعّل/);
  // someone signed out cannot use it
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/transcribe', payload: { data: audio, mime: 'audio/webm' } })).statusCode, 401);
  await app.close();
});

test('store rules: a reply can be reported from the chat, and a person can ask for their account to be deleted', async () => {
  await platformTx((t) => t.query('update companies set ai_enabled = true where id = $1', [companyId]));
  const reply = [{ role: 'user', parts: [{ type: 'text', text: 'مرحبا' }] }, { role: 'assistant', parts: [{ type: 'text', text: 'أهلاً، كيف أساعدك؟' }] }];
  await tx({ companyId, branchScope: 'all', userId }, (t) => t.query(
    `insert into ai_conversations(id, company_id, user_id, messages, format, title) values ('mob-report-1', $1, $2, $3, 2, 'بلاغ') on conflict (id) do nothing`, [companyId, userId, JSON.stringify(reply)]));
  const app = buildApp();
  const { token } = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pw, client: 'mobile' } })).json();
  const h = { authorization: `Bearer ${token}`, 'x-company-id': String(companyId) };
  const rep = await app.inject({ method: 'POST', url: '/api/ai/report', headers: h, payload: { conversation_id: 'mob-report-1', item: 0, reason: 'offensive', note: 'تجربة' } });
  assert.equal(rep.statusCode, 200, rep.body);
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/report', headers: h, payload: { conversation_id: 'mob-report-1', item: 5, reason: 'wrong' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/report', headers: h, payload: { conversation_id: 'nope', item: 0, reason: 'wrong' } })).statusCode, 404);
  const del = await app.inject({ method: 'POST', url: '/api/auth/delete-request', headers: { authorization: `Bearer ${token}` }, payload: {} });
  assert.equal(del.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/delete-request', payload: {} })).statusCode, 401);
  const { rows } = await platformTx((t) => t.query(`select action, detail from platform_audit where user_id = $1 and action in ('ai.reply_reported', 'account.deletion_requested') order by id`, [userId]));
  assert.deepEqual(rows.map((r: any) => r.action), ['ai.reply_reported', 'account.deletion_requested']);
  assert.equal(rows[0].detail.reply, 'أهلاً، كيف أساعدك؟');
  await app.close();
});
