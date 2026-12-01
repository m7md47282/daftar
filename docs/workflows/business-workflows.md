# Daftar — Business Workflows Reference

How each business process works: what the user does, what the system enforces, and what it posts.
Written for the product owner and for developers building on the system. Screen and document names are given in Arabic, as they appear in the app.

> Source of truth is the code. This document was built from a read of the server on 2026-11-19 (branch `core-merge-commercial`).
> Code pointers are `file:line` at that date and will drift. Paths are relative to `server/src/` unless they start with `web/`.

---

## Contents

0. [Core principles](#0-core-principles)
1. [Sales (المبيعات)](#1-sales-المبيعات)
2. [Purchases (المشتريات)](#2-purchases-المشتريات)
3. [Products & stock (المنتجات والتكاليف)](#3-products--stock-المنتجات-والتكاليف)
4. [Accounting (المحاسبة)](#4-accounting-المحاسبة)
5. [Tax (الضريبة)](#5-tax-الضريبة)
6. [Reports (التقارير)](#6-reports-التقارير)
7. [Known gaps / mismatches](#7-known-gaps--mismatches)

Every process uses the same template: **Purpose · Where · Who → Preconditions → Steps → Rules & refusals → Posted → States → Correct it → Code**.

---

## 0. Core principles

| Principle | What it means in practice |
|---|---|
| **Immutable ledger** | Posted entries are never edited or deleted. A correction is always a **new document**: return, note, void, reversal, or a new count. `sal_documents` cannot even be updated or row-locked (trigger plus no UPDATE grant). |
| **One document = one balanced entry** | Each posting document produces one journal entry with debits = credits, with at least 2 lines and at most 200. The document keeps its `entry_id`. |
| **Money is integer halalas** | `bigint`, never floating point. Input has at most 2 decimals and is not rounded; negatives and ambiguous separators are refused (`core/money.ts:15`). |
| **Quantities ×1e4** | Metres are stored at 4 decimals (QTY = 10000). Contract units such as rolls and yards convert to metres exactly, then round half up to 4 places. |
| **FX** | Rates are stored ×1e6. SAR is always 1. A foreign document **needs** a rate, and 1 is never assumed. |
| **Idempotency** | Every write accepts a `request_id`. Same id + same payload returns the first result. Same id + different payload → 409 `duplicate`. |
| **Branch scoping** | An employee only works in their own branch. A warehouse belongs to a branch. A branch-owned account (such as branch cash) can only be used on lines of its branch. |
| **Sub-ledgers own their accounts** | Customers (AR), suppliers (AP), inventory, transit, clearing, GRNI, advances and claims cannot be hit by a free journal entry once any commercial document exists (`core/journal.ts:144`). |
| **Settlement rule** | An entry owned by a document (origin invoice, voucher or item) cannot be reversed from the journal. It is corrected from its document. |
| **Period gate** | Every posting goes through `assertCanPost` (`core/fiscal.ts:158`). Locked periods and final years refuse postings. |
| **Dry run** | Posting routes accept `?dry_run=1`: the operation runs, its journal lines come back as `preview`, then everything rolls back. |
| **Feature switches (currently OFF)** | Server (`core/features.ts`): `control:false`, `receivedCheck:false`, `autoReceive:true`. Web (`web/src/app/core/features.ts`): `control:false`, `shipmentReceiveTabs:false`. The code behind them is kept. |

### Account roles used in this document (default chart `fabric-trading@3.0.0`, 253 accounts)

| Role | Code | Name |
|---|---|---|
| customers (local / foreign) | 1120101 / 1120102 | ذمم العملاء |
| suppliers (local / foreign) | 2110101 / 2110102 | ذمم الموردين |
| inventory | 11301 | المخزون |
| transit | 11303 | بضاعة في الطريق |
| allowance (write-down) | 11309 | مخصص انخفاض المخزون |
| advances to suppliers | 11401 | دفعات مقدمة للموردين |
| input VAT | 11501 | ضريبة المدخلات |
| card clearing | 11604 | تحصيلات مزود الدفع |
| claims | 11605 | مطالبات |
| purchase clearing | 11701 | حساب وسيط الشحنات |
| unbilled AR | 11202 (else 11211) | إيراد غير مفوتر |
| customer advances | 21301 | دفعات مقدمة من العملاء |
| customer credits | 21302 | أرصدة دائنة للعملاء |
| contract liability | 21311 | التزام عقد |
| output VAT | 21401 | ضريبة المخرجات |
| GRNI | 21701 | استلام غير مفوتر |
| sales / service revenue | 41001 / 43001 | المبيعات / إيراد الخدمات |
| sales returns / allowances | 42001 / 42002 | مردودات / مسموحات المبيعات |
| FX gain / loss | 44002 / 57001 | فروق العملة |
| tax conversion | 44004 | — |
| **count gain (new)** | **44005** | **زيادات جرد المخزون** |
| COGS | 51001 | تكلفة البضاعة المباعة |
| pending COGS / rounding / return variance | 51004 / 51005 / 51006 | — |
| stock loss | 52001 | عجز وفاقد وتلف مخزون معتمد |
| write-down | 52002 | انخفاض قيمة المخزون |
| card fees | 53005 | عمولات مزود الدفع |
| ineligible expense | 57003 | — |

Roles resolve through a **dated binding** first (`account_role_bindings`). The fallback is the chart code above, and an older chart falls back to the company's pack links.

---

## 1. Sales (المبيعات)

Sales engine: `trader/sales-common.ts`, `sales-commercial.ts`, `sales-finance.ts`, `sales-fulfil.ts`, `sales.ts`, `sales-math.ts`. UI: `web/src/app/sales/*`.

**Shared rules for every sales document**
- Writing needs the `fabric` or `invoice` grant (`sales-common.ts:30`).
- **Customer** must exist with `kind='customer'`. New business is refused for a `stopped` or inactive customer (409), and for a branch outside the customer's `selected` branches. Collections and corrections of old documents are still allowed for a stopped customer (`sales-common.ts:264`).
- The warehouse must belong to the document's branch (`sales-common.ts:295`).

### Line calculation (shared by quote, order and invoice)

| Step | Rule |
|---|---|
| Quantity | 8 decimals in the contract unit. A roll count must be a whole number. |
| Metres | qty × unit factor (exact), then rounded half up to 4 places. Typed roll lengths must match the roll count. |
| Price | Required; a blank price is **not** zero. |
| Gross | round(qty × price) |
| Line discount | `amount` / `percent` (0–100, 2 decimals) / `unit` (needs `settings.unit_discount`). Cannot exceed gross. The UI defaults to %. |
| Header discount | Spread over non-alternative lines in proportion to their base, largest remainder first. Cannot exceed the lines' total. |
| VAT exclusive | vat = round(after × rate) |
| VAT inclusive («السعر شامل») | net = round(after × 10000 / (10000 + rate)); vat = after − net |
| Tax version | The definition in force **on the document date** (the line's, or the item's `sale_tax_id`). The UI defaults to VAT-S. |
| Alternatives | Lines with `alternative_of` are excluded from totals and get no header share. |
| Partial conversion | Cumulative (`partOf`); the last part takes the remainder. |
| SAR conversion | `convert(v, rate)`. The halala difference goes to the largest revenue credit line, never to a rounding account. |

The UI shows the totals bar (الإجمالي، الخصومات، الضريبة، الصافي) **above** the lines table. Each row shows its own الصافي / الضريبة / الإجمالي. Totals are recalculated live (local estimate, then a debounced `POST /api/sales/lines/preview`). There is no «معاينة» button.

---

### 1.1 Quote (عرض سعر)

- **Purpose:** offer prices to a customer or prospect. It posts nothing.
- **Where:** المبيعات → عروض الأسعار · `/sales/quotes`, `/sales/quotes/new`, `/sales/quotes/:id`
- **Who:** `fabric` / `invoice`

**Preconditions:** either a customer, or a prospect with a name and contact.

**Steps**
1. Pick the customer (searchable) and the date. «صالح حتى» defaults to date + `settings.quote_days`.
2. Add lines: item (searchable), unit, qty, price, discount, tax. Totals update live.
3. Save → status `saved`. Then submit → `submitted`.
4. Mark accepted (needs an acceptance reference) or rejected (needs a reason).
5. From the card: «إنشاء فاتورة مبيعات», «إنشاء أمر بيع», PDF/print, copy, edit/revise.

**Rules & refusals**
- Edit only while `saved` with no unreleased conversion.
- `valid_until` cannot be before the date.
- Submit needs at least one non-alternative line, and a rate if the currency is not SAR. An expired quote cannot be submitted or accepted.
- Revise or renew needs a reason. It creates version+1 on the same `root_id` and marks the old version `superseded`. A line cannot go below what was already converted.
- «إلغاء المتبقي» (cancel remainder) needs a reason. It adds qty − cancelled − converted to `cancelled_qty`.

**Posted:** nothing. No entry, no receivable, no reservation.

**States:** `saved → submitted → accepted | rejected`; `superseded` when a new version is made. `expired` is derived (valid_until < today).

**Correct it:** revise (new version) or cancel the remainder.

**Code:** `sales-commercial.ts:742-938` (save/submit/accept/revise), `:1035` (expiry), `quotePrint()`, `pdf/render.ts quoteHtml`; UI `web/src/app/sales/quote-card.ts`.

### 1.2 Quote → sales order (تحويل عرض إلى أمر بيع)

- **Purpose:** turn an accepted quote's remaining quantities into a draft order.
- **Where:** quote card → «إنشاء أمر بيع»

**Preconditions:** the quote is `accepted`, not expired, and not superseded or rejected. Its customer is a real customer that passes the fresh check.

**Rules**
- All versions of the family are locked.
- Each line's qty must be ≤ qty − cancelled − converted across the whole `root_id`.
- Alternatives cannot be converted.
- Amount discount and header share follow the converted qty cumulatively.
- An order line tied to a quote must keep the same customer, item and unit, and is capped by the quote's remainder.
- Releasing a conversion needs a reason, and the order's remainder must already be cancelled with nothing executed, billed or reserved.

**Posted:** nothing. Creates a **draft** order plus `sales_quote_conversions` rows.

**Code:** `sales-commercial.ts:1044-1111`, `:1221-1233`.

### 1.3 Quote → sales invoice (تحويل عرض إلى فاتورة)

- **Purpose:** invoice straight from a quote, the same way a PO becomes a purchase invoice.
- **Where:** quote card → «إنشاء فاتورة مبيعات» opens `/sales-invoices/new?quote=<id>` with a banner linking back to the quote.

**Rules**
- The server refuses a `quote_id` that is rejected, cancelled, superseded, or for another customer (`sales-finance.ts:91-96`).
- The invoice stores `quote_id`, `quote_root_id` and `quote_ref` in its payload. The quote lists its invoices by `quote_root_id`, excluding deleted ones.
- See §7: this path does **not** consume the quote's remaining qty, and the server does not check expiry.

**Posted:** as a normal direct invoice (§1.5).

### 1.4 Sales order (أمر بيع) and the credit gate

- **Purpose:** commit to a customer before invoicing or delivering. It reserves and tracks progress.
- **Where:** المبيعات → أوامر البيع · `/sales/orders`
- **Who:** `fabric` / `invoice`. Approving or rejecting needs a manager or the `approve` grant.

**Steps:** save as draft → submit (`pending`) → approve, or reject (needs a reason) → bill and/or dispatch against it → revise (approved only) or cancel the remainder.

**Rules & refusals**
- The currency must be in the customer's `allowed_currencies`.
- `control_terms` is `delivery` or `shipment`. Terms default to the customer's.
- A line already used or reserved cannot be deleted, cannot change item or unit, and its qty cannot drop below used + cancelled.
- A revision locks customer and currency once anything has been billed or executed.
- With `separate_approver`, the creator cannot approve (unless a manager).
- Approval needs a fresh customer, a rate for foreign currency, and valid line taxes on the date, then runs the **credit gate**.

**Credit gate** (`sales-commercial.ts:1298-1350`)

| Item | Rule |
|---|---|
| Exposure | AR + unbilled + open approved orders (when `credit_include_orders` is on) |
| Over | exposure after this order − credit limit (0 when `credit_unlimited`) |
| Approved exception | A matching approved exception is consumed (`used+1`) and the result is `override`. |
| Otherwise | Policy `warn` → a warning; anything else → refused with 409 |
| Note | Advances and credits are shown but **not** deducted. |

**Progress:** a direct invoice counts as billing and execution. A before-delivery invoice counts as billing only. A dispatch, net of returned qty, counts as execution. Returns never reopen the order.

**Posted:** nothing.

**States:** `draft → pending → approved`; `rejected` (saving it again moves it back to draft); `revision`. A separate `remainder_status` is `active` or `cancelled`.

**Code:** `sales-commercial.ts:1181-1457`, `:1495`.

### 1.5 Sales invoice (فاتورة مبيعات)

- **Purpose:** bill the customer. It creates the receivable, the VAT and the tax document. On the direct path it also moves stock out.
- **Where:** المبيعات → فواتير المبيعات · `/sales-invoices`, `/sales-invoices/new`, `?copy=<id>`, `?quote=<id>`
- **Who:** `fabric` / `invoice`

**Three paths** (required, `sales-finance.ts:79`)

| Path | When | Revenue | Stock |
|---|---|---|---|
| `direct` | Goods leave with the invoice (the normal case) | recognised now | out now (Dr COGS / Cr inventory) |
| `before` | Bill now, deliver later | goes to contract liability 21311 until delivery | out at delivery |
| `after` | Bill deliveries already made | clears unbilled 11202 | already out |

**Steps (direct, as on the screen)**
1. Pick the customer (searchable). The due date fills in from the customer's terms.
2. Pick the **warehouse**. That is all; no roll tables are shown. A roll picker appears only on lines sold by the roll.
3. Add lines. The totals bar above the table and each row's figures update live.
4. Optionally record the payment now: receipt parts in the same transaction, with any excess going to an advance.
5. Save. There is no review step.

**Rules & refusals**
- The customer must pass the fresh check, except on `after`. Missing billing data blocks the issue; the system does not silently switch to a simplified invoice.
- A foreign currency needs a rate. `after` is SAR only, takes `delivery_part_ids` of this customer that are not already billed, and allows services only as standalone lines.
- **Order lines:** the order must be approved, with the same customer, branch and currency. Qty must be ≤ the order's `remainingBill`, and on `direct` also ≤ `remainingExec`. Amounts are taken cumulatively from the order line.
- **Roll unit on direct:** the number of picked rolls must equal the rolls sold.
- A tax reason is required when the tax version demands one.
- **Credit gate** runs on the standalone lines' SAR value minus the cash received now.
- **Negative stock:** free stock = place − quarantine − other customers' reservations. Selling beyond it needs `settings.allow_negative`, a manager, a `negative_reason`, and the `pending_cogs` role bound. The uncovered metres are costed at the last actual average, else the card estimate; if neither exists the sale is refused.
  - The UI **auto-retries** with a standard reason when the server answers `reason_missing` (`web/src/app/sales/invoices.ts:282`).

**Posted**

| Path | Dr | Cr |
|---|---|---|
| direct | customer control (gross SAR, with party) | revenue 41001/43001 or the item's own revenue account (net); output VAT 21401 |
| before | customer control | contract liability 21311 (net); output VAT 21401 |
| after | customer control | unbilled 11202 (net + VAT, with party) |
| direct, stock | COGS 51001 (+ pending COGS 51004 for uncovered metres) | inventory 11301 |
| receipt now | cash / bank / card clearing 11604 | customer control (any excess → 21301 advance) |

- **Sub-ledger:** a `sal_open` row of kind `ar` (SAR base, plus original amount and rate when foreign). The due date is date + the customer's terms unless typed.
- **Tax document:** an internal record chained with UUID, ICV, previous hash and QR. It is sent to ZATCA separately (§5.3).
- **Stock:** `sellMetres` → `stock_events` issue, `stock_places` −, rolls taken automatically (or as picked); reservation consumed. Recorded in `sales_issue_lines`.

**Pay state** (shown as a chip on the list)

| State | Condition |
|---|---|
| `cancelled` («محذوفة») | deleted |
| `paid` | remaining ≤ 0 |
| `overdue` | due < today |
| `partial` | remaining < gross |
| `open` | otherwise |

The list filter «مفتوحة» covers open, partial and overdue.

**Row actions on the list:** سداد (opens a receipt pre-filled), عرض, PDF, طباعة, تصدير, نسخ, حذف.

**Correct it:** before any payment, note, return, dispatch or authority send → delete (§1.7). Otherwise use a credit/debit note (§1.12) or a return (§1.13).

**Code:** `sales-finance.ts:72-294` (postInvoice), `:465-508` (payState / list), `invoicePrint()`; UI `web/src/app/sales/invoices.ts`, `lists.ts`.

### 1.6 Copy invoice (نسخ فاتورة)

- **Purpose:** start a new invoice from an existing one.
- **Where:** list row → «نسخ» opens `/sales-invoices/new?copy=<id>`

**Rules:** the form is filled with the source's customer, warehouse and lines, and everything stays editable. It saves as a **new** invoice with a new number and today's date. The source is untouched.

### 1.7 Delete (cancel) invoice (حذف فاتورة)

- **Purpose:** undo an invoice that was a mistake, before anything depends on it.
- **Where:** list row → «حذف» (asks for a reason) · `POST /api/sales/invoices/:id/cancel`

**Refused (409) when the invoice:**
- came from a sales order;
- was sent to the authority (tax status ≠ internal, or `chain_icv` set);
- has any allocation or payment (remaining ≠ gross);
- has any note or credit;
- has a return, a dispatch, or a write-off;
- is already deleted.

**Posted (mirror)**
- Sold fabric comes back through a sound return at its exit cost, settled on the spot: Dr inventory / Cr COGS.
- The other lines of the original entry are mirrored (sides swapped). `reverses_entry_id` is set only when every line is mirrored.
- The AR row is zeroed. "After"-path deliveries return to unbilled.
- The tax document becomes `cancelled`. A row is added to `sales_invoice_cancellations` (`sal_documents` itself is never updated).

**States:** any open invoice → `cancelled`. It stays visible, muted, with its reason.

**Afterwards:** dispatch, notes, payments and the open-invoice picker all refuse it.

**Code:** `sales-finance.ts:361-434`, migration `0054-sales-invoice-cancel.sql`.

### 1.8 Dispatch & delivery (صرف / تسليم)

- **Purpose:** move goods for an order, or for a before-delivery invoice, then confirm delivery.
- **Where:** المبيعات → التسليمات
- **Who:** `fabric`

**Dispatch rules**
- The source is an approved, active order line, or an invoice line on the `before` path. Fabric only, same customer and branch. Refused for a deleted invoice or an expired reservation.
- A roll contract takes whole rolls at their full remaining length.
- Qty must be ≤ the undispatched qty on the invoice line, or ≤ the order's `remainingExec`.

**Delivery confirmation rules**
- Needs `evidence_ref`.
- Qty must be ≤ what is in transit, on this dispatch's own rolls.
- A foreign-currency order cannot be delivered unbilled.

**Return of undelivered goods:** needs a reason. Only the open in-transit part, back onto the same rolls.

**Posted**

| Event | Dr | Cr |
|---|---|---|
| Dispatch | transit 11303 (only when the place accounts differ) | inventory 11301 |
| Delivery, stock | COGS 51001 | transit 11303 |
| Delivery, billed before | contract liability 21311 (net − credited) | revenue 41001 |
| Delivery, not billed | unbilled 11202 (net + VAT, with party) | revenue 41001; output VAT 21401 |

**Code:** `sales-fulfil.ts:207-568`.

### 1.9 Customer receipt (سند قبض)

- **Purpose:** record money received from a customer and apply it to their invoices.
- **Where:** المبيعات → سندات القبض · `/sales/receipts`; also «سداد» on an invoice row
- **Who:** `fabric` / `invoice`. A stopped customer can still pay.

**Steps**
1. Pick the customer (dropdown). Their open invoices load automatically.
2. Enter the amount and method: cash, transfer, mada, card, or rep (custody).
3. Allocation:
   - **Automatic (oldest first, «الأقدمية»)** is the default. The amount fills invoices from the oldest due date. An invoice pre-selected from «سداد» goes first. Foreign invoices are skipped.
     - Example: 150 against invoices of 100 + 100 → the first is paid, the second shows 50 remaining.
   - **Manual:** type the amount for each invoice.
4. Any excess becomes an **advance** («الزائد كدفعة مقدمة»).
5. Save. There is no preview; the form resets.

**Rules & refusals**
- Part status is pending, confirmed or failed; failed parts cannot be mixed with confirmed ones. A rep part needs a custody account and must be confirmed.
- Duplicate payment references are refused or replayed.
- Allocations: no duplicate invoice; each must belong to the same customer and be in SAR. Each amount must be ≤ that invoice's remaining; the total must be ≤ the confirmed amount. `sale_id` and `allocations` cannot both be sent.
- An excess without `unallocated='advance'` is refused.
- **Foreign invoice:** confirmed parts only, no mada. It settles in the original currency and releases a proportional share of the SAR book value; the difference goes to FX gain or loss. No advance.

**Posted**

| Dr | Cr |
|---|---|
| cash / bank (mada & card → card clearing 11604) | each invoice's own customer control account (with party) |
| | customer advances 21301 (excess) |

**Sub-ledger:** `sal_open` AR rows are reduced through allocation rows. An excess opens an `advance` row.

**States:** posted → `voided`.

**Correct it:** edit (§1.10), void, or partial reversal.

**Code:** `sales.ts:488-616` (collect), `sales-finance.ts:687` (open invoices); UI oldest-first `web/src/app/sales/money.ts:188-194`, picker `web/src/app/docs/pickers.ts` (OpenInvoicePicker).

### 1.10 Receipt edit / void / partial reversal (تعديل / حذف السند / عكس جزئي)

- **Where:** receipt list row menu: عرض, تعديل, PDF, طباعة, تصدير, تسوية مزود الدفع, «حذف السند (تراجع)».

| Action | What it does | Refused when |
|---|---|---|
| **Void** («حذف السند») `POST /api/sales/receipts/:id/void` | Mirror entry (`receipt_reversal`). Each invoice reopens by what this receipt paid. The advance is zeroed. Payments are marked reversed. Rep custody gets a negative entry. | already voided; partly reversed; a card part already settled; an allocation partly reversed; the advance it created was used |
| **Edit** `POST /api/sales/receipts/:id/replace` | Void + a new `collect` in one transaction. The UI reopens the form filled in. | same as void |
| **Partial reversal** (bounced cheque, chargeback) | Needs a reason. Reopens allocations newest first. | amount goes beyond what was allocated |

**Code:** `sales-finance.ts:868-981`.

### 1.11 Card settlement (تسوية مزود الدفع) and advances (الدفعات المقدمة)

**Card settlement**
- Needs a unique statement reference and a bank. Only confirmed mada/card parts. Amount ≤ amount − settled − reversed. Fee < gross.
- Posts Dr bank (net) + Dr fees 53005 / Cr card clearing 11604.
- Branch (2026-11-19): taken from the receipts it settles when they are all from one branch; receipts from several branches need it named (the screen has a «الفرع» field and a branch column). Before, a company with two branches got «حدد الفرع» with no field to fill.
- Code: `sales-finance.ts settleCards`.

**Advances**

| Action | Rules | Dr | Cr |
|---|---|---|---|
| Receive | Fresh customer, billing data ready, VAT ≤ gross. Opens an `advance` row and a tax record. | cash | 21301 (net), 21401 (VAT) |
| Apply | Same customer. With `auto`, VAT comes off in proportion. The allocation date is chosen on the screen («تاريخ التخصيص», default = the latest of today, the source date and the invoice date) and may not precede the advance/right nor the invoice (2026-11-19; same rule for applying a credit right). | 21301 + 21401 | customer control |
| Refund | Needs a reason and a cash account. The VAT slice is reversed with its own tax record. | 21301 (+ VAT) | cash |

### 1.12 Credit / debit notes (إشعار دائن / مدين)

- **Purpose:** change what a customer owes on an invoice without moving goods: price corrections, allowances, or settling a return.
- **Who:** `fabric` / `invoice`

**Rules**
- A reason is required. One customer and one invoice per note.
- Sources: invoice lines, return lines, or unbilled delivery lines.
- Refused for a deleted or written-off invoice. Not available on foreign-currency invoices.
- **Credit note caps:** net ≤ line net − already credited (unless from a return); VAT ≤ line VAT; ≤ the return's unsettled amount.
- For a `before` line: posted to contract liability if nothing was delivered yet; refused if partly delivered.

**Posted**

| Note | Dr | Cr |
|---|---|---|
| Credit, from a return | sales returns 42001 + output VAT | customer control up to what is owed; the rest → 21302 credit (`sal_open` `credit` row) |
| Credit, allowance | allowances 42002 (services: service returns) + output VAT | same as above |
| Debit | customer control (new `ar` row) | revenue (or 21311 if not yet fulfilled) + output VAT |
| Unbilled-delivery correction (credit only) | revenue | unbilled 11202 |

The tax record uses the same invoice type as the original. **Code:** `sales-finance.ts:514-637`.

### 1.13 Sales return (مرتجع مبيعات)

- **Purpose:** take goods back.
- **Where:** المبيعات → المرتجعات

**Rules**
- Needs a reason. Lines point to issue lines of one customer.
- Condition must be `sound`, `quarantine` or `damaged`.
- Metres ≤ issued − already returned.

**Posted**

| Condition | Dr | Cr |
|---|---|---|
| sound / quarantine | inventory 11301 (back onto the sold rolls; quarantine → a new quarantine piece roll) | COGS 51001 (split between actual and pending estimate) |
| damaged | stock loss 52001 | COGS 51001 (+ pending COGS) |

A return does **not** credit the customer by itself. The amount owed back is settled later with a credit note from the return (§1.12).

**Sound return while the item is short (negative stock)** — corrected 2026-11-19.

The returned metres come back at their original cost. While the item is short, they are exactly what the short sales are waiting for, so they work like a receipt that arrives during a shortage (§3.4):
1. The returned metres' cost is reversed out of cost of sales.
2. The same metres cover the oldest pending metres. Their actual cost becomes those sales' cost, and the matching estimate is released from pending COGS (51004).
3. Only metres beyond the shortage join the average.
4. Nothing goes to the rounding account.

The pending-slice replay (`pendingSlices`) follows the same order, so each short invoice still knows which metres covered it.

Example (the demo case):
- 400 m bought at 9.
- 150 + 100 + 200 m sold: stock −50 m, pending 450.
- 10 m sound back from the 100 m sale (cost 90).
- After the return: stock −40 m, pending 360, net inventory +90, rounding 0. The posted entry nets to Dr inventory 90 / Cr pending COGS 90. The 90 cost-of-sales reversal and the 90 cover cancel out.
- 240 m then bought at 12: stock 200 m worth 2,400, cost of sales 4,080, pending 0.

Before the fix, the return was costed as a plain receipt into negative stock. The whole short value went to rounding and the estimate stayed open (demo entry 136: Dr inventory 450 / Cr COGS 90 / Cr rounding 360).

Books posted that way are corrected by `server/scripts/repair-negative-returns.ts`. It replays the item and posts the difference as one «تصحيح تكلفة» entry (`pur_documents.kind = cost_correction`) linked to the return's stock event.

**Code:** `sales-fulfil.ts` (receiveReturn, pendingSlices), `purchasing.ts` (returnMetres; `fold` → customer_return; recostItem).

---

## 2. Purchases (المشتريات)

Engine: `trader/purchasing.ts` (most of the logic), `orders.ts`, `purchase-math.ts`, `suppliers.ts`, `control.ts`. UI: `web/src/app/purchasing/*`.

**Shared rules for every purchase document**
- **Supplier:** must be active. *New business* (invoice, advance, shipment open, PO approval, PO↔shipment link) also refuses a `stopped` supplier, or a branch outside the supplier's selected branches. Payments, returns, notes and settlements are still allowed (`purchasing.ts:638`, `suppliers.ts:780`).
- **AP control account:** the lot's own account → the supplier card's account → role `payables` / `payables_foreign` by the supplier's **scope** → the pack link. A foreign supplier with no foreign account is refused (`control.ts:44-61`).

### 2.1 Purchase order (أمر شراء)

- **Purpose:** agree quantities and prices with a supplier before invoicing. It posts nothing.
- **Where:** المشتريات → أوامر الشراء · `/purchases/orders`

**Steps:** draft → approve → invoice against it (in full or in parts) → cancel the remainder if needed.

**Rules & refusals**
- Reference, date and branch are required. The supplier is only required at approval, and must then pass the open check.
- The warehouse must belong to the branch. `valid_until` and `expected` cannot be before the date. Terms are 0–3650 days.
- The currency must be active. A non-SAR rate is required.
- A line discount cannot exceed qty × price. The tax treatment is required at approval. Service lines have no metres or rolls.
- Approval is refused if the unit or tax-version snapshots changed since the order was saved.
- Cancel is refused if the order has been invoiced, has an invoice draft, or is linked to an open shipment.
- Cancel remainder: approved only, and no invoice draft.
- **Link to a shipment:** the order is approved, the shipment is open, same branch, and the shipment has no supplier or the same one. A fully invoiced order cannot be linked. Unlinking is refused once an invoice from the order is on that shipment.

**Posted:** nothing.

**States:** `draft → approved → (remainder cancelled) | cancelled`.

**Code:** `orders.ts:254-676`.

### 2.2 Purchase invoice (فاتورة مشتريات)

- **Purpose:** record what the supplier billed. Goods cost waits in clearing until the shipment allocates it and the goods are received.
- **Where:** المشتريات → فواتير المشتريات · `/purchases/invoices`; the card is `web/src/app/purchasing/invoice-card.ts`

**Line kinds**

| Kind | Meaning | Where its cost goes |
|---|---|---|
| `goods` | the fabric itself | clearing 11701 → stock at receipt |
| `direct` | a cost for one named item on this invoice, its shipment or its order | clearing → that item only |
| `shared` | a service distributed over the shipment («أصل — تُوزع») | clearing → spread by the allocation method |
| `ineligible` + `asset:true` | a service capitalised but not distributed («أصل — لا تُوزع») | the service card's `service_asset_account_id` (refused if the card has none) |
| `ineligible` | a service expensed (qty × price) | the service card's posting or expense account, else role `ineligible` 57003 |

The service card's `cost_treatment` decides the kind: inventory → shared, asset → asset, else → ineligible.

**Steps**
1. Pick the supplier. Line defaults fill from the supplier and item.
2. Optionally pick a PO. Its lines and shipment link fill in automatically.
3. Add lines (goods, services, direct costs). A direct cost may only name goods on this shipment.
4. Set the tax treatment.
5. Save. Without a shipment, the invoice is a **direct purchase** (§2.3).

**Rules & refusals**
- Lines are required. A non-SAR rate is required (SAR = 1).
- The supplier's `external_ref` is unique per supplier, ignoring case, spaces and Unicode form (NFKC).
- **PO auto-link:** each order must be approved and match the supplier, branch and currency. Goods and direct lines must come from order lines when `order_id` is set. Item, unit and kind must match. Qty must be ≤ the remaining qty.
  - A price or discount that differs from the order needs `price_reason` and a manager.
  - With more than one linked shipment, the user must choose one.
- `discount ≤ net`.
- Units: a fixed unit sets the metres, and typed metres must equal the conversion. A roll unit sets the roll count.
- **Tax treatments:**
  - **Line-level domestic tax:** VAT = round((net − disc) × rate). It cannot be mixed with an invoice-level import or reverse charge.
  - **Deductible %:** a positive % needs confirmation. For domestic tax it also needs the supplier card's registration.
  - **`import_paid` / `import_return`:** foreign supplier. Needs a customs reference and date (≤ the invoice date), a positive base, tax = base × rate within 1 halala, importer confirmation, and a declaration not already used.
  - **`reverse_charge`:** foreign supplier. Needs confirmation of non-resident, service, and place of supply in the Kingdom. The invoice must be `nature=service` with no goods or direct lines.
- Once receiving has started on the shipment, its cost is **locked** and new sources are refused (`COST_LOCKED`). A direct cost arriving after receipt is split between stock and clearing.

**Posted**

| Dr | Cr |
|---|---|
| clearing 11701 (eligible cost incl. non-deductible VAT) | supplier control (with party) |
| input VAT 11501 (recoverable) | bank (import VAT paid at customs) |
| expense or service asset account (ineligible lines) | output VAT 21401 (reverse charge) |
| ± tax conversion 44004 | |

**Sub-ledger and shipment records**
- A `supplier_open` lot of kind `payable`: the original in the document currency, carrying and historical values in SAR. The due date is typed or comes from the supplier's terms.
- Each eligible line is split onto `shipment_sources` / `item_caps`. A shared line marks the approved allocation `stale`.

**Drafts:** `draft ↔ review → approved` (manager) → post. An approved draft cannot be edited.

**Payment status on the list:** مدفوعة / مدفوعة جزئيًا / متأخرة / معكوسة / مسترجعة, with a due date. The «سداد» button opens `/purchases/vouchers?party=…&pay=<id>` pre-filled.

**Correct it:** reversal (§2.12) before any payment or receipt; otherwise a supplier note (§2.11) or a return (§2.10).

**Code:** `purchasing.ts:1444-1728` (post), `:1367-1439` (PO link), `:1228-1305` (tax), `:4192-4266` (drafts).

### 2.3 Direct purchase (شراء مباشر — `receive_now`)

When an invoice has no shipment and no order shipment, the UI sends `receive_now`. One transaction then:
1. opens a shipment with `ownership=received`;
2. posts the invoice;
3. approves the `financial` allocation;
4. receives every metre into the given warehouse (or the branch's first one).

Goods lines need metres > 0. The net effect is Dr inventory / Cr supplier, through clearing. **Code:** `purchasing.ts:1444-1471`.

### 2.4 Shipment (شحنة) — allocation, pricing, residues, close

- **Purpose:** collect the goods invoices and every landed cost (freight, customs, services), spread the costs over the items, then receive.
- **Where:** المشتريات → الشحنات · `/purchases/shipments/:id`, with tabs including التوزيع
- **Who:** `fabric`. Approving `ability` or `margin` needs a manager.

**Fields**
- Ownership is `before_control | in_transit | received`. With `control` off, new shipments are `in_transit` and `before_control` is refused. Changing ownership needs a reason.
- Logistics: `planned → shipped → arrived → cleared → delivered`. Cost status: `open | complete`.

**Allocation methods** (all use largest-remainder rounding, with ties broken by key)

| Method | Spreads shared cost by | Notes |
|---|---|---|
| `financial` | each item's goods cost | the default; used by direct purchase |
| `metres` | metres | |
| `rolls` | roll count | typed roll counts override and must be positive integers |
| `ability` | (R − D): expected revenue − direct cost | every item needs R > 0 and positive gross profit; manager + `policy_reason` |
| `margin` | target = R × (ΣD + S)/ΣR − D → the same margin on every item | no negative shares; manager + `policy_reason` |
| `manual` | typed shares | must sum exactly to the source |

- R = metres × price (yards × 10000/9144).
- `turnover` is for planning only and cannot be approved.
- A per-source mixed plan (`pools`) must cover every shared source.
- The UI shows a six-method comparison side by side.

**Steps**
1. Add goods invoices and costs. One allocation group is made per order line, or per invoice line when there is no order.
2. Pick a method and compare.
3. **Approve.** The previous approved version becomes `stale`, and `item_caps.shared_base` is updated.
4. **Auto-receive** (`autoReceive` on): approval also receives every open metre into the branch's first warehouse, dated today.
5. **Pricing step:** suggested selling prices keep one margin across items:
   - unit landed cost = (goods + shared) / metres;
   - price = cost × anchor price / anchor cost.
   Writing prices to the item cards needs a manager and an effective date ≤ today.
6. **Residues:** an item fully received but with cost left over → Dr expense (default role `ineligible`) / Cr clearing (reversed if negative).
7. **Close.**

**Rules & refusals**
- Approval is refused once the cost is locked.
- A direct cost on an item with more than one group needs a named beneficiary.
- A cost cannot exist before any goods invoice.
- A closed shipment refuses every document.
- Close needs:
  - an approved current allocation;
  - clearing at zero (goods + shared = taken);
  - no open GRNI;
  - the quantity check, only when `receivedCheck` is on (it is currently **off**).
- Reopen needs a reason and posts nothing.

**Posted:** approval itself posts nothing. Receiving posts (§2.6), and residues post Dr expense / Cr clearing.

**Code:** `purchasing.ts:1034-1109` (open/update), `:1870-2035` (methods), `:2351-2460` (approve/auto-receive), `:5623-5687` (residues), `:5921-5970` (pricing), `:3976-4005` (close/reopen); UI `web/src/app/purchasing/shipments.ts`, `allocation-compare.ts`.

### 2.5 Customs declaration (بيان جمركي) and cash cost (تكلفة نقدية)

| | Customs | Cash cost |
|---|---|---|
| Needs | reference, declaration date ≤ posting date, importer confirmation, duty or VAT (VAT needs a positive base) | three confirmations, cost type, description (≤500), reference |
| Unique | reference across invoices and declarations | reference across invoices, cash costs and drafts |
| Dr | clearing (duty + non-deductible VAT); input VAT 11501 (recoverable) | clearing 11701 |
| Cr | bank (duty + VAT) | bank / cash |
| Effect | duty → a shared or direct source; non-deductible VAT → shared; allocation marked stale | a shared source |

**Code:** `purchasing.ts:5178-5251`, `:5105-5165`.

### 2.6 Goods receipt (استلام بضاعة)

- **Purpose:** move allocated goods from clearing into stock.
- **Where:** automatic on allocation approval (auto-receive), or from the shipment.

**Rules**
- GRNI mode (receipt before invoice) is **always refused**.
- The allocation must be ready and the item's cap must exist.
- Metres must be ≤ cap metres − taken − pending GRNI. For roll-priced items, rolls must be ≤ remaining rolls.
- Cost = the share of the remaining goods and shared cost for the metres received now, against those received later.

**Posted:** Dr inventory 11301 / Cr clearing 11701, through `effectLines`. Rolls are created with unique barcodes. Earlier sales made below zero are covered first, and the difference goes to COGS.

**Code:** `purchasing.ts:2588-2694`, `:2508-2579`.

### 2.7 Supplier payment (سند صرف) — single and multi-invoice

- **Purpose:** pay a supplier and settle their invoices.
- **Where:** المشتريات → سندات الموردين · `/purchases/vouchers` (box «سداد فواتير المورد»); also from «سداد» on an invoice row
- **Who:** `fabric`

**Steps**
1. Pick the supplier. Their open invoices load.
2. Enter the total.
3. Allocation:
   - **Automatic, oldest first:** fills by document date, then id (`supplier_open` has no due date).
   - **Manual:** type the amount per row.
4. Any excess → «كدفعة مقدمة» (advance).
5. Save.

**Rules & refusals (`postPayment`, per invoice)**
- Amount > 0 and ≤ the lot's remaining amount, same currency.
- The cash account must be eligible. `external_ref` is unique per supplier.
- A settlement discount needs a reason and the supplier's note reference. It creates a credit note with VAT = discount × tax / total.
- **`payMany`** (`POST /api/purchasing/payments/batch`):
  - One transaction. Request ids are `req:i` per payment and `req:adv` for the advance.
  - The allocated amount must be ≤ the total.
  - An excess is refused unless `excess:'advance'`. The advance path checks the stopped-supplier and branch rules.
  - The UI only splits invoices in the same currency.

**Posted**

| Dr | Cr |
|---|---|
| supplier control (carrying share of the lot) | cash / bank |
| ± FX loss 57001 / gain 44002 (foreign lots: the bank's carrying value, or the payment rate) | |
| advances 11401 (excess) | |

**Sub-ledger:** the `supplier_open` lots are reduced (`lot_ledger` rows). An excess opens an `advance` lot.

**Code:** `purchasing.ts:3740-3853`; UI `web/src/app/purchasing/supplier-money.ts:304-377`.

### 2.8 Supplier advances (دفعة مقدمة لمورد)

| Action | Dr | Cr | Rules |
|---|---|---|---|
| Pay advance | advances 11401 (lot account → card → role) | cash | fresh supplier; opens an `advance` lot |
| Apply to invoice | supplier control | advances 11401 at the advance's historical rate | same supplier and currency. An FX difference is split into an acquisition adjustment (to clearing, or to stock if received) and ± tax conversion. |

**Code:** `purchasing.ts:3626-3735`.

### 2.9 Purchase return (مرتجع مشتريات)

**Rules**
- Metres > 0. The supplier's return reference is unique.
- **With a source invoice:** the item must be on it; metres ≤ its remaining metres; VAT comes pro-rata from the line. A claim that differs from the derived amount needs a variance reason and a manager. Claim + VAT cannot exceed the invoice's remaining net and tax.
- **Without a source invoice:** the claim is required.
- Can never create negative stock.

**Posted**

| Dr | Cr |
|---|---|
| supplier control (claim + VAT) | inventory 11301 at issue (average) cost |
| return variance 51006 (stock cost − claim, ±) | input VAT 11501 (recoverable part) |

**Sub-ledger:** the open payable is reduced. Anything above it becomes a `credit` lot. A `pur_source_corrections` row is written for the source invoice.

**Code:** `purchasing.ts:2952-3044`.

### 2.10 Supplier notes (إشعار دائن / مدين من المورد)

- Scope: `source | rolls | metres | price`. A price note on a named invoice goes through `postPriceNote`.
- A credit note cannot exceed the invoice's correctable balance (`sourceBalance`: origin − returns − notes, + debit notes).

| Note | Dr | Cr |
|---|---|---|
| Credit | supplier control (oldest open lot first; the rest → a `credit` lot) | clearing 11701 |
| Debit | clearing 11701 | supplier control (a new `payable` lot) |

**Code:** `purchasing.ts:4475-4580`.

### 2.11 Purchase invoice reversal (عكس فاتورة مشتريات)

- **Who:** the `reverse` grant. Needs a reason. The date must be ≥ the invoice date.
- **Refused if:**
  - the lot was paid, allocated or noted;
  - cost has reached stock;
  - the shipment is closed;
  - receiving has started (goods, direct or shared costs);
  - unallocated cost was moved.
- **Effect:**
  - mirrors the invoice entry and its late-cost entries;
  - zeroes the lots and deletes the sources;
  - marks allocations stale;
  - state → `reversed`.
- `reverseApplication` (apply-advance or offset only) is refused if it changed stock cost, tax conversion or clearing.

**Code:** `purchasing.ts:5449-5566`.

### 2.12 FX revaluation (إعادة تقييم العملات)

- Not for SAR.
- Revalues open payable or credit lots, GRNI lines and customer AR in the currency. New carrying = remaining original × the closing rate.
- Posts the difference between FX loss 57001 / FX gain 44002 and AP, GRNI or customers. Returns `unchanged` when nothing moves.

**Code:** `purchasing.ts:3889-3954`.

---

## 3. Products & stock (المنتجات والتكاليف)

### 3.1 Item cards (بطاقة صنف — قماش / خدمة)

- **Where:** المنتجات والتكاليف → الأصناف · `/products/items`, `/products/items/new`, `/products/items/:id`

**Rules**
- Two kinds share one `items` table: `fabric` (SKU `FAB-`) and `service` (SKU `SRV-`). The SKU is unique across both kinds, including stopped cards. Kind and SKU are fixed after creation.
- Model, colour and width can be left blank and filled later. Once recorded they cannot change; a different spec means a new item.
- At least one of purchasable or sellable must be on. A blank tax means "decide on the document", not exempt.
- **A fabric card must link three accounts:**
  - inventory: a posting asset under 113, excluding 11303, 11304 and 11309;
  - revenue: under 4;
  - COGS: under 51.
- Prices: at most one per allowed unit.
- **Service cards** have no metres, stock, inventory account or conversion, and cannot be used on a goods line.
- `assertUsable` refuses inactive cards, non-purchasable cards on purchases and non-sellable cards on sales.

**Posted:** nothing. `estimated_cost` only updates `item_valuations.estimate`, the fallback cost for negative stock.

**Code:** `trader/products.ts:121-363`.

### 3.2 Units & rolls (الوحدات واللفات)

**Units**

| Unit | Method | Factor | Decimals |
|---|---|---|---|
| metre | base | 1 | 3 |
| yard | fixed | 0.9144 | — |
| roll («لفة/طاقة») | variable, count only | none; each roll's real length is recorded at receipt | 0 |

- Conversion is exact (qty × factor). Once a unit is used, its method, factor and decimals are frozen.
- An item's unit profile must allow the metre. Its purchase, wholesale and retail defaults must be among its allowed units.

**Rolls**
- States: available, in_transit, quarantine, reserved, exhausted, returned, consignment.
- Rolls are **physical tracking only**: value always leaves at the average, never FIFO. Metres not on any roll (opening stock, older documents, count overages) still move.
- Cutting splits a roll into two barcodes; no stock leaves.
- **Free metres** = place qty − quarantined − other customers' reservations (`guardHeld`).

**Code:** `trader/units.ts:29-268`, `purchasing.ts:3101-3475`.

### 3.3 Costing — moving weighted average (متوسط التكلفة المرجح)

- **One average per item, company-wide.** Warehouses share it, and a warehouse's value is the item value spread by its metres.
- `fold()` replays `stock_events` in sequence. `effectLines()` posts the **change** in valuation as one entry, split into:
  - inventory and transit;
  - COGS, loss and rounding;
  - return variance and pending COGS.
- A receipt first covers metres that were sold below zero, at actual cost (the difference goes to COGS). The rest joins the average.
- An exit takes a share of the kept value; the last metres take whatever is left. Leftover value at zero quantity → rounding 51005.
- A **write-down** posts Dr 52002 / Cr allowance 11309, never above the stock value.

**Code:** `purchasing.ts:383-583`, `sales-math.ts:24-92`, `purchase-math.ts:126-146`.

### 3.4 Negative stock policy (البيع بالسالب)

| Where | Allowed? |
|---|---|
| New sales invoice | Only with `sales_settings.allow_negative` (default off), a manager, a reason (the UI fills a standard one) and the `pending_cogs` role. Costed at last actual, else the card estimate. |
| Legacy invoice | `companies.allow_negative_stock` |
| Samples, transfers, supplier returns, count shortage beyond stock | Never |

Anything that brings metres back while the item is short covers the oldest pending metres first, at its actual cost. That applies to a purchase receipt and to a sound customer return (§1.13). The estimate for those metres is released from pending COGS. The difference between actual and estimate goes to cost of sales, never to rounding.

### 3.5 Opening stock (رصيد أول المدة)

- Only when the item is created (the legacy `saveItem` path).
- Qty is signed:
  - positive → a receipt at qty × cost;
  - negative → a pending issue at the estimate.
- Posts Dr inventory / Cr capital (equity class `contribution`). Refused if the inventory and capital accounts are not linked.

**Code:** `masters.ts:262-344`.

### 3.6 Stock transfer (تحويل مخزني)

- **Purpose:** move many items from one warehouse to another in one document.
- **Where:** المنتجات والتكاليف → التحويلات · `/products/transfers`, `/products/transfers/new`, `/products/transfers/:id`

**Steps**
1. Pick the source and destination warehouses (they must differ).
2. Add lines: a searchable item from the source's stock, then metres. «المتاح في المصدر» is shown on each line.
3. Choose one of:
   - «حفظ كمسودة»: nothing moves;
   - «إرسال»: goods leave and wait in transit;
   - «إرسال واستلام»: both steps at once.
4. Later, «استلام» on a sent transfer.

**Rules & refusals**
- No duplicate items. Metres > 0 with up to 4 decimals. Editing is draft only.
- **Send:** each line is checked against the source's `stock_places`, then `guardHeld` (quarantine and reservations). Refused with 409 `insufficient_remaining`.
- **Receive:** the date cannot be before the send date. Cannot receive more than is in transit.
- Cancel: draft only.

**Posted (per item)**

| Step | Dr | Cr |
|---|---|---|
| Send | transit 11303 | inventory 11301 (at average) |
| Receive | inventory 11301 | transit 11303 |

The document keeps `sent_docs` and `received_docs`, with the entry number of each step.

**States:** `draft → sent («في الطريق») → received`; `draft → cancelled`.

**Code:** `trader/transfers.ts`, `purchasing.ts:3046` (postTransfer), migration `0055-stock-transfers.sql`; UI `web/src/app/files/transfers.ts`.

### 3.7 Stock count & disposal (جرد المخزون / إتلاف المخزون)

> Built 2026-11-19: migration `0056-stock-counts.sql`, `trader/stock-counts.ts`, routes `/api/stock-counts` (list, `sheet/:warehouse`, read, create, update, `:id/post`, `:id/cancel`), UI `web/src/app/files/stock-counts.ts` at `/products/counts` (المنتجات والتكاليف → الجرد وتسوية الفروقات) and `/products/disposals` (→ التلف والإعدام). Test: `server/test/sales-invoice-cancel.test.ts` «stock count and disposal documents».

- **Purpose:**
  - **Count:** make the books match the shelf.
  - **Disposal:** remove damaged, expired or sample stock with a reason.
- **Who:** `fabric`

**Preconditions:** a warehouse. The loss role (52001) is bound or present in the chart. For overages, the `count_gain` role is resolvable.

**Steps (count)**
1. New count: pick the warehouse and the date.
2. Optionally «تحميل كل أصناف المستودع»: adds every item with non-zero metres in that warehouse (`countSheet` returns all goods items with their metres and average; the form uses the average for any item picked).
3. Type the **counted metres** per line. The draft shows system metres, difference, average and value live (shortage red, overage green).
4. «حفظ كمسودة», or «ترحيل».

**Steps (disposal):** pick the warehouse, the reason, and the items with the metres to remove → «ترحيل».

**Rules & refusals**
- One warehouse per document. No duplicate items. Metres up to 4 decimals. Disposal metres > 0.
- At **posting**, the system's metres in that warehouse are read **now** (`stock_places`, current, not as of the document date). diff = counted − system.
- Overage cost = the item's average → else last actual → else card estimate → else the counter must type a **unit cost**; otherwise the line is refused.
- All lines post in one transaction. Any refusal leaves the whole document a draft.
- A posted document is final. Edit and cancel are for drafts only.

**Posted (per line)**

| Result | Engine call | Dr | Cr |
|---|---|---|---|
| shortage (diff < 0) and every disposal line | `postIssue(kind:'damage')` | stock loss 52001 «عجز وفاقد وتلف مخزون معتمد» | inventory 11301 (at average) |
| overage (diff > 0) | `postCountGain` | inventory 11301 | count gain 44005 «زيادات جرد المخزون» |
| equal | — | nothing | nothing |

- **`count_gain` role:** a result role with credit nature under group 44. It is auto-created as 44005 when a manager posts. An employee on a chart without it falls back to the company's COGS link.
- **Rolls:** a shortage takes metres from available or quarantined rolls when present. An overage creates **no rolls** (untracked metres, like opening stock).
- The document stores `posted_lines` with system, diff, loss/gain in halalas, and the document and entry number per line.

**States:** `draft → posted`; `draft → cancelled`.

**Correct it:** post a new count (the next count measures from the corrected balance).

**Code:** `trader/stock-counts.ts`, `purchasing.ts` (`postIssue`, new `postCountGain`).

---

## 4. Accounting (المحاسبة)

### 4.1 Manual journal entry (قيد يومية)

- **Where:** المحاسبة → القيود المحاسبية · `/accounting/journal`, `/accounting/journal/:number`
- **Who:** `journal` (posting via `post`, drafts via `draft`)

**Rules & refusals**
- Purposes: normal, adjustment, opening, closing. `closing` is system only.
- Lines:
  - blank rows are dropped;
  - each row is one-sided and positive;
  - at least 2 effective lines, at most 200;
  - debit = credit, and the total cannot be zero.
- Accounts must be **leaf** accounts within their start/stop dates. A branch-owned account must match its line's branch.
- A description is required (≤500).
- No posting while the chart is in `pending_template` state.
- **Adjustment** entries need an open batch in an open review cycle, dated inside the cycle.
- **Opening** entry: one per company, ever.
- **Sub-ledger guard (K03):** once any commercial document exists, free lines cannot hit 11201, 21101 and its children, 11301, 11303, 11701, 11401, 21701, 11605, or the pack customer, supplier and inventory accounts.
- Posting a temporary-account entry into a year that already has a closing run flags the year `needs_supplementary`.

**Posted:** exactly the typed lines.

**States (drafts):** `draft → posted | cancelled | deferred` (cancel and defer need a reason). Drafts are version-checked.

**Correct it:**
- `reverseEntry` creates a reversal draft: an exact mirror, one per entry, linked by `reverses_entry_id`.
- `copyEntry` creates a new draft.
- Neither works on entries owned by documents (§4.2).

**Code:** `core/journal.ts:13-247`, `:439-529`.

### 4.2 Settlement rule (قاعدة التسوية — F02/IT-06)

- An entry with origin `invoice`, `voucher` or `item` belongs to its document and **cannot be reversed from the journal** (409).
- Each kind is corrected from its own document:
  - invoices → return or note (or delete, §1.7);
  - vouchers → void;
  - item-card entries → not reversible.
- The journal screen shows each entry's **source** (`web/src/app/journal/entry-source.ts`): a link to the document and how it is corrected.

### 4.3 Internal cash / bank transfer (التحويلات النقدية الداخلية)

- **Purpose:** move money between your own cash and bank accounts without choosing a debit or a credit.
- **Where:** المحاسبة → التحويلات النقدية الداخلية · `web/src/app/journal/cash-transfer.ts`

**Steps:** «من حساب» → «إلى حساب» → amount, date, reference, description → «ترحيل التحويل».

**Rules**
- Both accounts come from the payment accounts (cash/bank) list and must differ. Amount > 0.
- Each line carries its account's branch. The entry belongs to the source account's branch.

**Posted:** Dr «إلى» account / Cr «من» account. One normal entry through `POST /api/entries` with a `request_id`.

**Correct it:** reverse the entry from the journal (origin is manual, so this is allowed).

### 4.4 Fiscal years, periods and locks (السنوات والفترات)

- Year statuses: `open`, `under_review`, `needs_supplementary`, `final`. Period statuses: `open`, `adjustments_only`, `locked`.
- Years cannot overlap; a gap next to an adjacent year needs a reason. Periods are monthly and created automatically.
- Locking only tightens and needs re-authentication. Reopening needs a reason and re-authentication, and is blocked in a final year.

**Posting gate (`assertCanPost`)**

| Situation | Allowed |
|---|---|
| no year, or a final year | nothing |
| under_review / needs_supplementary year | adjustment entries only |
| locked period | nothing |
| adjustments_only period | adjustment entries by a manager only |
| system closing entries | always (they bypass the gate) |

**Code:** `core/fiscal.ts:9-176`.

### 4.5 Year close (إقفال السنة)

- **Modes:**
  - `preliminary`: year → under_review.
  - `final`: year → final, all periods locked, five statement snapshots frozen.
- **Needs:** re-authentication, a reason, and a `request_id`.
- **Blockers for a final close:**
  - no result account, or it is not a permanent posting equity account;
  - open drafts dated inside the year;
  - earlier years not final;
  - statement issues (unmapped accounts, wrong statement, not balanced, unreconciled, unclassified equity).
- **Posted:** each temporary account's balance is reversed out. A profit credits the result account; a loss debits it.
  - Running again posts only what is left («إقفال تكميلي»).
  - `reverseClose` undoes the latest close, except in a final year.
- There is **no separate month close**: a month is closed by locking its period.

**Code:** `core/closing.ts:73-215`.

### 4.6 Chart of accounts (دليل الحسابات)

- Classification must match the parent, and the parent must be a group. Revenue and expense accounts are temporary; the rest are permanent. A posting account cannot have children.
- Codes are never reused. Name and code changes are dated definitions that only move forward, and none may start inside a final year.
- Structural changes are blocked once there are entries on or below the account. A stop date blocks new use only.
- Delete is allowed only for an unused leaf with no system role and no branch cash link.
- A template applies only to an empty, pending company. Default: `fabric-trading@3.0.0` (253 accounts).
- **A new account reaches the statements on its own** (since 2026-11-19, migration 0057). Every posting account needs a statement line («سطر القوائم»). Without one, the income statement and the balance sheet leave its balance out of every line, and the statement can't be approved. When an account is added without a line (from the chart screen, or opened by the system on first use), it takes its family's line:
  - the line most posting accounts under its nearest ancestor already use;
  - its own siblings count first, then wider;
  - only lines of the right statement count: permanent accounts → balance sheet lines 1–26, temporary accounts → income statement lines 27–37.
  - Template accounts keep exactly what the template sets.
- **A new bank is cash.** A posting asset account added under the bank group («الحسابات البنكية», `pack.bank_group`) is defined as cash from its start date. Receipts and payments then accept it, and the cash-flow statement counts it.
  - The database lets only a manager with the full company scope write that definition. For anyone else the account is still created, and a manager defines it from the cash-flow screen.
  - The cash-box group is deliberately not treated this way: it also holds collections still pending settlement, so a new account there must be defined explicitly.

**Code:** `core/accounts.ts` (`createAccount`, `familyPresentation`, `underBankGroup`), `core/templates.ts`, `core/fabric-default.ts`.

### 4.7 Party control routing (توجيه حسابات العملاء والموردين)

- Local or foreign is the party's **scope**, not the document currency.
- Order of precedence:
  1. the open item's source account;
  2. the party's scope link;
  3. legacy 11201 / 21101 for local parties.
- A foreign party with no linked account is refused; it never falls back to local.
- Returns and settlements follow the control account the source entry used.
- A party's scope cannot change while it has an open balance.

**Code:** `trader/control.ts:44-71`, `masters.ts:130`.

---

## 5. Tax (الضريبة)

### 5.1 VAT definitions and versions (إعدادات الضريبة)

- A definition's code, category and mechanism never change.
- Mechanisms: `domestic`, `import_paid`, `reverse_charge`, `import_return`. Non-domestic mechanisms are for purchases only.
- Rate, name, usage, reason rule and accounts change **only through new dated versions**, effective today or later and after the last version.
- Category S needs a rate > 0. Z, E and O must be 0, and a reason is mandatory for them.
- Accounts:
  - input VAT: 11501 or another posting asset under 115 (never 11502);
  - output VAT: under 214 (never 21402 or 21405).
- Defaults seeded once: VAT-S 15%, VAT-Z, VAT-E, VAT-O, IMP-PAID, RCM, IMP-RETURN.
- `versionFor` refuses a stopped definition, a missing version on the date, a wrong usage, or ineligible accounts.

**Code:** `trader/vat.ts:12-363`.

### 5.2 VAT return report (نموذج الإقرار الضريبي)

- **Where:** التقارير → الإقرار الضريبي. Monthly or quarterly picker plus year, CSV export.

**What counts**

| Side | Sources |
|---|---|
| Sales | legacy `invoices` (returns as the adjustment); new `sales_invoice_lines` converted to SAR, **excluding deleted invoices**; `sales_note_lines` (credit −, debit +) as «التعديل» |
| Purchases | `purchasing_document_lines` (net − discount, tax) plus header `document_tax_components` (vat; import_vat as category I; reverse_charge as category R), **excluding reversed invoices**; `pur_source_corrections` (debit note +, others −) |
| Result | Rows by category S/Z/E/O (+ I, R on purchases) → output VAT, input VAT, **net due = output − input** |

**Code:** `trader/reports.ts:15-82`; UI `web/src/app/reports/reports.ts` (VatReport).

### 5.3 ZATCA e-invoicing (الفوترة الإلكترونية — Fatoora)

- Only the platform admin connects a company. Needs a valid VAT number, national address and OTP.
- Kinds: invoice, credit_note, debit_note.
- A document is signed once under a row lock. The counter (ICV) and previous hash (PIH) advance only on signing.
- Standard documents go to **clearance** and simplified ones to **reporting**. If clearance is switched off (303), the document is reported instead.
- **Statuses:** `internal → cleared | reported`; `rejected`; `unknown`.
  - A rejected document is never resent; it is corrected with a new document.
  - `unknown` and 5xx are retried by a 60-second sweep.
  - 409 means the authority already has the document.
- **Rule:** once sent (status ≠ internal), a sales invoice can no longer be deleted (§1.7).

**Code:** `einvoice/service.ts:16-229`, `core/zatca.ts`.

---

## 6. Reports (التقارير)

| Report | Reads | Notes |
|---|---|---|
| Trial balance, ledger, journal (`core/books.ts`) | `journal_lines` by mode: raw, before_adjustments, adjustments_only, after_adjustments, after_close | Every mode except raw must stay within one fiscal year. Annual opening is a computed figure, not an entry. |
| Income statement / balance sheet (`core/statements.ts`) | Account balances by presentation mapping | One fiscal year. Branch filter (added 2026-11-19). Flags assets ≠ liabilities + equity. |
| Cash flow (`core/cashflow.ts`) | **Direct** method: cash lines classified by activity | Needs every cash account and counterpart classified; on unclassified data it shows almost nothing (see backlog). |
| Party statement (كشف حساب عميل / مورد) | Journal lines with `party_id` | In the menu since 2026-11-19: التقارير → كشف حساب عميل (`/sales/reports/statement`) / كشف حساب مورد (`/purchases/reports/statement`). |
| Aging (أعمار ذمم العملاء / الموردين) — 2026-11-19 | Ledger balance per party (`journal_lines.party_id`); open items `sal_open` 'ar' (by its due date) and `supplier_open` payables (by the invoice's due date, else date); older-screen `invoices` (total − paid) | `reports.ts agingReport`, `GET /api/reports/aging?kind=customer|supplier&date=&branch_id=`, screen `/sales/reports/aging`, `/purchases/reports/aging`. Buckets: not due, 1–30, 31–60, 61–90, >90 days late at the chosen date. The row total is always the ledger balance. The part open items don't explain is laid on the party's **latest** older-screen invoices first (payments are assumed to settle the oldest), aged from invoice date + party `credit_days`. What is still unexplained (advances, credits, opening balances) shows as «غير موزع». Sorted by overdue amount. |
| Excel export on reports — 2026-11-19 | What the screen shows | `core/export-xls.ts` `<export-xls>`: exports the visible tables of the report it sits in (filters applied) as UTF-8 CSV with a BOM, which Excel opens with Arabic intact. Formatted numbers go out as plain numbers; buttons and `.no-export` cells are skipped. On: stock balances, item movement, sales/return document lists, customer/supplier balances, customer/supplier statement, aging, purchase orders, purchase invoices, shipments, supplier money. The trial balance, ledger, journal, statements, VAT return and stock screens already had their own export. PDF = «طباعة» → save as PDF. |
| Stock balances as of a date (أرصدة المخزون) — 2026-11-19 | Before today: `stock_events` dated by `stock_event_dates`, places by `stock_place_log` (0058). Today: saved balances | `reports.ts stockReport` with `to`. Quantity, value and average are the engine's replay of the events dated up to that day (cost adjustments by their document date). Metres per warehouse = today's less every logged change dated after it. An item with no movement by then does not appear. The engine stamps each posting's events and place changes with its date. History was backfilled from the linked document, else the journal lines written in the same transaction. Older warehouse transfers made no event and are not in the log: they can shift metres between warehouses on dates before them, never an item's total. |
| Stock reports (`trader/stock-reports.ts`) | `rolls`, `stock_places`, `item_valuations`, `shipment_sources` | Roll register, roll vs stock gaps (shown, not repaired), cost sources, valuation, provider rights. Read-only. |
| VAT return | §5.2 | |

---

## 7. Known gaps / mismatches

Honest inconsistencies found while reading the code. None are hidden by the UI.

| # | Area | Gap | Impact |
|---|---|---|---|
| G1 | Quote → invoice | The invoice copies quote lines as standalone lines with no `quote_line_id`, so the quote's **remaining qty is not consumed**. Only quote → order consumes it. | A quote can be invoiced more than once without warning. |
| G2 | Quote → invoice | The server does **not** check quote expiry. The UI shows `can.invoice` as a message but continues. | Expired prices can be invoiced. |
| G3 | Customer receipt | The **oldest-first split is UI only**. The server accepts any allocation within the limits. The AI agent or API callers must compute it themselves. | The same rule can give different results by entry point. |
| G4 | Supplier payment | Oldest first orders by **document date**, not due date (`supplier_open` has no due date), while customer receipts order by due date. | The two sides follow different seniority rules. |
| G5 | Periods | There is **no month close** beyond locking a period. No closing checklist per month. | Month end is a manual discipline. |
| G6 | Legacy documents | Legacy invoices and vouchers (`trader/invoices.ts`, `vouchers.ts`) are still live: routes, «السابقة» menu items, and the AI tools `create_direct_invoice` / `create_voucher_raw`. They still count in the VAT report and dashboard. | Two ways to sell, buy and pay. They share stock and VAT but have different rules (no workflow, cash or credit only). |
| G7 | Stock count | The system qty is read **at posting time**, not as of the document date. A back-dated count compares against today's balance. | Post counts on the day they are taken. |
| G8 | Stock count overage | It creates untracked metres (no rolls). Roll vs stock gaps will show them. | Expected; rolls can be registered later. |
| G9 | Sales notes | Credit and debit notes are not available on foreign-currency invoices. | Foreign corrections need workarounds. |
| G10 | Feature switches | Control (`before_control`), the received-qty check at shipment close and the receipts/variances tabs are **off**, but their code paths still exist and still open through `?tab=`. | Must be kept in mind when turning them back on. |
| G11 | Quote statuses | `cancelled` is checked in the code but nothing sets it. | Dead state. |
| G12 | Cash flow | The direct method needs classifications that companies don't maintain, so it shows next to nothing. | See the backlog: indirect method. |
| G14 | Aging of older-screen invoices | Older-screen invoices keep no open-item record, so their aging is **estimated** (latest invoices carry the balance; payments assumed oldest-first). Only the new-cycle invoices are aged exactly. | Exact for new invoices, approximate for the older screens. |
| G15 | Aging as of a past date | Buckets use the open amounts **today** against the chosen date; a past date does not rebuild what was open back then. | Use the current date for collections; past-date aging is indicative only. |
| G13 | Receipts vs credit | The credit gate shows advances and credits but does not deduct them from exposure. | A customer with a large advance can still hit the limit. |
