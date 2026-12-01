import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { Tabs } from '../shell/tabs';
import { Lookups } from '../core/lookups';
import { SearchPick, type PickOption } from '../sales/search-pick';

// «أرصدة إفتتاحية», 2026-11-22: Qoyod's opening-balance journey, step for step (المحاسبة › أرصدة إفتتاحية).
//   1. «اختر نوع القيد»: الحسابات، المنتجات والتكاليف، الأصول الثابتة، العملاء، الموردين.
//   2. One form per kind: التاريخ، الوصف، حساب الرصيد الإفتتاحي (equity only), then the grid, «إضافة المزيد» and «متابعة».
//      «متابعة» posts at once (no preview step, as in Qoyod) and opens the entry it made.
// The maths follows Qoyod as tested on its training account (entry 396, «QA1122»):
//   • accounts: one signed balance per account; a positive amount sits on the account's normal side, a negative one on the
//     other side, and the offset account takes the difference;
//   • customers and suppliers: every party listed, with a balance box each;
//   • products: location, product, average cost, quantity → inventory at cost.
// One deliberate difference: a customer's or supplier's balance becomes an open invoice (collectable, aged), not a lump.
// The engine is the onboarding import (trader/onboarding.ts), so typing and Excel post the same way.

type Kind = 'accounts' | 'products' | 'fixed-assets' | 'customers' | 'vendors';
const ENGINE: Record<Kind, string> = { accounts: 'opening_accounts', products: 'opening_stock', 'fixed-assets': '', customers: 'opening_customers', vendors: 'opening_suppliers' };
const TITLE: Record<Kind, string> = { accounts: 'الحسابات', products: 'المنتجات والتكاليف', 'fixed-assets': 'الأصول الثابتة', customers: 'العملاء', vendors: 'الموردين' };
const IMPORT: Record<Kind, string> = { accounts: 'للحسابات', products: 'للمنتجات', 'fixed-assets': 'للأصول الثابتة', customers: 'للعملاء', vendors: 'للموردين' };

type Row = { ref: number | null; wh: number | null; amount: string; qty: string; err?: string };

const STYLES = `
  .bar { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; margin-bottom: 12px; }
  .sheet { background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius-lg); box-shadow: var(--shadow-sm); overflow: hidden; }
  .sheet > h2 { margin: 0; padding: 14px 20px; font-size: 18px; border-bottom: 1px solid var(--line-soft); background: var(--accent-soft); color: var(--accent); }
  .sheet-body { padding: 20px; }
  .pick-title { text-align: center; font-size: 20px; margin: 10px 0 16px; }
  .cards { display: grid; grid-template-columns: repeat(3, 150px); gap: 10px; justify-content: center; }
  .cards.two { grid-template-columns: repeat(2, 150px); margin-top: 10px; }
  .card { height: 130px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
    cursor: pointer; font: inherit; color: var(--ink); text-decoration: none; transition: border-color .15s, background .15s; }
  .card icon { color: var(--accent); }
  .card:hover, .card:focus-visible { border-color: var(--accent); background: var(--accent-soft); outline: none; }
  .card small { font-size: 11px; color: var(--ink-3); }
  .form { display: grid; grid-template-columns: 180px minmax(0, 360px); gap: 12px 16px; align-items: center; padding-bottom: 18px; border-bottom: 1px solid var(--line-soft); margin-bottom: 18px; }
  .form label { color: var(--ink-2); }
  .grid td { vertical-align: top; }
  .grid td.who { min-width: 260px; }
  .grid td .err { color: var(--tone-bad-fg, #a12a2a); font-size: 12px; margin-top: 3px; }
  .grid td .side { font-size: 11.5px; color: var(--ink-3); margin-top: 3px; }
  tr.bad td { background: var(--tone-bad-bg, #fdecec); }
  .foot { display: flex; justify-content: space-between; align-items: center; margin-top: 16px; gap: 12px; flex-wrap: wrap; }
  .tot { color: var(--ink-2); font-size: 13px; } .tot b { color: var(--ink); }
  .imp { border: 1px dashed var(--line); border-radius: var(--radius); padding: 12px 14px; margin-bottom: 16px; display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  @media (max-width: 640px) { .cards, .cards.two { grid-template-columns: repeat(2, 1fr); } .form { grid-template-columns: 1fr; } }
`;

