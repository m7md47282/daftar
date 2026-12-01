# Financial statements — Qoyod parity (2026-11-22)

Scope: ميزان المراجعة، قائمة الدخل، الميزانية العمومية (قائمة المركز المالي)، قائمة التدفقات النقدية،
قائمة التغيرات في حقوق الملكية. Reference: pages captured from the Qoyod training account
(`tb`, `is`, `bs`, `cf`, `eq`: page text, form fields and full-page screenshots). Company in the capture:
«شركة هاشم لسخانات المياه», period 2026-01-01 → 2026-11-30.

Look and feel stay daftar's own (tokens in `web/src/styles.css`, «ledger paper» teal). Only steps, filters,
columns, row structure and calculations follow Qoyod.

The audited core (`server/src/core/statements.ts`, `books.ts`, covered by `acceptance.test.ts` and
`oracle.test.ts`) is unchanged in meaning. Qoyod's account-tree statements are a **presentation layer** on top
of it: `server/src/trader/statement-tree.ts`, reached with `GET /api/statements/:type?layout=tree`. Every figure
in the tree comes from the core statement for the same period (income statement and balance sheet), so the tree
and the managerial-profile layout can never disagree on a total. The trial balance gained only additive fields.

## 0. Shared across the four Qoyod statements (IS, BS, CF, TB)

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Default period | Fiscal-year start → **end of the current month** (2026-01-01 → 2026-11-30) | Year start → today | Year start → end of current month, clamped to the fiscal-year end |
| Report head | Title, company name, «من … إلى …», column header = period end date | Title only | Title, company name, «من … إلى …» / «كما في …», one column per period headed by its end date |
| Levels («المستويات») | «عرض نوع الحساب فقط», المستوى 2…7 (BS 1…7, CF 3…7) | IS/BS: fixed profile lines only | «عرض نوع الحساب فقط» + المستوى 2…deepest level of the chart; deeper accounts roll into their ancestor at the chosen level |
| Compare («مقارنة بفترة سابقة») | السنة الماضية / الشهر الماضي / الربع السابق / الأسبوع السابق / اليوم السابق × «عدد الفترات» 1…13 | One comparison period, typed by hand (historical / as-issued snapshot / restated) | Same five units × 1…12 periods, each an extra column; the period is shifted back by the unit (a month-end stays a month-end). daftar's snapshot comparisons stay available in the «قالب العرض» layout |
| Dimension filters («نوع التصفية»: عملاء، موردين، موظفين، مشاريع، منتجات، فروع، أصول) | Yes | Branch only | Branch only — see §6 |
| «تحليل متقدم» / «فحص» toggles | Yes | — | Not built — see §6 |
| Export | «تصدير» dropdown (Excel / PDF) | CSV of profile lines | «تصدير Excel» of the table on screen (every row, every period column), طباعة; the server CSV stays for the profile layout |
| Drill-down | None on the statement | Profile line → its accounts → ledger | Any account or group row → its ledger for the same period |

## 1. ميزان المراجعة — trial balance (`accounting/trial-balance`)

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Filters | من / إلى، Group by (نوع الحساب فقط، المستوى 1–7)، accounts multi-select، نوع التصفية، عرض العملة الأجنبية، إظهار الحسابات التفصيلية، include virtual accounts | من / إلى، mode، review cycle، branch، group picker، zero accounts، view (leaves / up to level / exact level) + level | Unchanged filters (they are a superset for the tree); default «إلى» = end of month |
| Columns | الحساب · الرصيد الافتتاحي (مدين/دائن) · الحركة (مدين/دائن) · **صافي الحركة (مدين/دائن)** · الرصيد الختامي (مدين/دائن) | رقم · اسم · افتتاحي · حركة الفترة · ختامي · صافي (closing net + side) | رقم · اسم · افتتاحي · حركة الفترة · **صافي الحركة** · ختامي · صافي الرصيد |
| Row structure | Group header row (no figures) → children → «مجموع code - name» row with figures | One row per group carrying its figures | Qoyod's: group header → children → «مجموع code - name»; a group cut by the level shows as one row with figures. A switch («سطر مجموع لكل مجموعة») returns to one row per group |
| Grand total | «المجموع» over posting accounts | «الإجمالي من الحسابات النهائية» | Same, now with the net-movement pair |
| Group figures | Groups **net** their children (e.g. 19801: closing 0.00 / 0.00 although one child is 25 Dr and another 25 Cr) | Each child's sides roll up without netting (§21.2) | Kept: no netting — deliberate, §5 |
| Net movement | Per account d−c on one side | — | Per posting account (d−c on one side), rolled up side by side like the other pairs |

