import { Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { money } from '../core/fmt';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

// Picks the invoices a shipment should carry. An invoice already on another open
// shipment is shown with that shipment's number, because choosing it moves it here.
@Component({
  selector: 'invoice-picker',
  imports: [Icon, Pager],
  styles: [`
    .filters { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
    .filters .grow { flex: 1; min-width: 180px; }
    tr.on td { background: var(--row-sel); }
    td.pick { width: 36px; text-align: center; }
    .moved { color: var(--ink-2); font-size: 12px; }
    .count { color: var(--ink-2); font-size: 13px; margin-inline-end: auto; }
  `],
  template: `
  <div class="overlay" (click)="closed.emit()">
    <div class="dialog" style="width:min(1000px,100%)" (click)="$event.stopPropagation()" (keydown.escape)="closed.emit(); $event.stopPropagation()">
      <header><span>ربط فاتورة بالشحنة {{ shipmentNumber() }}</span><button class="x" (click)="closed.emit()" aria-label="إغلاق"><icon name="x" /></button></header>
      <div class="body">
        <div class="banner info">اختيار الفاتورة يضمها إلى تكاليف هذه الشحنة فقط: لا قيد محاسبي، ولا حركة مخزون، ولا تغيير في الفاتورة نفسها.</div>
        <div class="filters">
          <input class="inp grow" placeholder="رقم أو طرف أو مرجع…" [value]="q()" (input)="q.set($any($event.target).value)" (keydown.enter)="load()" autofocus />
          <select class="inp" [value]="kind()" (change)="kind.set($any($event.target).value); load()">
            <option value="">كل الأنواع</option>
            @for (k of kinds(); track k.id) { <option [value]="k.id">{{ k.label }}</option> }
          </select>
          <select class="inp" [value]="partyId() ?? ''" (change)="partyId.set(+$any($event.target).value || null); load()">
            <option value="">كل الأطراف</option>
            @for (p of parties(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }
          </select>
          <label>من <input class="inp num" type="date" [value]="from()" (change)="from.set($any($event.target).value); load()" /></label>
          <label>إلى <input class="inp num" type="date" [value]="to()" (change)="to.set($any($event.target).value); load()" /></label>
          <label><input type="checkbox" [checked]="freeOnly()" (change)="freeOnly.set($any($event.target).checked); paging.reset(); showPage()" /> غير المرتبطة بشحنة</label>
          <button class="btn sm" (click)="load()"><icon name="search" />بحث</button>
        </div>
        @if (loading()) {
          <div class="muted" style="padding:20px;text-align:center">جارٍ البحث…</div>
        } @else if (error()) {
          <div class="banner bad">{{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div>
        } @else {
          <div class="grid-wrap" style="max-height:52vh">
            <table class="grid">
              <thead><tr>
                <th class="pick"><input type="checkbox" [checked]="allPicked()" (change)="toggleAll($any($event.target).checked)" aria-label="تحديد الكل" /></th>
                <th>الفاتورة</th><th>الرقم</th><th>التاريخ</th><th>{{ partyLabel() }}</th>
                <th class="n">قبل الضريبة</th><th class="n">الضريبة</th><th class="n">الإجمالي</th><th>الشحنة الحالية</th>
              </tr></thead>
              <tbody>
                @for (r of pageRows(); track r.id) {
                  <tr class="click" [class.on]="chosen().has(r.id)" (click)="toggle(r)">
                    <td class="pick"><input type="checkbox" [checked]="chosen().has(r.id)" (click)="$event.stopPropagation(); toggle(r)" [attr.aria-label]="r.label + ' ' + r.number" /></td>
                    <td>{{ r.label }}</td>
                    <td class="num">{{ r.number }}</td>
                    <td class="num">{{ r.date }}</td>
                    <td>{{ r.party_name }}</td>
                    <td class="n">{{ m(r.net) }}</td>
                    <td class="n">{{ m(r.vat) }}</td>
                    <td class="n"><b>{{ m(r.total) }}</b></td>
                    <td>@if (r.shipment_number) { <span class="moved">تنتقل من الشحنة {{ r.shipment_number }}</span> } @else { — }</td>
                  </tr>
                } @empty {
                  <tr><td colspan="9" class="muted">لا توجد فواتير مطابقة في هذه الفترة</td></tr>
                }
              </tbody>
            </table>
          </div>
          <pager [paging]="paging" (changed)="showPage()" />
        }
      </div>
      <footer>
        <span class="count">{{ chosen().size }} محددة</span>
        <button class="btn primary" [disabled]="!chosen().size || saving()" (click)="confirm()"><icon name="plus" />ربط المحدد</button>
        <button class="btn" (click)="closed.emit()">إلغاء</button>
      </footer>
    </div>
  </div>`,
})
export class InvoicePicker implements OnInit {
  shipmentId = input.required<number>();
  shipmentNumber = input<number | string>('');
  direction = input.required<'sale' | 'purchase'>();
  linked = output<number>();
  closed = output<void>();

  private api = inject(Api);
  lk = inject(Lookups);

  m = money;
  loading = signal(true);
  saving = signal(false);
  error = signal('');
  rows = signal<any[]>([]);
  parties = signal<any[]>([]);
  chosen = signal(new Set<number>());
  q = signal('');
  kind = signal('');
  partyId = signal<number | null>(null);
  from = signal('');
  to = signal('');
  freeOnly = signal(false);

  partyLabel = computed(() => this.direction() === 'sale' ? 'العميل' : 'المورد');
  kinds = computed(() => this.direction() === 'sale'
    ? [{ id: 'sale', label: 'فاتورة مبيعات' }, { id: 'sale_return', label: 'مرتجع مبيعات' }]
    : [{ id: 'purchase', label: 'فاتورة مشتريات' }, { id: 'purchase_return', label: 'مرتجع مشتريات' }]);
  shown = computed(() => this.freeOnly() ? this.rows().filter((r) => !r.shipment_id) : this.rows());
  // the matching invoices are shown a page at a time; «تحديد الكل» still covers every match, not only this page
  paging = new Paging(); pageRows = signal<any[]>([]);
  showPage() { this.pageRows.set(this.paging.slice(this.shown())); }
  allPicked = computed(() => {
    const rows = this.shown();
    return rows.length > 0 && rows.every((r) => this.chosen().has(r.id));
  });

  async ngOnInit() {
    this.parties.set(await this.api.get('/parties', { kind: this.direction() === 'sale' ? 'customer' : 'supplier' }, { quiet: true }).catch(() => []));
    await this.load();
  }

  // Changing two filters in a row sends two searches. Only the newest may answer.
  private seq = 0;

  async load() {
    const mine = ++this.seq;
    this.loading.set(true);
    this.error.set('');
    try {
      const rows = await this.api.get(`/cargo/${this.shipmentId()}/candidates`, {
        q: this.q().trim() || undefined, kind: this.kind() || undefined,
        party_id: this.partyId() ?? undefined, from: this.from() || undefined, to: this.to() || undefined,
      }, { quiet: true });
      if (mine !== this.seq) return;
      this.rows.set(rows); this.paging.reset(); this.showPage();
    } catch (e: any) {
      if (mine !== this.seq) return;
      this.rows.set([]); this.showPage();
      this.error.set(e?.message ?? 'تعذر تحميل الفواتير');
    } finally { if (mine === this.seq) this.loading.set(false); }
  }

  toggle(row: any) {
    const next = new Set(this.chosen());
    if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
    this.chosen.set(next);
  }

  toggleAll(on: boolean) {
    const next = new Set(this.chosen());
    for (const row of this.shown()) { if (on) next.add(row.id); else next.delete(row.id); }
    this.chosen.set(next);
  }

  async confirm() {
    if (this.saving() || !this.chosen().size) return;
    this.saving.set(true);
    try {
      await this.api.post(`/cargo/${this.shipmentId()}/link`, { invoice_ids: [...this.chosen()] });
      this.linked.emit(this.chosen().size);
    } catch { /* toast already shown */ } finally { this.saving.set(false); }
  }
}
