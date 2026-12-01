import { Component, computed, inject, input, signal } from '@angular/core';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Auth } from '../core/auth';
import { BY_REF, type NavLink } from '../shell/menus';

// «كل التقارير», arranged as Qoyod's report dashboard (2026-11-22): «أحدث التقارير» and a search box on top, then the
// groups in Qoyod's order: financial, operational, sales, tax, employees, fixed assets, other. Our fabric and shipment
// reports, which Qoyod has no equivalent for, follow in their own group.
// Each card names a menu row by its ref, so a report opens the same screen as the menu. A row still under development
// shows only to platform admins (menus.ts «dev»), and a group left empty disappears.

type Card = { ref: string; label?: string };
type Group = { title: string; icon: string; items: Card[] };

const GROUPS: Group[] = [
  { title: 'التقارير المالية', icon: 'calculator', items: [
    { ref: 'reports-income-statement', label: 'قائمة الدخل' },
    { ref: 'reports-balance-sheet', label: 'الميزانية العمومية' },
    { ref: 'reports-journal', label: 'دفتر القيود' },
    { ref: 'reports-trial-balance', label: 'ميزان المراجعة' },
    { ref: 'reports-ledger', label: 'كشف الحساب' },
    { ref: 'reports-account-summary', label: 'ملخص الحساب' },
    { ref: 'reports-cash-flow', label: 'قائمة التدفقات النقدية' },
    { ref: 'reports-ledger-summary', label: 'دفتر الأستاذ' },
    { ref: 'reports-budget-actual', label: 'مقارنة المقدر بالفعلي لقائمة الدخل' },
    { ref: 'reports-customer-statement', label: 'تقرير حركات العميل' },
    { ref: 'reports-party-statement', label: 'كشف حساب عميل/مورد' },
    { ref: 'reports-supplier-statement', label: 'كشف حساب مورد' },
    { ref: 'reports-equity-changes', label: 'قائمة التغيرات في حقوق الملكية' },
    { ref: 'reports-cash-vouchers', label: 'تقرير السندات' },
    { ref: 'reports-trading-account', label: 'حساب المتاجرة' },
  ]},
  { title: 'التقارير التشغيلية', icon: 'clipboard-check', items: [
    { ref: 'reports-sales-purchases-summary', label: 'ملخص المبيعات والمشتريات' },
    { ref: 'reports-customer-statements', label: 'حسابات العملاء المدينون' },
    { ref: 'reports-supplier-statements', label: 'حسابات الموردين الدائنين' },
    { ref: 'reports-quote-aging', label: 'أعمار عروض الأسعار' },
    { ref: 'reports-customer-aging', label: 'أعمار ديون العملاء' },
    { ref: 'reports-po-aging', label: 'أعمار أوامر الشراء' },
    { ref: 'reports-supplier-aging', label: 'أعمار ديون الموردين' },
    { ref: 'reports-stock-locations', label: 'تقرير مواقع المنتجات' },
    { ref: 'reports-stock-turnover', label: 'تقرير معدل دوران المخزون' },
    { ref: 'reports-stock-movement', label: 'تقرير حركة المخزون' },
    { ref: 'reports-aging', label: 'تقرير أعمار الديون' },
    { ref: 'reports-invoice-margin', label: 'تفاصيل الفاتورة وتقرير هامش الربح' },
    { ref: 'reports-purchase-orders', label: 'أوامر الشراء' },
    { ref: 'reports-stock-valuation', label: 'قيمة المخزون ومتوسط التكلفة' },
    { ref: 'reports-customer-collections' },
    { ref: 'reports-supplier-payments' },
  ]},
  { title: 'التقارير البيعية', icon: 'shopping-bag', items: [
    { ref: 'reports-product-sales', label: 'تقرير مبيعات المنتجات' },
    { ref: 'reports-product-purchases', label: 'تقرير مشتريات المنتجات' },
    { ref: 'reports-new-customers', label: 'العملاء الجدد' },
    { ref: 'reports-new-invoices', label: 'الفواتير الجديدة' },
    { ref: 'reports-product-sales-share', label: 'حصص مبيعات المنتجات' },
    { ref: 'reports-product-cost-margin', label: 'تقرير تكلفة وهوامش المنتج' },
    { ref: 'reports-sales-invoices', label: 'تقرير المبيعات' },
    { ref: 'reports-sales-returns' },
    { ref: 'reports-purchase-invoices', label: 'تقرير المشتريات' },
    { ref: 'reports-purchase-returns' },
    { ref: 'reports-sales-profitability' },
  ]},
  { title: 'التقارير الضريبية', icon: 'percent', items: [
    { ref: 'reports-tax-returns', label: 'نموذج الإقرار الضريبي' },
    { ref: 'reports-vat', label: 'ضريبة المخرجات والمدخلات' },
    { ref: 'reports-sales-tax-invoices', label: 'تقرير فواتير المبيعات الضريبية' },
    { ref: 'reports-purchase-tax-invoices', label: 'تقرير فواتير المشتريات الضريبية' },
    { ref: 'reports-tax-journal', label: 'تقرير دفتر اليومية الضريبية' },
    { ref: 'reports-withholding' },
  ]},
  { title: 'تقارير الموظفين', icon: 'users', items: [{ ref: 'reports-payroll-runs' }, { ref: 'reports-payroll-settlements' }] },
  { title: 'تقارير الأصول الثابتة', icon: 'landmark', items: [{ ref: 'reports-assets-register' }, { ref: 'reports-assets-depreciation' }] },
  { title: 'تقارير الأقمشة والشحنات', icon: 'truck', items: [
    { ref: 'reports-roll-balances' }, { ref: 'reports-shipment-status' }, { ref: 'reports-shipment-cost-sources' }, { ref: 'reports-shipment-allocation' },
    { ref: 'reports-shipment-receipts' }, { ref: 'reports-unbilled-receipts' }, { ref: 'reports-shipment-clearing' },
    { ref: 'reports-stock-transit' }, { ref: 'reports-stock-losses' }, { ref: 'reports-negative-stock' },
  ]},
  { title: 'تقارير أخرى', icon: 'archive', items: [
    { ref: 'reports-user-activity', label: 'تقرير عمليات المستخدمين' },
    { ref: 'reports-archive', label: 'سجل التقارير' },
    { ref: 'reports-closing' }, { ref: 'reports-cash-balances' }, { ref: 'reports-cash-reconciliation' },
  ]},
];

