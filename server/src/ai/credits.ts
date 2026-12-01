import { platformTx } from '../db/pools.ts';
import { fail } from '../core/errors.ts';
import { getSetting } from '../platform.ts';

// AI credits. A company holds two buckets, both in milli-credits so small requests are not rounded to zero:
//   plan  — the monthly allowance of its subscription, renewed at each period end; unused plan credits do not roll over
//   extra — credits bought or granted by the platform; they stay until spent
// A request first reserves part of what is available (so parallel chats cannot spend the same credits), then the
// actual cost is charged, plan first. One credit pays for `ai_credit_usd` dollars of real provider cost.

// USD per million tokens. Claude prices are the first-party API rates; the platform admin can set the rates of any
// other model (GPT, Gemini) in the AI settings. An unknown model is charged at the dearest rate, never for free.
type Price = { input: number; output: number; cacheWrite: number; cacheRead: number };
const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'claude-fable-5-1': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 },
};
async function priceOf(model: string): Promise<Price> {
  const num = async (k: string) => { const v = Number(await getSetting(k)); return Number.isFinite(v) && v > 0 ? v : null; };
  const input = await num('ai_price_input'), output = await num('ai_price_output');
  if (input && output) return { input, output, cacheWrite: (await num('ai_price_cache_write')) ?? input, cacheRead: (await num('ai_price_cache_read')) ?? input };
  return PRICES[model] ?? PRICES['claude-fable-5-1'];
}

export type Usage = { input: number; output: number; cacheWrite: number; cacheRead: number };
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
export function addUsage(total: Usage, u: Usage) {
  total.input += u.input; total.output += u.output; total.cacheWrite += u.cacheWrite; total.cacheRead += u.cacheRead;
}

// $/MTok is the same number as micro-dollars per token.
export async function costMicros(model: string, u: Usage) {
  const p = await priceOf(model);
  return Math.ceil(u.input * p.input + u.output * p.output + u.cacheWrite * p.cacheWrite + u.cacheRead * p.cacheRead);
}
async function microsPerMilliCredit() {
  const usd = Number((await getSetting('ai_credit_usd')) ?? 0.01);
  return (usd > 0 ? usd : 0.01) * 1000; // 1 credit = usd × 1e6 micros, so 1 milli-credit = usd × 1e3 micros
}
export async function usageToMilli(model: string, u: Usage) {
  const micros = await costMicros(model, u);
  return micros > 0 ? Math.max(1, Math.ceil(micros / (await microsPerMilliCredit()))) : 0;
}

// A run still marked running after this long crashed; its reservation no longer holds credits.
const STALE = `interval '20 minutes'`;

// Renews the monthly allowance when its period has ended. Called inside a transaction holding the company row.
async function renew(t: any, companyId: number) {
  const { rows: [co] } = await t.query('select ai_monthly_credits_milli, ai_plan_credits_milli, ai_credits_milli, ai_period_end from companies where id = $1', [companyId]);
  const monthly = Number(co.ai_monthly_credits_milli);
  if (!monthly || (co.ai_period_end && new Date(co.ai_period_end) > new Date())) return;
  const { rows: [r] } = await t.query(
    `update companies set ai_plan_credits_milli = $2,
       ai_period_end = (select min(e) from generate_series(coalesce(ai_period_end, now()), now() + interval '1 month', interval '1 month') e where e > now())
     where id = $1 returning ai_plan_credits_milli, ai_credits_milli`, [companyId, monthly]);
  await t.query(`insert into ai_credit_ledger(company_id, kind, delta_milli, balance_after_milli, note, bucket) values ($1,'plan',$2,$3,$4,'plan')`,
    [companyId, monthly - Number(co.ai_plan_credits_milli), Number(r.ai_plan_credits_milli) + Number(r.ai_credits_milli), 'تجديد رصيد الباقة الشهري']);
}

