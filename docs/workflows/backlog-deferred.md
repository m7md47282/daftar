# Daftar — Deferred Features Backlog (build-ready specs)

Features found in the Qoyod comparison (2026-11-19) that were **not** built yet. Each spec is written so a developer can pick it up without re-doing the research.
Companion to [business-workflows.md](business-workflows.md). Read §0 there (core principles) first.

Being built on 2026-11-19, so not covered here: stock count & disposal, company-wide aging with party statements in the menu, and Excel export on reports.

## Priority and order

| # | Feature | Value | Effort | Depends on | Suggested order |
|---|---|---|---|---|---|
| A | Stock by warehouse on the product card + item movement ledger | High: answers "where did these metres go" | M | none | 1 |
| E | Ledger / statement rows open the source document | High for audit, low cost | S | none | 2 |
| D | Chart of accounts balance column | Medium | S | none | 3 |
| H | Customer summary card (remaining parts) | Medium (balances already exist) | S | none | 4 |
| C | Inline create customer / item from the invoice | Medium (data-entry speed) | S–M | none | 5 |
| F | Journal opens on the entries list | Low–medium | S | none | 6 |
| B | Draft sales invoices («حفظ كمسودة» / «حفظ وإنشاء جديد») | Medium if there is an approval flow; low for single-user shops | M–L | none | 7 |
| G | Indirect cash-flow statement | Needed for annual statements and auditors | L | none | 8 |

Effort: **S** ≤ 1 day · **M** 2–4 days · **L** 1–2 weeks, including tests and a puppeteer check.

---

## A. Stock by warehouse on the product card + item movement ledger

**Why**
- The owner asks "how much of FAB-0012 is in Jeddah, and what happened to the 50 metres sold last week?"
- Today that takes the valuation report plus the roll register plus the journal.
- Qoyod shows a per-warehouse quantity table and a movement history on the product page.

**Current state in code**
- `web/src/app/files/products.ts:70` shows only the **total** stock and a note in the items list. The card (`/products/items/:id`) has no stock section.
- Data exists:
  - `stock_places (company_id, item_id, warehouse_id, qty)` holds per-place metres; place 0 = transit.
  - `item_valuations` holds qty, value, average and buckets.
  - `stock_events (seq, kind, qty, cost, warehouse_id, shipment_id)` is the cost history.
  - `roll_moves (roll_id, qty, reason, event_id)` is the physical history.
  - `pur_document_links (document_id, event_id)` and `sales_issue_lines` link events to documents.
- `trader/stock-reports.ts`: `stockValuation` (per item / warehouse) and `rollBalances` already compute pieces of this.

**Qoyod reference:** a product page with a quantity per warehouse (on hand, value) and a «حركة الصنف» tab: date, document, in, out, balance.

**Proposed design**
- **Data:** no migration.
  - `stock_events.warehouse_id` gives the place.
  - Transfers post a send event and a receive event (place 0 in between).
  - The document comes from `pur_document_links` (purchasing side, transfers, counts) and `sales_issue_lines` / `sal_documents` (sales side). Add a lateral join per kind.
- **Server (`trader/stock-reports.ts`):**
  - `itemStock(tx,c,itemId)` returns `[{warehouse_id, name, branch, metres, value (spread of item value by metres), held (quarantine), reserved}]`, plus transit and the totals. Reuse `spread()` logic from `purchasing.ts:486` (export it) and `guardHeld` quantities.
  - `itemMovements(tx,c,itemId,{from,to,warehouse_id})` returns rows `{date, seq, kind, kind_label, document {family, kind, number, url}, warehouse, in, out, balance, unit_cost, value}`.
    - The running balance is computed in SQL with `sum(qty) over (order by seq)`, signed by kind: receipt and customer_return are +, the others are −.
    - With a warehouse filter, the per-warehouse running balance comes from events on that place.
  - Routes: `GET /api/items/:id/stock` and `GET /api/items/:id/movements?from&to&warehouse_id`.
