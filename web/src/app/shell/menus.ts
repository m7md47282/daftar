import { CashTransfer } from '../journal/cash-transfer';
import { TransferCard, TransferList } from '../files/transfers';
import { CountList } from '../files/stock-counts';
import type { Type } from '@angular/core';
import { InvoiceForm } from '../docs/invoice-form';
import { CargoPage } from '../docs/cargo';
import { SalesCycle } from '../docs/sales-cycle';
import { PurchasingCycle } from '../docs/purchasing-cycle';
import { PurchasingDesk } from '../docs/purchasing-desk';
import { PurchasingReports } from '../docs/purchasing-reports';
import { VoucherForm } from '../docs/voucher-form';
import { ItemsForm } from '../files/items';
import { UnitList, UnitCard } from '../files/units';
import { CategoryList, CategoryCard } from '../files/categories';
import { ProductList, ProductCard } from '../files/products';
import { PurchaseOrderList } from '../purchasing/orders';
import { PurchaseInvoiceList } from '../purchasing/invoices';
import { ShipmentList } from '../purchasing/shipments';
import { ReceiptList } from '../purchasing/receipts';
import { CustomsDeclarations } from '../purchasing/customs';
import { FxRevaluation } from '../purchasing/revaluation';
import { SupplierMoney } from '../purchasing/supplier-money';
import { SupplierCard, SupplierList } from '../files/suppliers';
import { StructureForm } from '../files/structure';
import { VatReport, StockReport, ItemMovement, DocList, PartyBalances, TradingAccount, AgingReport, TaxInvoices, TaxJournal } from '../reports/reports';
import { ReportsHub } from '../reports/hub';
import { CompanySettings, AccessLog, AiSettings, PasswordSettings } from '../settings/settings';
import { InvoiceTemplates } from '../settings/invoice-templates';
import { CurrencyList, CurrencyNew } from '../settings/currencies';
import { VatList, TaxCard, TaxAuthorization, ImportDisclosure } from '../settings/vat';
import { EinvoiceSettings } from '../settings/einvoice';
import { JournalForm } from '../journal/journal-form';
import { EntriesList, DraftsList } from '../journal/lists';
import { LedgerView, PartyStatement, TrialBalanceView, WorksheetView } from '../books/books';
import { StatementView, SnapshotsView } from '../books/statements';
import { LedgerSummaryView, AccountSummaryView } from '../books/ledger-summary';
import { YearsView, ReviewView, ClosingView } from '../setup/periods';
import { MembersView, ChartSetup } from '../setup/company';
import { AccountsView } from '../setup/accounts';
import { OnboardingScreen } from '../setup/onboarding';
import { OpeningChooser } from '../setup/opening-balances';
import { HelpPage } from './help';
import { PendingScreen } from './pending';
import { RollsScreen, RollBalances, CostSources, StockValuation, CardSettlements } from '../reports/stock-screens';
import { SalesPurchasesSummary, OpenAging, StockLocations, StockTurnover, StockBalancesMovement, CashVouchers, UserActivity } from '../reports/ops-reports';
import { InvoiceMargin, ProductTrend, CountTrend, ProductSalesShare, ProductCostMargin } from '../reports/sales-analytics';
import { SalesList } from '../sales/common';
import * as L from '../sales/lists';
import { SalesExceptions } from '../sales/documents';
import { SalesSamples } from '../sales/fulfil';
import { SalesAdvances, SalesAllocation, SalesReceipts, SalesSettlements } from '../sales/money';
import { CommissionPlans, SalesEinvoicing, SalesSettings } from '../sales/reps';

// key is the screen's URL path (without the leading slash); every screen can be bookmarked and survives a refresh.
export type Screen = { key: string; title: string; component: Type<unknown>; inputs?: Record<string, unknown> };
// grant: the operation the person needs (see Auth.can); the item is hidden without it rather than failing on open.
// quick: a separate "+" that opens the same destination and never posts. badge: not built yet, or still a draft.
// dev: not finished yet; shown only to platform admins (our side) so work continues after release, hidden from companies.
export type NavLink = { label: string; icon?: string; screen?: Screen; action?: string; soon?: boolean; owner?: boolean; grant?: string; quick?: boolean; badge?: string; ref?: string; dev?: boolean };
export type NavGroup = { label: string; items: NavLink[] };
export type NavSection = { id: string; label: string; icon: string; owner?: boolean; action?: string; groups: NavGroup[] };

const s = (key: string, title: string, component: Type<unknown>, inputs?: Record<string, unknown>): Screen => ({ key, title, component, inputs });
const SOON = 'هذه الوجهة ضمن هيكل القائمة. تفاصيل الحقول والاعتماد تأتي في ملف الشاشة، ولم يكتمل تنفيذها في هذه النسخة.';
const DRAFT = 'تفاصيل هذه الشاشة مبدئية وتُراجع في ملف مستقل. وجودها في القائمة لا يعني اكتمال التنفيذ.';
const pend = (key: string, title: string, note = SOON): Screen => s(key, title, PendingScreen, { title, note });

type Opts = { quick?: boolean; icon?: string; screen?: Screen; owner?: boolean; grant?: string; badge?: string; note?: string };
const row = (label: string, ref: string, o: Opts = {}): NavLink => ({
  label, ref, icon: o.icon ?? 'file-text', quick: !!o.quick,
  screen: o.screen ?? pend(ref, label, o.note),
  badge: o.badge ?? (o.screen ? undefined : 'قريباً'),
  owner: o.owner, grant: o.grant,
  dev: !o.screen,
});
const draft = (label: string, ref: string, o: Opts = {}): NavLink => row(label, ref, { ...o, badge: 'مبدئي', note: o.note ?? DRAFT });