export type Balance = { plan: number; extra: number; reserved: number; available: number; monthly: number; period_end: string | null };
export async function balance(companyId: number): Promise<Balance> {
  return platformTx(async (t) => {
    await t.query('select 1 from companies where id = $1 for update', [companyId]);
    await renew(t, companyId);
    return read(t, companyId);
  });
}
async function read(t: any, companyId: number): Promise<Balance> {
  const { rows: [co] } = await t.query('select ai_plan_credits_milli, ai_credits_milli, ai_monthly_credits_milli, ai_period_end from companies where id = $1', [companyId]);
  const { rows: [res] } = await t.query(`select coalesce(sum(reserved_milli), 0) as r from ai_runs where company_id = $1 and status = 'running' and started_at > now() - ${STALE}`, [companyId]);
  const plan = Math.max(0, Number(co?.ai_plan_credits_milli ?? 0)), extra = Number(co?.ai_credits_milli ?? 0), reserved = Number(res.r);
  return { plan: plan / 1000, extra: extra / 1000, reserved: reserved / 1000, available: Math.max(0, plan + extra - reserved) / 1000,
    monthly: Number(co?.ai_monthly_credits_milli ?? 0) / 1000, period_end: co?.ai_period_end ?? null };
}

// Opens a run holding a reservation: at most the per-request ceiling, never more than what is available.
export async function reserve(o: { companyId: number; userId: number; conversationId: string; provider: string; model: string; request: string; charge: boolean; effort?: string }) {
  const ceiling = Math.round(Number((await getSetting('ai_max_run_credits')) || 50) * 1000);
  const daily = Number(await getSetting('ai_user_daily_credits')) || 0;
  return platformTx(async (t) => {
    let reserved = 0;
    if (o.charge) {
      await t.query('select 1 from companies where id = $1 for update', [o.companyId]);
      await renew(t, o.companyId);
      const b = await read(t, o.companyId);
      if (b.available <= 0) fail('رصيد المساعد الذكي نفد — يتجدد رصيد الباقة في بداية الشهر، ويمكن طلب رصيد إضافي من إدارة المنصة', 402);
      if (daily > 0) {
        const { rows: [d] } = await t.query(`select coalesce(sum(charged_milli + case when status = 'running' then reserved_milli else 0 end), 0) as m
          from ai_runs where company_id = $1 and user_id = $2 and started_at >= date_trunc('day', now())`, [o.companyId, o.userId]);
        if (Number(d.m) >= daily * 1000) fail(`بلغت الحد اليومي لاستخدامك للمساعد (${daily} رصيد) — يتجدد غداً`, 429);
      }
      reserved = Math.min(ceiling, Math.round(b.available * 1000));
    }
    const { rows: [run] } = await t.query(
      `insert into ai_runs(company_id, user_id, conversation_id, provider, model, reserved_milli, request, effort) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [o.companyId, o.userId, o.conversationId, o.provider, o.model, reserved, o.request.slice(0, 300), o.effort ?? null]);
    return { runId: Number(run.id), reservedMilli: reserved };
  });
}

// Charges what the run cost (plan first, then extra), closes it, and releases the reservation.
export async function settle(o: { runId: number; companyId: number; userId: number; model: string; usage: Usage; steps: number; tools: string[]; error?: string | null; charge: boolean; note: string }) {
  const milli = o.charge ? await usageToMilli(o.model, o.usage) : 0;
  const micros = await costMicros(o.model, o.usage);
  return platformTx(async (t) => {
    await t.query('select 1 from companies where id = $1 for update', [o.companyId]);
    if (milli > 0) {
      const { rows: [co] } = await t.query('select ai_plan_credits_milli from companies where id = $1', [o.companyId]);
      const fromPlan = Math.min(Math.max(0, Number(co.ai_plan_credits_milli)), milli);
      const { rows: [after] } = await t.query(
        `update companies set ai_plan_credits_milli = ai_plan_credits_milli - $2, ai_credits_milli = ai_credits_milli - $3 where id = $1
         returning ai_plan_credits_milli, ai_credits_milli`, [o.companyId, fromPlan, milli - fromPlan]);
      await t.query(
        `insert into ai_credit_ledger(company_id, kind, delta_milli, balance_after_milli, note, user_id, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd_micros, bucket, run_id)
         values ($1,'usage',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [o.companyId, -milli, Number(after.ai_plan_credits_milli) + Number(after.ai_credits_milli), o.note.slice(0, 200), o.userId, o.model,
          o.usage.input, o.usage.output, o.usage.cacheWrite, o.usage.cacheRead, micros, fromPlan === milli ? 'plan' : fromPlan ? 'mixed' : 'extra', o.runId]);
    }
    await t.query(`update ai_runs set status = $2, charged_milli = $3, steps = $4, tools = $5, error = $6, ended_at = now() where id = $1`,
      [o.runId, o.error ? 'failed' : 'done', milli, o.steps, JSON.stringify(o.tools), o.error ?? null]);
    return read(t, o.companyId);
  });
}

