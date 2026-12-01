import { Component, OnInit, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Api, openBinary } from '../core/api';
import { money, monthStart, viaLabel } from '../core/fmt';
import { monthEnd } from '../books/books';
import { Whole } from '../reports/filters';
import { Tabs } from '../shell/tabs';
import { draftUrl, journalUrl } from '../core/urls';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

const PURPOSE: Record<string, string> = { normal: 'عادي', adjustment: 'تسوية', opening: 'افتتاح', closing: 'إقفال' };
// the entry's source, Qoyod's «نوع الملف» (2026-11-22)
const ORIGIN: Record<string, string> = { journal: 'قيد يدوي', invoice: 'فاتورة', voucher: 'سند', item: 'حركة مخزون', import: 'استيراد', closing: 'قيد إقفال' };

// اليومية العامة (§19): search by number / text / reference, filter by date and purpose, open the entry.
@Component({
  selector: 'entries-list', imports: [Icon, DatePipe, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>اليومية العامة</h2>
      <div class="filters">
        <label>من</label><input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); search()" />
        <label>إلى</label><input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); search()" />
        <select class="inp" (change)="purpose.set($any($event.target).value); search()"><option value="">كل الأغراض</option>
          @for (k of keys; track k) { <option [value]="k">{{ P[k] }}</option> }</select>
        <select class="inp" (change)="origin.set($any($event.target).value); search()"><option value="">كل أنواع المصدر</option>
          @for (k of originKeys; track k) { <option [value]="k">{{ O[k] }}</option> }</select>
        <select class="inp" (change)="sort.set($any($event.target).value); search()"><option value="date">ترتيب حسب تاريخ القيد</option><option value="number">ترتيب حسب رقم القيد</option></select>
        <input class="inp" placeholder="رقم أو بيان أو مرجع" (keydown.enter)="q.set($any($event.target).value); search()" />
        <label><input type="checkbox" [checked]="detailed()" (change)="detailed.set($any($event.target).checked); search()" /> عرض الأسطر</label>
        <button class="btn sm" (click)="exportCsv()"><icon name="download" />تصدير CSV</button>
        @if (detailed()) {
          <button class="btn sm" (click)="whole.print()"><icon name="printer" />طباعة</button>
          <button class="btn sm" (click)="whole.xls('دفتر القيود')"><icon name="file-spreadsheet" />تصدير Excel</button>
        }
      </div></div>
    @if (detailed()) {
      <div class="grid-wrap" style="max-height:66vh">
        @for (e of all() ?? rows(); track e.id) {
          <table class="grid" style="margin-bottom:14px">
            <thead>
              <tr class="click" (click)="open(e)"><th colspan="2"><a>{{ O[e.origin] ?? 'قيد' }}@if (e.reference) { {{ e.reference }} }</a> @if (e.purpose !== 'normal') { <span class="chip">{{ P[e.purpose] }}</span> }</th>
                <th>رقم القيد {{ e.number }}</th><th class="num" colspan="2">{{ e.date }}</th></tr>
              <tr><th>الحساب</th><th>التفصيل</th><th class="n">مدين</th><th class="n">دائن</th><th>البيان</th></tr>
            </thead>
            <tbody>@for (l of e.lines ?? []; track $index) {
              <tr><td>{{ l.account_code }} - {{ l.account_name }}</td><td>{{ l.party_name }}</td>
                <td class="n">{{ +l.debit ? m(+l.debit) : '' }}</td><td class="n">{{ +l.credit ? m(+l.credit) : '' }}</td><td class="muted">{{ l.description }}</td></tr>
            }</tbody>
            <tfoot><tr><td>رحّله {{ e.posted_by_name }} @if (via(e.via)) { <span class="chip ai">{{ via(e.via) }}</span> }</td><td>{{ e.description }}</td>
              <td class="n">{{ m(+e.total) }}</td><td class="n">{{ m(+(e.total_credit ?? e.total)) }}</td><td></td></tr></tfoot>
          </table>
        } @empty { <div class="banner info">لا قيود في هذه الفترة</div> }
      </div>
    } @else {
    <div class="grid-wrap" style="max-height:66vh"><table class="grid">
      <thead><tr><th>الرقم</th><th>التاريخ المحاسبي</th><th>الغرض</th><th>البيان</th><th>المرجع</th><th class="n">الإجمالي</th><th>رحّله</th><th>وقت التسجيل الفعلي</th></tr></thead>
      <tbody>@for (e of rows(); track e.id) {
        <tr class="click" (click)="open(e)"><td class="num">{{ e.number }}</td><td class="num">{{ e.date }}</td>
          <td><span class="chip" [class.bad]="e.purpose === 'closing'" [class.ok]="e.purpose === 'adjustment'">{{ P[e.purpose] }}</span></td>
          <td>{{ e.description }} @if (e.reverses_entry_id) { <span class="chip">عكس</span> }</td><td>{{ e.reference }}</td><td class="n">{{ m(+e.total) }}</td>
          <td>{{ e.posted_by_name }} @if (via(e.via)) { <span class="chip ai">{{ via(e.via) }}</span> }</td><td class="num muted">{{ e.created_at | date: 'yyyy-MM-dd HH:mm' }}</td></tr>
      } @empty { <tr><td colspan="8" class="muted">لا قيود في هذه الفترة</td></tr> }</tbody>
    </table></div>
    }
    @if (!whole.on()) { <pager [paging]="paging" (changed)="load()" /> }
  </div></div>`,
})
export class EntriesList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs);
  m = money; P = PURPOSE; keys = Object.keys(PURPOSE); O = ORIGIN; originKeys = Object.keys(ORIGIN); via = (v: string) => viaLabel[v];
  // Qoyod «دفتر القيود» defaults: the whole current month, each entry with its lines (2026-11-22)
  from = signal(monthStart()); to = signal(monthEnd()); purpose = signal(''); q = signal(''); rows = signal<any[]>([]);
  origin = signal(''); sort = signal('date'); detailed = signal(true);
  // the server reads one page (the CSV export below is the whole list, from the server); print and Excel read every entry
  paging = new Paging(); all = signal<any[] | null>(null);
  whole = new Whole(async () => this.all.set(await this.api.get('/entries', { ...this.filters(), lines: '1', limit: 1000 })), () => this.all.set(null));
  ngOnInit() { this.load(); }
  search() { this.paging.reset(); void this.load(); }
  filters() { return { from: this.from(), to: this.to(), purpose: this.purpose(), q: this.q(), origin: this.origin(), sort: this.sort() }; }
  async load() { this.rows.set(this.paging.take(await this.api.get('/entries', { ...this.filters(), lines: this.detailed() ? '1' : '', ...this.paging.params() }))); }
  open(e: any) { this.tabs.go(journalUrl(e.number)); }
  exportCsv() { openBinary(this.api, `/export/journal?${new URLSearchParams(this.filters())}`, 'journal.csv'); }
}

// المسودات (§16): work in progress with no financial effect.
@Component({
  selector: 'drafts-list', imports: [Icon, DatePipe, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="report-head"><h2>المسودات</h2>
      <div class="filters"><select class="inp" (change)="status.set($any($event.target).value); paging.reset(); load()">
        <option value="draft">قيد العمل</option><option value="deferred">مؤجلة</option><option value="cancelled">ملغاة</option><option value="posted">مرحّلة</option><option value="all">الكل</option></select>
        <button class="btn sm primary" (click)="newOne()"><icon name="plus" />مسودة جديدة</button></div></div>
    <div class="banner info">المسودة لا تدخل الأستاذ أو الموازين أو القوائم حتى ترحيلها، ولو كانت متوازنة.</div>
    <div class="grid-wrap"><table class="grid">
      <thead><tr><th>#</th><th>التاريخ</th><th>الغرض</th><th>البيان</th><th>الحالة</th><th>آخر تعديل</th><th>القيد</th></tr></thead>
      <tbody>@for (d of rows(); track d.id) {
        <tr class="click" (click)="open(d)"><td class="num">{{ d.id }}</td><td class="num">{{ d.date ?? '—' }}</td><td>{{ P[d.purpose] }}</td><td>{{ d.description ?? '' }}</td>
          <td>{{ S[d.status] }} @if (d.status_reason) { <span class="muted">— {{ d.status_reason }}</span> }</td>
          <td class="muted">{{ d.updated_by_name }} {{ d.updated_at | date: 'MM-dd HH:mm' }}</td><td class="num">{{ d.entry_number ?? '' }}</td></tr>
      } @empty { <tr><td colspan="7" class="muted">لا مسودات</td></tr> }</tbody>
    </table></div>
    <pager [paging]="paging" (changed)="load()" />
  </div></div>`,
})
export class DraftsList implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs);
  P = PURPOSE; S: Record<string, string> = { draft: 'قيد العمل', deferred: 'مؤجلة', cancelled: 'ملغاة', posted: 'مرحّلة' };
  status = signal('draft'); rows = signal<any[]>([]); paging = new Paging();
  ngOnInit() { this.load(); }
  async load() { this.rows.set(this.paging.take(await this.api.get('/drafts', { status: this.status(), ...this.paging.params() }))); }
  open(d: any) { this.tabs.go(draftUrl(d.id)); }
  newOne() { this.tabs.go(journalUrl()); }
}
