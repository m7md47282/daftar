import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';
import { Icon } from '../core/icon';
import { Pager } from '../core/pager';
import { Sliced } from '../purchasing/common';

@Component({
  imports: [Icon, Pager],
  selector: 'purchasing-reports',
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>تقارير دورة المشتريات</h2></div>
    <div class="banner info">الأرقام من الخدمة نفسها التي ترحّل القيود. المجاميع الفرعية تطابق حسابات المراقبة في التاريخ نفسه.</div>
    <div class="filters">
      <label>التاريخ <input class="inp num" type="date" [value]="date()" (input)="date.set($any($event.target).value)" /></label>
      <label>المورد
        <select class="inp" [value]="partyId()" (change)="partyId.set(+$any($event.target).value)">
          <option value="0">الكل</option>
          @for (p of suppliers(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }
        </select>
      </label>
      <button class="btn sm primary" (click)="load()"><icon name="refresh" />تحديث</button>
    </div>
    @if (err(); as e) { <div class="banner bad">{{ e }} <button class="btn sm" (click)="load()">إعادة</button></div> }
    @if (d(); as d) {
      <h3>اللفات</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>باركود</th><th>الصنف</th><th>الشحنة</th><th>الحالة</th><th class="n">المتبقي</th></tr></thead>
        <tbody>@for (r of rollsPg.rows(); track r.id) {
          <tr><td>{{ r.barcode }}</td><td>{{ r.item_code }}</td><td>{{ r.shipment_number || '—' }}</td>
            <td>{{ r.status }}</td><td class="n">{{ r.remaining_length }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="rollsPg.paging" (changed)="rollsPg.show()" />
      <h3>غير مفوتر مفتوح</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الصنف</th><th>الشحنة</th><th>العملة</th><th class="n">الاقتناء</th><th class="n">المحمل</th></tr></thead>
        <tbody>@for (g of grniPg.rows(); track g.id) {
          <tr><td>{{ g.item_code }}</td><td>{{ g.shipment_number || '—' }}</td><td>{{ g.currency }}</td>
            <td class="n">{{ g.historical_open }}</td><td class="n">{{ g.carrying_open }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="grniPg.paging" (changed)="grniPg.show()" />
      <h3>فروق التقريب</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>الصنف</th><th class="n">الكمية</th><th class="n">القيمة</th><th class="n">التقريب</th></tr></thead>
        <tbody>@for (r of roundPg.rows(); track r.code) {
          <tr><td>{{ r.code }}</td><td class="n">{{ r.qty }}</td><td class="n">{{ r.value }}</td><td class="n">{{ r.rounding }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="roundPg.paging" (changed)="roundPg.show()" />
      <h3>تكلفة غير موزَّعة</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>المستند</th><th>المورد</th><th class="n">المتبقي</th></tr></thead>
        <tbody>@for (u of unallocPg.rows(); track u.id) {
          <tr><td>{{ u.document_number }}</td><td>{{ u.party_name }}</td><td class="n">{{ u.remaining_base }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="unallocPg.paging" (changed)="unallocPg.show()" />
      <h3>ذمم مفتوحة</h3>
      <div class="grid-wrap"><table class="grid">
        <thead><tr><th>المورد</th><th>النوع</th><th>العملة</th><th class="n">المتبقي</th><th class="n">القيمة</th></tr></thead>
        <tbody>@for (l of lotsPg.rows(); track l.id) {
          <tr><td>{{ l.party_name }}</td><td>{{ l.kind }}</td><td>{{ l.currency }}</td>
            <td class="n">{{ l.remaining_original }}</td><td class="n">{{ l.carrying_base }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="lotsPg.paging" (changed)="lotsPg.show()" />
      @if (d.statement; as st) {
        <h3>كشف المورد في {{ st.date }}</h3>
        <div class="banner">القيمة {{ st.carrying_base }} · 0–30 {{ st.aging['0-30'] }} · 31–60 {{ st.aging['31-60'] }} · 61–90 {{ st.aging['61-90'] }} · +90 {{ st.aging['90+'] }}</div>
      }
    }
  </div></div>`,
})
export class PurchasingReports implements OnInit {
  tabId = input<number>();
  private api = inject(Api);
  lk = inject(Lookups);
  date = signal(today());
  partyId = signal(0);
  suppliers = signal<any[]>([]);
  d = signal<any>(null);
  // each section a page at a time
  rollsPg = new Sliced(() => this.d()?.rolls); grniPg = new Sliced(() => this.d()?.grni); roundPg = new Sliced(() => this.d()?.rounding);
  unallocPg = new Sliced(() => this.d()?.unallocated); lotsPg = new Sliced(() => this.d()?.lots);
  err = signal('');
  async ngOnInit() {
    await this.lk.load();
    this.suppliers.set(await this.api.get('/parties', { kind: 'supplier' }));
    await this.load();
  }
  async load() {
    this.err.set('');
    try {
      this.d.set(await this.api.get('/purchasing/reports', {
        date: this.date(), party_id: this.partyId() || undefined,
      }));
    } catch (e) {
      this.err.set(e instanceof Error ? e.message : 'تعذر التحميل');
    }
  }
}