// Ten sections, in the handoff order. Live screens keep their existing addresses.
// Destinations without a screen open a marked placeholder and do not post anything.
export const NAV: NavSection[] = [
  { id: 'home', icon: 'dashboard', label: 'لوحة المتابعة', action: 'home', groups: [] },
  { id: 'sales', icon: 'shopping-bag', label: 'المبيعات', groups: [{ label: '', items: [
    row('العملاء', 'sales-customers', { quick: true, icon: 'users', screen: s('sales/customers', 'العملاء', SalesList, L.CUSTOMERS) }),
    row('المندوبون', 'sales-representatives', { quick: true, icon: 'users', screen: s('sales-representatives', 'المندوبون', CommissionPlans) }),
    row('قوائم الأسعار والخصومات', 'sales-pricelists', { quick: true, icon: 'receipt', screen: s('sales-pricelists', 'قوائم الأسعار والخصومات', SalesList, L.PRICE_LISTS) }),
    row('عروض الأسعار', 'sales-quotes', { quick: true, icon: 'file-text', screen: s('sales-quotes', 'عروض الأسعار', SalesList, L.QUOTES) }),
    row('طلبات وأوامر البيع', 'sales-orders', { quick: true, icon: 'clipboard-check', screen: s('sales-orders', 'طلبات وأوامر البيع', SalesList, L.ORDERS) }),
    row('حجز وتجهيز اللفات', 'sales-reservations', { quick: true, icon: 'package', screen: s('sales-reservations', 'حجز وتجهيز اللفات', SalesList, L.RESERVATIONS) }),
    row('صرف وإرسال البضاعة', 'sales-dispatch', { quick: true, icon: 'truck', screen: s('sales-dispatch', 'صرف وإرسال البضاعة', SalesList, L.DISPATCHES) }),
    row('التسليم وإثبات الاستلام', 'sales-deliveries', { quick: true, icon: 'clipboard-check', screen: s('sales-deliveries', 'التسليم وإثبات الاستلام', SalesList, L.DELIVERIES) }),
    row('فواتير المبيعات', 'sales-invoices', { quick: true, icon: 'file-text', screen: s('sales-invoices', 'فواتير المبيعات', SalesList, L.INVOICES) }),
    row('فواتير الدفعات المقدمة', 'sales-advance-invoices', { quick: true, icon: 'hand-coins', screen: s('sales-advance-invoices', 'فواتير الدفعات المقدمة', SalesAdvances) }),
    row('مرتجعات المبيعات', 'sales-returns', { quick: true, icon: 'undo', screen: s('sales-returns', 'مرتجعات المبيعات', SalesList, L.RETURNS) }),
    row('إشعارات العملاء الدائنة والمدينة', 'sales-notes', { quick: true, icon: 'file-pen', screen: s('sales-notes', 'إشعارات العملاء الدائنة والمدينة', SalesList, L.NOTES) }),
    row('سندات العملاء', 'sales-vouchers', { quick: true, icon: 'hand-coins', screen: s('sales-vouchers', 'سندات العملاء', SalesReceipts) }),
    row('تخصيص التحصيل والمقدمات', 'sales-payment-allocation', { icon: 'scale', screen: s('sales-payment-allocation', 'تخصيص التحصيل والمقدمات', SalesAllocation) }),
    row('تسويات وأرصدة العملاء', 'sales-customer-settlements', { quick: true, icon: 'scale', screen: s('sales-customer-settlements', 'تسويات وأرصدة العملاء', SalesSettlements) }),
    row('العينات والهدايا والمجانيات', 'sales-gifts', { quick: true, icon: 'package', screen: s('sales-gifts', 'العينات والهدايا والمجانيات', SalesSamples) }),
    row('عمولات وتسويات المندوبين', 'sales-commissions', { quick: true, icon: 'coins', screen: s('sales-commissions', 'عمولات وتسويات المندوبين', CommissionPlans) }),
    row('متابعة الفوترة الإلكترونية', 'sales-einvoicing', { icon: 'send', screen: s('sales-einvoicing', 'متابعة الفوترة الإلكترونية', SalesEinvoicing) }),
  ]}]},
  { id: 'purchases', icon: 'shopping-cart', label: 'المشتريات', groups: [{ label: '', items: [
    row('الموردون', 'purchases-suppliers', { quick: true, icon: 'building-2', screen: s('purchases/suppliers', 'الموردون', SupplierList) }),
    row('أوامر الشراء', 'purchases-orders', { quick: true, icon: 'clipboard-check', grant: 'fabric', screen: s('purchases/orders', 'أوامر الشراء', PurchaseOrderList) }),
    row('فواتير المشتريات', 'purchases-invoices', { quick: true, icon: 'file-text', grant: 'fabric', screen: s('purchases/invoices', 'فواتير المشتريات', PurchaseInvoiceList) }),
    row('مرتجعات المشتريات', 'purchases-returns', { quick: true, icon: 'undo', grant: 'fabric', screen: s('purchases/returns', 'مرتجعات المشتريات', SupplierMoney, { mode: 'returns' }) }),
    row('إشعارات المورد الدائنة والمدينة', 'purchases-notes', { quick: true, icon: 'file-pen', grant: 'fabric', screen: s('purchases/notes', 'إشعارات المورد الدائنة والمدينة', SupplierMoney, { mode: 'notes' }) }),
    row('سندات الموردين', 'purchases-vouchers', { quick: true, icon: 'wallet', grant: 'fabric', screen: s('purchases/vouchers', 'سندات الموردين', SupplierMoney, { mode: 'vouchers' }) }),
    row('تخصيص الدفعات والمقدمات', 'purchases-payment-allocation', { icon: 'scale', grant: 'fabric', screen: s('purchases/payment-allocation', 'تخصيص الدفعات والمقدمات', SupplierMoney, { mode: 'allocation' }) }),
    row('تسويات وأرصدة الموردين', 'purchases-supplier-settlements', { quick: true, icon: 'scale', grant: 'fabric', screen: s('purchases/settlements', 'تسويات وأرصدة الموردين', SupplierMoney, { mode: 'settlements' }) }),
  ]}]},
  { id: 'shipments', icon: 'truck', label: 'الشحنات', groups: [{ label: '', items: [
    row('قائمة الشحنات', 'shipments-list', { quick: true, icon: 'truck', grant: 'fabric', screen: s('purchases/shipments', 'قائمة الشحنات', ShipmentList) }),
    row('الفواتير والمستندات المرتبطة بالشحنات', 'shipments-documents', { quick: true, icon: 'file-text', grant: 'fabric', screen: s('shipments/documents', 'مستندات الشحنات', ShipmentList, { focus: 'documents' }) }),
    row('مستندات الاستيراد والجمارك', 'shipments-customs', { quick: true, icon: 'archive', grant: 'fabric', screen: s('shipments/customs', 'مستندات الاستيراد والجمارك', CustomsDeclarations) }),
    row('مركز تجميع وتخصيص التكاليف', 'shipments-cost-center', { icon: 'scale', grant: 'fabric', screen: s('shipments/cost-center', 'مركز تكاليف الشحنات', ShipmentList, { focus: 'documents' }) }),
    row('خطط توزيع التكاليف', 'shipments-allocation-plans', { quick: true, icon: 'table', grant: 'fabric', screen: s('shipments/allocation', 'خطط توزيع التكاليف', ShipmentList, { focus: 'allocation' }) }),
    row('مقارنة مسودات التوزيع واعتمادها', 'shipments-allocation-comparison', { icon: 'scale', grant: 'fabric', screen: s('shipments/comparison', 'مقارنة التوزيع واعتماده', ShipmentList, { focus: 'allocation' }) }),
    row('استلام الشحنات واللفات', 'shipments-receipts', { quick: true, icon: 'package', grant: 'fabric', screen: s('shipments/receipts', 'استلام الشحنات واللفات', ReceiptList, { mode: 'receipts' }) }),
    row('الفحص والعزل والإفراج', 'shipments-inspection', { quick: true, icon: 'clipboard-check', grant: 'fabric', screen: s('shipments/inspection', 'الفحص والعزل والإفراج', ReceiptList, { mode: 'inspection' }) }),
    row('مطابقة الفواتير والاستلام', 'shipments-matching', { icon: 'scale', grant: 'fabric', screen: s('shipments/matching', 'مطابقة الفواتير والاستلام', ShipmentList, { focus: 'receipts' }) }),
    row('تسويات التكاليف المتأخرة', 'shipments-late-costs', { quick: true, icon: 'coins', grant: 'fabric', screen: s('shipments/late-costs', 'تسويات التكاليف المتأخرة', ShipmentList, { focus: 'documents' }) }),
    row('تسويات فروقات الشحنات', 'shipments-difference-settlements', { quick: true, icon: 'scale', grant: 'fabric', screen: s('shipments/differences', 'تسويات فروقات الشحنات', ShipmentList, { focus: 'receipts' }) }),
    row('مطالبات الموردين والناقلين', 'shipments-claims', { quick: true, icon: 'send', grant: 'fabric', screen: s('shipments/claims', 'مطالبات الموردين والناقلين', SupplierMoney, { mode: 'claims' }) }),
  ]}]},
  { id: 'products', icon: 'package', label: 'المنتجات والتكاليف', groups: [{ label: '', items: [
    row('الأصناف وبطاقات المنتجات', 'products-items', { quick: true, icon: 'package', screen: s('products/items', 'الأصناف وبطاقات المنتجات', ProductList) }),
    row('اللفات والطاقات والباركود', 'products-rolls', { quick: true, icon: 'barcode', screen: s('products-rolls', 'اللفات والطاقات والباركود', RollsScreen) }),
    row('تصنيفات وخصائص الأصناف', 'products-categories', { quick: true, icon: 'list-tree', screen: s('products/categories', 'تصنيفات الأصناف', CategoryList) }),
    row('الوحدات ووحدات التسعير', 'products-units', { quick: true, icon: 'scale', screen: s('products/units', 'الوحدات ووحدات التسعير', UnitList) }),
    row('المستودعات والمواقع', 'products-warehouses', { quick: true, icon: 'warehouse', screen: s('products/branches', 'المستودعات والمواقع', StructureForm) }),
    row('التحويلات بين المستودعات', 'products-transfer-requests', { quick: true, icon: 'arrow-left-right', screen: s('products/transfers', 'التحويلات بين المستودعات', TransferList) }),
    row('تحويلات بانتظار الإرسال', 'products-transfer-dispatch', { quick: true, icon: 'truck', screen: s('products-transfer-dispatch', 'تحويلات بانتظار الإرسال', TransferList, { status: 'draft', title: 'تحويلات بانتظار الإرسال' }) }),
    row('استلام التحويلات', 'products-transfer-receipts', { quick: true, icon: 'package', screen: s('products-transfer-receipts', 'استلام التحويلات', TransferList, { status: 'sent', title: 'تحويلات في الطريق — بانتظار الاستلام' }) }),
    row('الجرد وتسوية الفروقات', 'products-stocktaking', { quick: true, icon: 'clipboard-check', screen: s('products/counts', 'الجرد وتسوية الفروقات', CountList, { kind: 'count' }) }),
    row('التلف والإعدام', 'products-disposal', { quick: true, icon: 'trash', screen: s('products/disposals', 'التلف والإعدام', CountList, { kind: 'disposal' }) }),
    row('انخفاض قيمة المخزون', 'products-impairment', { quick: true, icon: 'trending-up' }),
    row('التكلفة المتوقعة', 'products-expected-cost', { quick: true, icon: 'coins' }),
    row('التكاليف المعلقة وتسويات المخزون السالب', 'products-pending-costs', { icon: 'scale' }),
  ]}]},
  { id: 'assets', icon: 'landmark', label: 'الأصول الثابتة', groups: [{ label: '', items: [
    draft('سجل الأصول وبطاقاتها', 'assets-register', { quick: true, icon: 'landmark' }),
    draft('إضافات الأصول', 'assets-additions', { quick: true, icon: 'plus' }),
    draft('نقل الأصول بين المواقع', 'assets-transfers', { quick: true, icon: 'arrow-left-right' }),
    draft('الإهلاك', 'assets-depreciation', { quick: true, icon: 'chart-line' }),
    draft('تعديلات وانخفاض قيمة الأصول', 'assets-adjustments', { quick: true, icon: 'pencil' }),
    draft('استبعاد وبيع الأصول', 'assets-disposals', { quick: true, icon: 'trash' }),
  ]}]},
  { id: 'payroll', icon: 'users', label: 'الرواتب', groups: [{ label: '', items: [
    draft('الموظفون', 'payroll-employees', { quick: true, icon: 'users' }),
    draft('بيانات ورواتب الموظفين', 'payroll-salary-data', { quick: true, icon: 'wallet' }),
    draft('السلف والاستقطاعات', 'payroll-advances-deductions', { quick: true, icon: 'hand-coins' }),
    draft('مسيرات الرواتب', 'payroll-runs', { quick: true, icon: 'file-text' }),
    draft('صرف وترحيل الرواتب', 'payroll-payment-posting', { icon: 'send' }),
    draft('مستحقات وتسويات الموظفين', 'payroll-employee-settlements', { quick: true, icon: 'scale' }),
  ]}]},
  { id: 'accounting', icon: 'calculator', label: 'المحاسبة', groups: [{ label: '', items: [
    row('شجرة الحسابات', 'accounting-chart', { quick: true, icon: 'list-tree', screen: s('accounting/accounts', 'شجرة الحسابات', AccountsView) }),
    row('أرصدة إفتتاحية', 'accounting-opening-balances', { quick: true, icon: 'scale', screen: s('accounting/opening-balances', 'أرصدة إفتتاحية', OpeningChooser) }),
    row('تهيئة الشركة والاستيراد', 'accounting-onboarding', { quick: true, icon: 'list-checks', owner: true, screen: s('setup/onboarding', 'تهيئة الشركة', OnboardingScreen) }),
    row('تأسيس الدليل والأرصدة الافتتاحية', 'accounting-opening', { quick: true, icon: 'wand', owner: true, screen: s('accounting/chart-setup', 'تأسيس الدليل والأرصدة الافتتاحية', ChartSetup) }),
    row('القيود المحاسبية', 'accounting-journals', { quick: true, icon: 'notebook-pen', screen: s('accounting/journal', 'القيود المحاسبية', JournalForm) }),
    row('مسودات القيود والمراجعة والاعتماد', 'accounting-drafts', { icon: 'file-pen', screen: s('accounting/drafts', 'مسودات القيود والمراجعة والاعتماد', DraftsList) }),
    row('قوالب القيود', 'accounting-templates', { quick: true, icon: 'copy' }),
    row('القيود الدورية والمتكررة', 'accounting-recurring', { quick: true, icon: 'refresh' }),
    row('التسويات المحاسبية', 'accounting-adjustments', { quick: true, icon: 'scale' }),
    row('البنوك والصناديق', 'accounting-cash-accounts', { quick: true, icon: 'landmark' }),
    row('سندات القبض والصرف العامة', 'accounting-vouchers', { quick: true, icon: 'wallet' }),
    row('التحويلات النقدية الداخلية', 'accounting-cash-transfers', { quick: true, icon: 'arrow-left-right', screen: s('accounting-cash-transfers', 'التحويلات النقدية الداخلية', CashTransfer) }),
    row('المطابقة والتسويات البنكية', 'accounting-bank-reconciliation', { quick: true, icon: 'scale' }),
    row('تسوية تحصيل البطاقات ووسائل الدفع', 'accounting-card-settlements', { quick: true, icon: 'receipt', screen: s('accounting-card-settlements', 'تسوية تحصيل البطاقات ووسائل الدفع', CardSettlements) }),
    row('إعادة تقييم الأرصدة بالعملات الأجنبية', 'accounting-fx-revaluation', { quick: true, icon: 'coins', screen: s('accounting/fx-revaluation', 'إعادة تقييم الأرصدة بالعملات الأجنبية', FxRevaluation) }),
    row('إعداد ومراجعة الإقرارات الضريبية', 'accounting-tax-returns', { quick: true, icon: 'percent' }),
    row('الموازنات', 'accounting-budgets', { quick: true, icon: 'chart-column' }),
    row('فحص الربط وجودة المحاسبة', 'accounting-quality', { icon: 'clipboard-check' }),
    row('دورات المراجعة والتسويات', 'accounting-review-cycles', { quick: true, icon: 'clipboard-check', screen: s('accounting/review', 'دورات المراجعة والتسويات', ReviewView) }),
    row('إقفال الفترات والسنة وترحيل الأرصدة', 'accounting-closing', { icon: 'lock', owner: true, screen: s('accounting/closing', 'إقفال الفترات والسنة وترحيل الأرصدة', ClosingView) }),
  ]}]},
  { id: 'reports', icon: 'chart-column', label: 'التقارير', groups: [
    { label: '', items: [
      row('كل التقارير', 'reports-all', { icon: 'chart-column', screen: s('reports', 'كل التقارير', ReportsHub) }),
      row('سجل التقارير والنسخ المحفوظة', 'reports-archive', { icon: 'archive', screen: s('accounting/snapshots', 'سجل التقارير والنسخ المحفوظة', SnapshotsView) }),
      row('تقرير عمليات المستخدمين', 'reports-user-activity', { icon: 'history', owner: true, screen: s('reports/user-activity', 'تقرير عمليات المستخدمين', UserActivity) }),
    ]},
    { label: 'تقارير المبيعات والعملاء', items: [
      row('المبيعات والفواتير والخصومات', 'reports-sales-invoices', { icon: 'file-chart', screen: s('sales/reports/invoices', 'المبيعات والفواتير والخصومات', DocList, { kind: 'sale' }) }),
      row('المرتجعات وإشعارات العملاء', 'reports-sales-returns', { icon: 'file-chart', screen: s('sales/reports/returns', 'المرتجعات وإشعارات العملاء', DocList, { kind: 'sale_return' }) }),
      row('أعمار ذمم العملاء', 'reports-customer-aging', { icon: 'clock', screen: s('sales/reports/aging', 'أعمار ذمم العملاء', AgingReport, { kind: 'customer' }) }),
      row('كشف حساب عميل', 'reports-customer-statement', { icon: 'scroll', screen: s('sales/reports/statement', 'كشف حساب عميل', PartyStatement, { kind: 'customer' }) }),
      row('أرصدة العملاء', 'reports-customer-statements', { icon: 'users', screen: s('sales/reports/balances', 'أرصدة العملاء', PartyBalances, { kind: 'customer' }) }),
      row('التحصيل والمقدمات والأرصدة', 'reports-customer-collections', { icon: 'hand-coins' }),
      row('المندوبون والعمولات والربحية', 'reports-sales-profitability', { icon: 'users' }),
      row('ملخص المبيعات والمشتريات', 'reports-sales-purchases-summary', { icon: 'file-chart', screen: s('reports/sales-purchases-summary', 'ملخص المبيعات والمشتريات', SalesPurchasesSummary) }),
      row('أعمار عروض الأسعار', 'reports-quote-aging', { icon: 'clock', screen: s('sales/reports/quote-aging', 'أعمار عروض الأسعار المفتوحة', OpenAging, { kind: 'quotes' }) }),
      // Qoyod sales and product analytics (2026-11-22, docs/workflows/qoyod-reports-parity-sales-analytics.md)
      row('تفاصيل الفاتورة وتقرير هامش الربح', 'reports-invoice-margin', { icon: 'percent', screen: s('reports/invoice-margin', 'تفاصيل الفاتورة وتقرير هامش الربح', InvoiceMargin) }),
      row('تقرير مبيعات المنتجات', 'reports-product-sales', { icon: 'chart-line', screen: s('reports/product-sales', 'تقرير مبيعات المنتجات', ProductTrend, { side: 'sales' }) }),
      row('حصص مبيعات المنتجات', 'reports-product-sales-share', { icon: 'chart-pie', screen: s('reports/product-sales-share', 'حصص مبيعات المنتجات', ProductSalesShare) }),
      row('تقرير تكلفة وهوامش المنتج', 'reports-product-cost-margin', { icon: 'coins', screen: s('reports/product-cost-margin', 'تقرير تكلفة وهوامش المنتج', ProductCostMargin) }),
      row('العملاء الجدد', 'reports-new-customers', { icon: 'users', screen: s('reports/new-customers', 'العملاء الجدد', CountTrend, { what: 'customers' }) }),
      row('الفواتير الجديدة', 'reports-new-invoices', { icon: 'file-chart', screen: s('reports/new-invoices', 'الفواتير الجديدة', CountTrend, { what: 'invoices' }) }),
    ]},
    { label: 'تقارير المشتريات والموردين', items: [
      row('أوامر الشراء', 'reports-purchase-orders', { icon: 'clipboard-check', grant: 'fabric', screen: s('purchases/reports/orders', 'تقرير أوامر الشراء', PurchaseOrderList) }),
      row('فواتير المشتريات', 'reports-purchase-invoices', { icon: 'file-chart', grant: 'fabric', screen: s('purchases/reports/invoices', 'تقرير فواتير المشتريات', PurchaseInvoiceList) }),
      row('المرتجعات وإشعارات المورد', 'reports-purchase-returns', { icon: 'file-chart', screen: s('purchases/reports/returns', 'المرتجعات وإشعارات المورد', DocList, { kind: 'purchase_return' }) }),
      row('أعمار ذمم الموردين', 'reports-supplier-aging', { icon: 'clock', screen: s('purchases/reports/aging', 'أعمار ذمم الموردين', AgingReport, { kind: 'supplier' }) }),
      row('تقرير أعمار الديون', 'reports-aging', { icon: 'clock', screen: s('reports/aging', 'تقرير أعمار الديون', AgingReport, { kind: 'all' }) }),
      row('كشف حساب عميل / مورد', 'reports-party-statement', { icon: 'scroll', screen: s('reports/party-statement', 'كشف حساب عميل / مورد', PartyStatement, { kind: 'both' }) }),
      row('كشف حساب مورد', 'reports-supplier-statement', { icon: 'scroll', screen: s('purchases/reports/statement', 'كشف حساب مورد', PartyStatement, { kind: 'supplier' }) }),
      row('أرصدة الموردين', 'reports-supplier-statements', { icon: 'users', screen: s('purchases/reports/balances', 'أرصدة الموردين', PartyBalances, { kind: 'supplier' }) }),
      row('الدفعات والمقدمات والأرصدة', 'reports-supplier-payments', { icon: 'wallet', grant: 'fabric', screen: s('purchases/reports/payments', 'دفعات الموردين ومقدماتهم وأرصدتهم', SupplierMoney, { mode: 'settlements' }) }),
      row('أعمار أوامر الشراء', 'reports-po-aging', { icon: 'clock', screen: s('purchases/reports/po-aging', 'أعمار أوامر الشراء المفتوحة', OpenAging, { kind: 'po' }) }),
      row('تقرير مشتريات المنتجات', 'reports-product-purchases', { icon: 'chart-line', screen: s('reports/product-purchases', 'تقرير مشتريات المنتجات', ProductTrend, { side: 'purchases' }) }),
    ]},
    { label: 'تقارير الشحنات والتكاليف', items: [
      row('حالة الشحنات وكمياتها', 'reports-shipment-status', { icon: 'truck', grant: 'fabric', screen: s('shipments/reports/status', 'حالة الشحنات', ShipmentList) }),
      row('مصادر التكلفة والتخصيص', 'reports-shipment-cost-sources', { icon: 'coins', screen: s('reports-shipment-cost-sources', 'مصادر التكلفة والتخصيص', CostSources) }),
      row('مقارنة توزيعات التكلفة', 'reports-shipment-allocation', { icon: 'scale' }),
      row('الاستلام والفروقات والمطالبات', 'reports-shipment-receipts', { icon: 'package' }),
      row('المستلم غير المفوتر وغير المستلم', 'reports-unbilled-receipts', { icon: 'file-text' }),
      row('تسويات التكلفة ومطابقة وسيط الشحنات', 'reports-shipment-clearing', { icon: 'scale' }),
    ]},
    { label: 'تقارير المنتجات والمخزون', items: [
      row('أرصدة وحركة الأصناف', 'reports-stock-movement', { icon: 'package-search', screen: s('products/stock', 'أرصدة وحركة الأصناف', StockBalancesMovement) }),
      row('اللفات والأطوال والمتبقي', 'reports-roll-balances', { icon: 'barcode', screen: s('reports-roll-balances', 'اللفات والأطوال والمتبقي', RollBalances) }),
      row('قيمة المخزون ومتوسط التكلفة', 'reports-stock-valuation', { icon: 'coins', screen: s('reports-stock-valuation', 'قيمة المخزون ومتوسط التكلفة', StockValuation) }),
      row('تقرير مواقع المنتجات', 'reports-stock-locations', { icon: 'warehouse', screen: s('reports/stock-locations', 'تقرير مواقع المنتجات', StockLocations) }),
      row('تقرير معدل دوران المخزون', 'reports-stock-turnover', { icon: 'chart-line', screen: s('reports/stock-turnover', 'تقرير معدل دوران المخزون', StockTurnover) }),
      row('التحويلات والبضاعة بالطريق', 'reports-stock-transit', { icon: 'truck' }),
      row('الجرد والتلف والانخفاض', 'reports-stock-losses', { icon: 'clipboard-check' }),
      row('المخزون السالب والتكاليف المعلقة', 'reports-negative-stock', { icon: 'scale' }),
    ]},
    { label: 'تقارير البنوك والصناديق', items: [
      row('حركة وأرصدة الحسابات النقدية', 'reports-cash-balances', { icon: 'landmark' }),
      row('القبض والصرف والتحويلات', 'reports-cash-vouchers', { icon: 'wallet', screen: s('reports/cash-vouchers', 'تقرير السندات', CashVouchers) }),
      row('المطابقة البنكية والتحصيل الإلكتروني', 'reports-cash-reconciliation', { icon: 'scale' }),
    ]},
    { label: 'التقارير المحاسبية والقوائم المالية', items: [
      row('اليومية العامة', 'reports-journal', { icon: 'book-open', screen: s('accounting/entries', 'اليومية العامة', EntriesList) }),
      row('دفتر الأستاذ وكشوف الحسابات', 'reports-ledger', { icon: 'library', screen: s('accounting/ledger', 'دفتر الأستاذ وكشوف الحسابات', LedgerView) }),
      row('ملخص دفتر الأستاذ', 'reports-ledger-summary', { icon: 'list-tree', screen: s('accounting/ledger-summary', 'ملخص دفتر الأستاذ', LedgerSummaryView) }),
      row('ملخص الحساب', 'reports-account-summary', { icon: 'calendar-range', screen: s('accounting/account-summary', 'ملخص الحساب', AccountSummaryView) }),
      row('ميزان المراجعة', 'reports-trial-balance', { icon: 'scale', screen: s('accounting/trial-balance', 'ميزان المراجعة', TrialBalanceView) }),
      row('حساب المتاجرة', 'reports-trading-account', { icon: 'chart-line', screen: s('accounting/trading', 'حساب المتاجرة', TradingAccount) }),
      row('قائمة الدخل', 'reports-income-statement', { icon: 'trending-up', screen: s('accounting/income-statement', 'قائمة الدخل', StatementView, { type: 'income_statement' }) }),
      row('قائمة المركز المالي', 'reports-balance-sheet', { icon: 'landmark', screen: s('accounting/balance-sheet', 'قائمة المركز المالي', StatementView, { type: 'balance_sheet' }) }),
      row('قائمة التغيرات في حقوق الملكية', 'reports-equity-changes', { icon: 'chart-pie', screen: s('accounting/equity', 'قائمة التغيرات في حقوق الملكية', StatementView, { type: 'equity_changes' }) }),
      row('قائمة التدفقات النقدية', 'reports-cash-flow', { icon: 'wallet', screen: s('accounting/cash-flow', 'قائمة التدفقات النقدية', StatementView, { type: 'cash_flow' }) }),
      row('الموازنات ومقارنتها بالفعلي', 'reports-budget-actual', { icon: 'chart-column' }),
      row('المطابقات والتسويات والإقفال', 'reports-closing', { icon: 'lock' }),
    ]},
    { label: 'التقارير الضريبية', items: [
      row('ضريبة المخرجات والمدخلات', 'reports-vat', { icon: 'percent', screen: s('accounting/vat', 'ضريبة المخرجات والمدخلات', VatReport) }),
      row('تقرير فواتير المبيعات الضريبية', 'reports-sales-tax-invoices', { icon: 'file-chart', screen: s('reports/tax/sales-invoices', 'تقرير فواتير المبيعات الضريبية', TaxInvoices, { side: 'sales' }) }),
      row('تقرير فواتير المشتريات الضريبية', 'reports-purchase-tax-invoices', { icon: 'file-chart', screen: s('reports/tax/purchase-invoices', 'تقرير فواتير المشتريات الضريبية', TaxInvoices, { side: 'purchases' }) }),
      row('دفتر اليومية الضريبية', 'reports-tax-journal', { icon: 'book-open', screen: s('reports/tax/journal', 'دفتر اليومية الضريبية', TaxJournal) }),
      row('الإقرارات والتسويات الضريبية', 'reports-tax-returns', { icon: 'file-text', screen: s('accounting/tax-return', 'نموذج الإقرار الضريبي', VatReport) }),
      row('ضريبة الاستقطاع', 'reports-withholding', { icon: 'percent' }),
    ]},
    { label: 'تقارير الأصول الثابتة', items: [
      row('سجل وحركة وقيمة الأصول', 'reports-assets-register', { icon: 'landmark' }),
      row('الإهلاك والإضافات والاستبعادات', 'reports-assets-depreciation', { icon: 'chart-line' }),
    ]},
    { label: 'تقارير الرواتب', items: [
      row('الموظفون ومسيرات الرواتب', 'reports-payroll-runs', { icon: 'users' }),
      row('السلف والاستقطاعات والمستحقات', 'reports-payroll-settlements', { icon: 'hand-coins' }),
    ]},
  ]},
  { id: 'settings', icon: 'settings', label: 'الإعدادات', groups: [{ label: '', items: [
    row('الإعدادات العامة وبيانات المنشأة', 'settings-general', { icon: 'building', owner: true, screen: s('settings/company', 'الإعدادات العامة وبيانات المنشأة', CompanySettings) }),
    row('الفروع والأبعاد المحاسبية', 'settings-branches', { icon: 'building-2' }),
    row('السنوات المالية والفترات', 'settings-fiscal-periods', { icon: 'calendar-range', screen: s('accounting/years', 'السنوات المالية والفترات', YearsView) }),
    row('العملات الأجنبية', 'settings-currencies', { icon: 'coins', screen: s('settings/currencies', 'العملات الأجنبية', CurrencyList) }),
    row('الفوترة الإلكترونية (الربط مع الهيئة)', 'settings-einvoice', { icon: 'link', owner: true, screen: s('settings/einvoice', 'الفوترة الإلكترونية — الربط مع الهيئة', EinvoiceSettings) }),
    row('الضرائب والاستقطاع', 'settings-tax', { icon: 'percent', screen: s('settings/tax', 'إعدادات ضريبة القيمة المضافة', VatList) }),
    row('تعيين الحسابات والربط المحاسبي', 'settings-account-mapping', { icon: 'list-tree' }),
    row('إعدادات المبيعات والائتمان', 'settings-sales', { icon: 'shopping-bag', screen: s('settings-sales', 'إعدادات المبيعات والائتمان', SalesSettings) }),
    row('إعدادات المشتريات والمطابقة', 'settings-purchases', { icon: 'shopping-cart' }),
    row('إعدادات الشحنات وأنواع التكاليف', 'settings-shipments', { icon: 'truck' }),
    row('إعدادات المخزون والتكلفة والسالب', 'settings-inventory', { icon: 'package' }),
    row('إعدادات الأصول الثابتة', 'settings-assets', { icon: 'landmark' }),
    row('إعدادات الرواتب', 'settings-payroll', { icon: 'users' }),
    row('شروط الدفع', 'settings-payment-terms', { icon: 'calendar-range' }),
    row('وسائل الدفع', 'settings-payment-methods', { icon: 'wallet' }),
    row('ترقيم المستندات', 'settings-numbering', { icon: 'file-text' }),
    row('تفاصيل الفواتير وقوالب الطباعة', 'settings-invoice-layout', { icon: 'printer', owner: true, screen: s('settings/invoice-templates', 'قوالب طباعة الفاتورة', InvoiceTemplates) }),
    row('الربط الإلكتروني والتكاملات', 'settings-integrations', { icon: 'share' }),
    row('المستخدمون والأدوار والصلاحيات', 'settings-users', { icon: 'user-cog', owner: true, screen: s('settings/users', 'المستخدمون والأدوار والصلاحيات', MembersView) }),
    row('مستويات الموافقة والاعتماد', 'settings-approvals', { icon: 'clipboard-check' }),
    row('الحقول الإضافية', 'settings-custom-fields', { icon: 'pencil' }),
    row('إدارة المرفقات', 'settings-attachments', { icon: 'archive' }),
    row('التنبيهات', 'settings-notifications', { icon: 'zap' }),
    row('سجل التعديلات والعمليات', 'settings-audit-log', { icon: 'history', owner: true, screen: s('settings/log', 'سجل التعديلات والعمليات', AccessLog) }),
    row('إعدادات الاشتراك', 'settings-subscription', { icon: 'receipt' }),
    row('الملف الشخصي', 'settings-profile', { icon: 'key-round', screen: s('settings/password', 'الملف الشخصي', PasswordSettings) }),
  ]}]},
];

