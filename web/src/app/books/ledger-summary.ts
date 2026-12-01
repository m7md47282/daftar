import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { money, today } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { AccountPicker } from '../docs/pickers';
import { ledgerUrl } from '../core/urls';
import { Icon } from '../core/icon';
import { Whole } from '../reports/filters';
import { BookFilters, ledgerTo, monthEnd, yStart } from './books';

// ملخص دفتر الأستاذ (Qoyod parity, 2026-11-22): movement per account in the period as a tree — a group's header row,
// its children, then its total row. «المستويات» cuts the tree (1 = account types only); a group at the cut shows its
// descendants' sums on one row. Clicking an account opens its line ledger for the same period.
@Component({
  selector: 'ledger-summary', imports: [Icon, BookFilters],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><h2>ملخص دفتر الأستاذ</h2>
        <button class="btn sm" (click)="tabs.go('/accounting/ledger')"><icon name="library" />دفتر الأستاذ بالتفصيل</button></div>
      <book-filters [(from)]="from" [(to)]="to" [(mode)]="mode" [(cycle)]="cycle" [(branch)]="branch" [canPrint]="!!d() && !loading()" [printer]="printAll" (changed)="load()">
        <label>المستويات</label>
        <select class="inp" (change)="depth.set(+$any($event.target).value || null); load()">
          <option value="" [selected]="!depth()">كل المستويات</option>
          <option value="1" [selected]="depth() === 1">عرض نوع الحساب فقط</option>
          @for (n of levels(); track n) { <option [value]="n" [selected]="depth() === n">المستوى {{ n }}</option> }
        </select>
        <label><input type="checkbox" [checked]="ytd()" (change)="ytd.set($any($event.target).checked); load()" /> صافي حركة السنة المالية حتى تاريخ النهاية</label>
        <button type="button" class="btn sm" [disabled]="!d() || loading() || !auth.can('export')" (click)="whole.xls('ملخص دفتر الأستاذ')"><icon name="file-spreadsheet" />تصدير Excel</button>
      </book-filters>
    </div>
    @if (loading()) { <div class="banner info">جارٍ تحميل الملخص.@if (d()) { الأرقام الظاهرة تخص المرشحات السابقة. }</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث الملخص. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span class="chip">{{ d.company_name }}</span><span class="chip">من {{ d.from }} إلى {{ d.to }}</span><span class="chip">{{ d.branch_name }}</span><span class="chip">{{ d.mode_label }}</span>
        @if (d.ytd) { <span class="chip">من بداية السنة المالية</span> }
        @if (d.balanced) { <span class="chip ok">متوازن</span> } @else { <span class="chip bad">غير متوازن</span> }
      </div>
      @if (d.finality?.warning) { <div class="banner warn">{{ d.finality.warning }}</div> }
      @if (!d.rows.length) { <div class="banner info">لا حركة على أي حساب في هذه المدة.</div> }
      <div class="grid-wrap" style="max-height:64vh"><table class="grid">
        <thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th><th class="n">صافي الحركة</th><th></th></tr></thead>
        <tbody>
          @for (r of d.rows; track $index) {
            @if (r.kind === 'head') {
              <tr class="group" [class.lvl0]="r.level === 1"><td [style.padding-inline-start.px]="8 + (r.level - 1) * 14" colspan="5">{{ r.code }} - {{ r.name }}</td></tr>
            } @else if (r.kind === 'total') {
              <tr class="group" [class.lvl0]="r.level === 1"><td [style.padding-inline-start.px]="8 + (r.level - 1) * 14">مجموع {{ r.code }} - {{ r.name }}</td>
                <td class="n">{{ m(+r.debit) }}</td><td class="n">{{ m(+r.credit) }}</td><td class="n">{{ m(+r.net) }}</td><td>{{ r.net_side }}</td></tr>
            } @else {
              <tr class="click" (click)="open(r)"><td [style.padding-inline-start.px]="8 + (r.level - 1) * 14"><a>{{ r.code }} - {{ r.name }}</a></td>
                <td class="n">{{ m(+r.debit) }}</td><td class="n">{{ m(+r.credit) }}</td><td class="n">{{ m(+r.net) }}</td><td>{{ r.net_side }}</td></tr>
            }
          }
        </tbody>
        <tfoot><tr><td>المجموع</td><td class="n">{{ m(+d.totals.debit) }}</td><td class="n">{{ m(+d.totals.credit) }}</td><td class="n">{{ m(+d.totals.net) }}</td><td>{{ d.totals.net_side }}</td></tr></tfoot>
      </table></div>
    }
  </div></div>`,
})
export class LedgerSummaryView implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups); tabs = inject(Tabs); m = money;
  from = signal(''); to = signal(today()); mode = signal('after_adjustments'); cycle = signal<number | null>(null); branch = signal<number | 'company' | null>(null);
  depth = signal<number | null>(null); ytd = signal(false);
  d = signal<any>(null); loading = signal(false); loadError = signal(false); private gen = 0;
  whole = new Whole(); printAll = () => this.whole.print();
  levels = computed(() => { const n = this.d()?.level_max ?? 0; const out: number[] = []; for (let i = 2; i <= n; i++) out.push(i); return out; });
  async ngOnInit() { await this.lk.ensure(); this.from.set(yStart(this.lk)); this.to.set(ledgerTo(this.lk)); void this.load(); }
  params() {
    return { from: this.from(), to: this.to(), mode: this.mode(), cycle_id: this.cycle(), branch_id: this.branch() === 'company' ? 'company' : this.branch(),
      depth: this.depth(), ytd: this.ytd() ? '1' : null };
  }
  async load() {
    const n = ++this.gen; this.loading.set(true); this.loadError.set(false);
    try {
      const d = await this.api.get('/books/ledger-summary', this.params(), { quiet: true });
      if (n === this.gen) this.d.set(d);
    } catch { if (n === this.gen) this.loadError.set(true); }
    finally { if (n === this.gen) this.loading.set(false); }
  }
  open(r: any) { const d = this.d(); this.tabs.go(ledgerUrl(r.account_id, { from: d?.from ?? this.from(), to: this.to(), mode: this.mode(), cycle: this.cycle(), branch: this.branch() })); }
}

// ملخص الحساب (Qoyod parity, 2026-11-22): one account, one row per month — opening, debit, credit, net, closing.
// The first opening and the last closing are the line ledger's own; clicking a month opens that month's ledger.
@Component({
  selector: 'account-summary', imports: [Icon, AccountPicker, BookFilters],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><h2>ملخص الحساب@if (account()) { <span> — {{ account().code }} {{ account().name }}</span> }</h2>
        <div style="width:340px;max-width:100%"><account-picker [groups]="true" [value]="account()" (picked)="account.set($event); load()" /></div></div>
      <book-filters [showCycle]="false" [(mode)]="mode" [(branch)]="branch" [canPrint]="!!d() && !loading()" [printer]="printAll" [dates]="false" (changed)="load()">
        <label>من شهر</label><input class="inp num" type="month" [value]="fromMonth()" (change)="fromMonth.set($any($event.target).value); load()" />
        <label>إلى شهر</label><input class="inp num" type="month" [value]="toMonth()" (change)="toMonth.set($any($event.target).value); load()" />
        <button type="button" class="btn sm" [disabled]="!d() || loading() || !auth.can('export')" (click)="whole.xls('ملخص الحساب')"><icon name="file-spreadsheet" />تصدير Excel</button>
      </book-filters>
    </div>
    @if (loading()) { <div class="banner info">جارٍ تحميل الملخص.</div> }
    @if (loadError()) { <div class="banner bad">تعذر تحديث الملخص. <button class="btn sm" (click)="load()"><icon name="refresh" />إعادة المحاولة</button></div> }
    @if (d(); as d) {
      <div style="display:flex;gap:8px;flex-wrap:wrap"><span class="chip">{{ d.company_name }}</span><span class="chip">{{ d.branch_name }}</span><span class="chip">{{ d.mode_label }}</span></div>
      @if (d.finality?.warning) { <div class="banner warn">{{ d.finality.warning }}</div> }
      <div class="grid-wrap" style="max-height:62vh"><table class="grid">
        <thead><tr><th>الشهر</th><th class="n">الرصيد الافتتاحي</th><th></th><th class="n">مدين</th><th class="n">دائن</th><th class="n">صافي الحركة</th><th></th><th class="n">الرصيد الختامي</th><th></th></tr></thead>
        <tbody>
          @for (r of d.rows; track r.month) {
            <tr class="click" (click)="open(r)"><td><a>{{ r.label }}</a></td><td class="n">{{ m(+r.opening) }}</td><td>{{ r.opening_side }}</td>
              <td class="n">{{ +r.debit ? m(+r.debit) : '' }}</td><td class="n">{{ +r.credit ? m(+r.credit) : '' }}</td><td class="n">{{ +r.net ? m(+r.net) : '' }}</td><td>{{ r.net_side }}</td>
              <td class="n">{{ m(+r.closing) }}</td><td>{{ r.closing_side }}</td></tr>
          }
        </tbody>
        <tfoot><tr><td>الإجمالي</td><td class="n">{{ m(+d.opening) }}</td><td>{{ d.opening_side }}</td><td class="n">{{ m(+d.total_debit) }}</td><td class="n">{{ m(+d.total_credit) }}</td>
          <td class="n">{{ m(net(d).v) }}</td><td>{{ net(d).side }}</td><td class="n">{{ m(+d.closing) }}</td><td>{{ d.closing_side }}</td></tr></tfoot>
      </table></div>
    } @else if (!loading() && !loadError()) { <div class="banner info">اختر حسابًا. الحساب التجميعي يجمع حركات أبنائه.</div> }
  </div></div>`,
})
export class AccountSummaryView implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); lk = inject(Lookups); tabs = inject(Tabs); m = money;
  account = signal<any>(null); fromMonth = signal(''); toMonth = signal(today().slice(0, 7)); mode = signal('after_adjustments'); branch = signal<number | 'company' | null>(null);
  d = signal<any>(null); loading = signal(false); loadError = signal(false); private gen = 0;
  whole = new Whole(); printAll = () => this.whole.print();
  async ngOnInit() { await this.lk.ensure(); this.fromMonth.set(yStart(this.lk).slice(0, 7)); this.toMonth.set(ledgerTo(this.lk).slice(0, 7)); }
  net(d: any) { const v = +d.total_debit - +d.total_credit; return { v: Math.abs(v), side: v > 0 ? 'مدين' : v < 0 ? 'دائن' : '' }; }
  params() {
    return { account_id: this.account()?.id, from: this.fromMonth(), to: this.toMonth(), mode: this.mode(), branch_id: this.branch() === 'company' ? 'company' : this.branch() };
  }
  async load() {
    if (!this.account()?.id || !this.fromMonth() || !this.toMonth()) return;
    const n = ++this.gen; this.loading.set(true); this.loadError.set(false);
    try {
      const d = await this.api.get('/books/account-summary', this.params(), { quiet: true });
      if (n === this.gen) { this.d.set(d); this.account.set(d.account); }
    } catch { if (n === this.gen) this.loadError.set(true); }
    finally { if (n === this.gen) this.loading.set(false); }
  }
  open(r: any) { this.tabs.go(ledgerUrl(this.account().id, { from: r.from, to: r.to || monthEnd(r.from), mode: this.mode(), branch: this.branch() })); }
}
