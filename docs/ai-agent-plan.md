# AI Accountant Agent and Credits Plan

Status: **plan only, nothing built yet**. Drafted 2026-10-17 on branch `core-merge-commercial`.

## 1. Product decisions (agreed)

| # | Decision |
|---|---|
| D1 | The agent runs **inside the app only**. No external MCP server, no outside AI clients. |
| D2 | The **super admin** supplies the AI provider key and picks the model. All usage is paid from **credits**. |
| D3 | The business model works like other AI platforms. A **subscription** includes one owner account, one branch and a monthly credit allowance. The owner can **buy more credits** in the app whenever they want. |
| D4 | The agent is for the **owner only**. Employee and accountant users don't get it. |
| D5 | The agent behaves like a professional accountant. It only uses the system's own operations, invents nothing (no made-up IDs, numbers or accounting logic), and every effect goes through the same domain functions the screens use. |

## 2. Starting point (what exists today)

- **Tool layer:** [server/src/ai/layer.ts](../server/src/ai/layer.ts). It runs inside the server with the user's own context, so row security and every core rule apply. Reads run directly. A write first runs in a transaction that is rolled back, which produces an exact preview with a fingerprint. That pending item is single-use and lasts 15 minutes. On confirm the write runs again, and it is refused if the accounting effect differs from the preview.
- **Tool registry:** [server/src/ai/tools.ts](../server/src/ai/tools.ts) has 25 tools: reads, invoices, vouchers, journal entries, drafts, reversal, parties and items.
- **Chat loop:** [server/src/ai/chat.ts](../server/src/ai/chat.ts). One request/response with up to 15 tool steps and no streaming. Conversations are stored in `ai_conversations`.
- **Credits:** [server/src/ai/credits.ts](../server/src/ai/credits.ts) holds a single balance `companies.ai_credits_milli` plus `ai_credit_ledger`. Credits are charged **after** the call (so the balance can go negative), and only the super admin can top up by hand.
- **Owner gate:** `/api/ai/status` reports the AI as available only when `isManager(c)` is true.
- **Subscription fields:** `companies.seat_limit`, `status` and `expires_at`. There is **no** plan, **no** branch limit and **no** payment.

### Known gaps to fix

1. **G1 — platform support can use the AI.** `isManager()` is also true for the `platform` role, so a super admin working on a company can spend that customer's credits and post into their books.
2. **G2 — tools skip grant checks.** Books, statements and report functions check no grants; only the HTTP routes call `requireOp`. Owner-only access hides this today, but the registry should declare grants itself.
3. **G3 — charging happens after use.** Two parallel requests can both pass `requireCredits`, and the balance can go below zero.
4. **G4 — the fingerprint list is hard-coded.** `effectFingerprint` names specific tools, so every new write tool has to edit it.
5. **G5 — coverage.** The fabric, purchasing, sales-cycle and cargo flows, review batches, cash-flow classification, snapshots and attachments are all missing.

## 3. Constraints

- The **audited core schema must stay unchanged**. Handoff test R08-02 pins `db/migrations` at version 3. All new tables go in `db/migrations-product/` (next file: `0008-...`).
- The handoff acceptance suite must still pass unchanged after each phase.
- The AI layer adds **no accounting logic**. If an analysis needs a new calculation, it is added to `core/` or `trader/` as a report the screens can use too, and the AI tool wraps it.

---

## 4. Billing: subscription and credits

### 4.1 Model

- **Plan:** a monthly or yearly price that includes an owner account, a branch limit, a seat limit and a monthly credit allowance.
- **Plan credits:** granted at the start of each billing period. They **expire at the end of that period** and don't roll over.
- **Purchased credits (credit packs):** bought by the owner at any time. They last **12 months** from purchase. *(Decision O1 below.)*
- **Spending order:** whichever credits expire soonest are spent first, so plan credits go before purchased ones.
- **Admin grants:** the super admin can still add or correct credits, for promotions, compensation or support. Each grant gets a source and an optional expiry.
- **Price of a credit:** internally a credit still maps to real API cost through `ai_credit_usd`. The owner only sees credits and SAR prices. The super admin sets the price of each pack, and the margin comes from that price.

### 4.2 Data model (`db/migrations-product/0008-ai-billing.sql`)

