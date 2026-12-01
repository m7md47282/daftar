# Receivable / payable and tax reports — Qoyod parity (2026-11-22)

Scope: أعمار ديون العملاء، أعمار ديون الموردين، تقرير أعمار الديون، حسابات العملاء المدينون، حسابات الموردين
الدائنين، كشف حساب عميل / مورد، نموذج الإقرار الضريبي، تقرير فواتير المبيعات الضريبية، تقرير فواتير المشتريات
الضريبية، دفتر اليومية الضريبية. Reference: pages captured from the Qoyod training account (`agi`, `agb`, `aging`,
`ar`, `ap`, `cvs`, `vat_q4`, `vat_nov`, `itax`, `btax`, `taxj`). The `cvs` capture had no party chosen («لا توجد
بيانات»), so for the statement only the filters and column headers are first-hand.

Look and feel stay daftar's own (tokens in `web/src/styles.css`); only steps, filters, columns and
calculations follow Qoyod.

Server: `server/src/trader/reports.ts` (`vatReport`, `agingReport`, `partyDues`, `taxInvoices`, `taxJournal`),
`server/src/core/books.ts` (`partyStatement` only). Routes: `/api/reports/vat|aging|party-dues|tax-invoices|tax-journal`,
`/api/books/party-statement`. Tests: `server/test/qoyod-reports-ar-ap-tax.test.ts`.

## 1. أعمار ديون العملاء / الموردين — Qoyod `aged_open_invoices` / `aged_open_bills`

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Screens | Two reports, one per side | `sales/reports/aging`, `purchases/reports/aging` | Same screens, titles «أعمار ديون العملاء / الموردين» |
| As-of date | «في تاريخ» (balance_date / search_date) | Date only moved the buckets; the balance was always today's | Balance is the ledger **as of the date**; documents issued after it are out |
| Compare | «مقارنة بـ» السنة الماضية / الشهر الماضي / الربع السابق / الأسبوع السابق + «مقارنة الفترات الزمنية» 1–13 | — | **Added** compare unit + 1–12 periods: one extra column per earlier date with the party's ledger balance; column totals in the footer |
| Columns | اتصال، الرقم المرجعي، one column per date «amount (count)»، المجموع | Party, open invoices, oldest due, buckets, unallocated, balance | + **الرقم المرجعي**; open-document count kept in its own column; aging buckets kept (see §11) |
| Rows | Parties with open invoices; total row with count | Parties with a balance; totals | Same as before plus parties whose earlier balances are non-zero when comparing |
| Detail | Not on this screen (drill-down) | — | «التفاصيل» lists each party's open documents (number, date, due, days late, bucket, amount) under its row |
| Export | تصدير | طباعة، Excel | Unchanged |

## 2. تقرير أعمار الديون — Qoyod `aging_reports`

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Screen | One list of customers and vendors | — | **New** KEPT screen `reports/aging` (AgingReport with kind `all`) |
| Filters | نوع الجهة، فترة التاريخ، الملخص/التفاصيل، المبلغ | — | نوع الجهة (الكل/العملاء/الموردون)، في تاريخ، الملخص/التفاصيل، المبلغ (balance ≥ amount)، المتأخر فقط، مقارنة |
| Columns | #، اسم جهة الاتصال، جهة الاتصال (Customer/Vendor)، 1–30، 31–60، 61–90، أكثر من 90، الإجمالي | — | #، الاسم، جهة الاتصال (عميل/مورد)، الرقم المرجعي، … buckets incl. «غير مستحق»، غير موزع، الرصيد |
| Totals | none | — | none (receivable and payable are not added together); per-kind totals are in the API (`totals_by_kind`) |

