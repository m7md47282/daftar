# Operational reports — Qoyod parity (2026-11-22)

Scope: ملخص المبيعات والمشتريات، أعمار عروض الأسعار المفتوحة، أعمار أوامر الشراء المفتوحة، تقرير مواقع المنتجات،
تقرير معدل دوران المخزون، تقرير حركة المخزون، تقرير السندات، تقرير عمليات المستخدمين.

Reference: pages captured from the Qoyod training account (`ops_salespur`, `ops_agedquotes`, `ops_agedpo`,
`ops_locations`, `ops_turnover`, `ops_movement`, `f_receipts`, `o_activity`). Only `ops_salespur`, `ops_agedpo`,
`f_receipts` and `o_activity` had result rows. `ops_agedquotes` showed «لا توجد بيانات», and `ops_locations`,
`ops_turnover` and `ops_movement` showed headers with no rows. Where a figure or rule is not visible in a capture, it is
marked **(inferred)**.

Only the steps, filters, columns and calculations follow Qoyod. The look is daftar's own, built from the tokens in
`web/src/styles.css` (`.report-head`, `.filters`, `table.grid`, `.kpis`, `.chip`).

| Part | Where |
|---|---|
| Server | `server/src/trader/reports-ops.ts` |
| Routes | `/api/reports/sales-purchases-summary`, `quote-aging`, `po-aging`, `stock-locations`, `stock-turnover`, `stock-movement`, `cash-vouchers`, `user-activity` (in `server/src/http/app.ts`) |
| Screens | `web/src/app/reports/ops-reports.ts` |
| Menu | `web/src/app/shell/menus.ts`, reports section |
| Tests | `server/test/qoyod-reports-operational.test.ts` |

Common to every screen:
- You set the filters and then press «بحث» (or «تصفية» on turnover and movement); «إعادة تعيين» clears them.
- Each report shows a title block with the report name, the company and the period or date.
- The last reading stays on screen while the next one loads. A failed load is shown as a failure, never as zeros.
- «طباعة» and «تصدير Excel» cover every row, not just the current page.

## 1. ملخص المبيعات والمشتريات — Qoyod `inventory_report` · ref `reports-sales-purchases-summary`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | من، إلى، المواقع (multi, «اختيار الكل»)، الجهة (search)، النوع (المشتريات والمبيعات / المبيعات / المشتريات)، «إظهار المنتجات الغير مخزونة» | Same. المواقع = branches (multi, none = all). الجهة = one customer or supplier |
| Default period | Current month | Month start → today |
| Columns | تفاصيل المنتج: اسم المنتج (code - name) · المشتريات: متوسط سعر الشراء، الكمية، متوسط قيمة المرتجعات، الكمية، المجموع · المبيعات: متوسط سعر البيع، الكمية، متوسط قيمة المرتجعات، الكمية، المجموع | Same two-level header. A side's five columns are hidden when النوع excludes that side |
| Formulas | Average price = value ÷ qty. Total = qty × average − returned qty × average return. The capture checks out: 874×10 − 874×22 = −10,488 and 100×24 − 100×1 = 2,300 | Average = value ÷ qty (riyals, before VAT). Total = sold (bought) value − returned value |
| Totals | «المجموع» row: total of each side only | Same: the purchases total and the sales total |
| Sources | — | Sales engine invoices (deleted invoices excluded) and customer returns. Purchasing engine invoices (reversed invoices excluded) and supplier returns (`pur_source_corrections` of kind `return`). The older invoice screens (all four kinds) |
| Units | Product unit | The item's base unit (metres for fabric); services by their own quantity |

Sales returns are valued at the return line's settled consideration. When none is settled yet, they are valued at the
invoice line's net per metre **(inferred: Qoyod's capture shows return values equal to the sale price)**.

## 2. أعمار عروض الأسعار المفتوحة — Qoyod `aged_open_quotations` · ref `reports-quote-aging`

## 3. أعمار أوامر الشراء المفتوحة — Qoyod `aged_open_work_orders` · ref `reports-po-aging`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | في تاريخ (search_date)، مقارنة بفترة سابقة (السنة الماضية / الشهر الماضي / الربع السابق / الأسبوع السابق)، عدد الفترات الزمنية (فترة … 13 فترة) | Same filters with 1–12 periods (the same choices as the AR/AP aging). Branch filter for the owner. «التفاصيل» lists each party's documents |
| Columns | اتصال، الرقم المرجعي، one column per date, «المجموع». Each cell reads «amount (count)» | Same. «الرقم المرجعي» is the party's reference |
| Columns per period | With no comparison: one column, the as-of date | Same |
| Column meaning **(inferred)** | Not visible in the capture. Qoyod computes «المجموع» as the sum of the columns | Each open document goes into a column by its own date. Column 1 holds documents after the first earlier date, up to the as-of date. Each later column holds the period before. The last column holds everything older. «المجموع» = the sum of the columns |
| Totals | «المجموع» row with the count | Same, for every column and for the total |
| Open quote **(inferred)** | — | The latest version, in status saved, submitted or accepted (or rejected after the as-of date). Some quantity is still not converted or cancelled. No undeleted sales invoice was issued from it by the date. Expired quotes still count and are tagged «منتهي» |
| Quote amount **(inferred)** | — | The quote total including VAT, in riyals at the quote's rate |
| Open purchase order | Captured: 540.50 (1), 6,394.00 (1) per supplier | Approved by the date (or cancelled after it), with quantity still to bill on invoices dated by the date. A remainder cancelled by the date is closed |
| PO amount **(inferred)** | Order total | The unbilled value before VAT, in riyals: remaining qty × price, less that qty's share of the line discount. While nothing is billed, this equals the order total |