- **UI:** on the item card (`web/src/app/files/products.ts`), add two collapsible sections:
  - «المخزون حسب المستودع»: a table with totals.
  - «حركة الصنف»: date filter, warehouse filter, rows link to the document (reuse `docUrl` / `entry-source.ts`), CSV export through the existing list export.
- **Posting:** none.

**Acceptance criteria**
- The sum of the per-warehouse metres (including transit) equals `item_valuations.qty`. The sum of values equals `item_valuations.value`.
- After a 2-line transfer `send`, the source drops, transit rises and the destination is unchanged. After `receive`, transit is 0.
- The last row's running balance in the ledger equals the current `stock_places.qty` for that warehouse filter, and the total qty when unfiltered.
- Every row whose document is known has a working link. Count, disposal and transfer rows link to their documents.
- An item with 1,000 events loads in < 1 s (index `stock_events(company_id,item_id,seq)` exists; verify).

**Risks**
- Events created by legacy invoices may have no document link. Show «مستند سابق» without a link.
- `seq` is per item, not per warehouse. A per-warehouse balance must filter, not re-sequence.

---

## B. Draft sales invoices («حفظ كمسودة» / «حفظ وإنشاء جديد»)

**Why**
- A salesperson prepares an invoice and an accountant or manager posts it.
- «حفظ وإنشاء جديد» speeds up batch entry.
- Qoyod's invoice form has «حفظ كمسودة», «حفظ واعتماد» and «حفظ وإنشاء جديد».

**Current state in code**
- `sal_documents` is **immutable**: an update trigger, no UPDATE grant, and even `SELECT … FOR UPDATE` fails (see the 0054 note).
- `postInvoice` (`trader/sales-finance.ts:72`) posts immediately. Copy mode (`?copy=`) already rebuilds a form from a saved invoice.
- Purchasing has a working draft model to imitate: `trader/purchasing.ts:4192-4266`, `draft ↔ review → approved → post`.

**Proposed design**
- **Data:** new table `sales_invoice_drafts` (migration `00NN-sales-invoice-drafts.sql`):

  | Column | Notes |
  |---|---|
  | id, company_id | |
  | branch_id, party_id | |
  | status | `draft` / `posted` / `discarded` |
  | payload jsonb | the exact body `postInvoice` takes |
  | totals jsonb | from `previewLines`, for the list |
  | version int | optimistic lock |
  | posted_document_id | |
  | created_by, updated_by, timestamps | |

  RLS like 0055. **Never** put drafts in `sal_documents`.
- **Server (`trader/sales-drafts.ts`):** `listDrafts`, `readDraft`, `saveDraft(input, id?, version?)`, `postDraft(id, version)`, `discardDraft(id, reason)`.
  - Each saves the body unchanged and validates lightly: customer exists, lines shape.
  - `postDraft` calls `postInvoice(payload)` with `request_id = 'sdraft:'+id`, then sets status `posted` and the link.
  - Optional approval: `settings.sales_draft_approval`, with posting limited to a manager or the `approve` grant.
- **Routes:** `/api/sales/invoice-drafts` (GET, POST), `/:id` (GET, PUT), `/:id/post`, `/:id/discard`.
- **UI (`web/src/app/sales/invoices.ts`):** split the save button into «حفظ واعتماد» (current behaviour), «حفظ كمسودة» and «حفظ وإنشاء جديد» (post, then reset the form keeping customer and warehouse).
  - A new list tab or chip «مسودات» on `/sales-invoices`. Opening a draft loads it into the form, as copy mode does.
- **Posting:** none until `postDraft`. Stock is **not** reserved by a draft.

**Acceptance criteria**
- A saved draft creates no journal entry, no `sal_open` row and no tax document. The ICV does not advance.
- Posting a draft produces the same entry as posting the same body directly. Posting twice returns the same invoice (idempotent).
- Editing with a stale `version` → 409.
- «حفظ وإنشاء جديد» leaves the form empty with the same customer and warehouse. The previous invoice is posted.
- A draft whose customer was stopped after saving is refused at post, with the normal message.