## 2. قائمة الدخل — income statement (`accounting/income-statement`)

| Aspect | Qoyod | daftar before | daftar now («حسب شجرة الحسابات», default) |
|---|---|---|---|
| Sections | 41 الإيرادات التشغيلية → 51 التكاليف المباشرة → **إجمالي الربح** → 42 الإيرادات غير التشغيلية, 52 التكاليف التشغيلية → **صافي الدخل قبل الفوائد والضريبة والزكاة** → (53) → **صافي الربح** | 11 fixed profile lines (27–37) with مجمل الربح / الربح التشغيلي / الربح قبل الضريبة / صافي النتيجة | الإيرادات التشغيلية (line 27) → التكاليف المباشرة (28) → **إجمالي الربح** → الإيرادات الأخرى (32, 33), التكاليف التشغيلية (29, 30, 31, 34) → **صافي الدخل قبل الفوائد والضريبة والزكاة** → الفوائد والضريبة والزكاة (35, 36, 37) → **صافي الربح** |
| Inside a section | Account tree from level 2 with «مجموع X» at every group level | Line → click → flat accounts | Account tree from level 2 with «مجموع code - name» at every group, then «مجموع <section>» |
| Calculations | Gross = revenue − direct costs; EBIT = gross + other revenue − operating costs; net = EBIT − interest/zakat/tax | Same arithmetic on profile lines | Exactly the core's totals (gross_profit, operating_profit, net_result); sections are unions of core lines, so the tree cannot drift from the audited statement |
| Signs | Each section in its own direction (revenue credit-positive, costs debit-positive); a reversal shows negative (5101 «- 190.87») | Same per line | Same per section; a contra or reversed account shows negative |
| Empty sections | Hidden (no 53 in the capture) | All lines always shown | Hidden when empty in every column; the three result rows always shown |
| Layout switch | — | — | «حسب قالب العرض» returns to the audited managerial-profile layout with snapshots and as-issued comparison |

## 3. الميزانية العمومية — balance sheet (`accounting/balance-sheet`)