// ---------------------------------------------------------------- step 1: اختر نوع القيد

@Component({
  selector: 'opening-chooser',
  imports: [Icon],
  styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="bar">
      <button class="btn" (click)="tabs.go('accounting/journal')"><icon name="plus" />إنشاء قيد يدوي</button>
    </div>
    <div class="sheet">
      <h2>يرجى الاختيار</h2>
      <div class="sheet-body">
        <div class="pick-title">اختر نوع القيد</div>
        <div class="cards">
          <a class="card" href="/accounting/opening-balances/accounts" (click)="go($event, 'accounts')"><icon name="chart-column" [size]="44" />الحسابات</a>
          <a class="card" href="/accounting/opening-balances/products" (click)="go($event, 'products')"><icon name="package" [size]="44" />المنتجات والتكاليف</a>
          @if (auth.user()?.is_platform_admin) {
            <a class="card" href="/accounting/opening-balances/fixed-assets" (click)="go($event, 'fixed-assets')"><icon name="landmark" [size]="44" />الأصول الثابتة<small>قيد التطوير</small></a>
          }
        </div>
        <div class="cards two">
          <a class="card" href="/accounting/opening-balances/customers" (click)="go($event, 'customers')"><icon name="users" [size]="44" />العملاء</a>
          <a class="card" href="/accounting/opening-balances/vendors" (click)="go($event, 'vendors')"><icon name="building-2" [size]="44" />الموردين</a>
        </div>
      </div>
    </div>
  </div></div>`,
})
export class OpeningChooser {
  tabId = input.required<number>();
  tabs = inject(Tabs); auth = inject(Auth);
  go(e: MouseEvent, k: Kind) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); this.tabs.go(`accounting/opening-balances/${k}`);
  }
}

// ---------------------------------------------------------------- step 2: the form for one kind

@Component({
  selector: 'opening-form',
  imports: [Icon, SearchPick],
  styles: [STYLES],
  template: `
  <div class="win"><div class="win-body">
    <div class="bar">
      @if (engine()) { <button class="btn" (click)="importOpen.set(!importOpen())"><icon name="file-spreadsheet" />استيراد الأرصدة الافتتاحية {{ importLabel() }}</button> }
      <button class="btn" (click)="tabs.go('accounting/opening-balances')"><icon name="plus" />أرصدة إفتتاحية</button>
      <button class="btn" (click)="tabs.go('accounting/journal')"><icon name="plus" />إنشاء قيد يدوي</button>
    </div>
    @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
    <div class="sheet">
      <h2>{{ title() }}</h2>
      <div class="sheet-body">
        @if (!engine()) {
          <div class="muted">سجل الأصول الثابتة قيد التطوير. إلى أن يكتمل: أدخل تكلفة الأصل ومجمع إهلاكه من بطاقة «الحسابات».</div>
        } @else if (meta(); as m) {
          @if (!m.chart_ready) {
            <div class="muted">طبّق دليل الحسابات أولًا من «تهيئة الشركة».</div>
          } @else {
            @if (importOpen()) {
              <div class="imp">
                <button class="btn" (click)="download()"><icon name="download" />تحميل القالب</button>
                <input type="file" accept=".xlsx" (change)="choose($event)" />
                <button class="btn primary" [disabled]="!file() || busy()" (click)="upload()">رفع الملف</button>
                <span class="muted" style="font-size:12.5px">نفس التاريخ والوصف وحساب الرصيد الإفتتاحي أدناه.</span>
              </div>
            }
            <div class="form">
              <label for="ob-date">التاريخ</label><input id="ob-date" class="inp" type="date" [value]="date()" (change)="date.set(val($event))" />
              <label for="ob-desc">الوصف</label><input id="ob-desc" class="inp" [value]="desc()" (input)="desc.set(val($event))" />
              <label>حساب الرصيد الإفتتاحي</label>
              <search-pick [options]="offsetOptions()" [value]="offset()" placeholder="اختر حساب حقوق الملكية" (picked)="offset.set($event)" />
            </div>

            <div class="grid-wrap"><table class="grid"><thead><tr>
              @switch (kind()) {
                @case ('accounts') { <th>اسم الحساب</th><th class="n">الرصيد الافتتاحي</th> }
                @case ('products') { <th>الموقع</th><th>المنتج</th><th class="n">القيمة المتوسطة</th><th class="n">الكمية</th> }
                @case ('customers') { <th>اسم العميل</th><th class="n">الرصيد الافتتاحي</th> }
                @default { <th>اسم المورد</th><th class="n">الرصيد الافتتاحي</th> }
              }
              <th></th>
            </tr></thead><tbody>
              @for (r of rows(); track $index; let i = $index) {
                <tr [class.bad]="!!r.err">
                  @switch (kind()) {
                    @case ('accounts') {
                      <td class="who"><search-pick [options]="accountOptions()" [value]="r.ref" placeholder="اختر الحساب" (picked)="set(i, { ref: $event })" />
                        @if (r.err) { <div class="err">{{ r.err }}</div> }</td>
                      <td><input class="inp num" inputmode="decimal" [value]="r.amount" (input)="set(i, { amount: val($event) })" />
                        @if (sideOf(r); as s) { <div class="side">{{ s }}</div> }</td>
                    }
                    @case ('products') {
                      <td><select class="inp" (change)="set(i, { wh: +val($event) })">
                        @for (w of lk.warehouses(); track w.id) { <option [value]="w.id" [selected]="w.id === r.wh">{{ w.name }}</option> }</select></td>
                      <td class="who"><search-pick [options]="itemOptions()" [value]="r.ref" placeholder="اختر المنتج" (picked)="set(i, { ref: $event })" />
                        @if (r.err) { <div class="err">{{ r.err }}</div> }</td>
                      <td><input class="inp num" inputmode="decimal" [value]="r.amount" (input)="set(i, { amount: val($event) })" /></td>
                      <td><input class="inp num" inputmode="decimal" [value]="r.qty" (input)="set(i, { qty: val($event) })" /></td>
                    }
                    @default {
                      <td class="who">
                        @if (r.ref && listed().has(i)) { {{ partyName(r.ref) }} }
                        @else { <search-pick [options]="partyOptions()" [value]="r.ref" placeholder="اختر" (picked)="set(i, { ref: $event })" /> }
                        @if (r.err) { <div class="err">{{ r.err }}</div> }</td>
                      <td><input class="inp num" inputmode="decimal" [value]="r.amount" (input)="set(i, { amount: val($event) })" /></td>
                    }
                  }
                  <td>@if (!listed().has(i)) { <button class="btn sm" aria-label="حذف السطر" (click)="drop(i)"><icon name="trash" [size]="15" /></button> }</td>
                </tr>
              }
            </tbody></table></div>

            <div class="foot">
              <button class="btn" (click)="add()"><icon name="plus" />إضافة المزيد</button>
              <span class="tot">{{ filled() }} سطر برصيد @if (kind() !== 'products') { · الإجمالي <b>{{ total() }}</b> }</span>
              <button class="btn primary" [disabled]="busy() || !m.can_post" (click)="submit()">متابعة</button>
            </div>
            @if (!m.can_post) { <div class="muted" style="margin-top:8px">ترحيل الأرصدة الافتتاحية لمدير المنشأة.</div> }
          }
        } @else if (!error()) { <div class="muted" role="status">جارٍ التحميل…</div> }
      </div>
    </div>
  </div></div>`,
})
export class OpeningForm implements OnInit {
  tabId = input.required<number>();
  kindIn = input<string>('accounts');
  api = inject(Api); ui = inject(Ui); tabs = inject(Tabs); lk = inject(Lookups); auth = inject(Auth);
  kind = computed(() => (Object.keys(TITLE).includes(this.kindIn()) ? this.kindIn() : 'accounts') as Kind);
  engine = computed(() => ENGINE[this.kind()]);
  title = computed(() => TITLE[this.kind()]);
  importLabel = computed(() => IMPORT[this.kind()]);
  meta = signal<any>(null); error = signal(''); busy = signal(false); importOpen = signal(false); file = signal<string | null>(null);
  date = signal(''); desc = signal(''); offset = signal<number | null>(null);
  rows = signal<Row[]>([]);
  // rows that list an existing customer or supplier (Qoyod lists them all); they cannot be removed, only left empty
  listed = signal(new Set<number>());
  accounts = signal<any[]>([]); parties = signal<any[]>([]); items = signal<any[]>([]);

  offsetOptions = computed<PickOption[]>(() => (this.meta()?.offsets ?? []).map((a: any) => ({ id: a.id, label: `${a.code} - ${a.name}` })));
  accountOptions = computed<PickOption[]>(() => {
    const skip = new Set<number>(this.meta()?.subledger_ids ?? []);
    return this.accounts().filter((a) => !a.is_group && !a.stop_date && !skip.has(a.id) && a.id !== this.offset())
      .map((a) => ({ id: a.id, label: `${a.code} - ${a.name}` }));
  });
  partyOptions = computed<PickOption[]>(() => this.parties().map((p) => ({ id: p.id, label: p.name, hint: p.reference || undefined })));
  itemOptions = computed<PickOption[]>(() => this.items().filter((it) => it.kind !== 'service').map((it) => ({ id: it.id, label: `${it.name_ar} - ${it.sku}` })));
  filled = computed(() => this.rows().filter((r) => this.hasValue(r)).length);
  total = computed(() => {
    let t = 0;
    for (const r of this.rows()) if (r.ref) t += Number(r.amount.replace(/,/g, '')) || 0;
    return t.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  });

  val(e: Event) { return (e.target as HTMLInputElement).value; }
  partyName(id: number) { return this.parties().find((p) => p.id === id)?.name ?? ''; }
  private hasValue(r: Row) { return !!r.ref && (!!r.amount.trim() || !!r.qty.trim()); }
  private blank(): Row { return { ref: null, wh: this.lk.warehouses()[0]?.id ?? null, amount: '', qty: '' }; }

  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load() }); void this.load(); }

  async load() {
    if (!this.engine()) return;
    try {
      const m = await this.api.get('/opening-balances/meta', {}, { quiet: true });
      this.meta.set(m); this.error.set('');
      if (!this.date()) this.date.set(m.cutover ?? '');
      if (this.offset() === null) this.offset.set(m.offsets.find((a: any) => a.suggested)?.id ?? null);
      const k = this.kind();
      if (k === 'accounts') { this.accounts.set(await this.api.get('/accounts')); this.rows.set([this.blank()]); }
      if (k === 'products') {
        await this.lk.load();
        const r = await this.api.get('/products', { kind: 'fabric', page_size: 1000 });
        this.items.set(Array.isArray(r) ? r : r.rows ?? []); this.rows.set([this.blank()]);
      }
      if (k === 'customers' || k === 'vendors') {
        const ps = (await this.api.get('/parties', { kind: k === 'customers' ? 'customer' : 'supplier' })).filter((p: any) => p.name !== 'عميل عام');
        this.parties.set(ps);
        this.rows.set(ps.map((p: any) => ({ ref: p.id, wh: null, amount: '', qty: '' })));
        this.listed.set(new Set(ps.map((_: any, i: number) => i)));
      }
    } catch (e) { this.error.set((e as Error).message); }
  }

  // a positive balance sits on the account's normal side, a negative one on the other side (Qoyod, entry 396)
  private debitNormal(id: number | null) {
    const a = this.accounts().find((x) => x.id === id);
    if (!a) return true;
    if (a.nature === 'debit') return true;
    if (a.nature === 'credit') return false;
    return a.classification === 'asset' || a.classification === 'expense';
  }
  sideOf(r: Row) {
    const n = Number(r.amount.replace(/,/g, ''));
    if (!r.ref || !n) return '';
    return (n > 0) === this.debitNormal(r.ref) ? 'مدين' : 'دائن';
  }

  set(i: number, patch: Partial<Row>) { this.rows.update((rs) => rs.map((r, n) => (n === i ? { ...r, ...patch, err: undefined } : r))); }
  add() { this.rows.update((rs) => [...rs, this.blank()]); }
  drop(i: number) { this.rows.update((rs) => rs.filter((_, n) => n !== i)); }

  // the engine reads the same columns as the Excel templates (trader/onboarding.ts KINDS)
  private toEngine(r: Row): string[] {
    const amount = r.amount.replace(/,/g, '').trim();
    switch (this.kind()) {
      case 'accounts': {
        const a = this.accounts().find((x) => x.id === r.ref);
        const n = Number(amount);
        const debit = (n > 0) === this.debitNormal(r.ref);
        const abs = amount.replace(/^-/, '');
        return [a?.code ?? '', a?.name ?? '', debit ? abs : '', debit ? '' : abs];
      }
      case 'products': {
        const it = this.items().find((x) => x.id === r.ref);
        const w = this.lk.warehouses().find((x: any) => x.id === r.wh);
        return [it?.sku ?? '', it?.name_ar ?? '', w?.name ?? '', r.qty.replace(/,/g, '').trim(), amount];
      }
      default: {
        const p = this.parties().find((x) => x.id === r.ref);
        return [p?.reference || p?.name || '', p?.name ?? '', '', '', '', amount];
      }
    }
  }

  async submit() {
    if (!this.date()) { this.error.set('حدد التاريخ'); return; }
    if (!this.offset()) { this.error.set('اختر حساب الرصيد الإفتتاحي'); return; }
    const picked = this.rows().map((r, i) => ({ r, i })).filter((x) => this.hasValue(x.r));
    if (!picked.length) { this.error.set('أدخل رصيدًا واحدًا على الأقل'); return; }
    this.busy.set(true); this.error.set('');
    try {
      const r = await this.api.post('/onboarding/entry', {
        kind: this.engine(), rows: picked.map((x) => this.toEngine(x.r)), date: this.date(), offset_account_id: this.offset(), description: this.desc(),
      }, { quiet: true });
      const nums: number[] = r.entry_numbers ?? [];
      this.ui.toast(nums.length ? `رُحّلت الأرصدة الافتتاحية — ${nums.length === 1 ? `القيد ${nums[0]}` : `${nums.length} قيود`}` : 'لا جديد: هذه الأرصدة مُرحّلة سابقًا', nums.length ? 'ok' : 'info');
      if (nums.length === 1) this.tabs.go(`accounting/journal/${nums[0]}`);
      else if (nums.length) this.tabs.go('accounting/entries');
    } catch (e) {
      // the engine names each failing row (row 2 = the first one sent); put the message on that row
      const imp = e instanceof ApiError ? e.details?.import : null;
      if (imp?.results) {
        const byRow = new Map<number, string>();
        for (const x of imp.results) if (x.status === 'error' && x.row >= 2) byRow.set(picked[x.row - 2]?.i ?? -1, x.message);
        this.rows.update((rs) => rs.map((row, n) => ({ ...row, err: byRow.get(n) })));
        const general = imp.results.find((x: any) => x.status === 'error' && x.row < 2);
        this.error.set(general?.message ?? (e as Error).message);
      } else this.error.set((e as Error).message);
    } finally { this.busy.set(false); }
  }

  async download() {
    try {
      const r = await this.api.get('/onboarding/template', { kind: this.engine() });
      const bin = Uint8Array.from(atob(r.data), (ch) => ch.charCodeAt(0));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bin], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      a.download = r.filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
    } catch (e) { this.error.set((e as Error).message); }
  }
  choose(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) { this.file.set(null); return; }
    const rd = new FileReader();
    rd.onload = () => this.file.set(String(rd.result).split(',')[1] ?? null);
    rd.readAsDataURL(f);
  }
  async upload() {
    if (!this.file() || !this.offset() || !this.date()) { this.error.set('حدد التاريخ وحساب الرصيد الإفتتاحي ثم اختر الملف'); return; }
    this.busy.set(true); this.error.set('');
    try {
      const r = await this.api.post('/onboarding/import', { kind: this.engine(), file: this.file(), date: this.date(), offset_account_id: this.offset(), description: this.desc() }, { quiet: true });
      const nums: number[] = r.entry_numbers ?? [];
      this.ui.toast(`استُورد ${r.summary.ok} صف`, 'ok'); this.file.set(null); this.importOpen.set(false);
      if (nums.length === 1) this.tabs.go(`accounting/journal/${nums[0]}`);
    } catch (e) {
      const imp = e instanceof ApiError ? e.details?.import : null;
      const bad = imp?.results?.filter((x: any) => x.status === 'error').slice(0, 5).map((x: any) => `صف ${x.row}: ${x.message}`).join(' · ');
      this.error.set(bad ? `${(e as Error).message} — ${bad}` : (e as Error).message);
    } finally { this.busy.set(false); }
  }
}
