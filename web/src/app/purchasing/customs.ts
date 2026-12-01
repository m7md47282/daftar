import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';
import { today } from '../core/fmt';
import { journalUrl } from '../core/urls';
import { requestId } from '../core/request-id';
import { PAGE_STYLES, PurchasingCatalog, fmt } from './common';

// Customs declarations (/shipments/customs, spec 2026-10-21 D07): the declaration's duty and import VAT, paid by the
// company, on one shipment. Preview shows the entry first; the number is accepted once (here or in an invoice).
@Component({
  selector: 'customs-declarations',
  imports: [Icon, Pager],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="crumbs">الشحنات / مستندات الاستيراد والجمارك</div>
    <div class="head"><h1>البيانات الجمركية</h1></div>
    <div class="muted">الرسم الجمركي وضريبة الاستيراد من البيان نفسه. أتعاب التخليص فاتورة خدمة من المخلص، لا تُدخل هنا. لا تُستنتج الضريبة من الرسم.</div>
    @if (done(); as d) {
      <div class="banner ok"><icon name="check" />سُجل البيان {{ d.number }} @if (d.entry_number) { — القيد <a class="link" (click)="tabs.go(journal(d.entry_number))">{{ d.entry_number }}</a> }
        · مؤهل للخصم {{ fmt(d.recoverable) }} · على التكلفة {{ fmt(d.vat_cost) }}
        <button class="btn sm primary" (click)="reset()"><icon name="plus" />بيان جديد</button></div>
    } @else {
      <div class="fields">
        <div class="f"><label for="cu-ship">الشحنة</label><select id="cu-ship" class="inp" (change)="set('shipment_id', +v($event) || null)"><option value="">اختر الشحنة</option>
          @for (s of shipments(); track s.id) { <option [value]="s.id" [disabled]="!!s.blocked" [selected]="s.id === f().shipment_id">{{ s.number }} — {{ s.name }}{{ s.blocked ? ' (' + s.blocked + ')' : '' }}</option> }</select></div>
        <div class="f"><label for="cu-ref">رقم البيان</label><input id="cu-ref" class="inp ltr" [value]="f().reference" (input)="set('reference', v($event))" /></div>
        <div class="f"><label for="cu-dd">تاريخ البيان</label><input id="cu-dd" class="inp" type="date" [value]="f().declaration_date" (change)="set('declaration_date', v($event))" /></div>
        <div class="f"><label for="cu-date">تاريخ القيد</label><input id="cu-date" class="inp" type="date" [value]="f().date" (change)="set('date', v($event))" /></div>
        <div class="f"><label for="cu-duty">الرسم الجمركي</label><input id="cu-duty" class="inp ltr" [value]="f().duty" (input)="set('duty', v($event))" /></div>
        <div class="f"><label for="cu-scope">تحميل الرسم</label><select id="cu-scope" class="inp" (change)="set('duty_scope', v($event))"><option value="shared">تكاليف مشتركة</option><option value="direct">مباشر على صنف</option></select></div>
        @if (f().duty_scope === 'direct') {
          <div class="f"><label for="cu-item">الصنف المستفيد</label><select id="cu-item" class="inp" (change)="set('item_id', +v($event) || null)"><option value="">من أصناف الشحنة</option>
            @for (i of items(); track i.id) { <option [value]="i.id">{{ i.code }} — {{ i.name }}</option> }</select></div>
        }
        <div class="f"><label for="cu-base">وعاء ضريبة الاستيراد</label><input id="cu-base" class="inp ltr" [value]="f().vat_base" (input)="set('vat_base', v($event))" /></div>
        <div class="f"><label for="cu-vat">ضريبة الاستيراد</label><input id="cu-vat" class="inp ltr" [value]="f().vat" (input)="set('vat', v($event))" /></div>
        <div class="f"><label for="cu-ded">المؤهل للخصم من الضريبة</label><input id="cu-ded" class="inp ltr" placeholder="مبلغ من مراجعة الأهلية" [value]="f().deductible_amount" (input)="set('deductible_amount', v($event))" /></div>
        <div class="f"><label for="cu-pay">سُدد من</label><select id="cu-pay" class="inp" (change)="set('payment_account_id', +v($event))">@for (a of cat.payment(); track a.id) { <option [value]="a.id" [selected]="a.id === f().payment_account_id">{{ a.code }} — {{ a.name }}</option> }</select></div>
        <div class="f" style="grid-column:1/-1"><label for="cu-desc">البيان</label><input id="cu-desc" class="inp" [value]="f().description" (input)="set('description', v($event))" /></div>
      </div>
      <div class="checks">
        <label><input type="checkbox" [checked]="f().importer_confirmed" (change)="set('importer_confirmed', $any($event.target).checked)" /> المنشأة هي المستورد وفق البيان</label>
        <label><input type="checkbox" [checked]="f().deductible_confirmed" (change)="set('deductible_confirmed', $any($event.target).checked)" /> روجعت أهلية خصم ضريبة الاستيراد ومستنداتها</label>
      </div>
      @if (preview(); as p) {
        <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
          <tbody>@for (r of p; track $index) { <tr><td><span class="ltr">{{ r.code }}</span> {{ r.name }}</td><td class="n">{{ r.debit === '0.00' ? '' : fmt(r.debit) }}</td><td class="n">{{ r.credit === '0.00' ? '' : fmt(r.credit) }}</td></tr> }</tbody></table></div>
      }
      @if (error()) { <div class="banner bad" role="alert"><icon name="alert" />{{ error() }}</div> }
    }
    <div class="sub" style="font-weight:600">البيانات المسجلة</div>
    <div class="grid-wrap"><table class="grid"><thead><tr><th>المستند</th><th>رقم البيان</th><th>التاريخ</th><th>الشحنة</th><th>القيد</th></tr></thead>
      <tbody>@for (d of list(); track d.id) { <tr><td>{{ d.number }}</td><td class="ltr">{{ d.external_ref }}</td><td class="ltr">{{ d.date }}</td><td>{{ d.shipment_number ?? '—' }}</td>
        <td>@if (d.entry_number) { <a class="link" (click)="tabs.go(journal(d.entry_number))">{{ d.entry_number }}</a> }</td></tr>
      } @empty { <tr><td colspan="5" class="muted">لا بيانات بعد.</td></tr> }</tbody></table></div>
    <pager [paging]="paging" (changed)="loadList()" />
  </div>
  <div class="actions">
    @if (!done()) {
      <button class="btn" [disabled]="busy()" (click)="run(true)"><icon name="eye" />معاينة القيد</button>
      <button class="btn primary" [disabled]="busy() || !preview()" (click)="run(false)"><icon name="check" />اعتماد البيان</button>
    }
    <span class="spacer"></span>
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class CustomsDeclarations implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); cat = inject(PurchasingCatalog);
  fmt = fmt; journal = journalUrl;
  f = signal<any>({});
  shipments = signal<any[]>([]); list = signal<any[]>([]); paging = new Paging();
  preview = signal<any[] | null>(null); done = signal<any>(null); error = signal(''); busy = signal(false);
  private request = requestId();
  items = computed(() => this.shipments().find((s) => s.id === this.f().shipment_id)?.items ?? []);

  async ngOnInit() { await this.cat.load(); this.reset(); await this.load(); }
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  set(k: string, val: unknown) { this.f.update((x: any) => ({ ...x, [k]: val })); this.preview.set(null); }
  reset() {
    this.request = requestId(); this.done.set(null); this.preview.set(null); this.error.set('');
    this.f.set({ shipment_id: null, reference: '', declaration_date: today(), date: today(), duty: '', duty_scope: 'shared', item_id: null, vat_base: '', vat: '',
      deductible_amount: '', payment_account_id: this.cat.payment()[0]?.id ?? 0, description: '', importer_confirmed: false, deductible_confirmed: false });
  }
  async load() {
    try {
      const cat = await this.api.get('/purchasing/cash-costs/catalog', {}, { quiet: true });
      this.shipments.set(cat.shipments);
      await this.loadList();
    } catch (e) { this.error.set((e as ApiError).message); }
  }
  async loadList() {
    this.list.set(this.paging.take(await this.api.get('/purchasing/docs', { kind: 'customs', ...this.paging.params() }, { quiet: true })));
  }
  async run(dry: boolean) {
    this.busy.set(true); this.error.set('');
    try {
      const body = { ...this.f(), request_id: dry ? undefined : this.request };
      const row = dry ? await this.api.post('/purchasing/customs?dry_run=1', body, { quiet: true }) : await this.api.postOperation('/purchasing/customs', body, { quiet: true });
      if (dry) this.preview.set(row.preview ?? []);
      else { this.done.set(row); this.ui.toast(`سُجل البيان ${row.number}`, 'ok'); await this.load(); }
    } catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
}
