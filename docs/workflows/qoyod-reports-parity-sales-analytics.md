# Sales and product analytics reports: Qoyod parity (2026-11-22)

Scope: تفاصيل الفاتورة وتقرير هامش الربح، تقرير مبيعات المنتجات، تقرير مشتريات المنتجات، العملاء الجدد، الفواتير
الجديدة، حصص مبيعات المنتجات، تقرير تكلفة وهوامش المنتج. Reference: pages captured from the Qoyod training account
(`ops_margin`, `s_prodsales`, `s_prodpur`, `s_newcust`, `s_newinv`, `s_pie`, `s_costmargin`). Every capture is the
default view: today's date, no comparison, all categories. The way the periods behave once a comparison is chosen
therefore comes from the filter labels, not from a capture, and is written down as our reading in §8.

The look and feel are daftar's own (tokens in `web/src/styles.css`). Only the steps, filters, columns and calculations
follow Qoyod. Charts are inline SVG drawn with the same tokens. No chart library was added.

Server: `server/src/trader/reports-sales-analytics.ts` (`invoiceMargin`, `productTrend`, `countTrend`,
`productSalesShare`, `productCostMargin`). Routes: `/api/reports/invoice-margin`, `/api/reports/product-trend`
(`side=sales|purchases`), `/api/reports/new-customers`, `/api/reports/new-invoices`, `/api/reports/product-sales-share`,
`/api/reports/product-cost-margin`. Web: `web/src/app/reports/sales-analytics.ts`. Menu: the reports section of
`web/src/app/shell/menus.ts`. Tests: `server/test/qoyod-reports-sales-analytics.test.ts`.

Sources used by every sales figure:
- sales invoices of the sales engine (`sal_documents` kind `invoice` + `sales_invoice_lines`). A deleted invoice
  (`sales_invoice_cancellations`) is out.
- invoices from the older screens (`invoices` kind `sale` + `invoice_lines`), as the VAT and tax reports include them.
- not included: the early one-item sales cycle (`sal_documents` kind `sale`, `/api/sales/sale`). The VAT return and the
  tax registers leave it out too.

Foreign-currency invoices are converted to riyals at the invoice's own booked rate (`gross_sar_h / gross_h`), the same
way the VAT return does it. Cost is always in riyals.