## 4. تقرير مواقع المنتجات — Qoyod `inventory_location` · ref `reports-stock-locations`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | المواقع (multi: إظهار الكل / each location)، التاريخ | Same, plus فئة المنتج and a product search |
| Columns | الرقم التسلسلي، اسم المنتج، المجموع. **(inferred)** One quantity column per location between the name and the total; the capture had no rows | الرقم التسلسلي (item code)، اسم المنتج، one column per chosen location، المجموع (with the unit) |
| Location | Qoyod «موقع» (branch / store) | A warehouse, shown with its branch |
| Date | As of the date | Today reads the live stock (`item_stock`). An earlier date replays the engine to the end of that day (`stockAsOf`), the same way «أرصدة المخزون» reads a past date |
| Totals | — | A totals row per location and in total |

## 5. تقرير معدل دوران المخزون — Qoyod `inventory_turnover` · ref `reports-stock-turnover`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | الموقع، البداية → النهاية (dateRange)، فئة المنتج | Same (location = warehouse). Default period: year start → today |
| Columns | رمز المنتج، أسم المنتج، فئة المنتج، المخزون الابتدائي، المخزون النهائي، المخزون المتوسط، تكلفة البضائع المباعة (COGS)، معدل دوران المخزون، الأيام في المخزون | Same, in the same order |
| المخزون الابتدائي **(inferred: value)** | — | Stock value at the end of the day before the period, from the engine's replay |
| المخزون النهائي | — | Stock value at the end of the period's last day (tested equal to `item_valuations.value`) |
| المخزون المتوسط | (opening + closing) ÷ 2 | Same |
| COGS | — | The engine's cost of goods sold over the period: replay(to).cogs − replay(from − 1).cogs. This is sales at average cost, less customer returns, plus any estimate released at actual cost. Damage is a loss and is not COGS |
| معدل دوران المخزون | COGS ÷ average stock | Same, 2 places; «—» when the average is 0 |
| الأيام في المخزون | Days in period ÷ turnover | Same, 1 place; «—» when there is no COGS |
| Location filter | — | Opening and closing are that warehouse's share of the value (the engine's per-place split). COGS is the period's exits from that warehouse |
| Totals | — | Sums of the value columns; turnover and days are computed again from those sums |

## 6. تقرير حركة المخزون — Qoyod `inventory_movement` · ref `reports-stock-movement`