**Risks**
- Stock and prices can change between save and post. Show a «سيعاد حساب الأسعار والضريبة عند الاعتماد» note, and re-run `previewLines` on open.
- The AI tool catalog needs the new ops.

---

## C. Inline create customer / item from the invoice

**Why:** a new walk-in customer, or a new fabric, should not force the user to leave a half-filled invoice. Qoyod has «+ إضافة عميل» and «+ إضافة منتج» inside the dropdowns.

**Current state in code**
- `web/src/app/sales/search-pick.ts:30,39-41` already supports `createLabel` and emits `create(q)`, showing «+ <label> «text»».
- Nothing in `invoices.ts` or `quote-card.ts` sets `createLabel` or listens to `(create)`.
- Server: customer create (`trader/sales-commercial.ts` customer card save) and item create (`trader/products.ts`) both exist. The fabric card requires the three linked accounts.

**Proposed design**
- **Data:** none.
- **Customer:**
  - Set `createLabel="عميل جديد"`.
  - On create, open a small dialog (reuse `Ui` dialog) with the name prefilled from the typed text, phone, VAT number and type (individual / company).
  - Save through the existing customer API, then reload `SalesCatalog` customers, then select the new id.
  - Billing readiness is still checked by `postInvoice`; the dialog shows which fields the chosen invoice type needs.
- **Item:**
  - Set `createLabel="صنف جديد"`. A dialog with name, unit, sale price and tax.
  - The three accounts come from the company defaults (pack links / role bindings). If a default is missing, show «أكمل الحسابات في بطاقة الصنف» with a link instead of failing silently.
  - Add a server helper `quickItem(input)` that fills defaults the same way the full card does.
- Both the invoice and the quote card get this (the shared `SalesLines`).

**Acceptance criteria**
- Typing a new name → «+ عميل جديد «name»» → save → the invoice shows the new customer selected and its due date from default terms.
- A created item appears in the line with its price and tax filled. The invoice posts with stock going negative per policy (a new item has no stock).
- Cancelling the dialog keeps the typed invoice intact.

**Risks**
- An item created without real accounts. Keep the server rule that a fabric card needs its three accounts; do not loosen it.

---

## D. Chart of accounts balance column

**Why:** Qoyod's account tree shows each account's balance, so you can see at a glance where money sits.

**Current state in code**
- `web/src/app/setup/accounts.ts:288` (`AccountsView`) shows code, name, classification and status, with **no balance**.
- `GET /api/accounts` → `A.listAccounts(t,c,as_of)` (`http/app.ts:249`).
- Balances already exist in `core/books.ts:155` `trialBalance` (with groups, `max_level`, modes).

**Proposed design**
- **Data:** none.
- **Server:** add `?with_balance=1&as_of=` to `/api/accounts`.
  - Join a per-account sum of `journal_lines` up to `as_of` (default today). Use `raw` mode semantics, all years: a cumulative balance, not an annual one.
  - Group rows show the sum of their descendants (recursive CTE on `parent_id`).
  - Respect branch scope for employees.
- **UI:** a «الرصيد» column, signed by nature (debit-nature positive when debit). An «as of» date picker. A click on the balance opens `ledgerUrl(account_id, {to: as_of})`.

**Acceptance criteria**
- The sum of top-level asset balances equals the balance-sheet total assets on the same date (`core/statements.ts`).
- A group balance equals the sum of its children. A leaf balance equals its ledger closing balance.
- A branch employee sees only their branch's movements.

**Risks**
- Performance on large ledgers. Add a `journal_lines(company_id, account_id, date)` index check, or cache by book version.

---

## E. Ledger / statement rows open the source document

**Why:** an auditor clicks a ledger line and expects the invoice, not the journal entry. Qoyod links every report row to its document.