// Platform admin: a top-up (positive) or correction (negative) of the extra bucket.
export async function adjust(tenantId: number, byUserId: number, credits: number, note: string) {
  const milli = Math.round(credits * 1000);
  if (!milli) fail('أدخل عدد الأرصدة');
  return platformTx(async (c) => {
    const { rows: [t] } = await c.query('update companies set ai_credits_milli = ai_credits_milli + $2 where id = $1 and not is_demo returning ai_credits_milli, ai_plan_credits_milli', [tenantId, milli]);
    if (!t) fail('المنشأة غير موجودة', 404);
    await c.query(`insert into ai_credit_ledger(company_id, kind, delta_milli, balance_after_milli, note, user_id, bucket) values ($1,$2,$3,$4,$5,$6,'extra')`,
      [tenantId, milli > 0 ? 'topup' : 'adjust', milli, Number(t.ai_credits_milli) + Number(t.ai_plan_credits_milli), note || null, byUserId]);
    await c.query('insert into platform_audit(user_id, company_id, action, detail) values ($1, $2, $3, $4)', [byUserId, tenantId, 'credits', JSON.stringify({ credits, note })]);
    return Number(t.ai_credits_milli) + Number(t.ai_plan_credits_milli);
  });
}

// Platform admin: the monthly allowance of a company's plan. A change starts a new period now.
export async function setMonthly(tenantId: number, byUserId: number, credits: number) {
  if (!Number.isFinite(credits) || credits < 0) fail('أدخل رصيداً شهرياً صحيحاً');
  return platformTx(async (c) => {
    const { rows: [t] } = await c.query(`update companies set ai_monthly_credits_milli = $2, ai_period_end = null where id = $1 and not is_demo returning id`, [tenantId, Math.round(credits * 1000)]);
    if (!t) fail('المنشأة غير موجودة', 404);
    await renew(c, tenantId);
    if (!credits) await c.query('update companies set ai_plan_credits_milli = 0 where id = $1', [tenantId]);
    await c.query('insert into platform_audit(user_id, company_id, action, detail) values ($1, $2, $3, $4)', [byUserId, tenantId, 'ai_plan', JSON.stringify({ monthly_credits: credits })]);
    return read(c, tenantId);
  });
}

export async function ledger(tenantId: number, limit = 200) {
  const { rows } = await platformTx((x) => x.query(
    `select l.id, l.at, l.kind, l.bucket, l.delta_milli, l.balance_after_milli, l.note, l.model, l.input_tokens, l.output_tokens,
       l.cache_write_tokens, l.cache_read_tokens, l.cost_usd_micros, u.full_name as user_name
     from ai_credit_ledger l left join users u on u.id = l.user_id where l.company_id = $1 order by l.id desc limit $2`, [tenantId, limit]));
  return rows.map((r) => ({ ...r, credits: Number(r.delta_milli) / 1000, balance_after: Number(r.balance_after_milli) / 1000,
    cost_usd: r.cost_usd_micros == null ? null : Number(r.cost_usd_micros) / 1e6 }));
}
