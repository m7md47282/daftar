import { Component, OnInit, inject, input, output, signal } from '@angular/core';
import { Api } from '../core/api';
import { money } from '../core/fmt';
import { Icon } from '../core/icon';

// The shipment's own invoices are the cost sources. Mark which ones are shared
// cost, then compare what each of the six methods would charge each item.
// This screen shows numbers only: it writes no entry and changes no item cost.
@Component({
  selector: 'cargo-costs',
  imports: [Icon],
  styles: [`
    .sources td.role { width: 190px; }
    /* the dialog body is a flex column: its tables must keep their own height */
    .pane > .grid-wrap { flex: 0 0 auto; }
    .pane { display: flex; flex-direction: column; gap: 12px; }
    .pane h4 { margin: 0; font-size: 14px; color: var(--ink-2); }
    .methods { display: flex; gap: 6px; flex-wrap: wrap; }
    .methods button.on { background: var(--accent); color: #fff; border-color: var(--accent); }
    .why { color: var(--danger); font-size: 13px; }
    .plan { color: var(--ink-2); font-size: 13px; }
    input.cell { width: 110px; }
  `],
  template: `
  <div class="overlay" (click)="closed.emit()">
    <div class="dialog" style="width:min(1060px,100%)" (click)="$event.stopPropagation()" (keydown.escape)="closed.emit(); $event.stopPropagation()">
      <header><span>تكاليف الشحنة {{ shipmentNumber() }}</span><button class="x" (click)="closed.emit()" aria-label="إغلاق"><icon name="x" /></button></header>
      <div class="body pane">
        <div class="banner info">عرض فقط: يقارن الطرق الست على فواتير هذه الشحنة. لا ينشئ قيداً، ولا يحرّك المخزون، ولا يغيّر متوسط تكلفة الأصناف.</div>
        @if (loading()) {
          <div class="muted" style="padding:20px;text-align:center">جارٍ حساب التكاليف…</div>
        } @else if (error()) {
          <div class="banner bad">{{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div>
        } @else if (data(); as d) {
          <h4>مصادر التكلفة</h4>
          <div class="grid-wrap" style="border:0">
            <table class="grid sources">
              <thead><tr><th>الفاتورة</th><th>الرقم</th><th>التاريخ</th><th>المورد</th><th class="n">قبل الضريبة</th><th class="role">الدور</th></tr></thead>
              <tbody>
                @for (s of d.sources; track s.id) {
                  <tr>
                    <td>{{ s.label }}</td>
                    <td class="num">{{ s.number }}</td>
                    <td class="num">{{ s.date }}</td>
                    <td>{{ s.party_name }}</td>
                    <td class="n">{{ m(s.net) }}</td>
                    <td class="role">
                      <select class="inp" [value]="s.role" (change)="setRole(s.id, $any($event.target).value)">
                        <option value="goods">بضاعة — تكلفة مباشرة</option>
                        <option value="shared">تكلفة مشتركة</option>
                      </select>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <div class="banner">التكلفة المشتركة الموزَّعة: <b class="num">{{ m(d.shared) }}</b></div>

          <h4>المستفيدون</h4>
          <div class="grid-wrap" style="border:0">
            <table class="grid">
              <thead><tr><th>الصنف</th><th class="n">الكمية</th><th class="n">التكلفة المباشرة</th><th class="n">سعر البيع المرجعي</th><th class="n">الحصة اليدوية</th></tr></thead>
              <tbody>
                @for (i of d.items; track i.item_id) {
                  <tr>
                    <td>{{ i.item_code }} — {{ i.item_name }}</td>
                    <td class="n">{{ i.measure }}</td>
                    <td class="n">{{ m(i.direct) }}</td>
                    <td class="n"><input class="inp num cell" [value]="revenue()[i.item_id] ?? ''" (change)="setRevenue(i.item_id, $any($event.target).value)" placeholder="0.00" /></td>
                    <td class="n"><input class="inp num cell" [value]="manual()[i.item_id] ?? ''" (change)="setManual(i.item_id, $any($event.target).value)" placeholder="0.00" /></td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <div class="plan">القدرة على التحمل وتوحيد الهامش يحتاجان سعر بيع مرجعياً لكل صنف. التوزيع اليدوي يحتاج حصصاً مجموعها يساوي التكلفة المشتركة.</div>

          <h4>الطرق</h4>
          <div class="methods">
            @for (mm of d.methods; track mm.id) {
              <button class="btn sm" [class.on]="method() === mm.id" (click)="method.set(mm.id)">{{ mm.label }}</button>
            }
          </div>
          @if (current(); as mm) {
            @if (mm.planning_only) { <div class="plan">التصريف المتوقع تخطيط: يبيّن فجوة التصريف ولا يُحمَّل على تكلفة المخزون.</div> }
            @if (mm.reason) { <div class="why">{{ mm.reason }}</div> }
            @else {
              <div class="grid-wrap" style="border:0">
                <table class="grid">
                  <thead><tr><th>الصنف</th><th class="n">الحصة</th><th class="n">التكلفة بعد التحميل</th><th class="n">تكلفة الوحدة</th></tr></thead>
                  <tbody>
                    @for (row of mm.shares; track row.item_id) {
                      <tr>
                        <td>{{ nameOf(row.item_id) }}</td>
                        <td class="n">{{ m(row.share) }}</td>
                        <td class="n"><b>{{ m(row.landed) }}</b></td>
                        <td class="n">{{ row.unit_cost_exact ?? '—' }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          }
        }
      </div>
      <footer>
        <button class="btn" (click)="load()"><icon name="refresh" />تحديث الحساب</button>
        <button class="btn" (click)="closed.emit()">إغلاق</button>
      </footer>
    </div>
  </div>`,
})
export class CargoCosts implements OnInit {
  shipmentId = input.required<number>();
  shipmentNumber = input<number | string>('');
  closed = output<void>();

