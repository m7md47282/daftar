import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import { z, ZodError } from 'zod';
import { env } from '../env.ts';
import { tx, platformTx, pool, type Tx } from '../db/pools.ts';
import { DomainError, fail } from '../core/errors.ts';
import { cap, pageAnswer, pageOf, pageQuery, pageRows, runPaged } from '../core/paging.ts';
import type { Ctx, InvoiceKind, VoucherKind } from '../core/types.ts';
import { branchScope, isManager, requireOp } from '../core/types.ts';
import * as P from '../platform.ts';
import * as CO from '../core/companies.ts';
import * as TP from '../core/templates.ts';
import * as A from '../core/accounts.ts';
import * as F from '../core/fiscal.ts';
import * as RV from '../core/review.ts';
import * as J from '../core/journal.ts';
import * as AT from '../core/attachments.ts';
import * as B from '../core/books.ts';
import * as S from '../core/statements.ts';
import * as CF from '../core/cashflow.ts';
import * as STREE from '../trader/statement-tree.ts';
import * as SN from '../core/snapshots.ts';
import * as CL from '../core/closing.ts';
import { issueReauth } from '../core/reauth.ts';
import { audit } from '../core/audit.ts';
import * as M from '../trader/masters.ts';
import * as inv from '../trader/invoices.ts';
import * as vch from '../trader/vouchers.ts';
import * as TR from '../trader/reports.ts';
import * as SAN from '../trader/reports-sales-analytics.ts';
import * as PUR from '../trader/purchasing.ts';
import * as STR from '../trader/transfers.ts';
import * as SCN from '../trader/stock-counts.ts';
import * as PO from '../trader/orders.ts';
import * as SAL from '../trader/sales.ts';
import * as SCOM from '../trader/sales-commercial.ts';
import * as SFUL from '../trader/sales-fulfil.ts';
import * as SFIN from '../trader/sales-finance.ts';
import * as EINV from '../einvoice/service.ts';
import * as SREP from '../trader/stock-reports.ts';
import * as OPS from '../trader/reports-ops.ts';
import * as ONB from '../trader/onboarding.ts';
import * as CARGO from '../trader/cargo.ts';
import * as CUR from '../trader/currencies.ts';
import * as SUP from '../trader/suppliers.ts';
import * as VAT from '../trader/vat.ts';
import * as UNIT from '../trader/units.ts';
import * as CAT from '../trader/categories.ts';
import * as PROD from '../trader/products.ts';
import { htmlToPdf, invoiceHtml, previewInvoiceHtml, voucherHtml, entryHtml, quoteHtml } from '../pdf/render.ts';
import * as BRAND from '../trader/invoice-templates.ts';
import { readBrand } from '../pdf/template.ts';
import { transcript, noteCard, effortFor, exchangeAt, buildSystem, onboardingOpen } from '../ai/agent.ts';
import * as BRAIN from '../ai/brain.ts';
import * as LIVE from '../ai/live.ts';
import { readPending, dropPending, confirmPending, opOf, toolsFor } from '../ai/tools.ts';
import { aiConfig, requireConfigured } from '../ai/config.ts';
import { saveFile, readFile as readAiFile, ACCEPTED } from '../ai/files.ts';
import { testProvider } from '../ai/test-provider.ts';
import { transcribe } from '../ai/transcribe.ts';
import * as credits from '../ai/credits.ts';
import * as KB from '../ai/knowledge.ts';
import * as MEM from '../ai/memory.ts';
import { aiCallOf, markBefore, recordEffect, bindGateway } from '../ai/gateway.ts';
import { toCsv } from './export.ts';
import { parseRequestJson } from './json.ts';
import { seedDemo } from '../demo.ts';
import * as TRAIN from '../training.ts';

const COOKIE = 'daftar_session';
// the session: the browser's cookie, or the phone app's bearer token
const sessionToken = (req: FastifyRequest): string | undefined => {
  const h = req.headers.authorization;
  return req.cookies?.[COOKIE] || (h && /^Bearer [A-Za-z0-9_-]{20,200}$/.test(h) ? h.slice(7) : undefined);
};
type Req = FastifyRequest & { user?: P.SessionUser };
const q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
// a log read a page at a time in the database; unpaged it keeps its last 300 rows
const pagedLog = async (t: Tx, sql: string, args: unknown[], query: Record<string, string | undefined>) =>
  (pageOf(query) ? pageQuery(t, sql, args, query) : (await t.query(`${sql} limit 300`, args)).rows);
const p = (req: FastifyRequest) => req.params as Record<string, string>;
const b = (req: FastifyRequest) => (req.body ?? {}) as any;
const n = (v: unknown) => (v === undefined || v === '' || v === null ? undefined : Number(v));
const INV_KINDS = ['sale', 'sale_return', 'purchase', 'purchase_return'];