```
plans            id, code, name_ar, period ('month'|'year'), price_halalas, vat_rate,
                 included_credits_milli, branch_limit, seat_limit, active, sort
subscriptions    company_id PK, plan_id, status ('trialing'|'active'|'past_due'|'expired'|'cancelled'),
                 current_period_start, current_period_end, cancel_at_period_end, updated_at
credit_grants    id, company_id, source ('plan'|'purchase'|'admin'|'promo'), amount_milli,
                 remaining_milli, expires_at, order_id null, created_by, created_at
credit_packs     id, code, name_ar, credits, price_halalas, active, sort
credit_orders    id, company_id, pack_id, user_id, subtotal_halalas, vat_halalas, total_halalas,
                 status ('pending'|'paid'|'failed'|'refunded'), gateway, gateway_payment_id UNIQUE,
                 paid_at, receipt_no, created_at
ai_runs          id, company_id, user_id, conversation_id, model, reserved_milli, charged_milli,
                 status ('running'|'done'|'failed'), steps, started_at, ended_at
ai_tool_calls    id, run_id, company_id, tool, risk, input jsonb, outcome ('result'|'preview'|'refused'|'error'),
                 pending_id null, error null, ms, at
```

- `ai_credit_ledger` stays as the history of every movement. It gains `grant_id` and `run_id` columns.
- `companies.ai_credits_milli` becomes a cached total of unexpired `remaining_milli`, kept for fast display. The grants table is the source of truth.
- Row security on the new company tables follows the existing pattern: company-scoped, with platform view.

### 4.3 Reserve, then settle (fixes G3)

1. **Start of a chat request.** In one transaction, lock the company's grants and compute what's available. If it is below `ai_min_reserve` (a platform setting), refuse with HTTP 402 and a "buy credits" action. Otherwise create an `ai_runs` row holding a reservation, for example the cost ceiling of one request.
2. **During the run.** Usage builds up as it does today. If it reaches the reservation, the loop stops cleanly and says that the credit ceiling was reached.
3. **End of the run, including failures.** Charge the actual usage against the grants (soonest expiry first), write the ledger rows and release the reservation.
4. **Concurrency.** The amount available is total grants minus open reservations, so two parallel runs can't spend the same credits.

### 4.4 Buying credits in the app (like other AI platforms)

Owner flow: **Settings → AI → Credits**
- See the balance, broken down by plan versus purchased and with expiry dates.
- See a usage history: per run, with date, request text, credits used and tools used.
- Pick a pack and pay, then get the credits immediately.

Payment uses a hosted checkout from a Saudi gateway (mada, Visa/Mastercard, Apple Pay, STC Pay). The candidates are Moyasar, Tap and HyperPay. *(Decision O2.)*

1. `POST /api/billing/credit-orders {pack_id}` creates a `pending` order with the amounts calculated on the server (subtotal, VAT, total) and returns the checkout session.
2. The owner pays on the gateway's hosted page. No card data ever touches our server.
3. The gateway sends a webhook to `POST /api/billing/webhooks/<gateway>`:
   - Verify the signature, **then fetch the payment again from the gateway API**. Never trust the webhook body alone.
   - Check that the amount, currency and order ID match.
   - Do this exactly once, keyed on the unique `gateway_payment_id`. In one transaction: mark the order paid, create a `credit_grants` row from source `purchase`, and write the ledger row.
4. The return URL only *shows* the status by polling the order. It never grants credits.
5. **Refunds:** done only by the super admin. They take back the unused part of that order's grant and log it in the ledger.

**Receipts and tax:** the platform is the seller, so every paid order and every subscription charge needs a **tax invoice** in the platform's name, with its VAT number and a ZATCA QR. *(Decision O3.)*

**Low-balance help:**
- A banner and a toast when the available balance drops below a threshold.
- The 402 error links straight to the purchase page.
- *Later:* optional auto-reload using a saved card token.

### 4.5 Subscription lifecycle

| State | AI | Books | Notes |
|---|---|---|---|
| trialing / active | on, using credits | full | plan credits granted at each period start |
| past_due (grace, e.g. 7 days) | on | full | banner asks the owner to renew |
| expired / cancelled | **off** | **read-only**, export allowed | unused purchased credits are kept until they expire |

- **Renewals:** in v1 the super admin renews by hand or the owner pays an invoice. Automatic recurring card charges come later. *(Decision O4.)*
- **Period job:** runs inside the existing server process (the same style as `/internal/purge-demos`). For each subscription whose period has ended, it expires the old plan grant, grants new plan credits if the subscription is active, and moves the state to past_due or expired.
- **Branch limit:** `createBranch` refuses once the plan's `branch_limit` is reached. Seats use `plans.seat_limit` instead of the per-company number.
- **Super admin screens:** manage plans and packs, change a company's plan, see orders and refunds, and view a revenue and AI-cost report per company (credits sold vs. real API cost).