**Current state in code**
- `web/src/app/reports/open-doc.ts` only covers the legacy kinds via `docUrl` (`core/urls.ts:6-9`: sale, sale_return, purchase, purchase_return, receipt, payment). Anything else goes to the journal.
- `web/src/app/books/books.ts:130,183`: ledger rows open the **journal entry** (`journalUrl(n)`), not the document.
- The journal screen already resolves an entry's source via `web/src/app/journal/entry-source.ts` (`sourceView`: purchasing kinds, sales kinds `SALES_KIND`, legacy kinds), using a server-side source lookup.
- `core/books.ts:247,282` returns `origin` per ledger row but not the document reference.

**Proposed design**
- **Data:** none.
- **Server:** in `ledger()` and `partyStatement()`, add the source document per entry with the same lookup the journal screen uses (move it into a shared `core/entry-source.ts` if it lives in the http layer).
  - Return `source: {family, kind, id, number, label}`.
  - Batch it: one query per family over the page's entry ids, not one per row.
- **UI:**
  - `books.ts` `open(n)` → if `row.source` exists, `tabs.go(sourceView(row.source).url)`, else the journal.
  - Keep a small «القيد» link for the entry itself.
  - Same in the party statement and the trial-balance drill-down.
  - Widen `openDoc` to accept a `source` object.

**Acceptance criteria**
- Ledger rows from a new-engine sales invoice, receipt, credit note, purchase invoice, supplier payment, shipment cost, transfer and count open their document screens.
- Rows of manual entries still open the journal.
- One extra query per family per page (check with a log).

**Risks:** documents of kinds with no screen yet (e.g. `grni_match`). Fall back to the journal.

---

## F. Journal opens on the entries list

**Why:** «القيود المحاسبية» in Qoyod lands on a searchable list with a «+ قيد جديد» button. Ours lands on a blank form, so finding an entry means going to «اليومية العامة».

**Current state in code**
- `web/src/app/shell/menus.ts:151`: «القيود المحاسبية» → `JournalForm` at `accounting/journal`.
- `EntriesList` (`web/src/app/journal/lists.ts:13,36`) exists and is mounted at `accounting/entries` as «اليومية العامة» (`menus.ts:208`).
- `/accounting/journal/:number` opens one entry (`routes.ts:130`).

**Proposed design**
- **Data and server:** none.
- **UI:**
  - Point `accounting/journal` at `EntriesList`.
  - Add «+ قيد جديد» in the list header → `/accounting/journal/new` (a new route mapping to `JournalForm` with no number).
  - Keep `/accounting/journal/:number`.
  - Add filters to the list: date range, account, origin (manual / document) and text.
  - The quick-menu "new entry" shortcut goes to `/accounting/journal/new`.
- Check `routes.ts:54` (the `jkind` special cases for supplierPayment, customerReceipt and shipmentCost), which today rely on `accounting/journal` being the form.

**Acceptance criteria**
- The menu opens the list. «+ قيد جديد» opens a blank form. Saving goes to `/accounting/journal/<number>`.
- Old bookmarks `/accounting/journal/123` still work, and refresh keeps the screen (URL rule).
- The `jkind` shortcuts still open the right form.

**Risks:** the AI agent's route catalog references `accounting/journal` as the form. Update it.

---

## G. Indirect cash-flow statement

**Why**
- Annual financial statements need a cash-flow statement, and auditors and banks ask for it.
- Qoyod produces an **indirect** statement automatically.
- Ours (`core/cashflow.ts`) is **direct**: it shows next to nothing on real data.

**Why the current one shows nothing**
- `cashFlowStatement` (`core/cashflow.ts:178`) is IAS 7 direct.
- It requires a policy row, plus a *definition per account* (`kind: cash | cash_equivalent | non_cash`, `activity: operating | investing | financing`, `semantic`).
- It then allocates each cash line to its counterpart lines' activities.
- Companies never maintain these definitions. Without them, cash accounts are not recognised as cash, flows are unclassified, and the statement reports zero movement with a large unreconciled difference.