export function buildApp() {
  const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 16 * 1024 * 1024, trustProxy: true });
  app.register(cookie);
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    try { done(null, parseRequestJson(String(body))); }
    catch (error) {
      const invalid = error instanceof Error ? error : new Error('JSON غير صالح');
      if (!(invalid instanceof DomainError)) Object.assign(invalid, { statusCode: 400 });
      done(invalid, undefined);
    }
  });

  // Every refusal carries a reason code the screens and tests can tell apart (spec 2026-10-20 «بيانات الواجهة الخلفية»):
  // field_invalid, source_missing, source_not_ready, period_closed, insufficient_remaining, stale_version, duplicate,
  // ineligible_account, not_permitted, conflict, business_rule; save_failed when nothing could be kept (full rollback).
  const codeOf = (status: number, message: string, given?: unknown) => {
    if (typeof given === 'string') return given;
    if (/مقفل|فترة مغلقة|السنة المالية مقفلة/.test(message)) return 'period_closed';
    if (/مسجل سابق|مستخدم[ة]? (سابق|مسبق)|مكرر/.test(message)) return 'duplicate';
    if (/يتجاوز المتبقي|تتجاوز المتبقي|المتبقي .*فقط/.test(message)) return 'insufficient_remaining';
    if (/تغير .*بعد فتح|نسخة (قديمة|سابقة)|أعد فتحه/.test(message)) return 'stale_version';
    if (/غير موجود/.test(message)) return 'source_missing';
    if (status === 403) return 'not_permitted';
    if (status === 409) return 'conflict';
    return 'business_rule';
  };
  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof DomainError) {
      const details = err.details ?? {};
      return reply.status(err.status).send({ error: err.message, code: codeOf(err.status, err.message, details.code), ...(err.details ? { details } : {}) });
    }
    if (err instanceof ZodError) return reply.status(400).send({ error: 'بيانات غير صحيحة: ' + err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('، '), code: 'field_invalid' });
    if (err?.code === 'P0001') return reply.status(400).send({ error: err.message, code: codeOf(400, err.message) });                 // rules raised by the database
    if (err?.code === '22P02' || err?.code === '22003') return reply.status(400).send({ error: 'قيمة غير صالحة في الطلب', code: 'field_invalid' });            // e.g. a non-numeric id
    if (err?.code === '23505') return reply.status(409).send({ error: 'القيمة مستخدمة مسبقاً', code: 'duplicate' });
    if (err?.code === '23P01') return reply.status(400).send({ error: 'تتداخل المدد الزمنية', code: 'field_invalid' });
    if (err?.code === '40001' || err?.code === '40P01') return reply.status(409).send({ error: 'تعارض مع عملية متزامنة — أعد المحاولة', code: 'conflict' });
    if (!err.statusCode || err.statusCode >= 500) app.log.error(err);     // client mistakes (bad JSON, …) are not server errors
    return reply.status(err.statusCode ?? 500).send({ error: err.statusCode ? err.message : 'حدث خطأ غير متوقع؛ لم يُحفظ شيء', code: err.statusCode ? 'field_invalid' : 'save_failed' });
  });

  // numeric path parameters (:id, :n, :number, :yearId) must be positive integers before any handler runs
  app.addHook('preValidation', async (req) => {
    for (const [k, v] of Object.entries((req.params ?? {}) as Record<string, string>))
      if (['id', 'n', 'number', 'yearId'].includes(k) && !/^[1-9]\d{0,8}$/.test(v)) fail('المعرّف غير صالح', 400);
  });
  app.addHook('onRequest', (req: FastifyRequest, _reply: FastifyReply, done: () => void) =>
    runPaged(req.method === 'GET' && !!pageOf(q(req)), done));
  // lists come a page at a time when the request names ?page= (core/paging.ts); handlers that page in the database
  // answer with their own total and pass through
  app.addHook('preSerialization', async (req: FastifyRequest, _reply: FastifyReply, payload: unknown) =>
    (req.method === 'GET' && req.url.startsWith('/api/') ? pageAnswer(payload, q(req)) : payload));
  // The phone app (Capacitor, docs/workflows/mobile-chat-app.md) runs on its own origin: only those origins may call
  // the API across sites, and they sign in with a bearer token (never the browser cookie).
  const APP_ORIGINS = new Set(['https://localhost', 'capacitor://localhost', 'http://localhost']);
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const origin = req.headers.origin;
    if (!origin || !APP_ORIGINS.has(origin) || !req.url.startsWith('/api/')) return;
    reply.header('access-control-allow-origin', origin);
    reply.header('vary', 'origin');
    reply.header('access-control-allow-headers', 'authorization, content-type, x-company-id');
    reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    reply.header('access-control-max-age', '600');
    if (req.method === 'OPTIONS') return reply.status(204).send();
  });
  app.addHook('preHandler', async (req: Req) => {
    const token = sessionToken(req);
    if (req.url.startsWith('/api/') && token) req.user = (await P.sessionUser(token)) ?? undefined;
  });
  const need = (req: Req) => { if (!req.user) fail('سجّل الدخول أولاً', 401); return req.user!; };
  const needPlatform = (req: Req) => { const u = need(req); if (!u.is_platform_admin) fail('هذا الإجراء لإدارة المنصة', 403); return u; };

  // The company of every request is explicit (header), re-checked against the live membership each time (§5.4).
  // header for API calls; ?company= for plain links (PDF in a new tab). The session cookie is still required.
  // A request from the AI accountant (ai/gateway.ts) is the same person through the same route, labelled 'ai' in the logs.
  const ctxOf = async (req: Req, via: Ctx['via'] = 'web') =>
    P.resolveCtx(need(req), Number(req.headers['x-company-id'] ?? q(req).company), aiCallOf(req.headers) ? 'ai' : via);
  async function T<X>(req: Req, fn: (t: Tx, c: Ctx) => Promise<X>, opts?: { rollback?: boolean; serializable?: boolean }) {
    const c = await ctxOf(req);
    const scope = { companyId: c.companyId, branchScope: branchScope(c), userId: c.userId };
    const ai = aiCallOf(req.headers);
    if (!ai) return tx(scope, (t) => fn(t, c), opts);
    // reads and previews never commit; a confirmed write commits only with the effect the person saw
    return tx(scope, async (t) => {
      if (ai.mode === 'read') return fn(t, c);
      const before = await markBefore(t, c);
      const out = await fn(t, c);
      await recordEffect(t, c, ai, before, out);
      return out;
    }, { ...opts, rollback: !!opts?.rollback || ai.mode !== 'commit' });
  }
  const mgr = (c: Ctx) => { if (!isManager(c)) fail('هذا الإجراء لمدير الشركة', 403); };

  const setSession = (reply: FastifyReply, token: string) =>
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 24 * 3600 });

  // ================================================================ identity
  app.post('/api/auth/login', async (req, reply) => {
    // the phone app keeps its own token (30 days) and sends it as a bearer header; the browser gets the cookie
    const mobile = b(req).client === 'mobile';
    const { token, userId } = await P.login(b(req).username, b(req).password, req.ip, mobile ? 30 * 24 : 12);
    if (!mobile) setSession(reply, token);
    const u = (await P.sessionUser(token))!;
    const companies = await P.myCompanies(u);
    for (const c of companies) await P.logAccess({ userId, userName: u.full_name, companyId: c.id, role: c.role, branchId: c.branch_id, via: 'web' }, mobile ? 'تسجيل دخول (تطبيق الجوال)' : 'تسجيل دخول', req.ip);
    return { user: u, companies, ...(mobile ? { token } : {}) };
  });
  app.post('/api/auth/logout', async (req: Req, reply) => {
    const token = sessionToken(req);
    if (token) await P.logout(token);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });
  app.get('/api/auth/me', async (req: Req) => {
    const u = need(req);
    return { user: { ...u, ai_ready: !!(await aiConfig()).apiKey }, companies: await P.myCompanies(u) };
  });
  // A person asks for their account to be deleted (App Store 5.1.1(v) / Google Play account deletion). Accounts are made
  // by the platform for customer companies, so the request goes to the platform's log; the super admin deletes it.
  app.post('/api/auth/delete-request', async (req: Req) => {
    const u = need(req);
    const note = z.object({ note: z.string().max(2000).default('') }).parse(req.body ?? {}).note;
    await pool.query(`insert into platform_audit(user_id, action, detail) values ($1, 'account.deletion_requested', $2)`,
      [u.id, JSON.stringify({ username: u.username, full_name: u.full_name, note, ip: req.ip })]);
    return { ok: true };
  });
  app.post('/api/auth/password', async (req: Req) => { const u = need(req); await P.changePassword(u.id, b(req).current, b(req).next); return { ok: true }; });
  app.patch('/api/auth/mode', async (req: Req) => {
    const u = need(req);
    const m = z.enum(['system', 'ai']).parse(b(req).mode);
    await pool.query('update users set ui_mode = $2 where id = $1', [u.id, m]);
    return { mode: m };
  });
  app.post('/api/auth/demo', async (req, reply) => {
    const as = b(req).as === 'employee' ? 'employee' : 'manager';
    const { token, companyId } = await P.createDemoSession(as, (c) => seedDemo(c));
    const u = await P.sessionUser(token);
    if (u) await P.logAccess(await P.resolveCtx(u, companyId), 'تسجيل دخول (نسخة تجريبية)', req.ip);
    setSession(reply, token);
    return { company_id: companyId };
  });
  // The expert accountant used to open here with one click and no password. That account belongs to every real
  // company, so since 2026-12-01 it signs in with its username and password like anyone else (website and app).
  // Training instance only: Tadreeb (منصة التدريب) sends the browser here with a one-click signed pass.
  app.get('/api/training/launch', async (req, reply) => {
    try {
      const { token, companyId } = await TRAIN.launch(String(q(req).t ?? ''), req.ip);
      setSession(reply, token);
      return reply.redirect(`/?company=${companyId}`, 302);
    } catch (e: any) {
      const msg = e instanceof DomainError ? e.message : 'تعذّر فتح دفتر التدريب — حاول مرة أخرى';
      if (!(e instanceof DomainError)) console.error('training launch failed', e);
      const safe = msg.replace(/[&<>"]/g, (ch: string) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[ch]);
      return reply.code(e?.status ?? 500).type('text/html; charset=utf-8').send(
        `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>دفتر — التدريب</title>` +
        `<body style="font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.8"><h1 style="font-size:1.25rem">دفتر — التدريب</h1><p>${safe}</p></body></html>`);
    }
  });
  // Training instance only: Tadreeb's server reads a trainee's records to check their work (signed, short-lived).
  app.get('/api/training/catalog', async (req) => {
    const h = String(req.headers.authorization ?? '');
    if (!h.startsWith('Bearer ')) fail('مطلوب توقيع منصة التدريب', 401);
    return TRAIN.catalog(h.slice(7));
  });
  app.get('/api/training/records', async (req) => {
    const h = String(req.headers.authorization ?? '');
    if (!h.startsWith('Bearer ')) fail('مطلوب توقيع منصة التدريب', 401);
    return TRAIN.records(h.slice(7), { scope: q(req).scope });
  });
  app.post('/api/training/reset', async (req) => {
    const h = String(req.headers.authorization ?? '');
    if (!h.startsWith('Bearer ')) fail('مطلوب توقيع منصة التدريب', 401);
    return TRAIN.resetWorkspace(h.slice(7));
  });
  app.post('/api/auth/trainer', async () => fail('دخول المحاسب الخبير باسم المستخدم وكلمة المرور', 410));
  // invitations: public preview + acceptance (new person sets credentials; existing person must be logged in as themself)
  app.get('/api/invitations/:token', async (req) => platformTx((t) => CO.invitationInfo(t, p(req).token)));
  app.post('/api/invitations/:token/accept', async (req: Req, reply) => {
    const r = await platformTx((t) => CO.acceptInvitation(t, p(req).token, req.user ? { userId: req.user.id } : b(req)));
    if (!req.user) { const { token } = await P.login(b(req).username, b(req).password); setSession(reply, token); }
    return r;
  });
  // §13.3 personal re-confirmation for sensitive actions
  app.post('/api/reauth', async (req: Req) => {
    const c = await ctxOf(req);
    const token = await tx({ companyId: c.companyId }, (t) => issueReauth(t, c.userId, c.companyId, b(req).action, b(req).password));
    if (!token) fail('كلمة المرور غير صحيحة', 401);
    return { token, expires_in_seconds: 300 };
  });

  // ================================================================ company, members, setup
  app.get('/api/company', (req: Req) => T(req, async (t, c) => {
    const co = await M.getCompany(t, c);
    const { rows: [tpl] } = co.template_id ? await t.query('select slug, version, name from chart_templates where id = $1', [co.template_id]) : { rows: [null] };
    return { ...co, role: c.role, branch_id: c.branchId, grants: c.grants ?? null, template: tpl, seats: await CO.seatUsage(t, c.companyId) };
  }));
  app.patch('/api/company', (req: Req) => T(req, (t, c) => M.updateCompany(t, c, b(req))));
  app.get('/api/invoice-templates', (req: Req) => T(req, (t, c) => BRAND.list(t, c)));
  app.post('/api/invoice-templates/preview', (req: Req) => T(req, async (t, c) => {
    mgr(c);
    return { html: await previewInvoiceHtml(await M.getCompany(t, c), readBrand(b(req))) };
  }));
  app.post('/api/invoice-templates', (req: Req) => T(req, (t, c) => BRAND.save(t, c, b(req))));
  app.get('/api/invoice-templates/:id', (req: Req) => T(req, (t, c) => BRAND.get(t, c, id(req))));
  app.patch('/api/invoice-templates/:id', (req: Req) => T(req, (t, c) => BRAND.save(t, c, b(req), id(req))));
  app.post('/api/invoice-templates/:id/default', (req: Req) => T(req, (t, c) => BRAND.makeDefault(t, c, id(req))));
  app.delete('/api/invoice-templates/:id', (req: Req) => T(req, (t, c) => BRAND.remove(t, c, id(req))));
  app.get('/api/structure', (req: Req) => T(req, (t, c) => M.structure(t, c)));
  app.post('/api/branches', (req: Req) => T(req, (t, c) => M.createBranch(t, c, b(req))));
  app.post('/api/cost-centers', (req: Req) => T(req, (t, c) => M.createSimple(t, c, 'cost_centers', b(req))));
  app.post('/api/sales-reps', (req: Req) => T(req, (t, c) => M.createSimple(t, c, 'sales_reps', b(req))));
  app.post('/api/warehouses', (req: Req) => T(req, (t, c) => M.createSimple(t, c, 'warehouses', b(req))));

  app.get('/api/members', (req: Req) => T(req, async (t, c) => { mgr(c); return CO.listMembers(t, c); }));
  app.post('/api/members/invite', (req: Req) => T(req, async (t, c) => {
    const r = await CO.inviteMember(t, c, b(req));
    return { ...r, link: `${env.webOrigin}/invite/${r.token}` };
  }));
  app.post('/api/invitations/id/:id/cancel', (req: Req) => T(req, (t, c) => CO.cancelInvitation(t, c, Number(p(req).id))));
  app.patch('/api/invitations/id/:id', (req: Req) => T(req, (t, c) => CO.updateInvitation(t, c, Number(p(req).id), b(req))));
  app.patch('/api/members/:id', (req: Req) => T(req, async (t, c) => {
    if (b(req).status) await CO.setMemberStatus(t, c, Number(p(req).id), b(req).status, b(req).reason);
    if ('branch_id' in b(req)) await CO.setMemberBranch(t, c, Number(p(req).id), b(req).branch_id ?? null);
    if (Array.isArray(b(req).grants)) await CO.setMemberGrants(t, c, Number(p(req).id), b(req).grants);
    return { ok: true };
  }));

  app.get('/api/templates', (req: Req) => T(req, (t) => TP.listTemplates(t)));
  app.get('/api/templates/:id', (req: Req) => T(req, (t) => TP.templatePreview(t, Number(p(req).id))));
  // the acting identity comes from the session only; a body that names one is refused, not ignored
  const ACTOR_FIELDS = ['role', 'user_id', 'company_id', 'actor'];
  app.post('/api/company/template', (req: Req) => T(req, (t, c) => {
    if (ACTOR_FIELDS.some((k) => Object.hasOwn(b(req) ?? {}, k))) fail('هوية المنفذ تؤخذ من الجلسة فقط ولا تُحدد في الطلب', 403);
    return TP.applyTemplate(t, c, Number(b(req).template_id), b(req).start_date,
      z.boolean().optional().default(false).parse(b(req).accept_policy), Array.isArray(b(req).modules) ? b(req).modules : []);
  }));
  app.post('/api/company/modules', (req: Req) => T(req, (t, c) => TP.enableModules(t, c, b(req).modules)));
  app.post('/api/company/chart-repair', (req: Req) => T(req, (t, c) => TP.repairRentExpense(t, c, {
    link_account_id: b(req).link_account_id ?? null, parent_id: b(req).parent_id ?? null,
  })));
  app.post('/api/company/posting-links', (req: Req) => T(req, (t, c) => TP.setPostingLinks(t, c, b(req))));
  app.post('/api/company/manual-chart', (req: Req) => T(req, (t, c) => TP.setManualChart(t, c)));
  app.post('/api/company/result-account', (req: Req) => T(req, (t, c) => A.setResultAccount(t, c, Number(b(req).account_id))));
  app.post('/api/company/chart-start', (req: Req) => T(req, (t, c) => A.advanceChartStart(t, c, b(req).start_date, b(req).reason)));

  // ================================================================ chart of accounts
  app.get('/api/accounts', (req: Req) => T(req, (t, c) => A.listAccounts(t, c, q(req).as_of || undefined)));
  app.get('/api/accounts/search', (req: Req) => T(req, (t, c) => A.searchAccounts(t, c, q(req).q ?? '', { postable: q(req).all !== '1', groups: q(req).groups === '1', date: q(req).date || undefined })));
  app.get('/api/accounts/:id', (req: Req) => T(req, (t, c) => A.getAccount(t, c, Number(p(req).id))));
  app.post('/api/accounts', (req: Req) => T(req, (t, c) => A.createAccount(t, c, b(req))));
  app.post('/api/accounts/:id/definitions', (req: Req) => T(req, (t, c) => A.addDefinition(t, c, Number(p(req).id), b(req))));
  app.patch('/api/accounts/:id/structure', (req: Req) => T(req, (t, c) => A.updateStructure(t, c, Number(p(req).id), b(req))));
  app.post('/api/accounts/:id/stop', (req: Req) => T(req, (t, c) => A.setStopDate(t, c, Number(p(req).id), b(req).date ?? null, b(req).reason, b(req).version)));
  app.delete('/api/accounts/:id', (req: Req) => T(req, (t, c) => A.deleteAccount(t, c, Number(p(req).id))));

  // ================================================================ years, periods, review
  app.get('/api/years', (req: Req) => T(req, (t, c) => F.listYears(t, c)));
  app.post('/api/years', (req: Req) => T(req, (t, c) => F.createYear(t, c, b(req))));
  app.post('/api/years/:id/review', (req: Req) => T(req, (t, c) => F.startReview(t, c, Number(p(req).id))));
  app.post('/api/years/:id/reopen', (req: Req) => T(req, (t, c) => F.reopenYear(t, c, Number(p(req).id), b(req).to, b(req).periods_to, b(req).reason, b(req).reauth)));
  app.post('/api/periods/:id/lock', (req: Req) => T(req, (t, c) => F.lockPeriod(t, c, Number(p(req).id), b(req).to, b(req).reauth)));
  app.post('/api/periods/:id/reopen', (req: Req) => T(req, (t, c) => F.reopenPeriod(t, c, Number(p(req).id), b(req).to, b(req).reason, b(req).reauth)));
  app.get('/api/period-events', (req: Req) => T(req, (t, c) => F.listEvents(t, c)));
  app.get('/api/review', (req: Req) => T(req, (t, c) => RV.listReview(t, c)));
  app.post('/api/review/cycles', (req: Req) => T(req, (t, c) => RV.createCycle(t, c, b(req))));
  app.post('/api/review/batches', (req: Req) => T(req, (t, c) => RV.createBatch(t, c, b(req))));
  app.patch('/api/review/cycles/:id', (req: Req) => T(req, (t, c) => RV.setCycleStatus(t, c, Number(p(req).id), b(req).status)));
  app.patch('/api/review/batches/:id', (req: Req) => T(req, (t, c) => RV.setBatchStatus(t, c, Number(p(req).id), b(req).status)));

  // ================================================================ journal & drafts
  app.get('/api/entries', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return J.listEntries(t, c, { from: q(req).from, to: q(req).to, purpose: q(req).purpose, q: q(req).q, limit: n(q(req).limit), page: q(req).page, page_size: q(req).page_size,
    origin: q(req).origin, sort: q(req).sort, lines: q(req).lines }); }));
  app.get('/api/entries/number/:n', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return J.findEntry(t, c, Number(p(req).n)); }));
  app.get('/api/entries/:id', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return J.readEntry(t, c, Number(p(req).id)); }));
  app.post('/api/entries/:id/copy', (req: Req) => T(req, (t, c) => J.copyEntry(t, c, Number(p(req).id))));
  app.post('/api/entries/:id/reverse', (req: Req) => T(req, (t, c) => J.reverseEntry(t, c, Number(p(req).id), b(req).date, b(req).reason, { requireReason: true })));
  app.get('/api/entries/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, async (t, c) => {
      requireOp(c, 'export');
      const e = await J.getEntry(t, c, Number(p(req).id));
      const co = await M.getCompany(t, c);
      return { pdf: await htmlToPdf(entryHtml(e, co), 'A4'), name: `entry-${e.number}.pdf` };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  app.get('/api/drafts', (req: Req) => T(req, (t, c) => J.listDrafts(t, c, q(req).status ?? 'draft')));
  app.get('/api/drafts/:id', (req: Req) => T(req, (t, c) => J.getDraft(t, c, Number(p(req).id))));
  app.post('/api/drafts', (req: Req) => T(req, (t, c) => J.saveDraft(t, c, b(req))));
  app.put('/api/drafts/:id', (req: Req) => T(req, (t, c) => J.saveDraft(t, c, b(req), Number(p(req).id), n(b(req).version))));
  app.post('/api/drafts/:id/post', (req: Req) => T(req, (t, c) => J.postDraft(t, c, Number(p(req).id), n(b(req).version))));
  app.post('/api/drafts/:id/cancel', (req: Req) => T(req, (t, c) => J.setDraftStatus(t, c, Number(p(req).id), 'cancelled', b(req).reason)));
  app.post('/api/drafts/:id/defer', (req: Req) => T(req, (t, c) => J.setDraftStatus(t, c, Number(p(req).id), 'deferred', b(req).reason)));
  // direct posting (screens use drafts; this keeps the idempotent request id path)
  app.post('/api/entries', (req: Req) => T(req, (t, c) => J.postEntry(t, c, { ...b(req), purpose: b(req).purpose ?? 'normal' })));

  // attachments: JSON body {draft_id|entry_id, filename, data(base64)}
  app.post('/api/attachments', (req: Req) => T(req, (t, c) => AT.addAttachment(t, c, { draft_id: n(b(req).draft_id), entry_id: n(b(req).entry_id) },
    { filename: b(req).filename, data: Buffer.from(String(b(req).data ?? ''), 'base64') })));
  app.get('/api/attachments/:id', async (req: Req, reply) => {
    const f = await T(req, (t, c) => AT.readAttachment(t, c, Number(p(req).id)));
    return reply.type(f.mime).header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.filename)}`).header('x-content-type-options', 'nosniff').send(f.data);
  });
  app.post('/api/attachments/:id/exclude', (req: Req) => T(req, (t, c) => AT.excludeAttachment(t, c, Number(p(req).id), b(req).reason)));
  // evidence on purchasing records (orders, shipments, purchasing documents, claims)
  app.get('/api/record-files', (req: Req) => T(req, (t, c) => AT.listRecordAttachments(t, c, { kind: String(q(req).kind), id: Number(q(req).id) })));
  app.post('/api/record-files', (req: Req) => T(req, (t, c) => AT.addRecordAttachment(t, c, { kind: String(b(req).kind), id: Number(b(req).id) },
    { filename: b(req).filename, data: Buffer.from(String(b(req).data ?? ''), 'base64') })));
  app.get('/api/record-files/:id', async (req: Req, reply) => {
    const f = await T(req, (t, c) => AT.readRecordAttachment(t, c, Number(p(req).id)));
    return reply.type(f.mime).header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.filename)}`).header('x-content-type-options', 'nosniff').send(f.data);
  });
  app.post('/api/record-files/:id/exclude', (req: Req) => T(req, (t, c) => AT.excludeRecordAttachment(t, c, Number(p(req).id), b(req).reason)));

  // ================================================================ books, statements, snapshots, closing
  const branchQuery = (req: FastifyRequest) => q(req).branch_id === 'company'
    ? { branch_id: null as number | null, company_level: true }
    : { branch_id: n(q(req).branch_id), company_level: false };
  // live book reads carry the moment they were read; it is kept out of the report content itself
  const withIssuedAt = async <R extends object>(r: Promise<R>) => ({ ...(await r), issued_at: new Date().toISOString() });
  const range = (req: FastifyRequest) => ({ from: q(req).from!, to: q(req).to!, mode: (q(req).mode || 'raw') as B.Mode, cycle_id: n(q(req).cycle_id), ...branchQuery(req) });
  const tbOpts = (req: FastifyRequest): { include_zero: boolean; max_level?: number; group_id: number | null; view: B.TbView | null; level: number | null } => {
    const view = q(req).view;
    const groupId = n(q(req).group_id);
    return {
      include_zero: q(req).include_zero === '1', max_level: n(q(req).max_level),
      group_id: groupId && groupId > 0 ? groupId : null,
      view: view === 'leaves' || view === 'upto' || view === 'level' ? view : null,
      level: n(q(req).level) ?? null,
    };
  };
  // statement filters (Qoyod parity): side=debit|credit, min, max, party_id — they pick the shown lines only
  const ledgerFilter = (req: FastifyRequest): B.LedgerFilter => ({ side: (q(req).side === 'debit' || q(req).side === 'credit' ? q(req).side : null) as B.LedgerFilter['side'],
    min: q(req).min || null, max: q(req).max || null, party_id: n(q(req).party_id) ?? null });
  app.get('/api/books/ledger', (req: Req) => T(req, async (t, c) => { requireOp(c, 'view'); return B.pageLines(await withIssuedAt(B.ledger(t, c, Number(q(req).account_id), { ...range(req), ...ledgerFilter(req) })), q(req)); }));
  app.get('/api/books/ledger-summary', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return withIssuedAt(B.ledgerSummary(t, c, { ...range(req), depth: n(q(req).depth) ?? null, ytd: q(req).ytd ?? null })); }));
  app.get('/api/books/account-summary', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return withIssuedAt(B.accountSummary(t, c, Number(q(req).account_id), range(req))); }));
  const tb = (req: FastifyRequest) => ({ ...range(req), ...tbOpts(req) });
  app.get('/api/books/trial-balance', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return withIssuedAt(B.trialBalance(t, c, tb(req))); }));
  app.get('/api/books/worksheet', (req: Req) => T(req, (t, c) => { requireOp(c, 'view'); return withIssuedAt(B.worksheet(t, c, range(req))); }));
  app.get('/api/books/party-statement', (req: Req) => T(req, async (t, c) => { requireOp(c, 'view'); return B.pageLines(await B.partyStatement(t, c, Number(q(req).party_id), { ...range(req), type: q(req).type || null }), q(req)); }));
  app.get('/api/statements/:type', (req: Req) => T(req, async (t, c) => {
    requireOp(c, 'view');
    const type = z.enum(['income_statement', 'balance_sheet', 'equity_changes', 'cash_flow']).parse(p(req).type);
    // Qoyod-style account-tree layout (trader/statement-tree.ts); cash flow in this layout is the indirect method
    if (q(req).layout === 'tree' && type !== 'equity_changes') return STREE.treeStatement(t, c, type, {
      from: q(req).from, to: q(req).to!, branch_id: n(q(req).branch_id), depth: q(req).depth, compare: q(req).compare || null, periods: n(q(req).periods) });
    const params = { from: q(req).from, to: q(req).to!, branch_id: n(q(req).branch_id), definitions_date: q(req).definitions_date || undefined };
    const ct = q(req).compare_type;
    const compare = ct ? { type: ct, from: q(req).compare_from, to: q(req).compare_to, snapshot_id: q(req).snapshot_id } : undefined;
    return SN.withComparison(t, c, type, params, compare);
  }));
  app.get('/api/reports/cash-flow', (req: Req) => T(req, (t, c) => CF.cashFlowStatement(t, c,
    { from: q(req).from!, to: q(req).to!, branch_id: n(q(req).branch_id) })));
  app.post('/api/cash-flow/policies', (req: Req) => T(req, (t, c) => CF.configureCashFlowPolicy(t, c, b(req))));
  app.post('/api/cash-flow/account-definitions', (req: Req) => T(req, (t, c) => CF.defineCashFlowAccount(t, c, b(req))));
  app.post('/api/cash-flow/entry-classifications', (req: Req) => T(req, (t, c) => CF.classifyCashFlowEntry(t, c, b(req))));
  app.get('/api/snapshots', (req: Req) => T(req, (t, c) => SN.listSnapshots(t, c, { report_type: q(req).report_type, year_id: n(q(req).year_id) })));
  app.get('/api/snapshots/:id', (req: Req) => T(req, (t, c) => SN.getSnapshot(t, c, Number(p(req).id))));
  app.post('/api/snapshots', (req: Req) => T(req, (t, c) => SN.freeze(t, c, b(req)), { serializable: true }));
  app.get('/api/closing/:yearId', (req: Req) => T(req, (t, c) => CL.closingPreview(t, c, Number(p(req).yearId))));
  app.post('/api/closing', (req: Req) => T(req, (t, c) => CL.closeYear(t, c, b(req)), { serializable: true }));
  app.post('/api/closing/:yearId/reverse', (req: Req) => T(req, (t, c) => CL.reverseClose(t, c, { ...b(req), year_id: Number(p(req).yearId) }), { serializable: true }));

  // ================================================================ trader pack
  // Settings → foreign currencies. Saving a currency, a rate or a link posts nothing.
  app.get('/api/currencies', (req: Req) => T(req, (t, c) => CUR.listCurrencies(t, c, q(req))));
  app.get('/api/currencies/catalog', (req: Req) => T(req, async () => CUR.catalog()));
  app.get('/api/currencies/accounts', (req: Req) => T(req, (t, c) => CUR.accountChoices(t, c)));
  app.post('/api/currencies', (req: Req) => T(req, (t, c) => CUR.createCurrency(t, c, b(req))));
  app.get('/api/currencies/:code', (req: Req) => T(req, (t, c) => CUR.readCurrency(t, c, p(req).code)));
  app.get('/api/currencies/:code/suggest', (req: Req) => T(req, (t, c) => CUR.suggestRate(t, c, p(req).code, q(req).date ?? '')));
  app.post('/api/currencies/:code/rates', (req: Req) => T(req, (t, c) => CUR.addRate(t, c, p(req).code, b(req))));
  app.post('/api/currencies/:code/link', (req: Req) => T(req, (t, c) => CUR.changeLink(t, c, p(req).code, b(req))));
  app.post('/api/currencies/:code/status', (req: Req) => T(req, (t, c) => CUR.setStatus(t, c, p(req).code, b(req))));

  // Settings → taxes and withholding → VAT settings. Saving settings posts nothing; the disclosure sheet only reads.
  app.get('/api/tax', (req: Req) => T(req, (t, c) => VAT.listTaxes(t, c, q(req))));
  app.get('/api/tax/options', (req: Req) => T(req, (t, c) => VAT.taxOptions(t, c, q(req).date)));
  app.post('/api/tax', (req: Req) => T(req, (t, c) => VAT.createTax(t, c, b(req))));
  app.post('/api/tax/seed', (req: Req) => T(req, (t, c) => VAT.seedTaxes(t, c, b(req))));
  app.get('/api/tax/authorization', (req: Req) => T(req, (t, c) => VAT.readAuthorization(t, c)));
  app.post('/api/tax/authorization', (req: Req) => T(req, (t, c) => VAT.saveAuthorization(t, c, b(req))));
  app.get('/api/tax/import-disclosure', (req: Req) => T(req, (t, c) => VAT.importDisclosure(t, c, q(req))));
  app.get('/api/tax/import-disclosure.csv', async (req: Req, reply) => {
    const csv = await T(req, (t, c) => VAT.importDisclosureCsv(t, c, q(req)));
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="import-disclosure-draft.csv"`).send(csv);
  });
  app.get('/api/tax/:id', (req: Req) => T(req, (t, c) => VAT.readTax(t, c, Number(p(req).id))));
  app.post('/api/tax/:id/versions', (req: Req) => T(req, (t, c) => VAT.addTaxVersion(t, c, Number(p(req).id), b(req))));
  app.post('/api/tax/:id/status', (req: Req) => T(req, (t, c) => VAT.setTaxActive(t, c, Number(p(req).id), b(req))));

  // Purchases → suppliers: one card per supplier for the company. Saving a card posts nothing.
  app.get('/api/suppliers', (req: Req) => T(req, (t, c) => SUP.listSuppliers(t, c, q(req))));
  app.get('/api/suppliers/options', (req: Req) => T(req, (t, c) => SUP.formOptions(t, c)));
  app.post('/api/suppliers', (req: Req) => T(req, (t, c) => SUP.createSupplier(t, c, b(req))));
  app.get('/api/suppliers/:id', (req: Req) => T(req, (t, c) => SUP.readSupplier(t, c, Number(p(req).id))));
  app.put('/api/suppliers/:id', (req: Req) => T(req, (t, c) => SUP.updateSupplier(t, c, Number(p(req).id), b(req))));
  app.post('/api/suppliers/:id/status', (req: Req) => T(req, (t, c) => SUP.setSupplierStatus(t, c, Number(p(req).id), b(req))));
  app.post('/api/suppliers/:id/files', (req: Req) => T(req, (t, c) => SUP.addSupplierFile(t, c, Number(p(req).id), { filename: String(b(req).filename ?? ''), data: Buffer.from(String(b(req).data ?? ''), 'base64') })));
  app.post('/api/suppliers/map-advances', (req: Req) => T(req, (t, c) => SUP.mapAdvances(t, c, b(req))));
  app.post('/api/suppliers/advance-accounts', (req: Req) => T(req, (t, c) => SUP.tagAdvanceAccount(t, c, b(req))));
  app.get('/api/purchasing/settings', (req: Req) => T(req, (t, c) => SUP.purchaseSettings(t, c)));
  app.put('/api/purchasing/settings', (req: Req) => T(req, (t, c) => SUP.savePurchaseSettings(t, c, b(req))));

  app.get('/api/parties', (req: Req) => T(req, (t, c) => M.listParties(t, c, q(req).kind === 'supplier' ? 'supplier' : 'customer', q(req).q ?? '')));
  app.post('/api/parties', (req: Req) => T(req, (t, c) => M.createParty(t, c, b(req))));
  app.patch('/api/parties/:id', (req: Req) => T(req, (t, c) => M.updateParty(t, c, Number(p(req).id), b(req))));
  // Products → items and product cards (fabric). Saving a card creates no stock, cost or entry.
  app.get('/api/products', (req: Req) => T(req, (t, c) => PROD.listProducts(t, c, q(req))));
  app.get('/api/products/options', (req: Req) => T(req, (t, c) => PROD.productOptions(t, c)));
  app.get('/api/products/blank', (req: Req) => T(req, (t, c) => PROD.blankProduct(t, c, q(req).kind ?? 'fabric')));
  app.get('/api/products/next-sku', (req: Req) => T(req, async (t, c) => ({ sku: await PROD.nextSku(t, c, q(req).kind === 'service' ? 'service' : 'fabric') })));
  app.post('/api/products', (req: Req) => T(req, (t, c) => PROD.saveProduct(t, c, b(req))));
  app.get('/api/products/:id', (req: Req) => T(req, (t, c) => PROD.readProduct(t, c, Number(p(req).id))));
  app.put('/api/products/:id', (req: Req) => T(req, (t, c) => PROD.saveProduct(t, c, b(req), Number(p(req).id))));
  // Products → item categories: organisation only, no account or balance.
  app.get('/api/categories', (req: Req) => T(req, (t, c) => CAT.listCategories(t, c, q(req))));
  app.get('/api/categories/blank', (req: Req) => T(req, (t, c) => CAT.blankCategory(t, c)));
  app.get('/api/categories/demo.json', async (req: Req, reply) => {
    await T(req, async (t, c) => { if (!c) fail('سجّل الدخول أولاً', 401); });
    return reply.header('content-type', 'application/json; charset=utf-8').header('content-disposition', 'attachment; filename="Daftar_Catalog_Demo_AR.json"').send(JSON.stringify(CAT.DEMO, null, 2));
  });
  app.post('/api/categories/demo', (req: Req) => T(req, (t, c) => CAT.loadDemo(t, c)));
  app.post('/api/categories', (req: Req) => T(req, (t, c) => CAT.createCategory(t, c, b(req))));
  app.get('/api/categories/:id', (req: Req) => T(req, (t, c) => CAT.readCategory(t, c, Number(p(req).id))));
  app.put('/api/categories/:id', (req: Req) => T(req, (t, c) => CAT.updateCategory(t, c, Number(p(req).id), b(req))));
  // Products → units and pricing units. Saving a unit or an item's unit profile posts nothing.
  app.get('/api/units', (req: Req) => T(req, (t, c) => UNIT.listUnits(t, c, q(req))));
  app.post('/api/units', (req: Req) => T(req, (t, c) => UNIT.createUnit(t, c, b(req))));
  app.get('/api/units/:id', (req: Req) => T(req, (t, c) => UNIT.readUnit(t, c, Number(p(req).id))));
  app.put('/api/units/:id', (req: Req) => T(req, (t, c) => UNIT.updateUnit(t, c, Number(p(req).id), b(req))));
  app.get('/api/items/:id/units', (req: Req) => T(req, (t, c) => UNIT.itemUnitProfile(t, c, Number(p(req).id))));
  app.put('/api/items/:id/units', (req: Req) => T(req, (t, c) => UNIT.saveItemUnitProfile(t, c, Number(p(req).id), b(req))));
  app.get('/api/items', (req: Req) => T(req, (t, c) => M.listItems(t, c, q(req).q ?? '', n(q(req).category))));
  app.get('/api/items/:id', (req: Req) => T(req, (t, c) => M.getItem(t, c, Number(p(req).id))));
  app.post('/api/items', (req: Req) => T(req, (t, c) => M.saveItem(t, c, b(req))));
  app.put('/api/items/:id', (req: Req) => T(req, (t, c) => M.saveItem(t, c, b(req), Number(p(req).id))));

  app.post('/api/invoices', (req: Req) => T(req, (t, c) => inv.createInvoice(t, c, b(req)), { rollback: q(req).dry_run === '1' }));
  app.get('/api/cargo', (req: Req) => T(req, (t, c) => CARGO.listCargo(t, c, {
    direction: q(req).direction, status: q(req).status, invoice_id: n(q(req).invoice_id), party_id: n(q(req).party_id),
  })));
  app.get('/api/cargo/:id', (req: Req) => T(req, (t, c) => CARGO.getCargo(t, c, Number(p(req).id))));
  app.get('/api/cargo/:id/candidates', (req: Req) => T(req, (t, c) => CARGO.listCargoCandidates(t, c, Number(p(req).id), {
    q: q(req).q, from: q(req).from, to: q(req).to, kind: q(req).kind, party_id: n(q(req).party_id),
  })));
  app.post('/api/cargo', (req: Req) => T(req, (t, c) => CARGO.createCargo(t, c, b(req))));
  app.patch('/api/cargo/:id', (req: Req) => T(req, (t, c) => CARGO.updateCargo(t, c, Number(p(req).id), b(req))));
  app.post('/api/cargo/:id/costs', (req: Req) => T(req, (t, c) => CARGO.cargoCosts(t, c, Number(p(req).id), b(req))));
  app.post('/api/cargo/:id/link', (req: Req) => T(req, (t, c) => CARGO.linkCargo(t, c, Number(p(req).id), b(req))));
  app.post('/api/cargo/:id/unlink', (req: Req) => T(req, (t, c) => CARGO.unlinkCargo(t, c, Number(p(req).id), b(req))));
  app.delete('/api/cargo/:id', (req: Req) => T(req, (t, c) => CARGO.deleteCargo(t, c, Number(p(req).id))));
  // The fabric routes are frozen. They stay so their rows keep reading and
  // reversing; every new purchase feature belongs under /api/purchasing.
  // Every purchasing document runs the same service. ?dry_run=1 computes the whole
  // posting and rolls it back, so a preview is the commit path without the commit.
  // A preview also returns the entry it would post (and any late-cost entry), read inside the rolled-back transaction.
  const PUR_T = <X>(req: Req, fn: (t: Tx, c: Ctx) => Promise<X>) => q(req).dry_run === '1'
    ? T(req, async (t, c) => {
        const { rows: [m] } = await t.query('select coalesce(max(id), 0) as id from journal_entries where company_id = $1', [c.companyId]);
        const out: any = await fn(t, c);
        const { rows } = await t.query(
          `select e.number as entry, e.description, l.line_no, d.code, d.name, l.debit::text, l.credit::text, p.name as party
           from journal_entries e join journal_lines l on l.entry_id = e.id join account_definitions d on d.account_id = l.account_id and d.valid_to is null
           left join parties p on p.id = l.party_id where e.company_id = $1 and e.id > $2 order by e.id, l.line_no`, [c.companyId, m.id]);
        return { ...out, preview: rows };
      }, { rollback: true })
    : T(req, fn);
  app.get('/api/purchasing/docs', (req: Req) => T(req, (t, c) => (Object.keys(q(req)).length ? PUR.listDocuments(t, c, q(req)) : PUR.listPurchasing(t, c))));
  app.get('/api/purchasing/shipments', (req: Req) => T(req, (t, c) => PUR.listShipments(t, c, { q: q(req).q, status: q(req).status, party_id: q(req).party_id })));
  app.get('/api/purchasing/shipments/:id', (req: Req) => T(req, (t, c) => PUR.readShipment(t, c, Number(p(req).id))));
  app.get('/api/purchasing/shipments/:id/checklist', (req: Req) => T(req, (t, c) => PUR.closeChecklist(t, c, Number(p(req).id))));
  app.post('/api/purchasing/shipments/:id/reopen', (req: Req) => T(req, (t, c) => PUR.reopenShipment(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchasing/docs/:id/reverse', (req: Req) => PUR_T(req, (t, c) => PUR.reverseInvoice(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchasing/docs/:id/reverse-application', (req: Req) => PUR_T(req, (t, c) => PUR.reverseApplication(t, c, Number(p(req).id), b(req))));
  app.get('/api/purchasing/supplier-statement', (req: Req) => T(req, (t, c) => PUR.supplierStatement(t, c, q(req) as any)));
  app.get('/api/purchasing/shipments/:id/reconciliation', (req: Req) => T(req, (t, c) => PUR.shipmentReconciliation(t, c, Number(p(req).id))));
  app.get('/api/purchasing/roll-gaps', (req: Req) => T(req, (t, c) => PUR.rollGaps(t, c, q(req))));
  app.post('/api/purchasing/rolls/reconcile', (req: Req) => PUR_T(req, (t, c) => PUR.reconcileRolls(t, c, b(req))));
  app.get('/api/purchasing/operations/:key', (req: Req) => T(req, (t, c) => PUR.operationResult(t, c, String((req.params as any).key))));
  // a page of receipts carries the metres and value of every matching receipt (the footer sums the whole list)
  app.get('/api/purchasing/receipts', (req: Req) => T(req, async (t, c) => {
    const rows = await PUR.listReceipts(t, c, q(req));
    if (!pageOf(q(req))) return rows;
    return { rows, metres: rows.reduce((s, r) => s + Number(r.metres), 0), value: rows.reduce((s, r) => s + Number(r.value), 0).toFixed(2) };
  }));
  app.post('/api/purchasing/rolls/:id/release', (req: Req) => PUR_T(req, (t, c) => PUR.releaseRoll(t, c, { ...b(req), roll_id: Number(p(req).id) })));
  app.post('/api/purchase-orders/:id/cancel-remainder', (req: Req) => T(req, (t, c) => PO.cancelRemainder(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchasing/shortages', (req: Req) => PUR_T(req, (t, c) => PUR.postShortage(t, c, b(req))));
  app.post('/api/purchasing/quantity-amendments', (req: Req) => T(req, (t, c) => PUR.amendQuantity(t, c, b(req))));
  app.get('/api/purchasing/claims', (req: Req) => T(req, (t, c) => PUR.listClaims(t, c, q(req))));
  app.post('/api/purchasing/claims', (req: Req) => PUR_T(req, (t, c) => PUR.postClaim(t, c, b(req))));
  app.post('/api/purchasing/claims/:id/settle', (req: Req) => PUR_T(req, (t, c) => PUR.settleClaim(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchasing/shipments/:id/prices', (req: Req) => T(req, (t, c) => PUR.priceSuggestions(t, c, Number(p(req).id), b(req)), { rollback: true }));
  app.post('/api/purchasing/prices/accept', (req: Req) => T(req, (t, c) => PUR.acceptPrices(t, c, b(req))));
  app.get('/api/purchasing/cash-costs/catalog', (req: Req) => T(req, (t, c) => PUR.cashCostCatalog(t, c)));
  app.post('/api/purchasing/customs', (req: Req) => PUR_T(req, (t, c) => PUR.postCustomsDeclaration(t, c, b(req))));
  app.post('/api/purchasing/cash-costs', (req: Req) => PUR_T(req, (t, c) => PUR.postCashCost(t, c, b(req))));
  // Purchase orders: planning documents with no posting (handoff file 03)
  app.get('/api/purchase-orders', (req: Req) => T(req, (t, c) => PO.listOrders(t, c, q(req))));
  app.get('/api/purchase-orders/new', (req: Req) => T(req, (t, c) => PO.blankOrder(t, c)));
  app.get('/api/purchase-orders/price', (req: Req) => T(req, (t, c) => PO.suggestPrice(t, c, q(req))));
  // what a purchase invoice fills in by itself: from the supplier's card, and per line from the item and the last invoice
  app.get('/api/purchasing/supplier-defaults', (req: Req) => T(req, (t, c) => PO.supplierDefaults(t, c, q(req))));
  app.get('/api/purchasing/line-defaults', (req: Req) => T(req, (t, c) => PO.lineDefaults(t, c, q(req))));
  app.get('/api/purchase-orders/billable', (req: Req) => T(req, (t, c) => PO.billableOrders(t, c, q(req))));
  app.get('/api/purchase-orders/:id', (req: Req) => T(req, (t, c) => PO.readOrder(t, c, Number(p(req).id))));
  app.post('/api/purchase-orders', (req: Req) => T(req, (t, c) => PO.saveOrder(t, c, b(req))));
  app.put('/api/purchase-orders/:id', (req: Req) => T(req, (t, c) => PO.saveOrder(t, c, b(req), Number(p(req).id))));
  app.delete('/api/purchase-orders/:id', (req: Req) => T(req, (t, c) => PO.deleteDraftOrder(t, c, Number(p(req).id))));
  app.post('/api/purchase-orders/:id/approve', (req: Req) => T(req, (t, c) => PO.approveOrder(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchase-orders/:id/cancel', (req: Req) => T(req, (t, c) => PO.cancelOrder(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchase-orders/:id/copy', (req: Req) => T(req, (t, c) => PO.copyOrder(t, c, Number(p(req).id))));
  app.post('/api/purchase-orders/:id/shipments', (req: Req) => T(req, (t, c) => PO.linkOrderShipment(t, c, { ...b(req), order_id: Number(p(req).id) })));
  app.post('/api/purchase-orders/:id/shipments/unlink', (req: Req) => T(req, (t, c) => PO.unlinkOrderShipment(t, c, { ...b(req), order_id: Number(p(req).id) })));
  app.get('/api/purchasing/items/:id', (req: Req) => T(req, (t, c) => PUR.snapshot(t, c, Number(p(req).id))));
  app.get('/api/purchasing/roles', (req: Req) => T(req, (t, c) => PUR.roleReadiness(t, c, q(req).date)));
  app.post('/api/purchasing/roles', (req: Req) => T(req, (t, c) => PUR.bindRole(t, c, b(req))));
  app.post('/api/purchasing/profiles', (req: Req) => T(req, (t, c) => PUR.saveProfile(t, c, b(req))));
  app.post('/api/purchasing/plans', (req: Req) => T(req, (t, c) => PUR.savePlan(t, c, b(req))));
  app.post('/api/purchasing/shipments', (req: Req) => T(req, (t, c) => PUR.openShipment(t, c, b(req))));
  app.patch('/api/purchasing/shipments/:id', (req: Req) => T(req, (t, c) => PUR.updateShipment(t, c, Number(p(req).id), b(req))));
  app.post('/api/purchasing/shipments/:id/close', (req: Req) => T(req, (t, c) => PUR.closeShipment(t, c, Number(p(req).id))));
  app.get('/api/purchasing/docs/:id', (req: Req) => T(req, (t, c) => PUR.readDocument(t, c, Number(p(req).id))));
  app.get('/api/purchasing/drafts', (req: Req) => T(req, (t, c) => PUR.listDrafts(t, c, { kind: q(req).kind, state: q(req).state })));
  app.post('/api/purchasing/drafts', (req: Req) => T(req, (t, c) => PUR.saveDraft(t, c, b(req))));
  app.post('/api/purchasing/drafts/:id/state', (req: Req) => T(req, (t, c) => PUR.moveDraft(t, c, Number(p(req).id), b(req).state)));
  app.post('/api/purchasing/drafts/:id/post', (req: Req) => PUR_T(req, (t, c) => PUR.postDraft(t, c, Number(p(req).id))));
  app.post('/api/purchasing/drafts/:id/approve-post', (req: Req) => PUR_T(req, (t, c) => PUR.approveAndPostDraft(t, c, Number(p(req).id))));
  app.delete('/api/purchasing/drafts/:id', (req: Req) => T(req, (t, c) => PUR.deleteDraft(t, c, Number(p(req).id))));
  app.get('/api/purchasing/unallocated', (req: Req) => T(req, (t, c) => PUR.listUnallocated(t, c)));
  app.post('/api/purchasing/unallocated/reclass', (req: Req) => PUR_T(req, (t, c) => PUR.reclassUnallocated(t, c, b(req))));
  app.post('/api/purchasing/invoices', (req: Req) => PUR_T(req, (t, c) => PUR.postInvoice(t, c, b(req))));
  app.post('/api/purchasing/allocations/compare', (req: Req) => T(req, (t, c) => PUR.compareAllocations(t, c, b(req)), { rollback: true }));
  app.get('/api/purchasing/shipments/:id/residues', (req: Req) => T(req, (t, c) => PUR.shipmentResidues(t, c, Number(p(req).id))));
  app.post('/api/purchasing/shipments/:id/residues/expense', (req: Req) => PUR_T(req, (t, c) => PUR.expenseResidues(t, c, { ...b(req), shipment_id: Number(p(req).id) })));
  app.post('/api/purchasing/allocations/:id/discard', (req: Req) => PUR_T(req, (t, c) => PUR.discardAllocation(t, c, Number(p(req).id))));
  app.post('/api/purchasing/allocations/draft', (req: Req) => PUR_T(req, (t, c) => PUR.draftAllocation(t, c, b(req))));
  app.post('/api/purchasing/allocations', (req: Req) => PUR_T(req, (t, c) => PUR.approveAndReceive(t, c, b(req))));
  app.post('/api/purchasing/receipts', (req: Req) => PUR_T(req, (t, c) => PUR.postReceipt(t, c, b(req))));
  app.post('/api/purchasing/grni-matches', (req: Req) => PUR_T(req, (t, c) => PUR.matchGrni(t, c, b(req))));
  app.post('/api/purchasing/issues', (req: Req) => PUR_T(req, (t, c) => PUR.postIssue(t, c, b(req))));
  app.post('/api/purchasing/returns', (req: Req) => PUR_T(req, (t, c) => PUR.postReturn(t, c, b(req))));
  app.get('/api/purchasing/returns/basis', (req: Req) => T(req, (t, c) => PUR.returnBasis(t, c, q(req) as any)));
  app.get('/api/purchasing/invoices/:id/balance', (req: Req) => T(req, (t, c) => PUR.correctionBalance(t, c, Number(p(req).id))));
  app.post('/api/purchasing/transfers', (req: Req) => PUR_T(req, (t, c) => PUR.postTransfer(t, c, b(req))));
  // stock transfer documents (2026-11-19)
  app.get('/api/stock-transfers', (req: Req) => T(req, (t, c) => STR.listTransfers(t, c, q(req))));
  app.get('/api/stock-transfers/stock/:id', (req: Req) => T(req, (t, c) => STR.warehouseStock(t, c, Number(p(req).id))));
  app.get('/api/stock-transfers/:id', (req: Req) => T(req, (t, c) => STR.readTransfer(t, c, Number(p(req).id))));
  app.post('/api/stock-transfers', (req: Req) => PUR_T(req, (t, c) => STR.saveTransfer(t, c, b(req))));
  app.put('/api/stock-transfers/:id', (req: Req) => PUR_T(req, (t, c) => STR.saveTransfer(t, c, b(req), Number(p(req).id))));
  app.post('/api/stock-transfers/:id/send', (req: Req) => PUR_T(req, (t, c) => STR.sendTransfer(t, c, Number(p(req).id), b(req))));
  app.post('/api/stock-transfers/:id/receive', (req: Req) => PUR_T(req, (t, c) => STR.receiveTransfer(t, c, Number(p(req).id), b(req))));
  app.post('/api/stock-transfers/:id/cancel', (req: Req) => PUR_T(req, (t, c) => STR.cancelTransfer(t, c, Number(p(req).id))));
  app.get('/api/stock-counts', (req: Req) => T(req, (t, c) => SCN.listCounts(t, c, q(req))));
  app.get('/api/stock-counts/sheet/:id', (req: Req) => T(req, (t, c) => SCN.countSheet(t, c, Number(p(req).id))));
  app.get('/api/stock-counts/:id', (req: Req) => T(req, (t, c) => SCN.readCount(t, c, Number(p(req).id))));
  app.post('/api/stock-counts', (req: Req) => PUR_T(req, (t, c) => SCN.saveCount(t, c, b(req))));
  app.put('/api/stock-counts/:id', (req: Req) => PUR_T(req, (t, c) => SCN.saveCount(t, c, b(req), Number(p(req).id))));
  app.post('/api/stock-counts/:id/post', (req: Req) => PUR_T(req, (t, c) => SCN.postCount(t, c, Number(p(req).id))));
  app.post('/api/stock-counts/:id/cancel', (req: Req) => PUR_T(req, (t, c) => SCN.cancelCount(t, c, Number(p(req).id))));
  app.post('/api/purchasing/writedowns', (req: Req) => PUR_T(req, (t, c) => PUR.postWriteDown(t, c, b(req))));
  app.get('/api/purchasing/rolls', (req: Req) => T(req, (t, c) => PUR.listRolls(t, c, {
    item_id: n(q(req).item_id), shipment_id: n(q(req).shipment_id), status: q(req).status,
  })));
  app.post('/api/purchasing/rolls/:id/status', (req: Req) => T(req, (t, c) => PUR.setRollStatus(t, c, { ...b(req), roll_id: Number(p(req).id) })));
  app.post('/api/purchasing/rolls/:id/cut', (req: Req) => PUR_T(req, (t, c) => PUR.cutRoll(t, c, { ...b(req), roll_id: Number(p(req).id) })));
  app.post('/api/purchasing/rolls/:id/adjust', (req: Req) => PUR_T(req, (t, c) => PUR.adjustRoll(t, c, { ...b(req), roll_id: Number(p(req).id) })));
  app.post('/api/purchasing/cards', (req: Req) => PUR_T(req, (t, c) => PUR.setCard(t, c, b(req))));
  app.post('/api/purchasing/recalculate', (req: Req) => PUR_T(req, (t, c) => PUR.recalculateCost(t, c, b(req))));
  app.post('/api/purchasing/advances', (req: Req) => PUR_T(req, (t, c) => PUR.postAdvance(t, c, b(req))));
  app.post('/api/purchasing/advances/apply', (req: Req) => PUR_T(req, (t, c) => PUR.applyAdvance(t, c, b(req))));
  app.post('/api/purchasing/payments', (req: Req) => PUR_T(req, (t, c) => PUR.postPayment(t, c, b(req))));
  app.post('/api/purchasing/payments/batch', (req: Req) => PUR_T(req, (t, c) => PUR.payMany(t, c, b(req))));
  app.post('/api/purchasing/bank-funding', (req: Req) => PUR_T(req, (t, c) => PUR.fundForeignBank(t, c, b(req))));
  app.get('/api/purchasing/revaluations/currencies', (req: Req) => T(req, (t, c) => PUR.revaluationCurrencies(t, c)));
  app.post('/api/purchasing/revaluations', (req: Req) => PUR_T(req, (t, c) => PUR.revalueCurrency(t, c, b(req))));
  app.get('/api/purchasing/lots', (req: Req) => T(req, (t, c) => PUR.listLots(t, c, {
    party_id: n(q(req).party_id), kind: q(req).kind, currency: q(req).currency,
  })));
  app.get('/api/purchasing/statement', (req: Req) => T(req, (t, c) => PUR.asOfStatement(t, c, {
    party_id: n(q(req).party_id) ?? 0, date: q(req).date ?? '', currency: q(req).currency,
  })));
  app.get('/api/purchasing/reports', (req: Req) => T(req, (t, c) => PUR.purchasingReports(t, c, {
    date: q(req).date, item_id: n(q(req).item_id), party_id: n(q(req).party_id),
  })));
  app.get('/api/purchasing/tax-files', (req: Req) => T(req, (t, c) => PUR.listTaxFiles(t, c)));
  app.post('/api/purchasing/tax-files', (req: Req) => T(req, (t, c) => PUR.saveTaxFile(t, c, b(req))));
  app.post('/api/purchasing/tax-files/:id/approve', (req: Req) => T(req, (t, c) => PUR.approveTaxFile(t, c, Number(p(req).id))));
  app.post('/api/purchasing/notes', (req: Req) => PUR_T(req, (t, c) => PUR.postSupplierNote(t, c, b(req))));
  app.post('/api/purchasing/credits/collect', (req: Req) => PUR_T(req, (t, c) => PUR.collectCreditLot(t, c, b(req))));
  app.post('/api/purchasing/offsets', (req: Req) => PUR_T(req, (t, c) => PUR.offsetLots(t, c, b(req))));
  app.post('/api/purchasing/advances/cancel', (req: Req) => PUR_T(req, (t, c) => PUR.cancelAdvance(t, c, b(req))));
  app.post('/api/purchasing/settlements', (req: Req) => PUR_T(req, (t, c) => PUR.postSettlement(t, c, b(req))));
  app.get('/api/sales/docs', (req: Req) => T(req, (t, c) => SAL.listSales(t, c)));
  // every open receivable of a customer: the sales cycle's and the invoice screen's credit sales
  app.get('/api/sales/open', (req: Req) => T(req, async (t, c) => [
    ...(await SAL.openReceivables(t, c, Number(q(req).party_id))).map((r: any) => ({ ...r, source: 'sales', key: `sales:${r.document_id}` })),
    ...(await inv.openInvoiceReceivables(t, c, Number(q(req).party_id))).map((r: any) => ({ ...r, source: 'invoice', key: `invoice:${r.invoice_id}`, document_id: null, currency: 'SAR' })),
  ]));
  app.post('/api/sales/billing-check', (req: Req) => T(req, async (t, c) => {
    const body = b(req);
    const { rows: [party] } = body.party_id
      ? await t.query('select billing from parties where id = $1 and company_id = $2', [body.party_id, c.companyId])
      : { rows: [null] };
    return SAL.previewBilling(party?.billing ?? body.billing ?? {}, body);
  }));
  app.post('/api/sales/plan', (req: Req) => T(req, (t, c) => SAL.savePlan(t, c, b(req))));
  app.post('/api/sales/reservations', (req: Req) => T(req, (t, c) => SAL.reserve(t, c, b(req))));
  app.post('/api/sales/reservations/release', (req: Req) => T(req, (t, c) => SAL.release(t, c, b(req))));
  app.post('/api/sales/dispatch', (req: Req) => T(req, (t, c) => SAL.dispatchOwned(t, c, b(req))));
  app.post('/api/sales/sale', (req: Req) => T(req, (t, c) => SAL.postSale(t, c, b(req))));
  app.post('/api/sales/advance', (req: Req) => T(req, (t, c) => SAL.postAdvance(t, c, b(req))));
  app.post('/api/sales/apply-advance', (req: Req) => T(req, (t, c) => SAL.applyAdvance(t, c, b(req))));
  app.post('/api/sales/collect', (req: Req) => PUR_T(req, (t, c) => SAL.collect(t, c, b(req))));
  app.post('/api/invoices/:id/collect', (req: Req) => PUR_T(req, (t, c) => inv.collectInvoice(t, c, Number(p(req).id), b(req))));
  app.post('/api/sales/payments/:id/confirm', (req: Req) => T(req, (t, c) => SAL.confirmPayment(t, c, Number(p(req).id), b(req))));
  app.post('/api/sales/settle', (req: Req) => T(req, (t, c) => SAL.settleProvider(t, c, b(req))));
  app.post('/api/sales/credit-note', (req: Req) => T(req, (t, c) => SAL.creditNote(t, c, b(req))));
  app.post('/api/sales/return', (req: Req) => T(req, (t, c) => SAL.receiveReturn(t, c, b(req))));

  // ---------------------------------------------------------------- sales additions (handoff 2026-10-21, files 01–04)
  // ?dry_run=1 on a posting route runs the same handler in a rolled-back transaction and returns the entry it would make
  const SAL_T = <X>(req: Req, fn: (t: Tx, c: Ctx) => Promise<X>) => PUR_T(req, fn);
  const id = (req: FastifyRequest) => Number(p(req).id);
  app.get('/api/sales/settings', (req: Req) => T(req, (t, c) => SCOM.readSalesSettings(t, c)));
  app.get('/api/sales/options', (req: Req) => T(req, (t, c) => SCOM.salesOptions(t, c, q(req).date)));
  app.put('/api/sales/settings', (req: Req) => T(req, (t, c) => SCOM.saveSalesSettings(t, c, b(req))));
  app.post('/api/sales/settings/roles', (req: Req) => T(req, (t, c) => SCOM.bindSalesRole(t, c, b(req))));
  app.get('/api/sales/drafts', (req: Req) => T(req, (t, c) => SCOM.listDrafts(t, c, q(req).kind)));
  app.get('/api/sales/drafts/:id', (req: Req) => T(req, (t, c) => SCOM.readDraft(t, c, id(req))));
  app.post('/api/sales/drafts', (req: Req) => T(req, (t, c) => SCOM.saveDraft(t, c, b(req))));
  app.delete('/api/sales/drafts/:id', (req: Req) => T(req, (t, c) => SCOM.deleteDraft(t, c, id(req))));
  app.get('/api/sales/operations/:key', (req: Req) => T(req, (t, c) => SFIN.salesOperation(t, c, String((req.params as any).key))));
  // customers
  app.get('/api/sales/customers', (req: Req) => T(req, (t, c) => SCOM.listCustomers(t, c, q(req))));
  app.get('/api/sales/customers/options', (req: Req) => T(req, (t, c) => SCOM.customerOptions(t, c)));
  app.post('/api/sales/customers/preview', (req: Req) => T(req, (t, c) => SCOM.previewCustomer(t, c, b(req), n(b(req).id)), { rollback: true }));
  app.post('/api/sales/customers', (req: Req) => T(req, (t, c) => SCOM.saveCustomer(t, c, b(req))));
  app.get('/api/sales/customers/:id', (req: Req) => T(req, (t, c) => SCOM.readCustomer(t, c, id(req))));
  app.put('/api/sales/customers/:id', (req: Req) => T(req, (t, c) => SCOM.saveCustomer(t, c, b(req), id(req))));
  app.post('/api/sales/customers/:id/status', (req: Req) => T(req, (t, c) => SCOM.setCustomerStatus(t, c, id(req), b(req))));
  app.delete('/api/sales/customers/:id', (req: Req) => T(req, (t, c) => SCOM.deleteCustomer(t, c, id(req))));
  app.get('/api/sales/customers/:id/statement', (req: Req) => T(req, (t, c) => SFIN.customerStatement(t, c, { ...q(req), party_id: id(req) })));
  app.get('/api/sales/customers/:id/sources', (req: Req) => T(req, (t, c) => SFIN.customerSources(t, c, id(req))));
  app.get('/api/sales/open-invoices', (req: Req) => T(req, (t, c) => SFIN.openInvoices(t, c, q(req))));
  app.get('/api/sales/credit-check', (req: Req) => T(req, (t, c) => SCOM.creditCheck(t, c, q(req))));
  // price lists
  app.get('/api/sales/price-lists', (req: Req) => T(req, (t, c) => SCOM.listPriceLists(t, c, q(req))));
  app.post('/api/sales/price-lists', (req: Req) => T(req, (t, c) => SCOM.savePriceList(t, c, b(req))));
  app.get('/api/sales/price-lists/:id', (req: Req) => T(req, (t, c) => SCOM.readPriceList(t, c, id(req))));
  app.put('/api/sales/price-lists/:id', (req: Req) => T(req, (t, c) => SCOM.savePriceList(t, c, b(req), id(req))));
  app.post('/api/sales/price-lists/:id/approve', (req: Req) => T(req, (t, c) => SCOM.approvePriceList(t, c, id(req))));
  app.post('/api/sales/price-lists/:id/version', (req: Req) => T(req, (t, c) => SCOM.newPriceVersion(t, c, id(req), b(req))));
  app.post('/api/sales/price-lists/:id/stop', (req: Req) => T(req, (t, c) => SCOM.stopPriceList(t, c, id(req), b(req))));
  app.get('/api/sales/price-suggest', (req: Req) => T(req, (t, c) => SCOM.suggestPrice(t, c, q(req))));
  // quotes
  app.get('/api/sales/quotes', (req: Req) => T(req, (t, c) => SCOM.listQuotes(t, c, q(req))));
  app.post('/api/sales/quotes/preview', (req: Req) => T(req, (t, c) => SCOM.previewQuote(t, c, b(req)), { rollback: true }));
  app.post('/api/sales/lines/preview', (req: Req) => T(req, (t, c) => SCOM.previewLines(t, c, b(req)), { rollback: true }));
  app.post('/api/sales/quotes', (req: Req) => T(req, (t, c) => SCOM.saveQuote(t, c, b(req))));
  app.get('/api/sales/quotes/:id', (req: Req) => T(req, (t, c) => SCOM.readQuote(t, c, id(req))));
  app.get('/api/sales/quotes/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, async (t, c) => {
      const q = await SCOM.quotePrint(t, c, id(req));
      const co = await M.getCompany(t, c);
      return { pdf: await htmlToPdf(quoteHtml(q, co), co.paper), name: `quote-${q.reference}.pdf` };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  app.put('/api/sales/quotes/:id', (req: Req) => T(req, (t, c) => SCOM.saveQuote(t, c, b(req), id(req))));
  app.post('/api/sales/quotes/:id/decision', (req: Req) => T(req, (t, c) => SCOM.quoteDecision(t, c, id(req), b(req))));
  app.post('/api/sales/quotes/:id/revise', (req: Req) => T(req, (t, c) => SCOM.reviseQuote(t, c, id(req), b(req))));
  app.post('/api/sales/quotes/:id/cancel-remainder', (req: Req) => T(req, (t, c) => SCOM.cancelQuoteRemainder(t, c, id(req), b(req))));
  app.post('/api/sales/quotes/:id/copy', (req: Req) => T(req, (t, c) => SCOM.copyQuote(t, c, id(req))));
  app.post('/api/sales/quotes/:id/convert', (req: Req) => T(req, (t, c) => SCOM.convertQuote(t, c, id(req), b(req))));
  // orders and commercial exceptions
  app.get('/api/sales/orders', (req: Req) => T(req, (t, c) => SCOM.listOrders(t, c, q(req))));
  app.post('/api/sales/orders/preview', (req: Req) => T(req, (t, c) => SCOM.previewOrder(t, c, b(req)), { rollback: true }));
  app.post('/api/sales/orders', (req: Req) => T(req, (t, c) => SCOM.saveOrder(t, c, b(req))));
  app.get('/api/sales/orders/:id', (req: Req) => T(req, (t, c) => SCOM.readOrder(t, c, id(req))));
  app.put('/api/sales/orders/:id', (req: Req) => T(req, (t, c) => SCOM.saveOrder(t, c, b(req), id(req))));
  app.post('/api/sales/orders/:id/submit', (req: Req) => T(req, (t, c) => SCOM.submitOrder(t, c, id(req))));
  app.post('/api/sales/orders/:id/approve', (req: Req) => T(req, (t, c) => SCOM.approveOrder(t, c, id(req), b(req))));
  app.post('/api/sales/orders/:id/reject', (req: Req) => T(req, (t, c) => SCOM.rejectOrder(t, c, id(req), b(req))));
  app.post('/api/sales/orders/:id/revise', (req: Req) => T(req, (t, c) => SCOM.reviseOrder(t, c, id(req), b(req))));
  app.post('/api/sales/orders/:id/cancel-remainder', (req: Req) => SAL_T(req, (t, c) => SCOM.cancelOrderRemainder(t, c, id(req), b(req))));
  app.post('/api/sales/orders/:id/release-conversion', (req: Req) => T(req, (t, c) => SCOM.releaseConversion(t, c, id(req), b(req))));
  app.get('/api/sales/exceptions', (req: Req) => T(req, (t, c) => SCOM.listExceptions(t, c, q(req))));
  app.post('/api/sales/exceptions', (req: Req) => T(req, (t, c) => SCOM.requestException(t, c, b(req))));
  app.post('/api/sales/exceptions/:id/decide', (req: Req) => T(req, (t, c) => SCOM.decideException(t, c, id(req), b(req))));
  // representatives and commission plans
  app.get('/api/sales/reps', (req: Req) => T(req, (t, c) => SCOM.listReps(t, c, q(req))));
  app.post('/api/sales/reps', (req: Req) => T(req, (t, c) => SCOM.saveRep(t, c, b(req))));
  app.get('/api/sales/reps/:id', (req: Req) => T(req, (t, c) => SCOM.readRep(t, c, id(req))));
  app.put('/api/sales/reps/:id', (req: Req) => T(req, (t, c) => SCOM.saveRep(t, c, b(req), id(req))));
  app.post('/api/sales/reps/:id/status', (req: Req) => T(req, (t, c) => SCOM.setRepStatus(t, c, id(req), b(req))));
  app.get('/api/sales/reps/:id/custody', (req: Req) => T(req, (t, c) => SFIN.custodyStatement(t, c, id(req))));
  app.get('/api/sales/reps/:id/commission', (req: Req) => T(req, (t, c) => SFIN.commissionState(t, c, id(req))));
  app.get('/api/sales/plans', (req: Req) => T(req, (t, c) => SCOM.listPlans(t, c)));
  app.post('/api/sales/plans', (req: Req) => T(req, (t, c) => SCOM.savePlan(t, c, b(req))));
  app.put('/api/sales/plans/:id', (req: Req) => T(req, (t, c) => SCOM.savePlan(t, c, b(req), id(req))));
  app.post('/api/sales/plans/:id/approve', (req: Req) => T(req, (t, c) => SCOM.approvePlan(t, c, id(req))));
  app.post('/api/sales/plans/:id/version', (req: Req) => T(req, (t, c) => SCOM.newPlanVersion(t, c, id(req), b(req))));
  // fulfilment
  app.get('/api/sales/availability', (req: Req) => T(req, (t, c) => SFUL.availability(t, c, q(req))));
  app.get('/api/sales/suggest-rolls', (req: Req) => T(req, (t, c) => SFUL.suggestRolls(t, c, q(req))));
  app.get('/api/sales/reservations', (req: Req) => T(req, (t, c) => SFUL.listReservations(t, c, q(req))));
  app.post('/api/sales/reservations/new', (req: Req) => SAL_T(req, (t, c) => SFUL.reserve(t, c, b(req))));
  app.get('/api/sales/reservations/:id', (req: Req) => T(req, (t, c) => SFUL.readReservation(t, c, id(req))));
  app.post('/api/sales/reservations/:id/release', (req: Req) => SAL_T(req, (t, c) => SFUL.releaseReservation(t, c, id(req), b(req))));
  app.get('/api/sales/dispatches', (req: Req) => T(req, (t, c) => SFUL.listDispatches(t, c, q(req))));
  app.post('/api/sales/dispatches', (req: Req) => SAL_T(req, (t, c) => SFUL.createDispatch(t, c, b(req))));
  app.get('/api/sales/dispatches/:id', (req: Req) => T(req, (t, c) => SFUL.readDispatch(t, c, id(req))));
  app.post('/api/sales/dispatches/:id/return', (req: Req) => SAL_T(req, (t, c) => SFUL.returnUndelivered(t, c, id(req), b(req))));
  app.get('/api/sales/deliveries', (req: Req) => T(req, (t, c) => SFUL.listDeliveries(t, c, q(req))));
  app.post('/api/sales/deliveries', (req: Req) => SAL_T(req, (t, c) => SFUL.confirmDelivery(t, c, b(req))));
  app.get('/api/sales/deliveries/:id', (req: Req) => T(req, (t, c) => SFUL.readDelivery(t, c, id(req))));
  app.get('/api/sales/returns', (req: Req) => T(req, (t, c) => SFUL.listReturns(t, c, q(req))));
  app.post('/api/sales/returns', (req: Req) => SAL_T(req, (t, c) => SFUL.receiveReturn(t, c, b(req))));
  app.get('/api/sales/returns/:id', (req: Req) => T(req, (t, c) => SFUL.readReturn(t, c, id(req))));
  app.get('/api/sales/returnable', (req: Req) => T(req, (t, c) => SFUL.returnableExits(t, c, q(req))));
  app.get('/api/sales/samples', (req: Req) => T(req, (t, c) => SFUL.listSamples(t, c)));
  app.post('/api/sales/samples', (req: Req) => SAL_T(req, (t, c) => SFUL.postSample(t, c, b(req))));
  app.get('/api/sales/samples/:id', (req: Req) => T(req, (t, c) => SFUL.readSample(t, c, id(req))));
  // finance
  app.get('/api/sales/invoices', (req: Req) => T(req, (t, c) => SFIN.listInvoices(t, c, q(req))));
  app.post('/api/sales/invoices', (req: Req) => SAL_T(req, (t, c) => SFIN.postInvoice(t, c, b(req))));
  app.get('/api/sales/invoices/:id', (req: Req) => T(req, (t, c) => SFIN.readInvoice(t, c, id(req))));
  app.post('/api/sales/invoices/:id/cancel', (req: Req) => SAL_T(req, (t, c) => SFIN.cancelInvoice(t, c, id(req), b(req))));
  app.get('/api/sales/invoices/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, async (t, c) => {
      const i = await SFIN.invoicePrint(t, c, id(req));
      const co = await M.getCompany(t, c);
      return { pdf: await htmlToPdf(await invoiceHtml(i, co, await BRAND.active(t, c)), co.paper), name: `sale-${i.number}.pdf` };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  app.get('/api/sales/notes', (req: Req) => T(req, (t, c) => SFIN.listNotes(t, c, q(req))));
  app.post('/api/sales/notes', (req: Req) => SAL_T(req, (t, c) => SFIN.postNote(t, c, b(req))));
  app.get('/api/sales/notes/:id', (req: Req) => T(req, (t, c) => SFIN.readNote(t, c, id(req))));
  app.get('/api/sales/notes/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, async (t, c) => {
      const i = await SFIN.notePrint(t, c, id(req));
      const co = await M.getCompany(t, c);
      return { pdf: await htmlToPdf(await invoiceHtml(i, co, await BRAND.active(t, c)), co.paper), name: `${i.notice}-note-${i.number}.pdf` };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  app.post('/api/sales/credits/apply', (req: Req) => SAL_T(req, (t, c) => SFIN.applyCredit(t, c, b(req))));
  app.post('/api/sales/refunds', (req: Req) => SAL_T(req, (t, c) => SFIN.refundCustomer(t, c, b(req))));
  app.get('/api/sales/advances', (req: Req) => T(req, (t, c) => SFIN.listAdvances(t, c, q(req))));
  app.post('/api/sales/advances/receive', (req: Req) => SAL_T(req, (t, c) => SFIN.receiveAdvance(t, c, b(req))));
  app.post('/api/sales/advances/request', (req: Req) => T(req, (t, c) => SFIN.requestAdvance(t, c, b(req))));
  app.post('/api/sales/advances/apply', (req: Req) => SAL_T(req, (t, c) => SAL.applyAdvance(t, c, { ...b(req), split: b(req).split ?? 'auto' })));
  app.get('/api/sales/receipts', (req: Req) => T(req, (t, c) => SFIN.listReceipts(t, c, q(req))));
  app.post('/api/sales/receipts/reverse', (req: Req) => SAL_T(req, (t, c) => SFIN.reverseReceipt(t, c, b(req))));
  app.post('/api/sales/receipts/:id/void', (req: Req) => SAL_T(req, (t, c) => SFIN.voidReceipt(t, c, id(req), b(req))));
  app.get('/api/sales/receipts/:id', (req: Req) => T(req, (t, c) => SFIN.readReceipt(t, c, id(req))));
  app.post('/api/sales/receipts/:id/replace', (req: Req) => SAL_T(req, (t, c) => SFIN.replaceReceipt(t, c, id(req), b(req))));
  app.get('/api/sales/receipts/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, async (t, c) => {
      const v = await SFIN.receiptPrint(t, c, id(req));
      const co = await M.getCompany(t, c);
      return { pdf: await htmlToPdf(voucherHtml(v, co), 'A4'), name: `receipt-${v.number}.pdf` };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  app.post('/api/sales/custody', (req: Req) => SAL_T(req, (t, c) => SFIN.depositCustody(t, c, b(req))));
  // fix ledger B12–B16: read-only stock and roll screens, and the payment-provider settlement
  app.get('/api/stock/rolls', (req: Req) => T(req, (t, c) => SREP.rollRegister(t, c, q(req))));
  app.get('/api/stock/rolls/:id', (req: Req) => T(req, (t, c) => SREP.rollCard(t, c, id(req))));
  app.get('/api/stock/roll-balances', (req: Req) => T(req, (t, c) => SREP.rollBalances(t, c, q(req))));
  app.get('/api/stock/cost-sources', (req: Req) => T(req, (t, c) => SREP.costSources(t, c, q(req))));
  // تهيئة الشركة (2026-11-20): checklist, quick start, Excel templates and imports with a dry run first
  app.get('/api/onboarding', (req: Req) => T(req, (t, c) => ONB.status(t, c)));
  app.get('/api/opening-balances/meta', (req: Req) => T(req, (t, c) => ONB.openingMeta(t, c)));
  app.post('/api/onboarding/quick-start', (req: Req) => T(req, (t, c) => ONB.quickStart(t, c, b(req))));
  app.get('/api/onboarding/template', (req: Req) => T(req, (t, c) => ONB.template(t, c, q(req).kind)));
  app.post('/api/onboarding/import', (req: Req) => T(req, (t, c) => ONB.importFile(t, c, { ...b(req), dry_run: q(req).dry_run === '1' }), { rollback: q(req).dry_run === '1' }));
  app.post('/api/onboarding/entry', (req: Req) => T(req, (t, c) => ONB.importRows(t, c, { ...b(req), dry_run: q(req).dry_run === '1' }), { rollback: q(req).dry_run === '1' }));
  app.get('/api/stock/valuation', (req: Req) => T(req, (t, c) => SREP.stockValuation(t, c, q(req))));
  app.get('/api/sales/docs/:id', (req: Req) => T(req, (t, c) => SFIN.readSalesDoc(t, c, id(req))));
  app.get('/api/sales/provider-rights', (req: Req) => T(req, (t, c) => SREP.providerRights(t, c, q(req))));
  app.post('/api/sales/card-settlements', (req: Req) => SAL_T(req, (t, c) => SFIN.settleCards(t, c, b(req))));
  app.get('/api/sales/commissions/preview', (req: Req) => T(req, (t, c) => SFIN.previewCommission(t, c, q(req))));
  app.post('/api/sales/commissions/accrue', (req: Req) => SAL_T(req, (t, c) => SFIN.accrueCommission(t, c, b(req))));
  app.post('/api/sales/commissions/pay', (req: Req) => SAL_T(req, (t, c) => SFIN.payCommission(t, c, b(req))));
  app.get('/api/sales/ecl/scope', (req: Req) => T(req, (t, c) => SFIN.eclScope(t, c, q(req))));
  app.post('/api/sales/ecl', (req: Req) => SAL_T(req, (t, c) => SFIN.assessEcl(t, c, b(req))));
  app.get('/api/sales/writeoffs', (req: Req) => T(req, (t, c) => SFIN.listWriteoffs(t, c, q(req))));
  app.post('/api/sales/writeoffs', (req: Req) => SAL_T(req, (t, c) => SFIN.writeOff(t, c, b(req))));
  app.post('/api/sales/writeoffs/recover', (req: Req) => SAL_T(req, (t, c) => SFIN.recoverWrittenOff(t, c, b(req))));
  app.get('/api/sales/tax-documents', (req: Req) => T(req, (t, c) => SFIN.listTaxDocuments(t, c, q(req))));
  app.post('/api/sales/tax-documents/:id/validate', (req: Req) => T(req, (t, c) => SFIN.validateTaxDocument(t, c, id(req))));
  app.post('/api/sales/tax-documents/:id/submit', (req: Req) => T(req, (t, c) => EINV.submit(t, c, id(req))));
  app.get('/api/sales/tax-documents/:id/xml', async (req: Req, reply) => {
    const x = await T(req, (t, c) => EINV.xmlOf(t, c, id(req)));
    return reply.type('application/xml; charset=utf-8').header('content-disposition', `attachment; filename="${x.uuid}.xml"`).send(x.xml);
  });
  app.get('/api/einvoice/status', (req: Req) => T(req, (t, c) => EINV.status(t, c)));
  app.post('/api/einvoice/connect', (req: Req) => T(req, (t, c) => EINV.connect(t, c, b(req))));
  app.get('/api/invoices', (req: Req) => T(req, (t, c) => inv.listInvoices(t, c, { kind: INV_KINDS.includes(q(req).kind ?? '') ? q(req).kind as InvoiceKind : undefined,
    from: q(req).from, to: q(req).to, party_id: n(q(req).party_id), branch_id: n(q(req).branch_id) })));
  app.get('/api/invoices/:kind/nav', (req: Req) => T(req, (t, c) => inv.invoiceNav(t, c, p(req).kind as InvoiceKind)));
  app.get('/api/invoices/:kind/:number', (req: Req) => T(req, (t, c) => inv.findInvoice(t, c, p(req).kind as InvoiceKind, Number(p(req).number))));
  const invoicePdf = async (t: Tx, c: Ctx, id: number) => {
    const i = await inv.getInvoice(t, c, id);
    const co = await M.getCompany(t, c);
    return { pdf: await htmlToPdf(await invoiceHtml(i, co, await BRAND.active(t, c)), co.paper), name: `${i.kind}-${i.number}.pdf` };
  };
  app.get('/api/invoices/id/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, (t, c) => invoicePdf(t, c, Number(p(req).id)));
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  app.post('/api/invoices/id/:id/share', (req: Req) => T(req, async (t, c) => {
    const token = P.newToken('s_');
    const i = await inv.getInvoice(t, c, Number(p(req).id));
    await t.query(`insert into invoice_shares(token_hash, company_id, invoice_id, branch_id, expires_at) values ($1,$2,$3,$4, now() + interval '30 days')`, [P.sha256(token), c.companyId, i.id, i.branch_id]);
    await t.query(`insert into send_log(company_id, invoice_id, branch_id, channel, recipient, status, user_name) values ($1,$2,$3,'link','-','created',$4)`, [c.companyId, i.id, i.branch_id, c.userName]);
    return { url: `${env.webOrigin}/s/${c.companyId}.${token}` };
  }));
  // public: only the holder of the link sees this one invoice
  app.get('/s/:token', async (req, reply) => {
    const [cid, token] = String(p(req).token).split('.');
    const companyId = Number(cid);
    if (!companyId || !token) return reply.status(404).send('الرابط غير صالح');
    const out = await tx({ companyId, branchScope: 'all' }, async (t) => {
      const { rows: [s] } = await t.query('select invoice_id from invoice_shares where token_hash = $1 and expires_at > now()', [P.sha256(token)]);
      if (!s) return null;
      const c: Ctx = { userId: 0, userName: 'رابط مشاركة', companyId, role: 'manager', branchId: null, via: 'system' };
      return invoicePdf(t, c, s.invoice_id);
    });
    if (!out) return reply.status(404).send('الرابط غير صالح أو منتهي');
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${out.name}"`).send(out.pdf);
  });

  app.post('/api/vouchers', (req: Req) => T(req, (t, c) => vch.createVoucher(t, c, b(req)), { rollback: q(req).dry_run === '1' }));
  app.get('/api/vouchers', (req: Req) => T(req, (t, c) => vch.listVouchers(t, c, { kind: (q(req).kind || undefined) as VoucherKind, from: q(req).from, to: q(req).to, branch_id: n(q(req).branch_id), page: q(req).page, page_size: q(req).page_size })));
  app.get('/api/vouchers/:kind/nav', (req: Req) => T(req, (t, c) => vch.voucherNav(t, c, p(req).kind as VoucherKind)));
  app.get('/api/vouchers/:kind/:number', (req: Req) => T(req, (t, c) => vch.findVoucher(t, c, p(req).kind as VoucherKind, Number(p(req).number))));
  app.post('/api/vouchers/id/:id/void', (req: Req) => T(req, (t, c) => vch.voidVoucher(t, c, Number(p(req).id), b(req).reason, b(req).date)));
  app.get('/api/vouchers/id/:id/pdf', async (req: Req, reply) => {
    const { pdf, name } = await T(req, async (t, c) => {
      const v = await vch.getVoucher(t, c, Number(p(req).id));
      const co = await M.getCompany(t, c);
      return { pdf: await htmlToPdf(voucherHtml(v, co), 'A4'), name: `${v.kind}-${v.number}.pdf` };
    });
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${name}"`).send(pdf);
  });
  const tr = (req: FastifyRequest) => ({ from: q(req).from, to: q(req).to, branch_id: n(q(req).branch_id) ?? null });
  app.get('/api/reports/dashboard', (req: Req) => T(req, (t, c) => TR.dashboard(t, c, tr(req))));
  app.get('/api/reports/vat', (req: Req) => T(req, (t, c) => TR.vatReport(t, c, { ...tr(req), carried: q(req).carried, correction: q(req).correction })));
  app.get('/api/reports/aging', (req: Req) => T(req, async (t, c) => {
    const x = q(req), out = await TR.agingReport(t, c, { kind: x.kind, date: x.date, branch_id: x.branch_id ? Number(x.branch_id) : null,
      detail: x.detail === '1', compare: x.compare || null, periods: n(x.periods) ?? null });
    // «المتأخر فقط», the party kind of the combined report and «المبلغ» (a balance at least this much) filter the rows
    // before the page is cut; the totals stay over every balance
    const min = x.min_amount ? Math.abs(Number(x.min_amount)) : 0;
    const rows = out.rows.filter((r: any) => (x.late_only !== '1' || Number(r.overdue) > 0) && (!min || Math.abs(Number(r.balance)) >= min));
    return { ...out, rows };
  }));
  // Qoyod «حسابات العملاء المدينون / الموردين الدائنين», the tax invoice registers and the tax journal (2026-11-22)
  app.get('/api/reports/party-dues', (req: Req) => T(req, (t, c) => TR.partyDues(t, c, { kind: q(req).kind, date: q(req).date, branch_id: n(q(req).branch_id) ?? null, only_due: q(req).only_due === '1' })));
  app.get('/api/reports/tax-invoices', (req: Req) => T(req, (t, c) => TR.taxInvoices(t, c, { ...tr(req), side: q(req).side,
    exclude_government: q(req).exclude_government === '1', exclude_returned: q(req).exclude_returned === '1', exclude_credited: q(req).exclude_credited === '1' })));
  app.get('/api/reports/tax-journal', (req: Req) => T(req, (t, c) => TR.taxJournal(t, c, { ...tr(req), type: q(req).type || null })));
  // Qoyod-parity operational reports (2026-11-22, trader/reports-ops.ts)
  app.get('/api/reports/sales-purchases-summary', (req: Req) => T(req, (t, c) => OPS.salesPurchasesSummary(t, c, { from: q(req).from, to: q(req).to,
    branch_ids: OPS.idList(q(req).branch_ids), party_id: n(q(req).party_id) ?? null, type: q(req).type, services: q(req).services === '1' })));
  app.get('/api/reports/quote-aging', (req: Req) => T(req, (t, c) => OPS.quoteAging(t, c, { date: q(req).date, compare: q(req).compare || null, periods: n(q(req).periods) ?? null, branch_id: n(q(req).branch_id) ?? null })));
  app.get('/api/reports/po-aging', (req: Req) => T(req, (t, c) => OPS.poAging(t, c, { date: q(req).date, compare: q(req).compare || null, periods: n(q(req).periods) ?? null, branch_id: n(q(req).branch_id) ?? null })));
  app.get('/api/reports/stock-locations', (req: Req) => T(req, (t, c) => OPS.stockLocations(t, c, { date: q(req).date, warehouse_ids: OPS.idList(q(req).warehouse_ids), q: q(req).q, category_id: n(q(req).category_id) ?? null })));
  app.get('/api/reports/stock-turnover', (req: Req) => T(req, (t, c) => OPS.stockTurnover(t, c, { from: q(req).from, to: q(req).to, warehouse_id: n(q(req).warehouse_id) ?? null, category_id: n(q(req).category_id) ?? null })));
  app.get('/api/reports/stock-movement', (req: Req) => T(req, (t, c) => OPS.stockMovement(t, c, { from: q(req).from, to: q(req).to, item_id: n(q(req).item_id) ?? null,
    category_id: n(q(req).category_id) ?? null, warehouse_id: n(q(req).warehouse_id) ?? null })));
  app.get('/api/reports/cash-vouchers', (req: Req) => T(req, (t, c) => OPS.cashVouchers(t, c, { reference: q(req).reference, contact_type: q(req).contact_type || undefined,
    party_ids: OPS.idList(q(req).party_ids), linked: q(req).linked, from: q(req).from, to: q(req).to, kind: q(req).kind || undefined, branch_id: n(q(req).branch_id) ?? null })));
  app.get('/api/reports/user-activity', (req: Req) => T(req, (t, c) => OPS.userActivity(t, c, { doc: q(req).doc, user_id: n(q(req).user_id) ?? null, op: q(req).op,
    from: q(req).from, to: q(req).to, page: q(req).page, page_size: q(req).page_size })));
  // Qoyod sales and product analytics (2026-11-22, docs/workflows/qoyod-reports-parity-sales-analytics.md)
  const trend = (req: FastifyRequest) => ({ date: q(req).date, compare: q(req).compare || null, periods: q(req).periods, branch_id: q(req).branch_id, category_id: q(req).category_id });
  app.get('/api/reports/invoice-margin', (req: Req) => T(req, (t, c) => SAN.invoiceMargin(t, c, { ...tr(req), number: q(req).number, customer: q(req).customer })));
  app.get('/api/reports/product-trend', (req: Req) => T(req, (t, c) => SAN.productTrend(t, c, q(req).side === 'purchases' ? 'purchases' : 'sales', trend(req))));
  app.get('/api/reports/new-customers', (req: Req) => T(req, (t, c) => SAN.countTrend(t, c, 'customers', trend(req))));
  app.get('/api/reports/new-invoices', (req: Req) => T(req, (t, c) => SAN.countTrend(t, c, 'invoices', trend(req))));
  app.get('/api/reports/product-sales-share', (req: Req) => T(req, (t, c) => SAN.productSalesShare(t, c, { ...tr(req), category_id: q(req).category_id })));
  app.get('/api/reports/product-cost-margin', (req: Req) => T(req, (t, c) => SAN.productCostMargin(t, c, { type: q(req).type, category_id: q(req).category_id, q: q(req).q,
    warehouse_id: q(req).warehouse_id, tier: q(req).tier, branch_id: q(req).branch_id })));
  app.get('/api/reports/stock', (req: Req) => T(req, async (t, c) => {
    const out = await TR.stockReport(t, c, { branch_id: n(q(req).branch_id), warehouse_id: n(q(req).warehouse_id), q: q(req).q, to: q(req).to });
    // «تحت حد الطلب فقط» filters before the page is cut; total_value stays over every line
    const lines = q(req).low === '1' ? out.lines.filter((l) => l.below_reorder) : out.lines;
    return pageOf(q(req)) ? { ...out, lines: undefined, ...pageRows(lines, q(req)) } : { ...out, lines };
  }));
  app.get('/api/reports/item-movement', (req: Req) => T(req, (t, c) => TR.itemMovement(t, c, Number(q(req).item_id), tr(req))));
  app.get('/api/reports/trading', (req: Req) => T(req, (t, c) => TR.tradingAccount(t, c, tr(req))));

  // ================================================================ exports (§28.4): CSV, safe against spreadsheet formulas
  app.get('/api/export/:type', async (req: Req, reply) => {
    const type = p(req).type;
    const data = await T(req, async (t, c) => {
      requireOp(c, 'export');
      if (type === 'journal') return J.listEntries(t, c, { from: q(req).from, to: q(req).to, purpose: q(req).purpose, q: q(req).q, origin: q(req).origin, sort: q(req).sort, limit: 1000 });
      if (type === 'trial_balance') return withIssuedAt(B.trialBalance(t, c, { ...range(req), ...tbOpts(req) }));
      if (type === 'worksheet') return withIssuedAt(B.worksheet(t, c, range(req)));
      if (type === 'ledger') return withIssuedAt(B.ledger(t, c, Number(q(req).account_id), { ...range(req), ...ledgerFilter(req) }));
      if (['income_statement', 'balance_sheet', 'equity_changes', 'cash_flow'].includes(type)) {
        const ct = q(req).compare_type;
        return SN.withComparison(t, c, type as any, { from: q(req).from, to: q(req).to!, branch_id: n(q(req).branch_id) },
          ct ? { type: ct, from: q(req).compare_from, to: q(req).compare_to, snapshot_id: q(req).snapshot_id } : undefined);
      }
      return fail('نوع تصدير غير معروف');
    });
    const c = await ctxOf(req);
    await P.logAccess(c, `تصدير ${type}`, req.ip);
    return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${type}.csv"`).send(toCsv(type, data));
  });

  // ================================================================ logs (manager)
  app.get('/api/access-log', (req: Req) => T(req, async (t, c) => { mgr(c); return pagedLog(t, 'select * from access_log where company_id = $1 order by id desc', [c.companyId], q(req)); }));
  app.get('/api/audit-log', (req: Req) => T(req, async (t, c) => { mgr(c); return pagedLog(t, 'select * from audit_log where company_id = $1 order by id desc', [c.companyId], q(req)); }));

  // ================================================================ AI accountant
  // The agent acts as the signed-in person through the gateway (ai/gateway.ts). Who may open it: the owner whenever the
  // company has it switched on, an employee the owner allowed. Platform support access never runs it.
  const aiAccess = async (req: Req) => {
    const c = await ctxOf(req, 'ai');
    if (c.role === 'platform') fail('دخول الدعم الفني لا يشغّل المساعد الذكي على حساب المنشأة', 403);
    const { rows: [co] } = await tx({ companyId: c.companyId }, (t) => t.query('select name, ai_enabled, is_demo from companies where id = $1', [c.companyId]));
    if (!co.ai_enabled) fail('المساعد الذكي غير مفعّل لهذه المنشأة — يفعّله المالك من الإعدادات', 403);
    if (!isManager(c)) {
      const { rows: [m] } = await tx({ companyId: c.companyId }, (t) => t.query('select ai_access from memberships where company_id = $1 and user_id = $2', [c.companyId, c.userId]));
      if (!m?.ai_access) fail('لم يمنحك مالك المنشأة صلاحية استخدام المساعد الذكي', 403);
    }
    return { c, isDemo: co.is_demo as boolean, companyName: co.name as string, session: { token: sessionToken(req)!, companyId: c.companyId } };
  };
  const demoUse = new Map<string, number>();
  app.get('/api/ai/status', (req: Req) => T(req, async (t, c) => {
    const cfg = await aiConfig();
    const { rows: [co] } = await t.query('select ai_enabled, is_demo from companies where id = $1', [c.companyId]);
    const { rows: [m] } = await t.query('select ai_access from memberships where company_id = $1 and user_id = $2', [c.companyId, c.userId]);
    const ready = !!cfg.apiKey;
    const reason = !ready ? 'platform' : !co.ai_enabled ? 'company' : c.role === 'platform' ? 'support' : !isManager(c) && !m?.ai_access ? 'member' : null;
    return { enabled: co.ai_enabled, platform_ready: ready, is_demo: co.is_demo, name: cfg.name, available: !reason, reason,
      credits: co.is_demo || !isManager(c) && reason ? null : await credits.balance(c.companyId), accepted: ACCEPTED, max_file_mb: cfg.maxFileMb,
      expert: await MEM.isExpert(c.userId), effort: await effortFor(c.userId, cfg.effort), default_effort: cfg.effort, onboarding: await onboardingOpen(c) };
  }));
  // the owner may skip getting acquainted, or ask for it again
  app.post('/api/ai/onboarding', (req: Req) => T(req, async (t, c) => {
    if (c.role !== 'manager') fail('هذا الإجراء لمالك المنشأة', 403);
    const done = z.object({ done: z.boolean() }).parse(req.body).done;
    await t.query(`update companies set ai_onboarded_at = case when $2 then coalesce(ai_onboarded_at, now()) end where id = $1`, [c.companyId, done]);
    return { onboarding: !done };
  }));
  app.patch('/api/ai/settings', (req: Req) => T(req, async (t, c) => {
    if (c.role !== 'manager') fail('هذا الإجراء لمالك المنشأة', 403);
    const enabled = !!b(req).enabled;
    await t.query('update companies set ai_enabled = $2 where id = $1', [c.companyId, enabled]);
    await t.query('insert into access_log(company_id, user_id, user_name, role, via, action, ip) values ($1,$2,$3,$4,$5,$6,$7)',
      [c.companyId, c.userId, c.userName, c.role, 'web', enabled ? 'تفعيل المساعد الذكي' : 'إيقاف المساعد الذكي', req.ip]);
    return { enabled };
  }));
  // the owner decides which employees may open the assistant; it still acts only within each one's own grants
  app.get('/api/ai/members', (req: Req) => T(req, async (t, c) => {
    if (c.role !== 'manager') fail('هذا الإجراء لمالك المنشأة', 403);
    const { rows } = await t.query(`select m.id, m.role, m.ai_access, m.branch_id, m.operation_grants, u.full_name, u.username, b.name as branch_name
      from memberships m join users u on u.id = m.user_id left join branches b on b.id = m.branch_id where m.company_id = $1 and m.status = 'active' order by m.role, u.full_name`, [c.companyId]);
    return rows;
  }));
  app.patch('/api/ai/members/:id', (req: Req) => T(req, async (t, c) => {
    if (c.role !== 'manager') fail('هذا الإجراء لمالك المنشأة', 403);
    const allow = z.boolean().parse(b(req).ai_access);
    const { rows: [m] } = await t.query(`update memberships set ai_access = $3 where id = $1 and company_id = $2 and role = 'employee' returning id, user_id`, [Number(p(req).id), c.companyId, allow]);
    if (!m) fail('المستخدم غير موجود أو هو المالك', 404);
    await audit(t, c, 'member.ai_access', 'membership', m.id, { before: { ai_access: !allow }, after: { ai_access: allow } });
    return { id: m.id, ai_access: allow };
  }));
  // the person's thinking level (quick, balanced, deep); it is also saved whenever they send a message with one
  app.patch('/api/ai/preferences', async (req: Req) => {
    const { c } = await aiAccess(req);
    const effort = z.enum(['low', 'medium', 'high']).parse(b(req).effort);
    return { effort: await effortFor(c.userId, effort, effort) };
  });
  // an expert accountant's verdict on one reply, kept with that question and answer; with a correction it applies at once
  app.post('/api/ai/feedback', async (req: Req) => {
    const { c } = await aiAccess(req);
    const body = z.object({ conversation_id: z.string().max(40), item: z.number().int().min(0), rating: z.enum(['good', 'bad']),
      note: z.string().max(4000).default(''), topic: z.string().max(60).optional() }).parse(req.body);
    if (!(await MEM.isExpert(c.userId))) fail('التقييم والتصحيح لمحاسبي المنصة الخبراء فقط', 403);
    const { rows: [conv] } = await tx({ companyId: c.companyId, userId: c.userId, branchScope: branchScope(c) }, (t) => t.query(
      'select messages from ai_conversations where id = $1 and company_id = $2 and user_id = $3 and format = 2', [body.conversation_id, c.companyId, c.userId]));
    if (!conv) fail('المحادثة غير موجودة', 404);
    // item: which of the assistant's replies (0 = the first), as the chat page counts them
    const items = transcript(conv.messages);
    const at = items.map((x, i) => (x.role === 'assistant' ? i : -1)).filter((i) => i >= 0)[body.item];
    if (at === undefined) fail('الرد غير موجود', 404);
    const qa = exchangeAt(items, at);
    // the lesson is for the question that reply answered
    return MEM.submitFeedback(c, body.conversation_id, { text: body.note, topic: body.topic, rating: body.rating, trigger: qa.question ? `عندما يقول المستخدم: ${qa.question}` : null, ...qa });
  });
  // what the assistant remembers about this person and the company; the person removes what is wrong
  app.get('/api/ai/memories', async (req: Req) => { const { c } = await aiAccess(req); return MEM.listForPerson(c); });
  app.delete('/api/ai/memories/:id', async (req: Req) => {
    const { c } = await aiAccess(req);
    await MEM.forgetForPerson(c, Number(p(req).id));
    return { ok: true };
  });
  app.get('/api/ai/conversations', async (req: Req) => {
    const { c } = await aiAccess(req);
    const working = LIVE.busy(c);
    const rows = await tx({ companyId: c.companyId, userId: c.userId, branchScope: branchScope(c) }, async (t) => (await t.query(
      `select id, title, updated_at from ai_conversations where company_id = $1 and user_id = $2 and format = 2 order by updated_at desc limit ${cap(200)}`, [c.companyId, c.userId])).rows);
    return rows.map((r) => (working.has(r.id) ? { ...r, running: true, queued: working.get(r.id) } : r));
  });
  app.get('/api/ai/conversations/:cid', async (req: Req) => {
    const { c } = await aiAccess(req);
    const { rows: [conv] } = await tx({ companyId: c.companyId, userId: c.userId, branchScope: branchScope(c) }, (t) => t.query(
      `select id, title, messages, updated_at from ai_conversations where id = $1 and company_id = $2 and user_id = $3 and format = 2`, [p(req).cid, c.companyId, c.userId]));
    if (!conv) fail('المحادثة غير موجودة', 404);
    return { id: conv.id, title: conv.title, updated_at: conv.updated_at, items: transcript(conv.messages) };
  });
  app.patch('/api/ai/conversations/:cid', async (req: Req) => {
    const { c } = await aiAccess(req);
    const title = z.string().trim().min(1).max(120).parse(b(req).title);
    await tx({ companyId: c.companyId, userId: c.userId, branchScope: branchScope(c) }, (t) => t.query('update ai_conversations set title = $4 where id = $1 and company_id = $2 and user_id = $3', [p(req).cid, c.companyId, c.userId, title]));
    return { ok: true };
  });
  app.delete('/api/ai/conversations/:cid', async (req: Req) => {
    const { c } = await aiAccess(req);
    LIVE.stop(c, p(req).cid);
    await tx({ companyId: c.companyId, userId: c.userId, branchScope: branchScope(c) }, async (t) => {
      await t.query('delete from ai_pending where conversation_id = $1 and company_id = $2 and user_id = $3', [p(req).cid, c.companyId, c.userId]);
      await t.query('delete from ai_files where conversation_id = $1 and company_id = $2 and user_id = $3', [p(req).cid, c.companyId, c.userId]);
      await t.query('delete from ai_conversations where id = $1 and company_id = $2 and user_id = $3', [p(req).cid, c.companyId, c.userId]);
    });
    return { ok: true };
  });
  app.post('/api/ai/files', async (req: Req) => {
    const { c } = await aiAccess(req);
    return saveFile(c, b(req), (await aiConfig()).maxFileMb);
  });
  // Store rules (App Store 1.2 / Google Play AI-generated content): anyone using the agent can report a reply as
  // offensive, wrong or unsafe without leaving the chat. The report goes to the platform's log for the super admin.
  app.post('/api/ai/report', async (req: Req) => {
    const { c } = await aiAccess(req);
    const body = z.object({ conversation_id: z.string().max(40), item: z.number().int().min(0).max(10_000),
      reason: z.enum(['offensive', 'wrong', 'unsafe', 'other']), note: z.string().max(2000).default('') }).parse(req.body);
    const { rows: [conv] } = await tx({ companyId: c.companyId, userId: c.userId, branchScope: branchScope(c) }, (t) => t.query(
      'select messages from ai_conversations where id = $1 and company_id = $2 and user_id = $3 and format = 2', [body.conversation_id, c.companyId, c.userId]));
    if (!conv) fail('المحادثة غير موجودة', 404);
    const replies = transcript(conv.messages).filter((x) => x.role === 'assistant') as { text: string }[];
    const reply = replies[body.item];
    if (!reply) fail('الرد غير موجود', 404);
    await pool.query(`insert into platform_audit(user_id, company_id, action, detail) values ($1, $2, 'ai.reply_reported', $3)`,
      [c.userId, c.companyId, JSON.stringify({ conversation_id: body.conversation_id, item: body.item, reason: body.reason, note: body.note, reply: reply.text.slice(0, 4000) })]);
    return { ok: true };
  });
  // voice → text for the message box (ai/transcribe.ts); same people who may use the agent
  app.post('/api/ai/transcribe', async (req: Req) => {
    await aiAccess(req);
    return transcribe(b(req));
  });
  app.get('/api/ai/files/:fid', async (req: Req, reply) => {
    const { c } = await aiAccess(req);
    const f = await readAiFile(c, p(req).fid);
    return reply.type(f.mime).header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=3600').send(f.data);
  });
  // A chat as server-sent events (ai/live.ts): the chat as it stands, then the running reply (text as it is written,
  // each tool step, confirmation cards and downloads), then the queued messages in turn, until it has nothing left to do.
  // Leaving only stops watching: the chat goes on working.
  const watchChat = async (reply: FastifyReply, c: Ctx, id: string) => {
    const early: unknown[] = []; // what comes before the stream opens
    let send = (e: unknown) => { early.push(e); };
    let finish = () => {};
    const finished = new Promise<void>((ok) => { finish = ok; });
    const unwatch = await LIVE.watch(c, id, (e) => { send(e); if (e.type === 'idle') finish(); });
    reply.hijack();
    // a hijacked reply sends only what is written here: keep the headers already set (the phone app's CORS answer)
    reply.raw.writeHead(200, { ...(reply.getHeaders() as Record<string, string>), 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    reply.raw.on('close', finish);
    send = (e) => { if (!reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(e)}\n\n`); };
    early.forEach(send);
    const beat = setInterval(() => { if (!reply.raw.writableEnded) reply.raw.write(': keep-alive\n\n'); }, 15_000);
    try { await finished; } finally { unwatch(); clearInterval(beat); reply.raw.end(); }
  };
  app.get('/api/ai/conversations/:cid/live', async (req: Req, reply) => {
    const { c } = await aiAccess(req);
    await watchChat(reply, c, p(req).cid);
  });
  app.post('/api/ai/conversations/:cid/stop', async (req: Req) => {
    const { c } = await aiAccess(req);
    return { queue: LIVE.stop(c, p(req).cid) };
  });
  app.delete('/api/ai/conversations/:cid/queue/:jid', async (req: Req) => {
    const { c } = await aiAccess(req);
    return LIVE.unqueue(c, p(req).cid, p(req).jid);
  });
  // A message joins its chat's queue. With detach the reply is just the chat's id (the page watches it on its own);
  // without, the response watches the chat.
  app.post('/api/ai/chat', async (req: Req, reply) => {
    const x = await aiAccess(req);
    const body = z.object({ conversation_id: z.string().max(40).optional(), message: z.string().trim().min(1).max(8000), file_ids: z.array(z.string().max(40)).max(10).default([]), effort: z.enum(['low', 'medium', 'high']).optional(), detach: z.boolean().optional() }).parse(req.body);
    const cfg = await requireConfigured();
    if (x.isDemo) {
      const k = `${x.c.companyId}:${new Date().toISOString().slice(0, 10)}`;
      if ((demoUse.get(k) ?? 0) >= cfg.demoDailyLimit) fail(`انتهى حد الرسائل اليومي للنسخة التجريبية (${cfg.demoDailyLimit})`, 429);
      demoUse.set(k, (demoUse.get(k) ?? 0) + 1);
    } else if ((await credits.balance(x.c.companyId)).available <= 0) fail('رصيد المساعد الذكي نفد — يتجدد رصيد الباقة في بداية الشهر، ويمكن طلب رصيد إضافي من إدارة المنصة', 402);
    const { detach, ...input } = body;
    const r = await LIVE.submit(x, input, (e) => app.log.error(e));
    if (detach) return r;
    await watchChat(reply, x.c, r.conversation_id);
  });
  // The person's click confirms a card (the agent may too, at their explicit word: confirm_card). A password-gated action asks for their password here.
  app.post('/api/ai/confirm/:pid', async (req: Req) => {
    const x = await aiAccess(req);
    const c = x.c;
    const pending = await readPending(c, p(req).pid);
    const op = pending.input.attach ? null : opOf(pending.input.op);
    let token: string | undefined;
    if (op?.reauth) {
      const password = z.string().min(1, 'أدخل كلمة مرورك').parse(b(req).password);
      token = (await tx({ companyId: c.companyId }, (t) => issueReauth(t, c.userId, c.companyId, op.reauth!, password))) ?? undefined;
      if (!token) fail('كلمة المرور غير صحيحة', 401);
    }
    const { result: brief, downloads, readback, resume } = await confirmPending({ c, session: x.session, conversationId: pending.conversation_id ?? '' }, pending, 'user', token);
    const title = pending.card.title;
    await P.logAccess(c, `المساعد الذكي: ${title}${brief.number ? ` رقم ${brief.number}` : ''}`, req.ip);
    // readback: the saved card as the system now holds it; resume: the agent's task has more steps, so the page carries it on
    return { result: brief, downloads, readback, resume };
  });
  app.post('/api/ai/reject/:pid', async (req: Req) => {
    const { c } = await aiAccess(req);
    const dropped = await dropPending(c, p(req).pid);
    if (dropped) await noteCard(c, dropped.conversation_id, p(req).pid, 'cancelled', `ألغى المستخدم "${dropped.card?.title ?? 'العملية'}" ولم يُحفظ شيء.`);
    return { ok: true };
  });
  // credits and usage, for the owner
  app.get('/api/ai/usage', (req: Req) => T(req, async (t, c) => {
    if (c.role !== 'manager') fail('هذا الإجراء لمالك المنشأة', 403);
    const { rows: runs } = await t.query(`select r.id, r.started_at, r.ended_at, r.status, r.model, r.effort, r.charged_milli / 1000.0 as credits, r.steps, r.tools, r.request, u.full_name as user_name
      from ai_runs r join users u on u.id = r.user_id where r.company_id = $1 order by r.id desc limit ${cap(100)}`, [c.companyId]);
    return { balance: await credits.balance(c.companyId), runs, ledger: await credits.ledger(c.companyId, 100) };
  }));

  // ================================================================ platform console
  app.get('/api/admin/companies', async (req: Req) => {
    needPlatform(req);
    return platformTx(async (t) => {
      const { rows } = await t.query(
        `select c.id, c.code, c.name, c.activity, c.status, c.chart_state, c.template_choice, c.seat_limit, c.ai_enabled, c.created_at, c.vat_number, c.cr_number,
           (select e.environment from einvoice_connections e where e.company_id = c.id) as einvoice_environment,
           (c.ai_credits_milli + greatest(c.ai_plan_credits_milli, 0)) / 1000.0 as ai_credits, c.ai_monthly_credits_milli / 1000.0 as ai_monthly_credits,
           (select u.full_name from memberships m join users u on u.id = m.user_id where m.company_id = c.id and m.role = 'manager' and m.status = 'active' limit 1) as manager_name,
           (select count(*) from memberships m where m.company_id = c.id and m.role = 'employee' and m.status = 'active')::int as employees,
           (select count(*) from invitations i where i.company_id = c.id and i.status = 'pending' and i.expires_at > now())::int as pending_invites
         from companies c where not c.is_demo order by c.id`);
      const { rows: [d] } = await t.query('select count(*)::int as n from companies where is_demo');
      return { companies: rows, active_demos: d.n };
    });
  });
  app.post('/api/admin/companies', async (req: Req) => {
    const u = needPlatform(req);
    const body = b(req);
    const r = await platformTx((t) => CO.createCompany(t, u.id, body));
    // e-invoicing onboarding with the authority, right after the company exists; a refusal leaves the company created
    // and is shown to the admin to retry from the company's row
    let einvoice: unknown = null, einvoice_error: string | null = null;
    if (body.zatca?.otp) {
      try { einvoice = await EINV.onboard(u, r.company.id, { ...body.zatca, cr_number: body.cr_number }); }
      catch (e) { einvoice_error = (e as Error).message; }
    }
    return { company: r.company, manager_invite_link: r.manager_invite_token ? `${env.webOrigin}/invite/${r.manager_invite_token}` : null, einvoice, einvoice_error };
  });
  app.get('/api/admin/companies/:id/einvoice', async (req: Req) => EINV.statusFor(needPlatform(req), Number(p(req).id)));
  app.post('/api/admin/companies/:id/einvoice', async (req: Req) => EINV.onboard(needPlatform(req), Number(p(req).id), b(req)));
  app.patch('/api/admin/companies/:id', async (req: Req) => {
    const u = needPlatform(req);
    await platformTx((t) => CO.updateCompanyPlatform(t, u.id, Number(p(req).id), b(req)));
    return { ok: true };
  });
  app.post('/api/admin/companies/:id/seats', async (req: Req) => {
    const u = needPlatform(req);
    await platformTx((t) => CO.setSeatLimit(t, u.id, Number(p(req).id), Number(b(req).limit)));
    return { ok: true };
  });
  app.post('/api/admin/companies/:id/manager-invite', async (req: Req) => {
    const u = needPlatform(req);
    const id = Number(p(req).id);
    const { token } = await tx({ companyId: id, platform: true }, (t) => CO.createInvitation(t, id, u.id, { role: 'manager', email: b(req).email, display_name: b(req).name }));
    await pool.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [u.id, id, 'manager.invite', JSON.stringify({ email: b(req).email })]);
    return { link: `${env.webOrigin}/invite/${token}` };
  });
  // explicit support access (attributed to the platform admin's own identity)
  app.post('/api/admin/companies/:id/enter', async (req: Req) => {
    const u = needPlatform(req);
    const c = await P.resolveCtx(u, Number(p(req).id));
    await P.logAccess(c, b(req).reason ? `دخول دعم فني: ${b(req).reason}` : 'دخول دعم فني', req.ip);
    return { company_id: c.companyId, role: c.role };
  });
  app.get('/api/admin/companies/:id/credits', async (req: Req) => {
    needPlatform(req);
    const id = Number(p(req).id);
    return { balance: await credits.balance(id), ledger: await credits.ledger(id) };
  });
  app.put('/api/admin/companies/:id/ai-plan', async (req: Req) => {
    const u = needPlatform(req);
    const body = z.object({ monthly_credits: z.number().min(0).max(10_000_000) }).parse(req.body);
    return { balance: await credits.setMonthly(Number(p(req).id), u.id, body.monthly_credits) };
  });
  // a one-line request to the configured provider, so a wrong key or model shows at once
  app.post('/api/admin/ai/test', async (req: Req) => { needPlatform(req); return testProvider(); });
  app.post('/api/admin/companies/:id/credits', async (req: Req) => {
    const u = needPlatform(req);
    const body = z.object({ credits: z.number().refine((x) => x !== 0), note: z.string().max(200).optional() }).parse(req.body);
    return { balance: (await credits.adjust(Number(p(req).id), u.id, body.credits, body.note ?? '')) / 1000 };
  });
  // The AI accountant's professional knowledge: a standing playbook and a library of reference sources (files or text).
  const docMeta = z.object({
    title: z.string().max(300).optional(), category: z.string().max(80).optional(), source: z.string().max(300).nullish(), source_url: z.string().max(500).nullish(),
    effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().or(z.literal('')), summary: z.string().max(600).nullish(), active: z.boolean().optional(),
  });
  const upload = z.object({ name: z.string().min(1).max(200), data: z.string().min(1) });
  app.get('/api/admin/knowledge', async (req: Req) => {
    needPlatform(req);
    return { playbook: await KB.playbook(), playbook_max: KB.PLAYBOOK_MAX, docs: await KB.listDocs() };
  });
  app.put('/api/admin/knowledge/playbook', async (req: Req) => {
    const u = needPlatform(req);
    return { playbook: await KB.putPlaybook(u.id, z.object({ text: z.string() }).parse(req.body).text) };
  });
  app.get('/api/admin/knowledge/search', async (req: Req) => {
    needPlatform(req);
    return KB.searchKnowledge(String(q(req).q ?? ''), { limit: 8 });
  });
  app.post('/api/admin/knowledge', async (req: Req) => {
    const u = needPlatform(req);
    const body = docMeta.extend({ file: upload.optional(), text: z.string().max(5_000_000).optional() }).parse(req.body);
    const { file, text, ...meta } = body;
    return KB.createDoc(u.id, { ...meta, effective_date: meta.effective_date || null }, { file, text });
  });
  app.get('/api/admin/knowledge/:id', async (req: Req) => { needPlatform(req); return KB.getDoc(Number(p(req).id)); });
  app.get('/api/admin/knowledge/:id/file', async (req: Req, reply) => {
    needPlatform(req);
    const f = await KB.docFile(Number(p(req).id));
    return reply.type(f.file_mime).header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.file_name)}`).header('x-content-type-options', 'nosniff').send(f.file_data);
  });
  app.patch('/api/admin/knowledge/:id', async (req: Req) => {
    const u = needPlatform(req);
    const { body, file, ...meta } = docMeta.extend({ body: z.string().max(5_000_000).optional(), file: upload.optional() }).parse(req.body);
    return KB.updateDoc(u.id, Number(p(req).id), { ...meta, ...(meta.effective_date !== undefined ? { effective_date: meta.effective_date || null } : {}) }, { body, file });
  });
  app.post('/api/admin/knowledge/:id/read', async (req: Req) => { const u = needPlatform(req); return KB.startReading(u.id, Number(p(req).id)); });
  // expert accountants on the platform's team, and the lessons their corrections left for every company
  app.get('/api/admin/ai/lessons', async (req: Req) => { needPlatform(req); return { lessons: await MEM.listLessons(), experts: await MEM.listExperts() }; });
  app.patch('/api/admin/ai/lessons/:id', async (req: Req) => {
    const u = needPlatform(req);
    const body = z.object({ text: z.string().max(4000).optional(), topic: z.string().max(60).optional(), active: z.boolean().optional() }).parse(req.body);
    await MEM.updateLesson(u.id, Number(p(req).id), body);
    return { ok: true };
  });
  app.delete('/api/admin/ai/lessons/:id', async (req: Req) => { const u = needPlatform(req); await MEM.deleteLesson(u.id, Number(p(req).id)); return { ok: true }; });
  // the assistant's instructions, open to the platform admin: the rules and the checks before each job (ai/brain.ts)
  app.get('/api/admin/ai/brain', async (req: Req) => { needPlatform(req); return BRAIN.loadBrain(); });
  const brainEdit = z.object({ title: z.string().max(120).optional(), trigger: z.string().max(400).nullable().optional(), body: z.string().max(12000).optional(), active: z.boolean().optional() });
  app.put('/api/admin/ai/brain/:key', async (req: Req) => { const u = needPlatform(req); await BRAIN.saveSection(u.id, p(req).key, brainEdit.parse(req.body)); return { ok: true }; });
  app.post('/api/admin/ai/brain', async (req: Req) => {
    const u = needPlatform(req);
    return BRAIN.addProcedure(u.id, z.object({ title: z.string().min(1).max(120), trigger: z.string().max(400).nullable().optional(), body: z.string().min(10).max(12000) }).parse(req.body));
  });
  app.delete('/api/admin/ai/brain/:key', async (req: Req) => { const u = needPlatform(req); await BRAIN.resetSection(u.id, p(req).key); return { ok: true }; });
  app.get('/api/admin/ai/brain/:key/history', async (req: Req) => { needPlatform(req); return BRAIN.sectionHistory(p(req).key); });
  // exactly what the assistant is told for one person in one company, as it stands now
  app.get('/api/admin/ai/preview', async (req: Req) => {
    needPlatform(req);
    const { company_id, user_id } = z.object({ company_id: z.coerce.number().int().positive(), user_id: z.coerce.number().int().positive() }).parse(req.query);
    const { rows: [m] } = await platformTx((t) => t.query(`select m.role, m.branch_id, m.operation_grants, u.full_name, c.name from memberships m join users u on u.id = m.user_id
      join companies c on c.id = m.company_id where m.company_id = $1 and m.user_id = $2 and m.status = 'active'`, [company_id, user_id]));
    if (!m) fail('هذا المستخدم ليس عضواً في هذه المنشأة', 404);
    const c = { userId: user_id, userName: m.full_name, companyId: company_id, role: m.role, branchId: m.role === 'employee' ? m.branch_id : null, via: 'ai' as const, grants: m.operation_grants };
    const cfg = await aiConfig();
    const mem = await MEM.known(c, null);
    const onboarding = await onboardingOpen(c);
    const system = await buildSystem(cfg.name, { c, session: { token: '', companyId: company_id }, isDemo: false, companyName: m.name }, mem, { onboarding });
    return { system, chars: system.length, onboarding, expert: mem.expert, lessons: mem.lessons.length, memories: mem.person.length + mem.company.length,
      tools: toolsFor(c, { expert: mem.expert, onboarding }).map((t) => t.name) };
  });
  app.get('/api/admin/ai/members', async (req: Req) => {
    needPlatform(req);
    const { rows } = await platformTx((t) => t.query(`select m.company_id, c.name as company, m.user_id, u.full_name, m.role from memberships m join companies c on c.id = m.company_id
      join users u on u.id = m.user_id where m.status = 'active' and not c.is_demo order by c.name, m.role, u.full_name`));
    return rows;
  });
  // what the assistant learned: from each expert, and in each company about the business and its people
  app.get('/api/admin/ai/learning', async (req: Req) => { needPlatform(req); return MEM.learningOverview(); });
  app.get('/api/admin/ai/learning/:companyId', async (req: Req) => { needPlatform(req); return MEM.companyLearning(Number(p(req).companyId)); });
  app.patch('/api/admin/ai/learning/:companyId/:id', async (req: Req) => {
    const u = needPlatform(req);
    await MEM.adminEditMemory(u.id, Number(p(req).companyId), Number(p(req).id), z.object({ text: z.string().max(400) }).parse(req.body).text);
    return { ok: true };
  });
  app.delete('/api/admin/ai/learning/:companyId/:id', async (req: Req) => { const u = needPlatform(req); await MEM.adminDeleteMemory(u.id, Number(p(req).companyId), Number(p(req).id)); return { ok: true }; });
  app.put('/api/admin/ai/experts', async (req: Req) => {
    const u = needPlatform(req);
    const body = z.object({ login: z.string().trim().min(1).max(200), expert: z.boolean() }).parse(req.body);
    return MEM.setExpert(u.id, body.login, body.expert);
  });
  app.delete('/api/admin/knowledge/:id', async (req: Req) => { const u = needPlatform(req); await KB.deleteDoc(u.id, Number(p(req).id)); return { ok: true }; });
  app.get('/api/admin/templates', async (req: Req) => { needPlatform(req); return platformTx((t) => TP.listTemplates(t)); });
  app.get('/api/admin/settings', async (req: Req) => { needPlatform(req); return P.listSettings(); });
  app.put('/api/admin/settings/:key', async (req: Req) => {
    const u = needPlatform(req);
    await P.putSetting(u.id, p(req).key, b(req).value ?? null);
    return P.listSettings();
  });
  app.get('/api/admin/audit', async (req: Req) => {
    needPlatform(req);
    const { rows } = await pool.query(`select a.*, u.username, c.name as company_name from platform_audit a left join users u on u.id = a.user_id left join companies c on c.id = a.company_id order by a.id desc limit ${cap(300)}`);
    return rows;
  });

  // Cloud Scheduler calls this hourly (Cloud Run may pause timers between requests).
  app.post('/internal/purge-demos', async (req, reply) => {
    if (!process.env.CRON_SECRET || req.headers['x-cron-secret'] !== process.env.CRON_SECRET) return reply.status(404).send();
    return { purged: await P.purgeExpiredDemos() };
  });
  app.get('/healthz', async () => ({ ok: true }));
  bindGateway(app);
  return app;
}
