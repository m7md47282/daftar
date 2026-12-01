import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';
import { requestId } from '../core/request-id';
import { journalUrl } from '../core/urls';
import { PAGE_STYLES, SalesCatalog } from '../sales/common';

// Accounting → moving money between your own cash and bank accounts (2026-11-19), the Qoyod «تحركات أموال» flow:
// «من» the account the money leaves and «إلى» the account it reaches — nobody picks a debit or a credit. One balanced
// journal entry, posted at once.
@Component({
  selector: 'cash-transfer',
  imports: [Icon],
  styles: [PAGE_STYLES + `
    .flow { display: grid; grid-template-columns: 1fr auto 1fr; gap: 14px; align-items: end; max-width: 860px; }
    .flow .arrow { font-size: 26px; color: var(--accent); padding-bottom: 6px; }
    .flow .f { display: flex; flex-direction: column; gap: 6px; } .flow .f label { font-weight: 600; }
    .flow .bal { font-size: 12px; color: var(--ink-3); }
    .fields.more { max-width: 860px; }
    .done { max-width: 860px; }
    @media (max-width: 760px) { .flow { grid-template-columns: 1fr; } .flow .arrow { transform: rotate(90deg); justify-self: center; } }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">المحاسبة / التحويلات النقدية الداخلية</div>
    <div class="head"><h1>تحويل بين الصناديق والبنوك</h1></div>
    <div class="muted">حدد الحساب الذي يخرج منه المال والحساب الذي يدخل إليه؛ يُرحّل قيد متوازن واحد تلقائيًا.</div>
    <div class="flow">
      <div class="f"><label>من حساب</label><select class="inp" (change)="from.set(+$any($event.target).value || null)"><option value="">اختر الصندوق أو البنك</option>
        @for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === from()" [disabled]="a.id === to()">{{ a.code }} — {{ a.name }}</option> }</select></div>
      <div class="arrow"><icon name="arrow-left" /></div>
      <div class="f"><label>إلى حساب</label><select class="inp" (change)="to.set(+$any($event.target).value || null)"><option value="">اختر الصندوق أو البنك</option>
        @for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === to()" [disabled]="a.id === from()">{{ a.code }} — {{ a.name }}</option> }</select></div>
    </div>
    <div class="fields more">
      <div class="f"><label>المبلغ</label><input class="inp ltr" inputmode="decimal" [value]="amount()" (focus)="$any($event.target).select()" (input)="amount.set($any($event.target).value)" /></div>
      <div class="f"><label>التاريخ</label><input class="inp" type="date" [value]="date()" (change)="date.set($any($event.target).value)" /></div>
      <div class="f"><label>المرجع</label><input class="inp ltr" placeholder="رقم الحوالة أو الإيداع" [value]="ref()" (input)="ref.set($any($event.target).value)" /></div>
      <div class="f" style="grid-column: 1 / -1"><label>البيان</label><input class="inp" [placeholder]="defaultText()" [value]="text()" (input)="text.set($any($event.target).value)" /></div>
    </div>
    @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
    @if (done(); as d) { <div class="banner info done" role="status"><icon name="circle-check" />رُحّل التحويل بالقيد {{ d.number }} — <a class="link" (click)="tabs.go(journal(d.number))">عرض القيد</a></div> }
  </div>
  <div class="actions"><button class="btn primary" [disabled]="busy() || !ready()" (click)="post()"><icon name="check" />ترحيل التحويل</button>
    <span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class CashTransfer implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(SalesCatalog); lk = inject(Lookups); journal = journalUrl;
  from = signal<number | null>(null); to = signal<number | null>(null); amount = signal(''); date = signal(today()); ref = signal(''); text = signal('');
  busy = signal(false); error = signal(''); done = signal<any>(null);
  private request = requestId();
  branchOf = (id: number | null): number | null => this.cat.payment().find((a: any) => a.id === id)?.branch_id ?? null;
  name = (id: number | null) => this.cat.payment().find((a: any) => a.id === id)?.name ?? '';
  defaultText = computed(() => (this.from() && this.to() ? `تحويل من ${this.name(this.from())} إلى ${this.name(this.to())}` : 'تحويل داخلي'));
  ready = computed(() => !!this.from() && !!this.to() && this.from() !== this.to() && Number(this.amount()) > 0);
  async ngOnInit() { await this.cat.load().catch(() => null); }
  async post() {
    this.busy.set(true); this.error.set('');
    const amount = Number(this.amount()).toFixed(2), description = this.text().trim() || this.defaultText();
    try {
      const e = await this.api.post('/entries', { date: this.date(), description, purpose: 'normal', reference: this.ref().trim() || undefined, request_id: this.request,
        // a branch's own cash account carries its branch on its line; the entry belongs to the branch the money leaves
        branch_id: this.branchOf(this.from()) ?? this.branchOf(this.to()) ?? undefined,
        lines: [{ account_id: this.to(), debit: amount, description, branch_id: this.branchOf(this.to()) ?? undefined },
          { account_id: this.from(), credit: amount, description, branch_id: this.branchOf(this.from()) ?? undefined }] }, { quiet: true });
      this.done.set(e); this.ui.toast(`رُحّل التحويل — القيد ${e.number}`, 'ok');
      this.request = requestId(); this.amount.set(''); this.ref.set(''); this.text.set('');
    } catch (err) { this.error.set((err as Error).message); } finally { this.busy.set(false); }
  }
}