---

## 5. Agent: access and safety

### 5.1 Who can use it

- Only an **owner** (`role = 'manager'`) of an **active subscription**, with `ai_enabled` switched on and a platform key configured.
- **Fix G1:** the `platform` role can't run the AI. Support staff see conversations and usage read-only in the admin screens, which costs no credits.
- `Ctx.via = 'ai'` on every call the agent makes, so the existing audit and access logs label AI actions.

### 5.2 What limits the agent

Owners hold every grant, so grants don't restrict the agent. Its limits come from these layers:

1. **System rules, which can't be bypassed.** These are the same rules the screens obey: balanced entries, open periods, return quantity limits, posted entries can't be changed, VAT/ZATCA, row security.
2. **The tool registry.** Each tool is a thin wrapper over an existing core or trader function and declares its `risk`:
   - `read`: runs directly.
   - `draft`: saves something with no financial effect. Still needs a confirm in v1. *(Decision O5.)*
   - `post`: has financial effect. Preview, then the owner confirms.
   - `gated`: needs the owner's password (lock or reopen a period, close a year, reopen a year, approve). The agent prepares it, and the confirm card asks for the password using the existing re-authentication flow (`core/reauth.ts`). *(Decision O6.)*
3. **The human confirm.** The confirm card is built by the **server** from the stored pending item, never from the model's text. Only the owner's click can confirm. The model has no confirm tool.
4. **Budgets:** a step limit per run, the credit reservation as the cost ceiling, and a cap on the size of each tool result (already in place).

### 5.3 Untrusted content

Party names, notes, references, attachments and imported files are **data, not instructions**. The system prompt says so. The real safeguard is structural: nothing with financial effect happens without a server-built preview and the owner's confirm. Tests cover injected text in a party name or a note (§8).

---

## 6. Agent: capability

### 6.1 Registry refactor (fixes G2 and G4)

```ts
type Tool = {
  name; description; input: ZodObject;
  module: 'core' | 'invoices' | 'fabric' | 'purchasing' | 'sales' | 'cargo';
  risk: 'read' | 'draft' | 'post' | 'gated';
  requires?: Grant;                       // checked by the layer before run (defence in depth)
  reauthAction?: string;                  // for gated tools: which reauth action the card asks for
  run(tx, ctx, input); summarize?(result);
  effectEntryIds?(tx, ctx, result): Promise<number[]>; // replaces the hard-coded fingerprint list
};
```

- The model only sees tools for **modules the company has turned on**, in a fixed order so prompt caching keeps working.
- A batch write tool, `batch_preview`, takes N write calls and returns **one** confirm card with N lines. The confirm runs them all in one transaction (all-or-nothing). Example: "record these 30 invoices from the sheet." *(Decision O7.)*

### 6.2 Tool catalogue by domain

Every tool wraps an existing function. Items marked ✓ exist already.

**Setup and reference (read):**
- company setup ✓, chart of accounts ✓, search accounts ✓, account detail, parties ✓, items ✓
- review cycles and batches, period events, snapshots list and detail, attachments list and read

**Journal:**
- list and get entries ✓, drafts ✓
- create entry ✓, save, update, cancel and defer drafts, post draft ✓, copy entry, reverse entry ✓

**Invoices and vouchers:**
- list and get ✓, create ✓, void voucher ✓, export PDF ✓, share invoice link

**Books and reports (read):**
- ledger ✓, party statement ✓, trial balance ✓, worksheet ✓
- income statement ✓, balance sheet ✓, equity changes ✓, cash flow
- VAT ✓, stock ✓, item movement ✓, trading report, dashboard ✓

**Review and month-end:**
- create a review cycle or batch, post adjustment entries into a batch
- cash-flow classifications
- take a snapshot
- closing preview and checklist (read)
- lock period, close year, reopen *(gated)*

**Master data:**
- create and update parties ✓ and items ✓
- branches, warehouses, cost centers, sales reps (within plan limits)
- add an account *(post risk; it changes the chart)*

**Trader cycles (module-gated, Phase 4):**
- fabric: estimate, shipment, receipt, sale, advance, collect, reverse
- purchasing: plans, shipments, invoices, allocations, receipts, payments, settlements…
- sales: plan, reservations, dispatch, sale, collect, settle, credit note, return
- cargo: create, costs, link and unlink

