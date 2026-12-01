import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { PAGE_STYLES, fmt, journal } from './common';
import { SALES_KIND } from '../journal/entry-source';

// One sales money document opened by its own id (fix ledger B17): a receipt, refund, advance, application, deposit or
// settlement, with its entry, payment parts and allocations, the document it came from and its tax correction record.
// Reading it grants nothing: correcting happens from the document's own path.
@Component({
  selector: 'sales-doc-view',
  imports: [Icon],
  styles: [PAGE_STYLES],
  template: `
  <div class="win"><div class="win-body">
    @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
    @if (!d() && !error()) { <div class="muted" role="status">جارٍ التحميل…</div> }
    @if (d(); as d) {
      <div class="head"><h1>{{ kind(d.document.kind) }} {{ d.document.number }}</h1></div>
      <div class="sum"><span class="chip ltr">{{ d.document.date }}</span>@if (d.document.party_name) { <span class="chip">{{ d.document.party_name }}</span> }
        @if (d.document.payload?.amount ?? d.document.payload?.gross; as a) { <span class="chip ok">{{ fmt(a) }}</span> }
        @if (d.document.payload?.ref) { <span class="chip ltr">المرجع {{ d.document.payload.ref }}</span> }
        @if (d.document.entry_number) { <a class="link" (click)="tabs.go(journal(d.document.entry_number))">عرض القيد {{ d.document.entry_number }}</a> }</div>
      <div class="hint">{{ d.document.description }}@if (d.document.payload?.reason) { — {{ d.document.payload.reason }} }</div>
      @if (d.source; as s) { <div class="row-actions"><a class="link" (click)="open(s)">فتح المستند المصدر: {{ kind(s.kind) }} {{ s.number }}</a></div> }
      @if (d.tax_document; as t) { <div class="hint">مستند التصحيح الضريبي: تسلسل {{ t.icv }} — {{ t.status === 'internal' ? 'داخلي، لم يُرسل للهيئة' : t.status }} — <span class="ltr">{{ t.uuid }}</span></div> }
      @if (d.payments.length) {
        <div class="sub">وسائل الدفع</div>
        <div class="grid-wrap"><table class="grid"><thead><tr><th>الوسيلة</th><th>الحالة</th><th>الحساب</th><th>المرجع</th><th class="n">المبلغ</th><th class="n">المسوى</th><th class="n">المعكوس</th></tr></thead>
          <tbody>@for (p of d.payments; track p.id) { <tr><td>{{ p.method }}</td><td>{{ p.status }}</td><td><span class="ltr">{{ p.account_code ?? '' }}</span> {{ p.account_name ?? '' }}</td><td class="ltr">{{ p.provider_ref ?? '—' }}</td>
            <td class="n">{{ fmt(p.amount) }}</td><td class="n">{{ fmt(p.settled) }}</td><td class="n">{{ fmt(p.reversed) }}</td></tr> }</tbody></table></div>
      }
      @if (d.allocations.length) {
        <div class="sub">التخصيص</div>
        @for (a of d.allocations; track $index) { <div class="hint"><a class="link" (click)="tabs.go('/sales/invoices/' + a.target_document_id)">{{ kind(a.target_kind) }} {{ a.target_number }}</a> — {{ fmt(a.amount) }}</div> }
      }
      @if (d.corrections.length) {
        <div class="sub">مستندات التصحيح والاستخدام اللاحقة</div>
        @for (x of d.corrections; track x.id) { <div class="hint"><a class="link" (click)="open(x)">فتح مستند التصحيح: {{ kind(x.kind) }} {{ x.number }}</a> — {{ x.date }}</div> }
      }
    }
  </div>
  <div class="actions"><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج</button></div></div>`,
})
export class SalesDocView implements OnInit {
  tabId = input.required<number>();
  id = input.required<number>();
  api = inject(Api); tabs = inject(Tabs);
  fmt = fmt; journal = journal;
  d = signal<any>(null); error = signal('');
  kind(k: string) { return SALES_KIND[k] ?? k; }
  async ngOnInit() {
    const read = async () => { try { this.d.set(await this.api.get(`/sales/docs/${this.id()}`, {}, { quiet: true })); this.error.set(''); } catch (e) { this.error.set((e as Error).message); } };
    this.tabs.register(this.tabId(), { F5: () => void read(), stale: () => void read() });
    await read();
  }
  open(s: { id: number; kind: string }) { this.tabs.go(['invoice', 'sale'].includes(s.kind) ? `/sales/invoices/${s.id}` : `/sales/docs/${s.id}`); }
}