| Aspect | Qoyod | daftar before | daftar now («حسب شجرة الحسابات», default) |
|---|---|---|---|
| Filters | من / إلى، المستويات 1–7، «طريقة العرض»: حسب شجرة الحسابات / العرض بالصافي، compare | كما في، branch, comparison | كما في، المستويات، طريقة العرض: **حسب شجرة الحسابات** / **حسب قالب العرض** (the profile, which re-classifies a debit supplier or credit bank by balance — daftar's equivalent of «العرض بالصافي»), compare |
| Sections | 1 الأصول, 2 الالتزامات, 3 حقوق الملكية, each with the full chart tree and «المجموع X» at every level | 26 profile lines in three groups | الأصول / الالتزامات / حقوق الملكية by account classification, each with the chart tree from level 2, «مجموع code - name» per group and «إجمالي <section>»; then «إجمالي الالتزامات وحقوق الملكية» |
| Contra accounts | Accumulated depreciation sits in Qoyod's chart under liabilities (2109) | Netted into «صافي الممتلكات» | Shown where the chart puts it: under 122 inside assets, as a negative figure |
| Current-year result | Added into 3402 retained earnings (4,801,419.70 − 4,444.39 = 4,796,975.31) | Separate derived lines | Separate rows «نتائج سنوات سابقة غير مقفلة» / «نتيجة السنة الحالية غير المقفلة» under equity — deliberate, §5 |
| From date | Shows «من 2024-01-01» | As-of only | As-of only (a balance has no start date) |
| Balance check | — | «غير متوازنة» issue | Same issue banner, per comparison column too |

## 4. قائمة التدفقات النقدية — cash flow (`accounting/cash-flow`, new screen)

daftar had an audited **direct-method** engine (`core/cashflow.ts`) that only works once a dated policy and a
cash meaning for every account are declared; it had no screen. Qoyod's statement is the **indirect method** built
from the books with no setup. The new screen follows Qoyod; the direct engine is untouched.

| Aspect | Qoyod | daftar now |
|---|---|---|
| Start | «صافي الدخل قبل الفوائد والضريبة والزكاة» | The same figure from the core income statement (operating_profit) |
| Non-cash adjustments | استهلاك الأصول (مصاريف الاستهلاك)، مخصص مكافأة نهاية الخدمة → «مجموع تعديلات البنود غير النقدية» | Credit movement of contra-asset accounts on profile lines 9–12 (accumulated depreciation / amortisation / impairment), and the change in employee-benefit obligations (line 20) |
| Working capital | المدينون، المخزون، مصروفات مقدمة/سلف/أصول متداولة أخرى، الدائنون، الرواتب المستحقة، مصاريف مستحقة/التزامات متداولة أخرى، ضريبة القيمة المضافة، المسدد من الفوائد، المسدد من الزكاة → «مجموع التغير في رأس المال العامل» | Same categories, each account by its profile line: receivables (2, 3), inventory (4), prepayments & advances (5, 6), payables (13), accruals & other (14, 21), customer advances & deferred revenue (17), VAT / taxes / zakat (7, 15), interest paid (−line 35), zakat & income tax (−lines 36, 37) |
| Operating total | «صافي النقد المستخدم في / (المحصل من) الأنشطة التشغيلية» | «صافي النقد من الأنشطة التشغيلية» |
| Investing | شراء أصول ثابتة، بيع أصول ثابتة، مجمع الاستهلاك | Purchase = debit movement of cost accounts (lines 9–12); disposal = their credit movement and the debit movement of the contra accounts |
| Financing | الزيادة في رأس المال (رأس المال، الإضافي المدفوع)، مستحق إلى أطراف ذات علاقة، حقوق ملكية أخرى | رأس المال (22)، القروض والتمويل (16, 19)، أطراف ذات علاقة (8, 18)، المسحوبات والتوزيعات (25)، حركات أخرى على الحقوق (23, 24, 26) |
| Closing lines | صافي التغير، النقد وما في حكمه (من)، (إلى) | Same three, plus a «فرق غير مفسر» row and an issue when the categories do not explain the change in cash |
| Cash accounts | Qoyod's cash group | Accounts declared cash / cash-equivalent in the cash-flow definitions, else accounts presented on profile line 1 (النقدية والأرصدة البنكية) |
| Signs | Inflow positive, outflow negative | Same |
| Levels | نوع الحساب فقط، 3…7 | نوع الحساب فقط (categories only) or accounts rolled to the chosen level |

Check: Δcash = net result + Σ(−Δ every non-cash permanent account); the statement is tested to reconcile to the
cash accounts' own balances (`server/test/statement-tree.test.ts`).

## 5. Deliberate differences

1. **No netting inside trial-balance groups.** Qoyod nets a group's children (19801 shows 0.00/0.00). daftar's
   audited rule §21.2 rolls each child's sides up separately, so a debit customer and a credit customer in the
   same group are both visible. The grand total is identical either way.
2. **Unclosed results stay separate on the balance sheet.** Qoyod silently adds the current-year profit to
   retained earnings. daftar shows «نتيجة السنة الحالية غير المقفلة» (and prior unclosed years) as their own
   equity rows, so the books' retained-earnings balance is never overstated. Total equity is the same.
3. **Opening balances are not cash flows.** Qoyod shows the opening-balance equity (3201, 181,800) as a
   financing inflow. daftar counts the opening entry as part of the opening position («النقد أول المدة»), so
   founding balances do not appear as operating or financing cash.
4. **Sections are fixed by profile line, not by account code.** Qoyod's sections are the level-2 accounts of its
   own chart (41/42/51/52/53). daftar's chart (fabric-trading) has different codes and every account already
   carries an audited presentation line, so the line decides the section and the chart tree is shown inside it.
5. **Balance sheet is as-of.** Qoyod's balance sheet carries a «من» date with no effect on balances; daftar asks
   only «كما في».
6. **Compare periods are capped at 12** (Qoyod 13) to keep one read bounded.
7. **Statement of changes in equity.** Qoyod's page showed «لم يتم العثور على بيانات حقوق الملكية» with no
   filters, so there was nothing to copy. daftar keeps its component × movement matrix and only takes the
   shared default period (year start → end of month).

## 6. Not built (backlog)

- Qoyod's dimension filters (customers, suppliers, employees, projects, products, fixed assets) and «إظهار
  الحسابات التفصيلية» — daftar's journal lines carry party and branch only; projects / employees / fixed-asset
  dimensions do not exist yet.
- «عرض العملة الأجنبية» on the trial balance — the books are kept in SAR; foreign amounts live on documents.
- «تحليل متقدم» (pivot by dimension) and «فحص» (audit check) toggles.
- PDF export (printing to PDF from the browser covers it).