The menu row «أرصدة وحركة الأصناف» already opened «أرصدة المخزون». It now opens one screen with two tabs: «أرصدة
المخزون» (the existing balances report) and «تقرير حركة المخزون». The address keeps `?view=movement`, so a refresh opens
the same tab.

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | البداية → النهاية، فئة المنتج، الموقع | Same, plus المنتج. Default period: month start → today |
| Columns | تاريخ الحركة، المستند التجاري، رمز المنتج، أسم المنتج، إلى الموقع، من الموقع، الكمية، تكلفة الحركة، متوسط التكلفة، الكمية المتوفرة، تقييم المخزون | Same, in the same order |
| Rows | One per movement | One per stock event of the engine, plus each leg of a stock transfer document (send, receive, or both on one day) |
| الكمية | — | Signed: in +, out − |
| تكلفة الحركة **(inferred)** | — | The value the movement added to or took from the stock, at the running average (the engine's own replay). Transfers have cost 0 |
| متوسط التكلفة / الكمية المتوفرة / تقييم المخزون **(inferred)** | — | The product's state after the movement: average per metre, metres on hand, value |
| المستند التجاري | — | The purchasing document (invoice, receipt, return, opening stock, count…), the sales document (invoice, delivery, sample), the customer return, or the transfer, each opening in its own screen where one exists |
| Totals | — | Footer: quantity in / out and cost in / out |

## 7. تقرير السندات — Qoyod `receipts_report` · ref `reports-cash-vouchers`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | مرجع السند، النوع (contact type)، جهة الاتصال (multi)، المستندات المرتبطة، التاريخ من / إلى، نوع العملية | Same |
| Columns | مرجع السند، النوع، جهة الاتصال، المستندات المرتبطة، تاريخ السند، تاريخ التخصيص، المبلغ، المبلغ المتبقي، نوع العملية، الموقع، المشروع، منشئ السند، الحالة | Same, in the same order |
| النوع | عميل / مورد | Same; «—» for an older voucher with no party |
| نوع العملية | قبض / صرف | قبض: customer receipts and advances, supplier refunds. صرف: supplier payments and advances, customer refunds. Plus the older voucher screen's receipts and payments |
| المبلغ المتبقي | Captured: 200.00 / 85.00 → «مستعمل جزئيا» | The part not yet allocated: an advance, or the unapplied part of a receipt |
| الحالة | مستعمل / مستعمل جزئيا (captured); غير مستعمل **(inferred)** | مستعمل (nothing left)، مستعمل جزئيا، غير مستعمل (nothing allocated)، **ملغى** (voided or reversed; left out of the totals) |
| تاريخ التخصيص | — | Latest allocation date. For a supplier payment it is the payment date (a payment always settles a bill) |
| الموقع / المشروع | Location / project | Branch / cost centre (the cost centre is held only on older vouchers) |
| Order | Newest first | Same |
| Summary | — | Cards: total received, total paid, unallocated remaining, count |

## 8. تقرير عمليات المستخدمين — Qoyod `activity_dashboard` · ref `reports-user-activity`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | المستند (a list of ~50 document types)، المستخدم، العملية (تعديل / إنشاء / حذف / استيراد)، التاريخ من / إلى، في الصفحة (15–100) | Same. المستند lists the document types present in the log, named the Qoyod way (فاتورة مبيعات، قيد يدوي → قيد، سند، المنتجات والتكاليف، صنف المنتج، الجهة، نقل المخزون، جرد المخزون…). The page size uses daftar's pager (25 / 50 / 100 / 200) |
| Columns | التاريخ، المستخدم، المستند، العملية، التفاصيل | Same |
| Rows | Every logged action, newest first, «يتم عرض عمليات 1 - 15 من أصل N» | Same, read from `audit_log` a page at a time on the server, with the pager's count |
| العملية | — | From the action's verb: import → استيراد; delete / void / cancel / reverse → حذف; create / post / apply, and every posted sales or purchasing document → إنشاء; anything else → تعديل |
| التفاصيل | Blank in the capture | Document number (or record id), the stated reason, and «عبر المحاسب الذكي» when the AI accountant did it |
| Who | — | The company's manager (like «سجل التعديلات والعمليات»). The raw before/after audit stays in that settings screen |

## Deliberate differences

1. **Location means warehouse.** Qoyod's «موقع» is a store. In daftar, stock is held per warehouse under a branch. The
   summary report filters by branch because invoices belong to a branch. The stock reports filter by warehouse.
2. **Aging columns spread documents by their date (inferred).** «المجموع» is the sum of the columns, as in Qoyod. A
   document is never counted twice.
3. **Open purchase orders are shown at their unbilled value.** A partly billed order shows only what is still open.
4. **Turnover and movement use the engine's replay.** Costs, averages and values come from the same average-cost replay
   that posts the books. The closing value therefore matches the stock valuation and the ledger. The replay covers
   items with engine history. Items that exist only in the older invoice screens have no stock events and are left out
   until their first engine posting opens them.
5. **Movement state is for the whole product.** متوسط التكلفة, الكمية المتوفرة and تقييم المخزون are company-wide even
   when filtered to one warehouse. The engine holds one average per item.
6. **Extra filters**: product on movement, category and search on locations, branch on the aging reports. A «ملغى»
   status on vouchers. These narrow Qoyod's flows; they do not change them.
7. **User activity is for managers only**, as the audit log already is.

## Screen keys

| Ref | Screen key (URL) | Component |
|---|---|---|
| `reports-sales-purchases-summary` | `reports/sales-purchases-summary` | `SalesPurchasesSummary` |
| `reports-quote-aging` | `sales/reports/quote-aging` | `OpenAging` (`kind: 'quotes'`) |
| `reports-po-aging` | `purchases/reports/po-aging` | `OpenAging` (`kind: 'po'`) |
| `reports-stock-locations` | `reports/stock-locations` | `StockLocations` |
| `reports-stock-turnover` | `reports/stock-turnover` | `StockTurnover` |
| `reports-stock-movement` | `products/stock` (`?view=movement` for the movement tab) | `StockBalancesMovement` (wraps `StockReport` + `StockMovement`) |
| `reports-cash-vouchers` | `reports/cash-vouchers` | `CashVouchers` |
| `reports-user-activity` | `reports/user-activity` | `UserActivity` |