type Shown = { label: string; url: string; dev: boolean };

@Component({
  selector: 'reports-hub',
  imports: [Icon],
  styles: [`
    h1 { margin: 0; font-size: 22px; }
    .top { display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 360px); gap: 14px; margin: 14px 0 18px; align-items: start; }
    .recent { background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius-lg); padding: 12px 16px; }
    .recent h2 { margin: 0 0 8px; font-size: 15px; }
    .recent .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .recent a { padding: 5px 10px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); text-decoration: none; font-size: 13px; }
    .recent .none { color: var(--ink-3); font-size: 13px; }
    .find { display: flex; gap: 8px; } .find input { flex: 1; }
    .groups { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
    .card { background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius-lg); padding: 16px; display: flex; flex-direction: column; gap: 8px; box-shadow: var(--shadow-sm); }
    .card h2 { margin: 0 0 4px; font-size: 16px; display: flex; align-items: center; gap: 10px; }
    .gi { width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); }
    .links { display: flex; flex-direction: column; align-items: stretch; gap: 2px; }
    .links a { padding: 8px 10px; border-radius: 8px; color: var(--ink); font-weight: 500; display: flex; justify-content: space-between; align-items: center; gap: 8px; text-decoration: none; }
    .links a small { font-size: 11px; color: var(--ink-3); font-weight: 400; margin-inline-start: auto; }
    .links a icon { color: var(--ink-3); transition: transform .15s; }
    .links a:hover { background: var(--accent-soft); color: var(--accent); }
    .links a:hover icon { color: var(--accent); transform: translateX(-3px); }
    .links a:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .empty { color: var(--ink-3); }
    @media (max-width: 800px) { .top { grid-template-columns: 1fr; } }
  `],
  template: `
  <div class="win"><div class="win-body">
    <h1>التقارير</h1>
    <div class="top">
      <section class="recent">
        <h2>أحدث التقارير</h2>
        <div class="chips">
          @for (r of recent(); track r.url) { <a [href]="r.url" (click)="go($event, r.url)">{{ r.label }}</a> }
          @empty { <span class="none">التقارير التي تفتحها تظهر هنا.</span> }
        </div>
      </section>
      <div class="find">
        <input class="inp" placeholder="ابحث عن تقرير" aria-label="ابحث عن تقرير" [value]="q()" (input)="q.set($any($event.target).value)" />
        @if (q()) { <button class="btn" (click)="q.set('')">إعادة تعيين</button> }
      </div>
    </div>
    <div class="groups">
      @for (g of shown(); track g.title) {
        <section class="card">
          <h2><span class="gi"><icon [name]="g.icon" /></span>{{ g.title }}</h2>
          <div class="links">
            @for (item of g.items; track item.url) {
              <a [href]="item.url" (click)="go($event, item.url)">{{ item.label }}@if (item.dev) { <small>قيد التطوير</small> }<icon name="chevron-left" /></a>
            }
          </div>
        </section>
      } @empty { <p class="empty">لا تقرير بهذا الاسم.</p> }
    </div>
  </div></div>`,
})
export class ReportsHub {
  tabId = input<number>();
  private tabs = inject(Tabs);
  private auth = inject(Auth);
  q = signal('');

  private allowed(l: NavLink) {
    const u = this.auth.user();
    return (!l.dev || !!u?.is_platform_admin) && (!l.owner || this.auth.isOwner()) && (!l.grant || this.auth.can(l.grant));
  }
  private all = computed(() => GROUPS.map((g) => ({
    title: g.title, icon: g.icon,
    items: g.items.flatMap((c): Shown[] => {
      const l = BY_REF.get(c.ref);
      if (!l?.screen || !this.allowed(l)) return [];
      return [{ label: c.label ?? l.label, url: '/' + l.screen.key, dev: !!l.dev }];
    }),
  })));
  shown = computed(() => {
    const t = this.q().trim();
    return this.all().map((g) => ({ ...g, items: t ? g.items.filter((i) => i.label.includes(t) || g.title.includes(t)) : g.items })).filter((g) => g.items.length);
  });
  // the reports opened lately, newest first (Qoyod's «أحدث التقارير»)
  recent = computed(() => {
    const urls = new Map<string, string>();
    for (const g of this.all()) for (const i of g.items) urls.set(i.url, i.label);
    const out: { url: string; label: string }[] = [];
    for (const v of [...this.tabs.visits()].reverse()) {
      const u = v.url.split('?')[0];
      if (urls.has(u) && !out.some((o) => o.url === u)) out.push({ url: u, label: urls.get(u)! });
      if (out.length === 4) break;
    }
    return out;
  });

  go(e: MouseEvent, url: string) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); this.tabs.go(url.slice(1));
  }
}