## 3. حسابات العملاء المدينون — Qoyod `ar_by_customers` («ملخص مستحقات العملاء»)

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Screen | Report per customer | «أرصدة العملاء»: id, name, phone, VAT no., balance | Same screen `sales/reports/balances` rebuilt as «حسابات العملاء المدينون» |
| Filter | التاريخ | hide-zero checkbox | التاريخ (ledger as of it) + إخفاء الأرصدة الصفرية / برصيد مستحقات فقط / الجميع |
| Columns | الاسم، الرقم المرجعي، اسم المنشأة، رقم الاتصال، البريد، فواتير معلقة، إشعارات مدين المبيعات معلقة، إشعارات دائنة معلقة، سندات قبض لم تستخدم، سندات صرف لم تستخدم، صافي حركات القيود اليدوية، صافي المبلغ المستحق | — | الاسم، الرقم المرجعي، اسم المنشأة، رقم الاتصال، البريد، فواتير معلقة، إشعارات مدين المبيعات معلقة، إشعارات دائنة معلقة، سندات قبض لم تستخدم، **أرصدة وقيود أخرى**، صافي المبلغ المستحق |
| Net | Qoyod's net does not always add up across the columns in the capture | — | net = invoices + debit notes − credit notes − unapplied receipts + other = **ledger balance at the date** (tested) |

## 4. حسابات الموردين الدائنين — Qoyod `ap_by_vendors`

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Filters | التاريخ، جميع الموردين / الموردين برصيد مستحقات فقط | hide-zero | التاريخ + the same three-way choice |
| Columns | …، فواتير معلقة، إشعارات مدينة معلقة، سندات صرف لم تستخدم، سندات قبض لم تستخدم، صافي حركات القيود اليدوية، صافي المبلغ المستحق | id, name, phone, VAT no., balance | …، فواتير معلقة، إشعارات مدينة معلقة (supplier credit lots)، سندات صرف لم تستخدم (advances)، أرصدة وقيود أخرى، صافي المبلغ المستحق |

## 5. كشف حساب عميل / مورد — Qoyod `customer_vendor_statement`

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Party kind | كلاهما / عملاء / موردين, then the contact | Separate customer and supplier screens | Both kept; **new** KEPT screen `reports/party-statement` (kind `both`) asks عميل / مورد first |
| Transaction type | «جميع العمليات» select | — | **Added** نوع العملية: الفواتير، المرتجعات والإشعارات، سندات القبض والصرف، القيود اليدوية، الأرصدة الافتتاحية، عمليات أخرى |
| Dates | فترة التاريخ | من / إلى | Unchanged |
| Columns | التاريخ، النوع، وصف العملية، المرجع، مدين، دائن، الرصيد، مشروع | التاريخ، القيد، البيان، مدين، دائن، الرصيد | التاريخ، **النوع**، وصف العملية، **المرجع**، القيد، مدين، دائن، الرصيد |
| Filtered balance | — | — | The running balance stays the whole statement's; debit/credit totals are of the lines shown |

## 6. نموذج الإقرار الضريبي — Qoyod `tax_return`

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Period | شهري / ربع سنوي، الشهر أو الربع، السنة | Same (built 2026-11-19) | Unchanged; also opens from «الإقرارات والتسويات الضريبية» (`accounting/tax-return`) |
| Header | Company, period name, من/إلى, الرقم الضريبي | Period only | **Added** company name, period name, dates and VAT number |
| Sales rows | ضريبة القيمة المضافة، الضريبة الصفرية، معفاة | S، Z، E (+ out of scope when used) | Unchanged |
| Sales «التعديل» | One cell: «إشعار دائن: x» and «إشعار مدين للمبيعات: y» | One total | Total **plus the credit-note and sales-debit-note split** |
| Purchases | المشتريات، التعديل، الضريبة المدفوعة | Same, plus import / reverse-charge rows | Unchanged |
| Closing lines | إجمالي المستحقة عن الفترة؛ المرحّلة من الفترات السابقة؛ التصحيحات (-5000..5000)؛ صافي القيمة المستحقة (أو المستردة) | Net only | **Added** both inputs and the net due = net − carried + corrections; server refuses a negative carry or a correction outside ±5000 |