  private api = inject(Api);
  m = money;
  loading = signal(true);
  error = signal('');
  data = signal<any>(null);
  method = signal('financial');
  sharedIds = signal(new Set<number>());
  revenue = signal<Record<number, string>>({});
  manual = signal<Record<number, string>>({});

  current = () => this.data()?.methods.find((x: any) => x.id === this.method()) ?? null;
  nameOf = (id: number) => {
    const row = this.data()?.items.find((i: any) => i.item_id === id);
    return row ? `${row.item_code} — ${row.item_name}` : String(id);
  };

  ngOnInit() { void this.load(); }

  // Editing several cells sends several requests. Only the newest one may answer,
  // otherwise a slower earlier reply overwrites the shares with stale numbers.
  private seq = 0;

  async load() {
    const mine = ++this.seq;
    this.loading.set(true);
    this.error.set('');
    try {
      const row = await this.api.post(`/cargo/${this.shipmentId()}/costs`, {
        shared_invoice_ids: [...this.sharedIds()],
        revenue: Object.entries(this.revenue()).filter(([, v]) => v.trim()).map(([item_id, amount]) => ({ item_id: +item_id, amount })),
        manual: Object.fromEntries(Object.entries(this.manual()).filter(([, v]) => v.trim())),
      }, { quiet: true });
      if (mine !== this.seq) return;
      this.data.set(row);
    } catch (e: any) {
      if (mine !== this.seq) return;
      this.data.set(null);
      this.error.set(e?.message ?? 'تعذر حساب تكاليف الشحنة');
    } finally { if (mine === this.seq) this.loading.set(false); }
  }

  setRole(invoiceId: number, role: string) {
    const next = new Set(this.sharedIds());
    if (role === 'shared') next.add(invoiceId); else next.delete(invoiceId);
    this.sharedIds.set(next);
    void this.load();
  }

  setRevenue(itemId: number, value: string) {
    this.revenue.set({ ...this.revenue(), [itemId]: value });
    void this.load();
  }

  setManual(itemId: number, value: string) {
    this.manual.set({ ...this.manual(), [itemId]: value });
    void this.load();
  }
}