**Proposed design (indirect, no per-account setup)**
- **Data:** none required. Optional: a small override table `cashflow_overrides(account_id, activity)` for unusual accounts.
- **Classification by chart structure:**
  - **Cash** = accounts registered as cash or bank (branch cash, payment accounts: the same list the cash-transfer screen uses), plus the 111 group.
  - **Operating working capital:** current assets except cash (customers 112, inventory 113, advances 114, VAT 115, other 116/117), and current liabilities (suppliers 211, customer advances 213, VAT 214, GRNI 217).
  - **Non-cash items added back:**
    - write-down 52002;
    - depreciation (expense accounts mapped to an accumulated-depreciation contra);
    - FX unrealised (revaluation entries by origin);
    - stock loss 52001 is **not** added back, because it is already in the inventory movement.
  - **Investing:** non-current assets (12x) excluding accumulated depreciation.
  - **Financing:** equity (3x) excluding the current result, and long-term liabilities (22x).
  - Map by classification + code prefix of the default chart v3. For other charts, use the account's presentation line from `core/statements.ts` mapping.
- **Server:** `cashFlowIndirect(tx,c,{from,to,branch_id})` in `core/cashflow.ts`. It returns:
  1. Net income for the period (from the income statement function).
  2. Adjustments for non-cash items.
  3. Changes in working capital: Δ of each group between `from−1` and `to` balances (asset increase = cash out).
  4. Operating cash flow.
  5. Investing: Δ of non-current assets.
  6. Financing: Δ of equity contributions and drawings, plus loans.
  7. Net change, versus actual Δ cash. Any **difference** is shown and must be 0.

  Route: `GET /api/statements/cash-flow?method=indirect`.
- **UI:** in `web/src/app/books/statements.ts`, a cash-flow tab with a method switch, indirect by default. Drill-down from each line to the trial balance of its group. Excel export.

**Acceptance criteria**
- On the demo company, the indirect net change equals the actual Δ of the cash accounts over the period: difference = 0.00.
- A period with only a cash sale of 115 (100 + 15 VAT), cost 60: net income 40; Δinventory +60 (shown as −(−60) = +60 add-back); ΔVAT payable +15; operating = 115 = Δcash.
- Respects the branch filter and fiscal-year bounds like the other statements.

**Risks**
- Charts other than v3 may misclassify. Keep the "difference" line visible, and allow overrides.
- Internal cash transfers must net to zero (cash ↔ cash).

---

## H. Customer summary card

**Why:** the customer page should answer "how is this customer doing?" without opening reports. Qoyod's customer page shows balance, overdue, last payment and a sales total.

**Current state in code (partly done)**
- `web/src/app/sales/customers.ts:120-121` already shows chips for الذمم, المتأخر, غير المفوتر, المقدمات, حقوق واجبة الرد and مؤجل قبل التسليم. These come from `trader/sales-commercial.ts:435`.
- «عرض كشف حساب العميل» exists (`customers.ts:144`).
- **Missing:** last payment (date + amount), sales this year, invoice count, average days to pay, and links into the lists.

**Proposed design**
- **Data:** none.
- **Server:** extend the customer read at `sales-commercial.ts:435` with:
  - `activity: {last_receipt: {date, amount, number}, sales_ytd, invoices_ytd, open_invoices, avg_days_to_pay}`.
  - Sources:
    - `sales_payments` / receipts (not voided) for the last receipt;
    - `sal_documents` kind invoice not in `sales_invoice_cancellations`, from the fiscal year start, for sales and invoice counts;
    - allocations for days to pay.
- **UI:** a summary strip at the top of the card.
  - Clicking «فواتير مفتوحة» opens `/sales-invoices?party=<id>&status=open`.
  - Clicking «آخر سداد» opens that receipt.
  - Add a «سند قبض» button (prefill `party`) and a «فاتورة جديدة» button (prefill customer).

**Acceptance criteria**
- `sales_ytd` equals the sum of non-deleted invoices this fiscal year in the customer statement.
- A voided receipt is never shown as the last payment.
- The buttons open pre-filled screens, and refresh keeps them (URL params).

**Risks:** none significant. Reads only.
