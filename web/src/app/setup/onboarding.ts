import { Component, OnInit, computed, effect, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Pager, Paging } from '../core/pager';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { Tabs } from '../shell/tabs';
import { Lookups } from '../core/lookups';
import { today } from '../core/fmt';

// تهيئة الشركة (2026-11-20, docs/workflows/onboarding.md): what the company still needs, a quick start for a business
// starting fresh, and the Excel path for one that brings its data — download the template, fill it, check it (a dry run
// shows every row and the entries it would post), then import it all at once.

type Step = { key: string; group: string; title: string; hint: string; done: boolean; link?: string; import?: string };

@Component({
  selector: 'onboarding-screen',
  imports: [Icon, Pager],
  styles: [`
    .lead { color: var(--ink-3); margin: 2px 0 14px; max-width: 900px; }
    .paths { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .panel { border: 1px solid var(--line); border-radius: 6px; background: var(--paper, #fff); padding: 14px 16px; }
    .panel h3 { margin: 0 0 6px; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .steps { list-style: none; margin: 8px 0 0; padding: 0; }
    .steps li { display: flex; align-items: center; gap: 10px; padding: 7px 0; border-top: 1px dashed var(--line); }
    .steps li:first-child { border-top: 0; }
    .tick { width: 22px; height: 22px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; flex: none; border: 1.5px solid var(--line); color: var(--ink-3); font-size: 12px; }
    .tick.on { background: var(--accent); border-color: var(--accent); color: #fff; }
    .steps .t { flex: 1; min-width: 0; } .steps .t b { display: block; font-weight: 500; } .steps .t span { color: var(--ink-3); font-size: 12.5px; }
    .fields { display: flex; gap: 12px; flex-wrap: wrap; align-items: end; margin: 8px 0; }
    .f { display: flex; flex-direction: column; gap: 4px; } .f label { font-size: 12.5px; color: var(--ink-3); }
    .imp { margin-top: 18px; }
    .sum { display: flex; gap: 14px; flex-wrap: wrap; margin: 10px 0; font-size: 13px; }
    .sum b { font-weight: 600; }
    tr.error td { background: var(--tone-bad-bg, #fdecec); } tr.skipped td { color: var(--ink-3); }
    .chip { font-size: 11.5px; padding: 1px 8px; border-radius: 10px; background: var(--ro); }
    .chip.ok { background: var(--tone-ok-bg, #e6f4ef); color: var(--tone-ok-fg, #0e6b5e); } .chip.bad { background: var(--tone-bad-bg, #fdecec); color: var(--tone-bad-fg, #a12a2a); }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="head"><h1>تهيئة الشركة</h1></div>
    <div class="lead">قائمة بما تحتاجه الشركة قبل العمل. الأرصدة الافتتاحية تُكتب على الشاشة كما في قيود: التاريخ، والوصف، وحساب حقوق الملكية الذي يأخذ الفرق، ثم الأسطر. الفحص يعرض القيد قبل أن يُكتب شيء، والاعتماد يرحّله. Excel يبقى لنفس الرحلة دفعة واحدة. الأصول الثابتة تُدخل من أرصدة الحسابات: تكلفة الأصل مدينًا ومجمع الاستهلاك دائنًا.</div>
    @if (error()) { <div class="banner bad" role="alert">{{ error() }}</div> }
    @if (st(); as s) {
      <div class="paths">
        <div class="panel">
          <h3><icon name="settings" />التأسيس</h3>
          <ul class="steps">
            @for (x of group('setup'); track x.key) {
              <li><span class="tick" [class.on]="x.done">@if (x.done) { ✓ }</span><span class="t"><b>{{ x.title }}</b><span>{{ x.hint }}</span></span>
                @if (x.link) { <button class="btn sm" (click)="tabs.go(x.link)">فتح</button> }</li>
            }
          </ul>
          @if (!s.chart_ready || !s.has_year || !s.has_taxes) {
            @if (auth.isOwner()) {
              <div class="fields">
                <div class="f"><label>تاريخ بدء العمل على النظام</label><input class="inp" type="date" [value]="start()" (change)="start.set(v($event))" /></div>
                @if (!s.chart_ready) { <label><input type="checkbox" [checked]="accept()" (change)="accept.set($any($event.target).checked)" /> أقر بسياسة عرض القوائم في قالب الدليل</label> }
                <button class="btn primary" [disabled]="busy()" (click)="quick()"><icon name="wand" />تجهيز سريع</button>
              </div>
              <div class="muted" style="font-size:12.5px">يطبّق دليل الحسابات الافتراضي ويفتح السنة المالية من هذا التاريخ ويضيف الضرائب (15% والصفرية والمعفاة). ما هو مُعد سابقًا لا يتغير.</div>
            } @else { <div class="muted">التجهيز لمدير المنشأة.</div> }
          }
        </div>
        <div class="panel">
          <h3><icon name="users" />البيانات الأساسية</h3>
          <ul class="steps">
            @for (x of group('data'); track x.key) {
              <li><span class="tick" [class.on]="x.done">@if (x.done) { ✓ }</span><span class="t"><b>{{ x.title }}</b><span>{{ x.hint }}</span></span>
                <button class="btn sm" [class.primary]="kind() === x.import" (click)="pick(x.import!)">استيراد</button></li>
            }
          </ul>
        </div>
        <div class="panel">
          <h3><icon name="scale" />الأرصدة الافتتاحية</h3>
          <ul class="steps">
            @for (x of group('opening'); track x.key) {
              <li><span class="tick" [class.on]="x.done">@if (x.done) { ✓ }</span><span class="t"><b>{{ x.title }}</b><span>{{ x.hint }}</span></span>
                <button class="btn sm" [class.primary]="kind() === x.import" [disabled]="!s.chart_ready" (click)="pick(x.import!)">استيراد</button></li>
            }
          </ul>
        </div>
      </div>

      @if (kind(); as k) {
        <div class="panel imp">
          <h3><icon name="file-spreadsheet" />{{ title(k) }}</h3>
          @if (k.startsWith('opening_')) {
            <div class="muted" style="margin-bottom:8px">إدخال على الشاشة. املأ الأسطر ثم افحصها ثم اعتمدها.</div>
            <div class="fields">
              <div class="f"><label>الوصف</label><input class="inp" [value]="desc()" (input)="desc.set(v($event)); reset()" /></div>
            </div>
            <div class="grid-wrap"><table class="grid"><thead><tr>
              @switch (k) {
                @case ('opening_accounts') { <th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th> }
                @case ('opening_stock') { <th>الصنف</th><th>المستودع</th><th class="n">الكمية</th><th class="n">متوسط التكلفة</th> }
                @default { <th>{{ k === 'opening_customers' ? 'العميل' : 'المورد' }}</th><th>المرجع</th><th>تاريخ الفاتورة</th><th>الاستحقاق</th><th class="n">المبلغ</th> }
              }
              <th></th>
            </tr></thead><tbody>
              @for (row of typed(); track $index; let i = $index) {
                <tr>
                  @switch (k) {
                    @case ('opening_accounts') {
                      <td><select class="inp" (change)="cell(i, 0, v($event))"><option value="">اختر الحساب</option>
                        @for (a of postable(); track a.id) { <option [value]="a.code" [selected]="row[0] === a.code">{{ a.code }} — {{ a.name }}</option> }</select></td>
                      <td><input class="inp num" [value]="row[2]" (input)="cell(i, 2, v($event))" /></td>
                      <td><input class="inp num" [value]="row[3]" (input)="cell(i, 3, v($event))" /></td>
                    }
                    @case ('opening_stock') {
                      <td><select class="inp" (change)="cell(i, 0, v($event))"><option value="">اختر الصنف</option>
                        @for (it of items(); track it.id) { <option [value]="it.code" [selected]="row[0] === it.code">{{ it.code }} — {{ it.name_ar }}</option> }</select></td>
                      <td><select class="inp" (change)="cell(i, 2, v($event))"><option value="">المستودع الأول</option>
                        @for (w of lk.warehouses(); track w.id) { <option [value]="w.name" [selected]="row[2] === w.name">{{ w.name }}</option> }</select></td>
                      <td><input class="inp num" [value]="row[3]" (input)="cell(i, 3, v($event))" /></td>
                      <td><input class="inp num" [value]="row[4]" (input)="cell(i, 4, v($event))" /></td>
                    }
                    @default {
                      <td><select class="inp" (change)="cell(i, 0, v($event))"><option value="">اختر</option>
                        @for (p of parties(); track p.id) { <option [value]="p.name" [selected]="row[0] === p.name">{{ p.name }}</option> }</select></td>
                      <td><input class="inp" [value]="row[2]" (input)="cell(i, 2, v($event))" /></td>
                      <td><input class="inp" type="date" [value]="row[3]" (input)="cell(i, 3, v($event))" /></td>
                      <td><input class="inp" type="date" [value]="row[4]" (input)="cell(i, 4, v($event))" /></td>
                      <td><input class="inp num" [value]="row[5]" (input)="cell(i, 5, v($event))" /></td>
                    }
                  }
                  <td>@if (typed().length > 1) { <button class="btn sm" (click)="dropRow(i)">حذف</button> }</td>
                </tr>
              }
            </tbody></table></div>
            <div class="fields">
              <button class="btn" (click)="addRow()">إضافة المزيد</button>
              <button class="btn" [disabled]="busy()" (click)="sendEntry(true)">فحص</button>
              <button class="btn primary" [disabled]="!checked() || busy()" (click)="sendEntry(false)">اعتماد</button>
            </div>
          }
          <div class="muted" style="margin:10px 0 4px">أو من ملف Excel</div>
          <div class="fields">
            <button class="btn" (click)="download(k)"><icon name="download" />١. تنزيل القالب</button>
            @if (k.startsWith('opening_')) {
              <div class="f"><label>تاريخ الأرصدة (بدء العمل)</label><input class="inp" type="date" [value]="date()" (change)="date.set(v($event)); reset()" /></div>
              <div class="f"><label>حساب الأرصدة الافتتاحية (يأخذ الطرف المقابل)</label>
                <select class="inp" (change)="offset.set(+v($event)); reset()">
                  @for (a of s.offsets; track a.id) { <option [value]="a.id" [selected]="a.id === offset()">{{ a.code }} — {{ a.name }}</option> }
                </select></div>
            }
            <div class="f"><label>٢. الملف بعد تعبئته</label><input type="file" accept=".xlsx" (change)="choose($event)" /></div>
            <button class="btn" [disabled]="!file() || busy()" (click)="send(true)">٣. فحص الملف</button>
            <button class="btn primary" [disabled]="!checked() || busy()" (click)="send(false)">٤. اعتماد الاستيراد</button>
          </div>
          @if (res(); as r) {
            <div class="sum">
              <span>الصفوف <b>{{ r.summary.rows }}</b></span><span class="chip ok">تُستورد {{ r.summary.ok }}</span>
              @if (r.summary.skipped) { <span class="chip">تُتخطى {{ r.summary.skipped }}</span> }
              @if (r.summary.errors) { <span class="chip bad">أخطاء {{ r.summary.errors }}</span> }
              @if (r.entries) { <span>قيود {{ r.dry_run ? 'سترحَّل' : 'رُحّلت' }} <b>{{ r.entries }}</b></span> }
              <span class="muted">{{ r.dry_run ? 'فحص فقط — لم يُكتب شيء' : 'تم الاستيراد' }}</span>
            </div>
            @if (r.summary.errors && !r.dry_run) { }
            <div class="grid-wrap" style="max-height:40vh"><table class="grid">
              <thead><tr><th>الصف</th><th>البيان</th><th>الحالة</th><th class="n">المبلغ</th><th>ملاحظة</th></tr></thead>
              <tbody>@for (x of resRows(); track $index) {
                <tr [class]="x.status"><td class="num">{{ x.row || '—' }}</td><td>{{ x.key }}</td>
                  <td>{{ x.status === 'ok' ? (r.dry_run ? 'جاهز' : 'تم') : x.status === 'skipped' ? 'تخطٍّ' : 'خطأ' }}</td>
                  <td class="n">{{ x.amount ?? '' }}</td><td>{{ x.message ?? '' }} @if (x.warning) { <span class="chip">{{ x.warning }}</span> }</td></tr>
              }</tbody></table></div>
            <pager [paging]="resPaging" />
            @if (r.journal?.length) {
              <h4 style="margin:12px 0 6px">أثر الاستيراد على الحسابات</h4>
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
                <tbody>@for (j of r.journal; track j.code) { <tr><td><span class="ltr">{{ j.code }}</span> {{ j.name }}</td><td class="n">{{ j.debit }}</td><td class="n">{{ j.credit }}</td></tr> }</tbody></table></div>
            }
          }
        </div>
      }
    } @else if (!error()) { <div class="muted" role="status">جارٍ التحميل…</div> }
  </div></div>`,
})
export class OnboardingScreen implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); ui = inject(Ui); tabs = inject(Tabs); lk = inject(Lookups);
  st = signal<any>(null); error = signal(''); busy = signal(false);
  start = signal(`${today().slice(0, 4)}-01-01`); accept = signal(false);
  kind = signal<string | null>(null); date = signal(''); offset = signal(0); desc = signal('أرصدة افتتاحية');
  file = signal<string | null>(null); res = signal<any>(null); checked = signal(false);
  typed = signal<string[][]>([]); accounts = signal<any[]>([]); parties = signal<any[]>([]); items = signal<any[]>([]);
  postable = computed(() => this.accounts().filter((a) => !a.is_group));
  // the import's row results come whole (the summary counts them all) and are shown a page at a time
  resPaging = new Paging(); resRows = signal<any[]>([]);
  private resView = effect(() => this.resRows.set(this.resPaging.slice(this.res()?.results ?? [])));
  private titles: Record<string, string> = { customers: 'العملاء', suppliers: 'الموردين', products: 'الأصناف والخدمات', opening_accounts: 'أرصدة الحسابات',
    opening_customers: 'أرصدة العملاء', opening_suppliers: 'أرصدة الموردين', opening_stock: 'أرصدة المخزون' };
  title(k: string) { return this.titles[k] ?? k; }
  group = (g: string) => (this.st()?.steps ?? []).filter((x: Step) => x.group === g) as Step[];
  v(e: Event) { return (e.target as HTMLInputElement).value; }
  ngOnInit() { this.tabs.register(this.tabId(), { F5: () => void this.load(), stale: () => void this.load() }); void this.load(); }
  async load() {
    try {
      const s = await this.api.get('/onboarding', {}, { quiet: true });
      this.st.set(s); this.error.set('');
      if (!this.date()) this.date.set(s.cutover ?? this.start());
      if (!this.offset()) this.offset.set(s.offsets.find((a: any) => a.suggested)?.id ?? s.offsets[0]?.id ?? 0);
    } catch (e) { this.error.set((e as Error).message); }
  }
  async quick() {
    this.busy.set(true); this.error.set('');
    try { const r = await this.api.post('/onboarding/quick-start', { start_date: this.start(), accept_policy: this.accept() }); this.st.set(r.status); this.date.set(this.start());
      this.offset.set(r.status.offsets.find((a: any) => a.suggested)?.id ?? 0); if (this.api.companyId) await this.auth.enter(this.api.companyId, false); this.ui.toast('جُهزت الشركة', 'ok'); }
    catch (e) { this.error.set((e as Error).message); } finally { this.busy.set(false); }
  }
  blank(k: string) {
    const n = k === 'opening_accounts' ? 4 : k === 'opening_stock' ? 5 : 6;
    return Array.from({ length: n }, () => '');
  }
  async pick(k: string) {
    this.kind.set(k); this.file.set(null); this.typed.set([this.blank(k)]); this.reset();
    if (k === 'opening_accounts' && !this.accounts().length) this.accounts.set(await this.api.get('/accounts').catch(() => []));
    if ((k === 'opening_customers' || k === 'opening_suppliers') && !this.parties().length) {
      const kind = k === 'opening_customers' ? 'customer' : 'supplier';
      this.parties.set(await this.api.get('/parties', { kind }).catch(() => []));
    }
    if (k === 'opening_stock' && !this.items().length) this.items.set(await this.api.get('/items').catch(() => []));
  }
  cell(i: number, col: number, value: string) {
    this.typed.update((rows) => rows.map((r, n) => n === i ? r.map((c, j) => j === col ? value : c) : r));
    this.reset();
  }
  addRow() { const k = this.kind(); if (k) this.typed.update((rows) => [...rows, this.blank(k)]); }
  dropRow(i: number) { this.typed.update((rows) => rows.filter((_, n) => n !== i)); this.reset(); }
  async sendEntry(dry: boolean) {
    const k = this.kind(); if (!k) return;
    const rows = this.typed().filter((r) => r.some((c) => c.trim()));
    if (!rows.length) { this.error.set('أدخل صفًا واحدًا على الأقل'); return; }
    this.busy.set(true); this.error.set('');
    try {
      const r = await this.api.post(`/onboarding/entry${dry ? '?dry_run=1' : ''}`, { kind: k, rows, date: this.date(), offset_account_id: this.offset(), description: this.desc() }, { quiet: true });
      this.resPaging.reset(); this.res.set(r);
      this.checked.set(dry && r.summary.errors === 0 && r.summary.ok > 0);
      if (!dry) { this.ui.toast(`اعتُمد ${r.summary.ok} صف`, 'ok'); this.typed.set([this.blank(k)]); await this.load(); }
    } catch (e) {
      const imp = e instanceof ApiError ? e.details?.import : null;
      if (imp) { this.resPaging.reset(); this.res.set(imp); }
      this.error.set((e as Error).message); this.checked.set(false);
    } finally { this.busy.set(false); }
  }
  reset() { this.res.set(null); this.checked.set(false); }
  async download(k: string) {
    try {
      const r = await this.api.get('/onboarding/template', { kind: k });
      const bin = Uint8Array.from(atob(r.data), (ch) => ch.charCodeAt(0));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bin], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      a.download = r.filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
    } catch (e) { this.error.set((e as Error).message); }
  }
  choose(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0];
    this.reset();
    if (!f) { this.file.set(null); return; }
    const rd = new FileReader();
    rd.onload = () => this.file.set(String(rd.result).split(',')[1] ?? null);
    rd.readAsDataURL(f);
  }
  async send(dry: boolean) {
    const k = this.kind(); if (!k || !this.file()) return;
    this.busy.set(true); this.error.set('');
    const body: any = { kind: k, file: this.file() };
    if (k.startsWith('opening_')) { body.date = this.date(); body.offset_account_id = this.offset(); }
    try {
      const r = await this.api.post(`/onboarding/import${dry ? '?dry_run=1' : ''}`, body, { quiet: true });
      this.resPaging.reset(); this.res.set(r);
      this.checked.set(dry && r.summary.errors === 0 && r.summary.ok > 0);
      if (!dry) { this.ui.toast(`استُورد ${r.summary.ok} صف`, 'ok'); this.file.set(null); await this.load(); }
    } catch (e) {
      const imp = e instanceof ApiError ? e.details?.import : null;
      if (imp) { this.resPaging.reset(); this.res.set(imp); }
      this.error.set((e as Error).message); this.checked.set(false);
    } finally { this.busy.set(false); }
  }
}