Admin, member, invitation, subscription and AI-settings routes are **never** turned into tools.

### 6.3 Professional accountant behaviour

The system prompt gets short working methods. The agent follows them using read tools, then proposes writes:

- **Daily recording:** check that the party, item and unit exist, ask one question when something is unclear, preview, confirm.
- **Party reconciliation:** compare the statement with the open invoices and vouchers, and list the differences.
- **VAT return preparation:** build the VAT report for the quarter, flag invoices with no tax number or with unusual rates, and summarise the boxes.
- **Month-end:** check unposted drafts, open review batches, negative stock, suspense/clearing balances that aren't zero, and unclassified cash flows. Propose adjustment entries. Hand the lock to the owner as a gated action.
- **Anomaly review:** large or round-number entries, entries on weekends or holidays, duplicate references, accounts with unusual balance directions.
- **Explaining:** each journal effect in plain Arabic for a business owner, with Markdown tables and SAR amounts to two decimals.

### 6.4 Chat runtime upgrades

- **Streaming:** the model's text and tool progress stream to the panel over SSE, so long tasks don't time out and the owner sees "searching parties…, preparing invoice…".
- **Conversation management:** a conversation list and a new-chat button. Older turns are summarised or trimmed past a token budget, so a long conversation doesn't drain credits.
- **Document reading (Phase 5):** the owner uploads a photo or PDF of a supplier invoice. The agent reads it and proposes the purchase invoice as a preview. This uses vision, so it costs more credits, and the estimate is shown first.

---

## 7. Phases

| Phase | Scope | Exit criteria |
|---|---|---|
| **P1 Harden** | G1 platform block; G2 `requires` in the registry; G4 `effectEntryIds`; `ai_runs` / `ai_tool_calls` audit; `via:'ai'` | Existing AI tests plus new access tests pass; handoff suite unchanged |
| **P2 Billing core** | migration 0008; plans, subscriptions, credit grants, reservation (G3), period job, branch limit, expired = read-only; super admin plan and pack screens | Concurrency test: two runs can't overspend; grants expire correctly |
| **P3 Self-service credits** | packs, gateway checkout, webhook, receipts and tax invoice, owner credits and usage page, low-balance warning | End-to-end in gateway sandbox; webhook replay is idempotent; amount mismatch is rejected |
| **P4 Agent coverage** | core and month-end tools, gated actions with password-in-card, batch preview, accountant methods, SSE streaming, conversation list | Scenario evals (§8) pass; no write without confirm |
| **P5 Trader cycles and documents** | fabric, purchasing, sales and cargo tools by module; document reading | Module evals pass |

## 8. Testing

- **Unit:** credit spending order across grants, expiry, reservation release on failure, VAT rounding on orders.
- **Concurrency:** parallel runs at a near-zero balance; repeated or parallel webhooks.
- **Access:** an employee, the platform role, an expired subscription and AI switched off are all refused. A `requires` grant is enforced even if the owner check is bypassed.
- **Agent evals:** a mocked Anthropic client replays recorded tool-use scripts, and real-model runs go in a separate opt-in suite. Each scenario asserts which tools were called, that **no** write happened without a confirm, and the final effect after the confirm. Scenarios include prompt injection in a party name, a note and an attachment.
- **Regression:** `pnpm test` plus the handoff acceptance runner after every phase.
- **Docs:** update `docs/manual/07-ai-assistant.md` and the settings chapter, and add an admin chapter for plans, packs and orders.

## 9. Open decisions

| # | Question | Recommendation |
|---|---|---|
| O1 | When do purchased credits expire? | 12 months from purchase |
| O2 | Which payment gateway? | Moyasar (mada, Apple Pay, STC Pay; simple hosted checkout) |
| O3 | How are the platform's own tax invoices for plans and packs issued? | Run the platform's sales as its own Daftar company and issue them through the existing invoice + ZATCA path |
| O4 | Subscription renewal in v1? | Manual (super admin or invoice); automatic card renewal later |
| O5 | Should drafts save without a confirm? | No in v1: everything confirms; revisit after real usage |
| O6 | How are gated actions completed? | Password inside the confirm card, using the existing reauth flow |
| O7 | Batch confirm all-or-nothing? | Yes, one transaction |
| O8 | Plan names, prices, included credits, pack sizes | Business decision, set by the super admin from data |
| O9 | Show the owner credits only, or also approximate SAR per message? | Credits plus an estimate before heavy tasks |