## 7. تقرير فواتير المبيعات الضريبية — Qoyod `invoice_taxes`

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Screen | — | — | **New** KEPT screen `reports/tax/sales-invoices` |
| Filters | من / إلى؛ استبعاد العملاء الحكوميين؛ استبعاد المرتجعة؛ استبعاد المخصصة لإشعارات دائنة | — | Same three exclusions (government = billing entity type «government»; returned = a sales return or older-screen return against it; credited = a credit note against it) + branch |
| Header | Company, الرقم الضريبي, period | — | Same |
| Columns | مرجع الفاتورة، وصف الفاتورة، اسم العميل، الرقم المرجعي، الرقم الضريبي للعميل، تاريخ الإصدار، تاريخ الاستحقاق، قبل الضريبة، الضريبة، بعد الضريبة | — | Same order |
| Totals | «إجمالي الفواتير» | — | Same, with the count |
| Scope | — | — | Sales engine invoices (riyals by the invoice's booked rate, deleted ones out) and older-screen sale invoices |

## 8. تقرير فواتير المشتريات الضريبية — Qoyod `bill_taxes`

| Aspect | Qoyod | daftar now |
|---|---|---|
| Screen / filters | من / إلى | **New** KEPT screen `reports/tax/purchase-invoices`; من / إلى + branch |
| Columns | مرجع الفاتورة، وصف الفاتورة، الرقم المرجعي، اسم المورد، الرقم الضريبي للمورد، تاريخ الإصدار، تاريخ الاستحقاق، قبل الضريبة، الضريبة، بعد الضريبة | Same order; the reference is the supplier's invoice number when entered |
| Amounts | — | Purchase-engine lines plus header tax (customs / reverse charge), reversed invoices out — the VAT return's figures (tested); older-screen purchase invoices |

## 9. دفتر اليومية الضريبية — Qoyod `tax_journal_entries`

| Aspect | Qoyod | daftar now |
|---|---|---|
| Screen | Date range filter | **New** KEPT screen `reports/tax/journal`; من / إلى، الفرع، نوع المستند (الكل / المبيعات / المشتريات) |
| Columns | رقم المستند التجاري، نوع المستند، تاريخ الإصدار، الوصف، المبلغ المدين، المبلغ الدائن، المعدل القياسي، ضريبة صفرية، معفى، الإجراءات | Same; the row opens its journal entry (no separate view/print buttons) |
| Debit / credit | Input VAT debit (Bill, CreditNote), output VAT credit (Invoice, DebitNote, SalesDebitNote) | Same per document |
| المعدل القياسي | Signed credit − debit | Same |
| Footer | إجماليات الصفحة؛ الإجمالي (عدد)، مدين، دائن، صافي ضريبة القيمة المضافة المستحقة | Same: page totals under the table, then count, debit, credit and net |

## 10. Calculations shared and checked

- The tax journal, the tax invoice registers and the VAT return read the same documents the same way; the journal's
  net equals the return's net and the purchase register's tax equals the return's purchase tax (tests).
- Dues and aging rows always add up to the party's ledger balance at the date; whatever open items do not explain is
  shown, never dropped.

## 11. Deliberate differences

1. **Aging buckets stay** on the per-side reports, with «غير مستحق» and «غير موزع». Qoyod's per-side report shows only a
   per-date total; daftar's users already read the buckets, and the comparison columns now give Qoyod's view too.
2. **Combined aging has no grand total.** Receivables and payables are not one number; the API gives totals per kind.
3. **«أرصدة وقيود أخرى» instead of «صافي حركات القيود اليدوية».** daftar's open-item tables do not cover opening
   balances or older-screen documents fully; we show the remainder to the ledger so the net is always the ledger
   balance. Qoyod's «سندات صرف لم تستخدم» column on the customer side (refunds paid but not applied) has no counterpart
   in daftar's sales engine and is not shown.
4. **Comparison columns are ledger balances, not open-invoice sums**, because daftar keeps the current open amount of
   an invoice, not its history. For the same reason the buckets as of a past date age today's open amount of each
   document issued by then; the difference to the ledger sits in «غير موزع».
5. **No project filter / column** in the statement: daftar has no projects dimension.
6. **Tax journal zero-rated / exempt columns** show the signed taxable amounts at those rates (the VAT there is always
   0, so the amount is the useful figure). Its net is credit − debit (positive = due to the authority); Qoyod's
   capture showed debit − credit. Dates use daftar's ISO format.
7. **Statement type filter** keeps the whole statement's running balance rather than recomputing one for the
   filtered lines, so a balance shown is always a true balance.
8. **New screens are KEPT entries** (`reports/aging`, `reports/party-statement`, `reports/tax/*`), not new menu rows:
   the reports hub names them by `reports-aging`, `reports-party-statement`, `reports-sales-tax-invoices`,
   `reports-purchase-tax-invoices`, `reports-tax-journal`, which need NAV rows in `menus.ts` to show as cards.
