import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { Ui } from '../core/ui';
import { money, today } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { openDoc } from '../reports/open-doc';
import { Icon } from '../core/icon';
import { Pager } from '../core/pager';
import { Sliced } from '../purchasing/common';
import { InvoicePicker } from './invoice-picker';
import { CargoCosts } from './cargo-costs';

const STATUS: Record<string, string> = { open: 'مفتوحة', closed: 'مغلقة' };

@Component({
  imports: [Icon, InvoicePicker, CargoCosts, Pager],
  selector: 'cargo-page',
  styles: [`
    .split { display: grid; grid-template-columns: minmax(280px, 1.1fr) minmax(300px, .9fr); gap: 14px; align-items: start; }
    .list, .detail { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
    .list { min-height: 420px; }
    .bar { display: flex; gap: 8px; align-items: center; padding: 10px; border-bottom: 1px solid var(--line-soft); flex-wrap: wrap; }
    .bar .grow { flex: 1; min-width: 160px; }
    table.grid { border: 0; }
    tr.on td { background: var(--row-sel); }
    .detail { padding: 14px; display: flex; flex-direction: column; gap: 12px; }
    .detail h2 { margin: 0; font-size: 18px; }
    .detail .sub { color: var(--ink-2); font-size: 13px; margin-top: 2px; }
    .grid-form { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .grid-form .wide { grid-column: 1 / -1; }
    .f { display: flex; flex-direction: column; gap: 4px; }
    .f label { color: var(--ink-2); font-size: 12px; }
    .linkbox { border: 1px solid var(--line); border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; background: var(--surface); }
    .linkbox b { font-weight: 600; }
    .row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .empty { padding: 28px 16px; text-align: center; color: var(--ink-2); display: flex; flex-direction: column; gap: 8px; align-items: center; }
    .chip.wait { background: var(--accent-soft); color: var(--accent); }
    .costs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .costs div { border: 1px solid var(--line-soft); border-radius: 6px; padding: 8px; background: var(--panel); }
    .costs span { display: block; color: var(--ink-2); font-size: 12px; }
    .costs b { font-size: 15px; }
    .linkbox td.del { width: 34px; text-align: center; padding: 0; }
    .linkbox td.del button { border: 0; background: transparent; color: var(--ink-3); cursor: pointer; width: 30px; height: 30px; border-radius: 6px; display: inline-grid; place-items: center; }
    .linkbox td.del button:hover { background: var(--danger-soft); color: var(--danger); }
    @media (max-width: 960px) { .split, .grid-form { grid-template-columns: 1fr; } }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">الشحنة تجمع فواتيرها (البضاعة والشحن والجمارك …) لعرض تكاليفها. العرض فقط: لا ينشئ قيداً، ولا يحرّك المخزون، ولا يغيّر تكلفة الأصناف.</div>
    <div class="split">
      <section class="list">
        <div class="bar">
          <input class="inp grow" placeholder="بحث بالرقم أو الطرف أو التتبع" [value]="query()" (input)="query.set($any($event.target).value); listPg.paging.reset()" />
          <select class="inp" [value]="statusFilter()" (change)="statusFilter.set($any($event.target).value); listPg.paging.reset(); reload()">
            <option value="">كل الحالات</option>
            @for (s of statuses; track s.id) { <option [value]="s.id">{{ s.label }}</option> }
          </select>
          <button class="btn sm primary" (click)="startNew()"><icon name="plus" />شحنة جديدة</button>
        </div>
        @if (error()) {
          <div class="empty">
            <b>{{ error() }}</b>
            <button class="btn sm primary" (click)="reload()"><icon name="refresh" />إعادة المحاولة</button>
          </div>
        } @else if (loading()) {
          <div class="empty">جارٍ تحميل الشحنات…</div>
        } @else if (!shown().length) {
          <div class="empty">
            <b>لا توجد شحنات{{ statusFilter() || query() ? ' مطابقة' : '' }}</b>
            <span>أنشئ الشحنة من هنا، ثم اخترها من داخل كل فاتورة تخصها.</span>
            <button class="btn sm primary" (click)="startNew()"><icon name="plus" />شحنة جديدة</button>
          </div>
        } @else {
          <div class="grid-wrap" style="max-height:64vh;border:0">
            <table class="grid">
              <thead><tr><th>الرقم</th><th>التاريخ</th><th>{{ partyLabel() }}</th><th>الحالة</th><th class="n">الفواتير</th><th class="n">{{ costsLabel() }}</th></tr></thead>
              <tbody>
                @for (r of listPg.rows(); track r.id) {
                  <tr class="click" [class.on]="selected()?.id === r.id" (click)="select(r)">
                    <td class="num">{{ r.number }}</td>
                    <td class="num">{{ r.date }}</td>
                    <td>{{ r.party_name || '—' }}</td>
                    <td><span class="chip" [class.ok]="r.status === 'closed'" [class.wait]="r.status === 'open'">{{ label(r.status) }}</span></td>
                    <td class="n">{{ r.invoice_count }}</td>
                    <td class="n">{{ m(r.costs_net) }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <pager [paging]="listPg.paging" (changed)="listPg.show()" />
        }
      </section>

      <aside class="detail">
        @if (!creating() && !selected()) {
          <div class="empty">
            <b>اختر شحنة من القائمة</b>
            <span>تعرض فواتير الشحنة وتكاليفها، دون أي أثر محاسبي.</span>
          </div>
        } @else {
          <div>
            <h2>{{ creating() ? 'شحنة جديدة' : 'شحنة ' + (selected()?.number ?? '') }}</h2>
            <div class="sub">{{ direction() === 'sale' ? 'صادرة مع المبيعات' : 'واردة مع المشتريات' }}</div>
          </div>
          <div class="grid-form">
            <div class="f"><label>التاريخ</label><input class="inp num" type="date" [value]="date()" (input)="date.set($any($event.target).value)" /></div>
            <div class="f"><label>الحالة</label>
              <input class="inp" readonly [value]="label(status())" />
            </div>
            <div class="f"><label>الفرع</label>
              <select class="inp" [disabled]="!auth.isOwner()" (change)="branchId.set(+$any($event.target).value || null)">
                <option value="" [selected]="!branchId()">—</option>
                @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branchId()">{{ b.name }}</option> }
              </select>
            </div>
            <div class="f"><label>{{ partyLabel() }}</label>
              <select class="inp" (change)="partyId.set(+$any($event.target).value || null)">
                <option value="" [selected]="!partyId()">—</option>
                @for (p of parties(); track p.id) { <option [value]="p.id" [selected]="p.id === partyId()">{{ p.name }}</option> }
              </select>
            </div>
            <div class="f"><label>الناقل</label><input class="inp" [value]="carrier()" (input)="carrier.set($any($event.target).value)" /></div>
            <div class="f"><label>رقم التتبع</label><input class="inp num" [value]="tracking()" (input)="tracking.set($any($event.target).value)" /></div>
            <div class="f"><label>من</label><input class="inp" [value]="fromPlace()" (input)="fromPlace.set($any($event.target).value)" /></div>
            <div class="f"><label>إلى</label><input class="inp" [value]="toPlace()" (input)="toPlace.set($any($event.target).value)" /></div>
            <div class="f wide"><label>ملاحظات</label><input class="inp" [value]="notes()" (input)="notes.set($any($event.target).value)" /></div>
          </div>
          <div class="row-actions">
            <button class="btn primary" (click)="save()" [disabled]="saving()">{{ creating() ? 'حفظ الشحنة' : 'حفظ التعديل' }}</button>
            @if (!creating() && selected(); as row) {
              @if (row.status === 'open') { <button class="btn" (click)="setStatus('closed')">إغلاق الشحنة</button> }
              @else { <button class="btn" (click)="setStatus('open')">إعادة فتح الشحنة</button> }
              <button class="btn" (click)="remove()"><icon name="trash" />حذف</button>
            }
          </div>

          @if (!creating() && detail(); as d) {
            <div class="linkbox">
              <b>فواتير الشحنة وتكاليفها</b>
              <div class="costs">
                <div><span>{{ costsLabel() }} قبل الضريبة</span><b class="num">{{ m(d.costs_net) }}</b></div>
                <div><span>الضريبة</span><b class="num">{{ m(d.costs_vat) }}</b></div>
                <div><span>الإجمالي مع الضريبة</span><b class="num">{{ m(d.costs_total) }}</b></div>
              </div>
              @if (!d.invoices.length) {
                <div class="sub">لا توجد فواتير في هذه الشحنة بعد. اختر الشحنة من داخل الفاتورة، أو اربط فاتورة محفوظة من هنا.</div>
              } @else {
                <div class="grid-wrap" style="border:0">
                  <table class="grid">
                    <thead><tr><th>الفاتورة</th><th>الرقم</th><th>التاريخ</th><th>{{ partyLabel() }}</th><th class="n">قبل الضريبة</th><th class="n">الضريبة</th><th class="n">الإجمالي</th><th></th></tr></thead>
                    <tbody>
                      @for (i of invPg.rows(); track i.id) {
                        <tr class="click" (click)="openInvoice(i)">
                          <td>{{ i.label }}</td>
                          <td class="num">{{ i.number }}</td>
                          <td class="num">{{ i.date }}</td>
                          <td>{{ i.party_name }}</td>
                          <td class="n">{{ m(i.net) }}</td>
                          <td class="n">{{ m(i.vat) }}</td>
                          <td class="n"><b>{{ m(i.total) }}</b></td>
                          <td class="del">@if (d.status === 'open') { <button title="إخراج من الشحنة" (click)="$event.stopPropagation(); unlink(i)" aria-label="إخراج من الشحنة"><icon name="x" /></button> }</td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
                <pager [paging]="invPg.paging" (changed)="invPg.show()" />
              }
              <div class="row-actions">
                @if (d.status === 'closed') {
                  <span class="sub">الشحنة مغلقة: اكتملت تكاليفها. أعد فتحها لربط فاتورة أو إخراجها.</span>
                } @else {
                  <button class="btn sm primary" (click)="picking.set(true)"><icon name="plus" />ربط فاتورة</button>
                }
                @if (direction() === 'purchase' && d.invoices.length) {
                  <button class="btn sm" (click)="costing.set(true)"><icon name="scale" />التكاليف</button>
                }
              </div>
            </div>
          }
        }
      </aside>
    </div>
  </div></div>

  @if (picking() && selected(); as row) {
    <invoice-picker [shipmentId]="row.id" [shipmentNumber]="row.number" [direction]="direction()"
      (linked)="afterLink($event)" (closed)="picking.set(false)" />
  }
  @if (costing() && selected(); as row) {
    <cargo-costs [shipmentId]="row.id" [shipmentNumber]="row.number" (closed)="costing.set(false)" />
  }`,
})
export class CargoPage implements OnInit {
  direction = input.required<'sale' | 'purchase'>();
  create = input(false);
  focusId = input<number | null>(null);
  tabId = input.required<number>();

  private api = inject(Api);
  auth = inject(Auth);
  lk = inject(Lookups);
  private ui = inject(Ui);
  private tabs = inject(Tabs);

  statuses = Object.entries(STATUS).map(([id, label]) => ({ id, label }));
  loading = signal(true);
  saving = signal(false);
  creating = signal(false);
  rows = signal<any[]>([]);
  parties = signal<any[]>([]);
  selected = signal<any>(null);
  detail = signal<any>(null);
  // the list and the chosen shipment's invoices a page at a time
  listPg = new Sliced(() => this.shown()); invPg = new Sliced(() => this.detail()?.invoices);
  query = signal('');
  statusFilter = signal('');
  date = signal(today());
  status = signal('open');
  branchId = signal<number | null>(null);
  partyId = signal<number | null>(null);
  carrier = signal('');
  tracking = signal('');
  fromPlace = signal('');
  toPlace = signal('');
  notes = signal('');
  error = signal('');
  picking = signal(false);
  costing = signal(false);
  private booted = signal(false);
  private loadingRows = false;

  // Returning to this tab refreshes the list. reload() reads and writes the same
  // signals, so it runs untracked: tracking it makes every load schedule another.
  constructor() {
    effect(() => {
      const active = this.tabs.activeId();
      untracked(() => {
        if (!this.booted() || active !== this.tabId()) return;
        void this.reload();
      });
    });
  }

  m = money;
  costsLabel = computed(() => this.direction() === 'sale' ? 'إجمالي المبيعات' : 'التكاليف');
  partyLabel = computed(() => this.direction() === 'sale' ? 'العميل' : 'المورد');
  shown = computed(() => {
    const q = this.query().trim();
    if (!q) return this.rows();
    return this.rows().filter((r) => `${r.number} ${r.party_name ?? ''} ${r.carrier ?? ''} ${r.tracking_no ?? ''}`.includes(q));
  });

  label(status: string) { return STATUS[status] ?? status; }
  invoiceTitle(kind: string) {
    return ({ sale: 'فاتورة مبيعات', sale_return: 'مرتجع مبيعات', purchase: 'فاتورة مشتريات', purchase_return: 'مرتجع مشتريات' } as Record<string, string>)[kind] ?? 'فاتورة';
  }

  // The list loads on its own. A failure in the lookups or the party list used to
  // abort this method before reload() ran, which left the spinner up for good.
  async ngOnInit() {
    if (!this.focusId()) this.tabs.setTitle(this.tabId(), this.direction() === 'sale' ? 'شحنات المبيعات' : 'شحنات المشتريات');
    await this.reload();
    const focus = this.focusId();
    const row = focus ? this.rows().find((r) => r.id === focus) : null;
    if (row) this.select(row);
    else if (this.create()) this.startNew();
    this.booted.set(true);
    await this.lk.load().catch(() => {});
    if (!this.branchId()) this.branchId.set(this.auth.user()?.branch_id ?? this.lk.branches()[0]?.id ?? null);
    this.parties.set(await this.api.get('/parties', { kind: this.direction() === 'sale' ? 'customer' : 'supplier' }, { quiet: true }).catch(() => []));
  }

  // One reload at a time, and it always ends: rows, the empty state, or an error with retry.
  async reload() {
    if (this.loadingRows) return;
    this.loadingRows = true;
    if (!this.rows().length) this.loading.set(true);
    try {
      this.rows.set(await this.api.get('/cargo', { direction: this.direction(), status: this.statusFilter() || undefined }, { quiet: true }));
      this.error.set('');
      const current = this.selected();
      if (current?.id) {
        this.selected.set(this.rows().find((r) => r.id === current.id) ?? null);
        await this.loadDetail();
      }
    } catch (e: any) {
      this.error.set(e?.message ?? 'تعذر تحميل الشحنات');
    } finally {
      this.loading.set(false);
      this.loadingRows = false;
    }
  }

  select(row: any) {
    this.creating.set(false);
    this.selected.set(row);
    this.date.set(row.date);
    this.status.set(row.status);
    this.branchId.set(row.branch_id);
    this.partyId.set(row.party_id);
    this.carrier.set(row.carrier ?? '');
    this.tracking.set(row.tracking_no ?? '');
    this.fromPlace.set(row.from_place ?? '');
    this.toPlace.set(row.to_place ?? '');
    this.notes.set(row.notes ?? '');
    this.picking.set(false);
    this.costing.set(false);
    void this.loadDetail();
  }

  async loadDetail() {
    const id = this.selected()?.id;
    if (!id) { this.detail.set(null); return; }
    const d = await this.api.get(`/cargo/${id}`);
    if (this.selected()?.id === id) this.detail.set(d);
  }

  startNew() {
    this.creating.set(true);
    this.selected.set(null);
    this.detail.set(null);
    this.date.set(today());
    this.status.set('open');
    this.partyId.set(null);
    this.carrier.set('');
    this.tracking.set('');
    this.fromPlace.set('');
    this.toPlace.set('');
    this.notes.set('');
  }

  private body() {
    return {
      date: this.date(), party_id: this.partyId(), branch_id: this.branchId(),
      carrier: this.carrier(), tracking_no: this.tracking(), from_place: this.fromPlace(), to_place: this.toPlace(), notes: this.notes(),
    };
  }

  async save() {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      const saved = this.creating()
        ? await this.api.post('/cargo', { direction: this.direction(), ...this.body() })
        : await this.api.patch(`/cargo/${this.selected().id}`, this.body());
      this.ui.toast(this.creating() ? `حُفظت الشحنة ${saved.number} دون قيد محاسبي` : 'حُفظ تعديل الشحنة', 'ok');
      this.creating.set(false);
      await this.reload();
      const row = this.rows().find((r) => r.id === saved.id);
      if (row) this.select(row);
    } catch { /* toast already shown */ } finally { this.saving.set(false); }
  }

  // Closing says all the shipment's costs are in; it then takes no more invoices until reopened.
  async setStatus(status: 'open' | 'closed') {
    const row = this.selected();
    if (!row) return;
    if (status === 'closed' && !(await this.ui.confirm('إغلاق الشحنة', `تُغلق شحنة رقم ${row.number} بتكاليفها الحالية، ولا تُضاف إليها فواتير حتى يُعاد فتحها.`, 'إغلاق'))) return;
    try {
      await this.api.patch(`/cargo/${row.id}`, { status });
      this.ui.toast(status === 'closed' ? `أُغلقت الشحنة ${row.number}` : `أُعيد فتح الشحنة ${row.number}`, 'ok');
      await this.reload();
      const next = this.rows().find((r) => r.id === row.id);
      if (next) this.select(next);
    } catch { /* toast already shown */ }
  }

  async afterLink(count: number) {
    this.picking.set(false);
    this.ui.toast(`رُبطت ${count === 1 ? 'فاتورة واحدة' : count + ' فواتير'} بالشحنة دون قيد محاسبي`, 'ok');
    await this.reload();
  }

  async unlink(invoice: any) {
    const row = this.selected();
    if (!row) return;
    if (!(await this.ui.confirm('إخراج من الشحنة', `تبقى ${invoice.label} رقم ${invoice.number} والشحنة كما هما. تُخرج الفاتورة من تكاليف الشحنة فقط.`, 'إخراج'))) return;
    try {
      await this.api.post(`/cargo/${row.id}/unlink`, { invoice_id: invoice.id });
      this.ui.toast('أُخرجت الفاتورة من الشحنة', 'ok');
      await this.reload();
    } catch { /* toast already shown */ }
  }

  openInvoice(invoice: any) { openDoc(this.tabs, 'invoice', invoice.kind, invoice.number); }

  async remove() {
    const row = this.selected();
    if (!row) return;
    if (!(await this.ui.confirm('حذف الشحنة', `تُحذف شحنة رقم ${row.number} ويُفك ربط فواتيرها. الفواتير والقيود لا تتأثر.`, 'حذف', true))) return;
    await this.api.del(`/cargo/${row.id}`);
    this.selected.set(null);
    this.detail.set(null);
    this.creating.set(false);
    this.ui.toast('حُذفت الشحنة', 'ok');
    await this.reload();
  }
}
