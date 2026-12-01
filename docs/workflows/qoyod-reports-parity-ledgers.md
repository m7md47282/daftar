# Ledger reports — Qoyod parity (2026-11-22)

Scope: دفتر الأستاذ، كشف الحساب، ملخص الحساب، دفتر القيود. Reference: pages captured from the Qoyod
training account (`gl`, `stmt`, `acsum`, `jr`). The statement and account-summary captures were taken
before an account was chosen («يجب تحديد حساب»), so for those two only the filters are first-hand; the
result layout below is the one Qoyod documents and is marked *(inferred)*.

Look and feel stay daftar's own (tokens in `web/src/styles.css`); only steps, filters, columns and
calculations follow Qoyod.

## 1. دفتر الأستاذ — Qoyod «ملخص دفتر الأستاذ» (`/reports/general_ledgers`)

Qoyod's «دفتر الأستاذ» is a **summary tree of movement per account**; the line-by-line ledger is its
«تصدير دفتر الأستاذ بالتفصيل» / account statement.

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Screen | Summary tree, one row per account | Only the per-account line ledger (`accounting/ledger`) | New screen **`accounting/ledger-summary`** «ملخص دفتر الأستاذ»; the line ledger stays as the detail |
| Filters | من / إلى، المستويات (نوع الحساب فقط، المستوى 1–7)، «عرض صافي الحركة للسنة المالية بتاريخ الرصيد الختامي» | — | من / إلى، المستويات (نوع الحساب فقط = 1، 1…أقصى عمق، الكل)، صافي حركة السنة حتى تاريخ النهاية، plus daftar's mode / review cycle / branch |
| Columns | الحساب، مدين، دائن، صافي الحركة | — | الحساب، مدين، دائن، صافي الحركة + جهته |
| Grouping | Group header row, its children, then a bold subtotal row «code - name» for the group; groups with no movement hidden | — | Same: `head` row, children, `total` row; accounts and groups with no movement in the period hidden |
| Depth | Deeper accounts roll into their ancestor at the chosen level | — | Same (rolled sums, the cut group shows as one row) |
| Net movement | Shown as an absolute number (direction lost) | — | Absolute number **plus side (مدين / دائن)** — deliberate, see §5 |
| Opening / closing | Not shown | — | Not shown (this is a movement report; the TB keeps balances) |
| Grand total | «المجموع»: total debit = total credit, net 0.00 | — | «المجموع» over posting accounts; flags imbalance |
| Default dates | Fiscal-year start → end of current month (2026-01-01 → 2026-11-30) | — | Same (end of month clamped to the fiscal-year end) |
| Drill-down | Export detailed GL | — | Click any account row → its line ledger for the same period |
| Export | تصدير (Excel/PDF), تصدير بالتفصيل إلى Excel | — | طباعة، تصدير Excel |