## 1. تفاصيل الفاتورة وتقرير هامش الربح: Qoyod `invoice_details_margin`, ref `reports-invoice-margin`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | رقم الفاتورة، اسم العميل، فترة تاريخ الإصدار (البداية ← النهاية)، تصفية، إعادة تعيين | رقم الفاتورة، اسم العميل (contains)، من / إلى (issue date)، الفرع (owner only), «تصفية» on Enter/change, «إعادة تعيين» |
| Rows | One row per invoice line, invoices in number order | Same. Ordered by date, then invoice, then line |
| Columns | رقم الفاتورة، بنود الفاتورة (line no.)، اسم المنتج، اسم العميل، تاريخ الإصدار، الكمية، سعر الوحدة بدون ضريبة القيمة المضافة، نسبة الخصم، قيمة الخصم، إجمالي الإيرادات قبل ضريبة القيمة المضافة، تكلفة البضائع المباعة (COGS)، نسبة هامش الربح، إجمالي هامش الربح / الفاتورة | The same 13 columns in the same order, plus **الوحدة** after the quantity and **المرتجعات والإشعارات** after revenue (see differences) |
| Unit price | Price before VAT | `price` of the line. For a VAT-inclusive line: `price × 10000 / (10000 + rate_bp)` |
| Discount % / amount | Line discount | Amount = line discount + its share of the document discount. % = amount ÷ (qty × unit price) |
| Revenue before VAT | `qty × unit price − discount` (INV1/1: 2 × 2,650 − 0 = 5,300) | The line's stored net (after both discounts, before VAT). For an exclusive line this equals Qoyod's formula to the halala |
| COGS | Cost of the line's goods | The cost the stock engine booked when the line's goods left (`sales_issue_lines.covered_cost + pending_cost`, through the line's own issue line or its delivery lines) **less** the cost of goods returned on those issue lines (`sales_return_lines.actual_cost + pending_cost`). Services: 0. Older screens: `invoice_lines.cost` less the matching return lines |
| Margin % (line) | `(revenue − COGS) ÷ revenue` (INV1/1: (5,300 − 2,730) ÷ 5,300 = 48.49%) | `(net revenue − COGS) ÷ net revenue`, two places; blank when net revenue is 0 |
| Margin / invoice | `Σ revenue − Σ COGS` over the invoice's lines, shown once on the invoice's first line (INV1: 32,520 − 16,725 = 15,795; INV2: 37,015 − 19,062 = 17,953) | Same sum over the invoice's lines, shown on the first line. Computed over all the invoice's lines even when the page cuts the invoice |
| Totals | none | Footer: revenue, adjustments, COGS, margin and margin % over every row of the filter (extra) |
| Paging | 15 / page, numbered pages | `<pager>` (25/50/100/200). Print and Excel take every row |
| Export | تصدير | «تصدير Excel» (`Whole.xls`) and طباعة |

Formula, as the capture shows it: **هامش الربح = إجمالي الإيرادات قبل الضريبة − تكلفة البضائع المباعة؛ النسبة = الهامش ÷ الإيرادات**.

Our net revenue = revenue before VAT − credit notes on the line (`credited_net`, which includes credit notes raised
from a return) + sales debit notes on the line. Margin = net revenue − (issued cost − returned cost).

## 2. تقرير مبيعات المنتجات: Qoyod `products_sales_trend_lines`, ref `reports-product-sales`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | التاريخ (search_date)، مقارنة بفترة سابقة (السنة الماضية/الشهر الماضي/الربع السابق/الأسبوع السابق)، عدد الفترات الزمنية (1–13)، صنف المنتج، بحث، إعادة تعيين | في تاريخ، مقارنة بفترة سابقة (same four), عدد الفترات الزمنية 1–13, صنف المنتج, الفرع (owner), بحث (applies on change), إعادة تعيين |
| Header | Report name, company, «في {date}», category («جميع الفئات») | Same lines |
| Chart | Line chart, one series per product, x = period dates, y = quantity, paged legend | Inline SVG line chart (points when one period), crosshair tooltip per period. The 4 largest products get their own series, the rest are summed as «أخرى». Legend below |
| Table | اسم المنتج، one column per date | اسم المنتج، الوحدة، one column per date (oldest → newest), and الإجمالي when there is more than one period |
| Value | Quantity sold (894.0 …) | Quantity sold: **metres** for fabric (the line's exact metres, roll sales by their real lengths), the contract quantity for a service. Invoices only; returns are not taken off (Qoyod adds invoice quantities) |
| Rows | Products with sales | Products with a non-zero quantity in at least one column, in descending order of the newest column |

## 3. تقرير مشتريات المنتجات: Qoyod `products_purchases_trend_lines`, ref `reports-product-purchases`

Same as §2, with purchases:

| Aspect | Qoyod | daftar |
|---|---|---|
| Source | Purchase bills | Posted purchase invoices (`pur_documents` kind `invoice`, not reversed) and older-screen purchase invoices |
| Value | Quantity bought (includes services and assets, e.g. «أصل اختبار … 1.0») | Goods lines: metres (or the roll count of a line priced per roll with no metres). Service lines (a cost line naming a service card): 1 per line, because the invoice keeps no service quantity. Direct-cost and shared-cost lines without a service card are not products and are left out |

## 4. العملاء الجدد: Qoyod `new_customer_trend_lines`, ref `reports-new-customers`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | التاريخ (balance_date)، مقارنة بـ، مقارنة الفترات الزمنية (1–13)، بحث، إعادة تعيين | في تاريخ، مقارنة بـ، مقارنة الفترات الزمنية 1–13, الفرع (owner; a customer limited to that branch or open to all) |
| Chart | Line, series «إضافة عميل» | Inline SVG line, series «إضافة عميل» |
| Table | Rows «الفترات» / «عد»; one column per date (108) | Same two rows, one column per date |
| Value | Number of customers added | Number of customer cards created (`parties.kind = 'customer'`, `created_at` in Riyadh time) in the period. The «عميل عام» card that every new company gets counts too, because it is a customer card |

## 5. الفواتير الجديدة: Qoyod `invoice_trend_lines`, ref `reports-new-invoices`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | as §4 | as §4 (branch filters the invoice's branch) |
| Chart / table | Series «فواتير المبيعات»; rows «الفترات» / «عد» (100) | Same |
| Value | Number of sales invoices | Number of sales invoices by issue date: engine invoices (deleted ones out) + older-screen invoices |

## 6. حصص مبيعات المنتجات: Qoyod `product_sales_pie_charts`, ref `reports-product-sales-share`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | من، إلى (default: this month 01 → month end)، صنف المنتج، بحث، إعادة تعيين | من، إلى (same default), صنف المنتج, الفرع (owner), إعادة تعيين |
| Header | Name, company, «من … إلى …», «لـ جميع الفئات» | Same |
| Chart | Pie, label «name: qty» per slice, legend | Inline SVG donut: the 4 largest products and «أخرى», legend with quantity and share, hover shows the share in the centre |
| Table | اسم المنتج، كمية | اسم المنتج، الوحدة، كمية، **الحصة %** (extra) and a total row |
| Value | Quantity sold in the period | As §2 (metres for fabric) |

## 7. تقرير تكلفة وهوامش المنتج: Qoyod `product_cost_margin`, ref `reports-product-cost-margin`

| Aspect | Qoyod | daftar |
|---|---|---|
| Filters | نوع المنتج، فئة المنتج، اسم المنتج، الموقع، تصفية، إعادة تعيين | نوع المنتج (منتج/خدمة), فئة المنتج, اسم المنتج (name or code contains), الموقع (warehouse), سعر البيع (تجزئة/جملة, extra, default تجزئة), إعادة تعيين |
| Rows | One row per product and location; a service has no location | One row per product and warehouse holding it; a product with no stock and every service: one row with no location |
| Columns | رمز المنتج، نوع المنتج، اسم المنتج، فئة المنتج، الموقع، الكمية المتوفرة، سعر الشراء، صافي سعر الشراء، متوسط تكلفة الوحدة، سعر البيع، صافي سعر البيع، هامش الربح من متوسط تكلفة الوحدة، % نسبة هامش الربح من متوسط تكلفة الوحدة | The same 13 columns in the same order, plus **الوحدة** after the quantity |
| Purchase price / net | Card price with VAT / without VAT (115.00 / 100.00 at 15%) | The card's purchase price per **metre** (fabric) or the service's purchase price. If the card price includes VAT, net = price ÷ (1 + rate); otherwise gross = price × (1 + rate). Rate = the card's purchase tax definition, version in force today |
| Average unit cost | Moving average cost | The stock engine's value ÷ quantity per metre (`item_valuations`), one average per item. Services: «-» |
| Sale price / net | Card selling price with / without VAT | The card's retail (or wholesale) price per metre, or the service's sale price, with or without VAT by the card's sale tax |
| Margin | `net sale price − average unit cost` (365.00 − 151.12 = 213.88) | Same |
| Margin % | `margin ÷ net sale price` (213.88 ÷ 365 = 58.60%; 100 ÷ 200 = 50%) | Same, two places; «-» when there is no cost or no price |
| Paging / export | 15 / page, تصدير | `<pager>`, طباعة، تصدير Excel |

Formula, as the capture shows it: **هامش الربح من متوسط تكلفة الوحدة = صافي سعر البيع − متوسط تكلفة الوحدة؛ النسبة = الهامش ÷ صافي سعر البيع**.

## 8. Periods of the trend reports (§2–§5)

- Without a comparison there is one column, dated the chosen day, holding **everything up to that day**. This is the
  only case the captures show (108 customers, 100 invoices and the products' total sales all equal the totals since
  the company began).
- With a comparison unit and N periods there are N + 1 columns: the chosen day and the N earlier days one unit apart,
  using the same date stepping as «أعمار الديون» (`stepBack`: a month back from the 31st lands on the month's last day).
  Each column covers the unit that ends on its date: from the next earlier date (excluded) to its own date (included).
  This is our reading of «مقارنة بفترة سابقة». The captures do not show it.

## 9. Deliberate differences and why

1. **Margin after returns and notes (§1).** Qoyod's line revenue is the invoice figure only. We add
   «المرتجعات والإشعارات» and take returned cost off COGS so that margin = net sales (excluding VAT, after discounts
   and returns) − COGS, as the trading account books it. A line with no notes or returns shows exactly Qoyod's figures.
2. **Unit column (§1, §2, §3, §6, §7).** Our products sell in yards, metres, rolls and service units. Without the unit
   a bare quantity is ambiguous, so each report says what its quantity is counted in.
3. **Fabric quantities in metres (§2, §3, §6).** One fabric sold in yards and in rolls adds up only in metres. The
   margin report keeps the line's own contract quantity and unit, so quantity × unit price still gives the revenue.
4. **Chart: 4 series + «أخرى» (§2, §3, §6).** Qoyod draws every product and pages the legend. With dozens of products
   the lines cannot be told apart. Our colours must come from daftar's tokens, and only four of them (teal `--accent`,
   saffron `--brand`, `--tone-violet-fg`, `--tone-rose-fg`) pass the colour-blind and normal-vision separation checks
   against each other. So the chart shows the four largest, «أخرى» is drawn in `--ink-3`, each series has its own
   marker shape and a legend, and the table keeps every product. The status colours (`--danger`, `--ok`) are not used
   for series.
5. **Extra totals (§1, §6) and a total column (§2, §3).** These are read-only sums over the filtered rows.
6. **Sale price tier (§7).** A daftar card holds a wholesale and a retail price, while Qoyod's card holds one sale
   price. The report uses retail by default and lets the user switch.
7. **Price per metre for fabric (§7).** The average cost is kept per metre, so the purchase and sale prices are taken
   from the card's metre unit to keep the margin per the same unit. A card with no metre price shows «-».
8. **Purchase service quantity = 1 per line (§3).** A purchase invoice keeps no quantity for a service line.
9. **Branch filter.** The owner can narrow every report to a branch, as the other reports allow. An employee tied to a
   branch is always narrowed to it.