// Screens opened from inside other screens, or kept so an old address still resolves. Not shown in the menu.
const KEPT: NavLink[] = [
  // Qoyod's receivable/payable and tax reports (2026-11-22), opened from «كل التقارير» or by address
  { label: 'شحنات المبيعات', icon: 'truck', screen: s('sales/shipments', 'شحنات المبيعات', CargoPage, { direction: 'sale' }) },
  { label: 'حركة صنف', icon: 'arrow-left-right', screen: s('products/movement', 'حركة صنف', ItemMovement) },
  { label: 'كشف حساب', icon: 'scroll', screen: s('accounting/statement', 'كشف حساب', LedgerView) },
  // Qoyod-parity ledger reports (2026-11-22), opened from the ledger screen («دفتر الأستاذ وكشوف الحسابات»)
  { label: 'ورقة التسويات', icon: 'table', screen: s('accounting/worksheet', 'ورقة التسويات', WorksheetView) },
  { label: 'دورة المبيعات', icon: 'refresh', grant: 'fabric', screen: s('sales/cycle', 'دورة المبيعات', SalesCycle) },
  // the older sales invoice, return and voucher forms stay reachable for documents posted on them (PDF, QR, history)
  { label: 'فواتير المبيعات السابقة', icon: 'file-text', screen: s('sales/invoice', 'فواتير المبيعات السابقة', InvoiceForm, { kind: 'sale' }) },
  { label: 'مرتجعات المبيعات السابقة', icon: 'undo', screen: s('sales/return', 'مرتجعات المبيعات السابقة', InvoiceForm, { kind: 'sale_return' }) },
  { label: 'سندات العملاء السابقة', icon: 'hand-coins', screen: s('sales/receipt', 'سندات العملاء السابقة', VoucherForm, { kind: 'receipt' }) },
  { label: 'الاعتمادات والاستثناءات التجارية', icon: 'clipboard-check', screen: s('sales/approvals', 'الاعتمادات والاستثناءات التجارية', SalesExceptions) },
  { label: 'دورة مشتريات الأقمشة', icon: 'refresh', grant: 'fabric', screen: s('purchases/cycle', 'دورة مشتريات الأقمشة', PurchasingCycle) },
  { label: 'شاشات المشتريات', icon: 'table', grant: 'fabric', screen: s('purchases/desk', 'شاشات دورة المشتريات', PurchasingDesk) },
  // the older purchase invoice, return and voucher forms stay reachable for documents posted before the purchasing engine
  { label: 'فواتير المشتريات السابقة', icon: 'file-text', screen: s('purchases/invoice', 'فواتير المشتريات السابقة', InvoiceForm, { kind: 'purchase' }) },
  { label: 'مرتجعات المشتريات السابقة', icon: 'undo', screen: s('purchases/return', 'مرتجعات المشتريات السابقة', InvoiceForm, { kind: 'purchase_return' }) },
  { label: 'سندات الموردين السابقة', icon: 'wallet', screen: s('purchases/payment', 'سندات الموردين السابقة', VoucherForm, { kind: 'payment' }) },
  { label: 'تقارير الدورة', icon: 'file-chart', grant: 'fabric', screen: s('purchases/cycle-reports', 'تقارير دورة المشتريات', PurchasingReports) },
  { label: 'إضافة قماش', icon: 'package', screen: s('products/items/new', 'إضافة قماش', ProductCard) },
  { label: 'الوحدات القديمة وكمية البداية', icon: 'package', screen: s('products/items/legacy', 'الوحدات القديمة وكمية البداية', ItemsForm) },
  { label: 'إضافة تصنيف', icon: 'list-tree', screen: s('products/categories/new', 'إضافة تصنيف', CategoryCard) },
  { label: 'إضافة وحدة', icon: 'scale', screen: s('products/units/new', 'إضافة وحدة', UnitCard) },
  { label: 'إضافة ضريبة', icon: 'percent', screen: s('settings/tax/new', 'إضافة ضريبة', TaxCard) },
  { label: 'مرجع موافقة الاستيراد', icon: 'shield', screen: s('settings/tax/authorization', 'مرجع موافقة الاستيراد', TaxAuthorization) },
  { label: 'مسودة إفصاح واردات غير مسددة', icon: 'file-text', screen: s('accounting/tax-returns/import-disclosure', 'مسودة إفصاح واردات غير مسددة', ImportDisclosure) },
  { label: 'إضافة مورد', icon: 'building-2', screen: s('purchases/suppliers/new', 'إضافة مورد', SupplierCard) },
  { label: 'إضافة عملة', icon: 'coins', screen: s('settings/currencies/new', 'إضافة عملة', CurrencyNew) },
  { label: 'المحاسب الذكي', icon: 'sparkles', owner: true, screen: s('settings/ai', 'المحاسب الذكي', AiSettings) },
  { label: 'اختصارات لوحة المفاتيح', icon: 'keyboard', screen: s('help/shortcuts', 'اختصارات لوحة المفاتيح', HelpPage, { topic: 'keys' }) },
  { label: 'خصوصية بياناتك', icon: 'shield', screen: s('help/privacy', 'خصوصية بياناتك', HelpPage, { topic: 'privacy' }) },
];

const menuLinks = NAV.flatMap((sec) => sec.groups.flatMap((g) => g.items)).filter((it) => it.screen);
export const LINKS = new Map<string, NavLink>([...menuLinks, ...KEPT].map((it) => [it.screen!.key, it]));

// Menu rows by their stable ref (the screen key changes when a placeholder gets its screen; the ref does not).
export const BY_REF = new Map<string, NavLink>(NAV.flatMap((sec) => sec.groups.flatMap((g) => g.items)).filter((it) => it.ref).map((it) => [it.ref!, it]));