## 2. كشف حساب الحساب — account statement (`accounting/ledger`, `accounting/statement`)

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Account | Required, any level («يجب تحديد حساب») | Any account incl. groups | Unchanged |
| Dates | من / إلى, default year start → month end | Year start → today | Year start → end of month (clamped to year end) |
| Transaction side | جميع العمليات / العمليات المدينة فقط / العمليات الدائنة فقط | — | **Added** «side» filter |
| Amount range | الحد الأدنى / الأقصى للقيمة | — | **Added** min / max (on the line's amount) |
| Filter type | Line item, العملاء، الموردين، الموظفين، المشاريع، المنتجات، الفروع والمخازن، الأصول الثابتة | Branch only | Branch + **customer / supplier** (party). Employees, projects, products, fixed assets: no such line dimension in daftar's journal yet |
| Foreign currency | «عرض العملة الأجنبية» toggle | — | Not added: core books are single-currency SAR (FX lives on documents) |
| Advanced analysis / audit | تحليل متقدم، مراجعة/مطابقة | — | Not added (Qoyod audit-process module; daftar has review cycles instead) |
| Columns *(inferred)* | التاريخ، نوع العملية، المرجع، البيان، مدين، دائن، الرصيد | التاريخ، رقم القيد، البيان، مدين، دائن، الرصيد، الجهة | **Added** «نوع العملية» and «المرجع» |
| Opening row | رصيد افتتاحي | «رصيد قبل المدة» (+ «رصيد منقول» on later pages) | Unchanged |
| Running balance | Per line | Per line with side; worked over all lines before paging | Unchanged. With side/amount/party filters the shown lines keep their **true** running balance (worked over all lines) |
| Totals | مجموع مدين / دائن، الرصيد الختامي | Same | With a filter, totals are of the shown lines; opening and closing stay the account's true figures |
| Export | Excel / PDF | Print, CSV | Unchanged (CSV honours the new filters) |

## 3. ملخص الحساب — account summary (`/general_ledgers/:id/account_summary`)

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Screen | Separate report | — | New screen **`accounting/account-summary`** «ملخص الحساب» |
| Filters | اسم الحساب، من شهر، إلى شهر (default January of the year → current month) | — | Account (any level), from month, to month; same defaults; plus mode / branch |
| Rows *(inferred)* | One row per month | — | One row per month in the range, months without movement included |
| Columns *(inferred)* | الشهر، الرصيد الافتتاحي، مدين، دائن، صافي الحركة، الرصيد الختامي | — | Same, each balance with its side |
| Totals | Opening of the first month, total debit / credit, closing of the last | — | Same; closing equals the line ledger's closing for the same range |
| Drill-down | Back to the statement | — | Click a month → the line ledger for that month |
| Export | Excel / PDF | — | طباعة، تصدير Excel |

## 4. دفتر القيود — journal report (`/reports/journal_reports`)

| Aspect | Qoyod | daftar before | daftar now |
|---|---|---|---|
| Layout | Every entry as a block: header (document type + number, «رقم القيد»، date), its lines, «أنشئ بواسطة» row with entry totals | One row per entry with its total | «عرض الأسطر» on by default: the same block per entry; off gives the old one-row list |
| Line columns | الحساب (code - name)، التفصيل، مدين، دائن، التعليقات | — | الحساب، التفصيل (party)، مدين، دائن، البيان (line description) |
| Dates | من / إلى, default current month (1st → last day) | Month start → today | Month start → end of month |
| Sort | ترتيب حسب: معرف القيد / تاريخ القيد | Date desc only | **Added** sort by entry number or date |
| Document type | فاتورة مشتريات، فاتورة مبيعات، السندات، إشعارات، قيود يدوية، الاستهلاك… | Purpose only | **Added** source filter (قيد يدوي، فاتورة، سند، حركة مخزون، استيراد، إقفال); purpose filter kept |
| Document number | رقم المستند | Search (number / text / reference) | Unchanged (the search covers it) |
| Tax category / currency | فئة الضريبة، العملة، عرض العملة الأجنبية | — | Not added: entries carry no tax category; single-currency books |
| Export | تصدير، تصدير دفتر القيود بشكل مفصل إلى PDF | CSV | CSV kept; **added** طباعة and تصدير Excel of the detailed blocks |

## 5. Deliberate differences

- **Net movement keeps its side.** Qoyod prints `|debit − credit|` (e.g. المدينون 14,651 / 30,487 → 15,836.20,
  same as a debit net). An accountant cannot tell a credit net from a debit one; daftar shows the figure with
  مدين / دائن.
- **Report modes, review cycles, branch and company-level** stay on the ledger screens; they are daftar's audited
  core (§21.3) and have no Qoyod counterpart. The ledger summary defaults to «بعد التسويات وقبل الإقفال» like the
  ledger, so year-end closing entries do not distort movement.
- **Filtered statements keep true balances.** Qoyod's filtered statement recomputes nothing visible; daftar keeps
  each line's real running balance and the real opening / closing, and only the movement totals follow the filter.
- **No FX / tax-category / audit-process filters** (see the tables): the dimensions do not exist on daftar's journal lines.
- **Qoyod quirk not copied:** its summary lists a leaf (5101) above its own group header; daftar always nests by code.
