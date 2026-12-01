# Onboarding a company — the Qoyod way and ours

Written 2026-11-20. Part A comes from the Qoyod training account («شركة هاشم لسخانات المياه» #2860), studied screen by screen. One test record was created there: manual entry **395** «QA1120 رصيد افتتاحي عميل», 1,150 for the customer «خالد أحمد محمد». Part B is how daftar does it, and part C is how we tested it.

---

## A. How Qoyod onboards a company

Qoyod has no setup wizard inside the app. The training account cannot sign up a new tenant, and `/tenant/onboarding` and similar paths return 404. A fresh company gets ready-made defaults, and the user completes them from three places: **الإعدادات**, **أرصدة إفتتاحية** and the **استيراد** buttons on each list.

### A1. What a new company already has
- A full chart of accounts (receivables 1103, VAT payable 2105, retained earnings 3402, an equity account «أرصدة افتتاحية», …).
- Three taxes: S 15% «ضريبة القيمة المضافة», Z 0% «الضريبة الصفرية», E 0% «معفاة من الضريبة». All of them post to 2105.
- One location (stock place) «المركز الرئيسي / Main Branch».

### A2. Company settings (الإعدادات › الإعدادات العامة)
- **Company profile:**
  - Logo, company name, email, phone, address, currency.
  - **الرقم الضريبي** (VAT number).
  - E-invoicing switch («تفعيل الفاتورة الإلكترونية طبقاً للوائح السعودية»).
  - Additional identifiers: VAT group number, commercial register (CR), municipal licence (بلدي), HR licence, investment licence, number 700, other.
- **Which date drives the VAT return:** supply, issue or due date.
- **Fiscal year:**
  - «بداية السنة المالية» is set as a day and a month.
  - «تاريخ إقفال الحسابات» is the lock date.
  - The years themselves live in الإعدادات › السنوات المالية. The training tenant has none ("لا توجد بيانات"), so a year is optional and the start day is enough.
- **Document numbering:** sequences per document type, optionally per fiscal year.
- **Elsewhere in الإعدادات:** taxes, currencies, users, payment terms, dimensions, custom fields.

### A3. Opening balances (المحاسبة › قيود محاسبية يدوية › «أرصدة إفتتاحية»)
`/tenant/opening_balances` asks «اختر نوع القيد» and offers five cards. Every form has the same header:
- **التاريخ**
- **الوصف**
- **حساب الرصيد الإفتتاحي**: the offset account. Only **equity** accounts are offered (`data-type="equity"`): retained earnings, additional paid-in capital, «أرصدة افتتاحية», reserves, partners' capital accounts.

Each form then has a grid with «إضافة المزيد» and a «متابعة» button.

| Card | Grid columns | Posts |
|---|---|---|
| الحسابات | account, opening balance (signed) | each account against the offset; the offset takes the difference, so the user never balances by hand |
| العملاء | customer, opening balance | Dr receivables (with the customer as line detail) / Cr offset |
| الموردين | supplier, opening balance | Dr offset / Cr payables (supplier as detail) |
| المنتجات والتكاليف | location, product, **average cost**, quantity | Dr inventory / Cr offset; sets the product's quantity and average cost at that location |
| الأصول الثابتة | asset, quantity, reference, purchase date, cost, salvage value, accumulated depreciation, book value; header field «تاريخ آخر إهلاك» | Dr asset cost / Cr accumulated depreciation / Cr offset |

**«متابعة» posts at once.** There is no preview step. The test produced manual entry **395**, dated 2026-01-01:
- Description: «أرصدة إفتتاحية : … QA1120 …».
- Dr 1103 المدينون 1,150 (detail «خالد أحمد محمد», comment «Opening Balance - رصيد افتتاحي»).
- Cr 3402 الأرباح المبقاة 1,150.

The opening balance is an ordinary manual journal entry. It can be edited or deleted like any other entry. It is **not** an open invoice, so a customer's opening balance is one lump on the account, not a list of invoices.

Each card also has «استيراد الأرصدة الافتتاحية …»: the same header fields plus an xlsx upload.

| Import | Template columns |
|---|---|
| Accounts | رمز الحساب, الرصيد الافتتاحي |
| Customers | اسم العميل, الرصيد الافتتاحي; comes pre-filled with every existing customer at 0 |
| Products | one sheet per location («1 - المركز الرئيسي», …): الرقم التسلسلي, متوسط التكلفة, الكمية |

### A4. Master-data and document imports (xlsx)
All imports follow the same three steps: «تحميل القالب» → «تعبئة البيانات» → «رفع الملف». Templates carry a hidden `do_not_edit` sheet that lists the valid locations, taxes, units, yes/no values and accounts as name→id.

| Where | Template | Columns (required *) |
|---|---|---|
| العملاء › «استيراد قائمة العملاء» `/tenant/contacts/import_contacts?type=customer` | customer_import.xlsx | Ref. No., Name*, Organization, Website, phones, emails, Status, shipping address/city/state/zip/country, billing address/city/state/zip/country, Tax Number |
| الموردين (type=vendor) | vendor_import.xlsx | as customers, billing address only |
| المنتجات › «استيراد المنتجات» (asks how many rows first) | products_upload_template.xlsx | SKU (unique), type, Arabic name, English name, description, stocked?, unit, category, purchase price, sale price, expense account, sales account, tax, sale/purchase price incl. tax?, tax reason, barcode, POS?, bundle code, bundle qty |
| فواتير المبيعات › «استيراد الفواتير» | invoice_import_template.xlsx | invoice ref*, description, customer ref*, issue date* (DD/MM/YYYY), due date, supply date, location*, payment method, terms, notes, document discount (amount, account, tax class); then one row per line: product SKU*, description, qty (base unit)*, conversion unit, unit price*, incl. tax?*, discount % / amount, tax %* |
| فواتير المشتريات › «استيراد الفواتير» | bill_import_template.xlsx | the same shape with the supplier ref |
| القيود اليدوية › «استيراد» | Journal_Entries_Import_Template.xlsx | entry sequence, date, description, account type, account code, contact/tax/employee, debit, credit, comments, project, dimension |
| الأصول الثابتة › «إستيراد» | (template behind a dialog) | — |

The customers list also exports `contacts.xls`. Imported sales and purchase invoices are ordinary invoices: they move stock and VAT like an invoice typed by hand. Qoyod has no separate "opening invoice".

### A5. The onboarding path Qoyod implies
- **A business starting fresh:**
  1. Fill الإعدادات العامة: name, VAT number, CR, address, fiscal-year start.
  2. Check taxes and locations.
  3. Add or import customers, suppliers and products.
  4. Start working.
- **A business arriving with data from another system:**
  1. Do everything a fresh business does.
  2. Import customers, suppliers and products.
  3. Post opening balances on the cut-over date, by form or by xlsx: accounts (bank, cash, capital, loans…), customers, suppliers, stock (qty + average cost per location) and fixed assets, all against one equity offset.
  4. Optionally import the period's invoices or journal entries.

---

## B. How daftar onboards a company (built 2026-11-20)

**Screen:** «تهيئة الشركة» at `/setup/onboarding`.
- Menu: المحاسبة › «تهيئة الشركة والاستيراد». The manager sees it; the server refuses imports from anyone else.
- The top banner shown while the chart is unset now links here first.

**Code:**
- Server: `server/src/trader/onboarding.ts`; Excel without a library: `server/src/core/xlsx.ts`.
- Engine: `PUR.postOpeningStock` and `PUR.postOpeningPayable` in `trader/purchasing.ts`.
- Screen: `web/src/app/setup/onboarding.ts`. Test: `server/test/onboarding.test.ts`.

**API:**
- `GET /api/onboarding`
- `POST /api/onboarding/quick-start`
- `GET /api/onboarding/template?kind=`
- `POST /api/onboarding/import[?dry_run=1]`

### B1. The checklist
The screen has three panels. Each step shows a tick when done and a hint with the count.
- **التأسيس:**
  - company data: VAT number, CR and address
  - chart of accounts
  - fiscal year
  - taxes
  - branches and warehouses.
- **البيانات الأساسية:** customers, suppliers, items and services.
- **الأرصدة الافتتاحية:** accounts, customers, suppliers, stock.

Setup steps open their own screens. Data and opening steps open the import panel.

### B2. A business starting fresh: «تجهيز سريع»
One click, with a start date and the policy acknowledgement:
1. Applies the default chart (`fabric-trading`).
2. Opens the fiscal year from that date: a calendar year when the date is 1 January, otherwise twelve months.
3. Adds the default taxes: 15%, zero-rated, exempt.

Anything already in place is left as it is, so a second click does nothing. Qoyod ships the same defaults (chart, S/Z/E taxes, one location); we did not have them on a new company until now. Before this, a new company had only a banner pointing to the manual chart setup.

### B3. A business arriving with data
The path follows Qoyod's order: masters first, then opening balances on the cut-over day.

Every import works the same way:
1. **Download the template.** It is our own xlsx, right-to-left, with a header row and an «تعليمات» sheet of rules and valid warehouses. Opening templates come pre-filled: existing customers or suppliers, fabric items with the first warehouse, and permanent accounts other than the sub-ledger ones. This copies Qoyod's pre-filled customer template.
2. **Upload.** The file is checked to be the right template, by its first two headers.
3. **«فحص الملف».** A dry run executes everything inside a transaction that is rolled back. It shows:
   - every row: ready, skipped (and why) or error (and why)
   - the number of entries it would post
   - **the effect on each account**.
   Qoyod has no preview: its «متابعة» posts at once.
4. **«اعتماد الاستيراد».** Enabled only after a clean check. It is **all or nothing**: one bad row refuses the file and nothing is written.
5. **Idempotent.** Each row carries a key made of its kind, row number and content. The same file again is all «تخطٍّ». Masters are also matched by code or name and skipped when they exist.

| Import | What a row becomes | Rules |
|---|---|---|
| العملاء | a customer card via `saveCustomer` (billing: legal name, entity type, VAT number, national address) | code optional (auto C-0001); existing code or name skipped; VAT number and postal code formats checked per row |
| الموردون | a supplier card via `createSupplier` | code required; a similar name or VAT number is created separately with a warning (the card's own «ack» is echoed) |
| الأصناف | a fabric card (metre price) or a service card | S/Z/E maps to the company's taxes; existing SKU skipped |
| أرصدة الحسابات | **one** entry: each account against the chosen equity account, which takes the difference (as in Qoyod) | purpose `opening` (the company's one founding entry), or `normal` if one exists; customer, supplier and inventory accounts refused, since they come from their own files; group accounts refused |
| أرصدة العملاء | per row an **open receivable**: `sal_documents` kind `opening_ar` + `sal_open` 'ar' with its due date; a negative amount is a customer credit (`opening_credit`, 21302) | entry dated the cut-over day; the document keeps the invoice's own date and due date, so aging ages it; it appears in the receipt screen's invoice picker and is settled like an invoice |
| أرصدة الموردين | per row an **open payable**: `pur_documents` kind `opening_payable` + `supplier_open` payable + `lot_ledger` | paid from supplier payments (single or oldest-first); positive amounts only (a debit balance is an advance) |
| أرصدة المخزون | per row an opening receipt on the cost engine (event, place, dated) at the given average cost | Dr inventory / Cr the equity account; services refused; no rolls are created (untracked stock until counted onto rolls) |

**Where we differ from Qoyod on purpose:**
- **Opening customers and suppliers are open invoices, not one lump.** Qoyod posts a manual entry with the customer as line detail. That leaves nothing for the receipt screen to settle and nothing for aging to age. A single total per customer still works: leave the invoice number empty.
- **A dry run with the account effect, and all-or-nothing posting.** Qoyod posts on «متابعة» and imports row by row.
- **The equity account is chosen once per file.** Owner's capital 31001 is suggested; any permanent equity account is allowed (as in Qoyod).
- **No fixed assets.** Daftar has no fixed-asset register yet. A fixed asset's cost and accumulated depreciation can go in the accounts file on their own accounts.
- **No import of past sales or purchase invoices.** Qoyod's invoice import creates real invoices that move stock and VAT; for a cut-over that double-counts against the opening balances. Unpaid invoices come in as opening balances instead. Importing the period's documents (and manual entries) remains a possible later step.

### B4. Tested
- `server/test/onboarding.test.ts`:
  - **Fresh company:** the checklist shows what is missing; the quick start refuses without the acknowledgement, then applies chart, year and taxes; a second quick start changes nothing.
  - **Arriving company:** customers (dry run writes nothing; the same file twice skips), suppliers and products.
  - **A bad opening row:** an unknown customer stops the whole file (422 with row details); nothing is posted.
  - **Opening balances:** accounts (one `opening` entry, offset = difference; a receivables account refused); customers 1,150 open plus a 200 credit; supplier 1,500; stock 100 m @ 12.
  - **Ledger and valuation:** the item valuation reads 100 m / 1,200; the offset 31001 holds exactly the net.
  - **Aging:** on 31 January the customer invoice is in 31–60 days and the supplier's in 1–30.
  - **Settlement:** the opening invoice is offered to receipts and collected; the opening payable is paid oldest-first, leaving both control accounts at zero; the same opening file again adds nothing.
- **In the browser** on a newly created local company, every step went through the real screen with no page or API errors:
  - quick start; the banner disappears
  - customers with a bad VAT number (shown as an error row, import disabled), then a clean file
  - suppliers, products and the four opening files, each checked then imported.

---

## D. «أرصدة إفتتاحية», Qoyod's screen (2026-11-22)

**Screen:** المحاسبة › أرصدة إفتتاحية, at `/accounting/opening-balances`.
- **Code:** `web/src/app/setup/opening-balances.ts` (`OpeningChooser`, `OpeningForm`).
- **API:** `GET /api/opening-balances/meta`, plus the onboarding engine's `POST /api/onboarding/entry` and `/import`.

**The journey, step by step as in Qoyod:**
1. **«اختر نوع القيد».** Five cards, each opening its own form at `/accounting/opening-balances/<kind>`:
   - الحسابات (`accounts`)
   - المنتجات والتكاليف (`products`)
   - الأصول الثابتة (`fixed-assets`): shown only to platform admins until the register exists
   - العملاء (`customers`)
   - الموردين (`vendors`)
2. **The form header.** التاريخ (suggested: the cut-over date), الوصف, and حساب الرصيد الإفتتاحي (equity accounts only). The top buttons are «استيراد الأرصدة الافتتاحية لـ…» (template + upload), «أرصدة إفتتاحية» and «إنشاء قيد يدوي».
3. **The grid, with «إضافة المزيد».**

   | Form | Columns |
   |---|---|
   | accounts | اسم الحساب, الرصيد الافتتاحي |
   | products | الموقع, المنتج, القيمة المتوسطة, الكمية |
   | customers / suppliers | every party is listed, with a balance box each |

4. **«متابعة».** Posts at once, with no preview step (as in Qoyod), then opens the entry it made. When a row fails, its message shows on that row and nothing is posted.

**The maths, checked against Qoyod.** On its training account, entry 396 «QA1122» showed:
- **Account balances.** A positive balance sits on the account's normal side; +100 on loan account 2104 posted as a credit. A negative balance sits on the other side. The screen shows «مدين/دائن» under each amount, and the offset account takes the difference.
- **Entry description.** «أرصدة إفتتاحية : <الوصف>».
- **Products.** Dr inventory, quantity × average cost / Cr the offset account.
- **Customers.** Dr receivables / Cr the offset account. A negative balance is a customer credit.

**Where we differ from Qoyod on purpose:**
- **Open invoices, not one lump.** A customer's or supplier's balance becomes an open invoice (collectable, aged, settled oldest-first) rather than a lump on a manual entry; see B3.
- **Negative supplier balances.** They are refused: a supplier debit is recorded as an advance from the suppliers screen.

**Tested:**
- `server/test/onboarding.test.ts` › «the opening-balance screen…».
- In the browser on a demo company:
  - accounts: entry 452
  - customers: two open invoices
  - products: 100 × 12.50 = 1,250, entry 459
  - a refused negative supplier balance, shown on its row.
