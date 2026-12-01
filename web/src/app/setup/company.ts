import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Lookups } from '../core/lookups';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { Pager, Paging } from '../core/pager';

const ROLE: Record<string, string> = { manager: 'مدير الشركة', employee: 'موظف' };
const OPS: [string, string][] = [
  ['view', 'عرض'], ['draft', 'مسودة'], ['post', 'ترحيل'], ['approve', 'اعتماد'], ['reverse', 'عكس'],
  ['export', 'تصدير وطباعة'], ['chart', 'الدليل'], ['periods', 'الفترات والإقفال'], ['invoice', 'فواتير'], ['fabric', 'أقمشة'],
];
const LEGACY = ['view', 'draft', 'post', 'reverse', 'export', 'invoice'];
function effective(grants: string[] | null | undefined) {
  if (grants == null) return new Set(LEGACY);
  const s = new Set(grants.filter((g) => g !== 'journal'));
  if (grants.includes('journal')) for (const k of ['view', 'draft', 'post', 'reverse', 'export']) s.add(k);
  return s;
}

// المستخدمون والدعوات (§6): seats, invitations (24 h, link shown once), stop/reactivate, branch restriction
@Component({
  selector: 'members-view', imports: [Icon, DatePipe, Pager],
  styles: [`
    .ops { display: flex; flex-wrap: wrap; gap: 4px 14px; white-space: normal; min-width: 260px; max-width: 460px; padding: 6px 8px; }
    .ops label { display: inline-flex; gap: 4px; align-items: center; cursor: pointer; }
    td.ops-cell { white-space: normal; }
    .br { min-width: 150px; height: 28px; }
    .invite { display: grid; gap: 8px; background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 12px; }
    .invite .row { display: grid; grid-template-columns: 1fr 1fr 1fr auto; gap: 8px; }
    @media (max-width: 760px) { .invite .row { grid-template-columns: 1fr; } }
  `],
  template: `
  <div class="win"><div class="win-body">
    @if (d(); as d) {
      <div class="kpis">
        <div class="kpi"><div class="l">المقاعد المستخدمة</div><div class="v">{{ d.seats.used }} / {{ d.seats.limit }}</div><div class="s">{{ d.seats.active_employees }} موظف فعال + {{ d.seats.pending_invites }} دعوة معلقة</div></div>
      </div>
      <div class="banner info">مدير الشركة لا يُحتسب من المقاعد. زيادة الحد من إدارة المنصة. إيقاف موظف يحرر مقعده ويحفظ نسبة قيوده إليه.</div>
      <div class="banner info">الفرع منفصل عن العمليات. مدير الشركة يضبط العرض والمسودة والترحيل والاعتماد والعكس والتصدير والدليل والفترات والفواتير والأقمشة، دون موافقة المنصة ودون منح إدارة المنصة.</div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>الاسم</th><th>اسم الدخول</th><th>الدور</th><th>الفرع</th><th>العمليات</th><th>الحالة</th><th></th></tr></thead>
        <tbody>@for (m of memberRows(); track m.id) {
          <tr><td>{{ m.full_name }}</td><td class="num">{{ m.username }}</td><td>{{ R[m.role] }}</td>
            <td>@if (m.role === 'employee') {
              <select class="inp br" (change)="branch(m, $any($event.target).value)"><option value="">كل الشركة</option>
                @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === m.branch_id">{{ b.name }}</option> }</select> } @else { الكل }</td>
            <td class="ops-cell">@if (m.role === 'employee') { <div class="ops">
              @for (op of ops; track op[0]) { <label><input type="checkbox" [checked]="allowed(m, op[0])" (change)="grant(m, op[0], $any($event.target).checked)" /> {{ op[1] }}</label> }
            </div> } @else { كل العمليات }</td>
            <td>@if (m.status === 'active') { <span class="chip ok">فعّال</span> } @else { <span class="chip bad">موقوف</span> }</td>
            <td>@if (m.role === 'employee') { <button class="btn sm" (click)="toggle(m)">{{ m.status === 'active' ? 'إيقاف' : 'إعادة تفعيل' }}</button> }</td></tr>
        }</tbody></table></div>
      <pager [paging]="membersPaging" (changed)="show()" />
      <h3 style="margin:6px 0 0">الدعوات</h3>
      <div class="grid-wrap"><table class="grid"><thead><tr><th>البريد</th><th>الاسم</th><th>الدور</th><th>الفرع</th><th>العمليات</th><th>الحالة</th><th>تنتهي</th><th></th></tr></thead>
        <tbody>@for (i of inviteRows(); track i.id) {
          <tr><td class="num">{{ i.email }}</td><td>{{ i.display_name }}</td><td>{{ R[i.role] }}</td><td>{{ i.branch_name || 'كل الشركة' }}</td><td style="white-space:normal">{{ grantText(i.operation_grants) }}</td><td>{{ S[i.status] }}</td><td class="num">{{ i.expires_at | date: 'yyyy-MM-dd HH:mm' }}</td>
            <td>@if (i.status === 'pending') { <button class="btn sm" (click)="beginEdit(i)"><icon name="pencil" />تعديل النطاق</button> <button class="btn sm" (click)="cancel(i)">إلغاء</button> }</td></tr>
        } @empty { <tr><td colspan="8" class="muted">لا دعوات</td></tr> }</tbody></table></div>
      <pager [paging]="invitesPaging" (changed)="show()" />
      @if (editing(); as ed) {
        <div class="banner info">الرابط الحالي يبقى صالحًا. عند القبول تُطبق الصلاحيات والفرع الظاهران هنا، دون حجز مقعد جديد.</div>
        <div class="filters">
          <select class="inp" (change)="editBranch.set($any($event.target).value)">
            <option value="" [selected]="!editBranch()">كل الشركة</option>
            @for (br of lk.branches(); track br.id) { <option [value]="br.id" [selected]="editBranch() === '' + br.id">{{ br.name }}</option> }
          </select>
          @for (op of ops; track op[0]) { <label><input type="checkbox" [checked]="editGrants().has(op[0])" (change)="toggleEdit(op[0], $any($event.target).checked)" /> {{ op[1] }}</label> }
          <button class="btn sm primary" (click)="saveInvite()"><icon name="save" />حفظ النطاق</button>
          <button class="btn sm" (click)="editing.set(null)">إلغاء التعديل</button>
        </div>
      }
      @if (link()) { <div class="banner warn"><div>رابط الدعوة (يظهر مرة واحدة، صالح 24 ساعة) — أرسله للموظف بنفسك:<br /><input class="inp num" readonly [value]="link()" (focus)="$any($event.target).select()" /></div></div> }
      <h3 style="margin:6px 0 0">دعوة موظف</h3>
      <div class="invite">
        <div class="row"><input class="inp" placeholder="الاسم" aria-label="الاسم" #n /><input class="inp num" placeholder="البريد الإلكتروني" aria-label="البريد الإلكتروني" #e />
          <select class="inp" aria-label="الفرع" #b><option value="">كل الشركة</option>@for (br of lk.branches(); track br.id) { <option [value]="br.id">مقيد بفرع: {{ br.name }}</option> }</select>
          <button class="btn primary" (click)="invite(n.value, e.value, b.value)" [disabled]="d.seats.used >= d.seats.limit">إنشاء دعوة</button></div>
        <div class="ops" style="max-width:none;padding:0"><span class="muted">العمليات المسموحة:</span>
          @for (op of ops; track op[0]) { <label><input type="checkbox" [checked]="inviteGrants().has(op[0])" (change)="toggleInvite(op[0], $any($event.target).checked)" /> {{ op[1] }}</label> }</div>
        @if (d.seats.used >= d.seats.limit) { <div class="muted">كل المقاعد مستخدمة. أوقف موظفًا أو اطلب زيادة الحد من إدارة المنصة.</div> }
      </div>
    }
  </div></div>`,
})
export class MembersView implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); lk = inject(Lookups); ui = inject(Ui);
  R = ROLE; ops = OPS; S: Record<string, string> = { pending: 'معلقة', accepted: 'مقبولة', cancelled: 'ملغاة', expired: 'منتهية' };
  d = signal<any>(null); link = signal(''); inviteGrants = signal(new Set(LEGACY));
  editing = signal<any>(null); editBranch = signal(''); editGrants = signal(new Set<string>());
  private gen = 0;
  async ngOnInit() { await this.lk.load(); await this.load(); }
  async load() {
    const gen = ++this.gen;
    const d = await this.api.get('/members');
    if (gen !== this.gen) return;
    this.d.set(d); this.show();
  }
  // members and invitations come whole (the seat counts need them all) and are shown a page at a time
  membersPaging = new Paging(); invitesPaging = new Paging();
  memberRows = signal<any[]>([]); inviteRows = signal<any[]>([]);
  show() {
    this.memberRows.set(this.membersPaging.slice(this.d()?.members ?? []));
    this.inviteRows.set(this.invitesPaging.slice(this.d()?.invitations ?? []));
  }
  async invite(display_name: string, email: string, branch: string) {
    try {
      const r = await this.api.post('/members/invite', { role: 'employee', display_name, email, branch_id: branch ? +branch : null, grants: [...this.inviteGrants()] });
      this.link.set(r.link);
    } finally { await this.load(); }
  }
  async cancel(i: any) { await this.api.post(`/invitations/id/${i.id}/cancel`); await this.load(); }
  async toggle(m: any) {
    const reason = m.status === 'active' ? await this.ui.prompt('إيقاف العضوية', 'يُمنع إجراؤه التالي فورًا، ولا تتأثر عضوياته في شركات أخرى.', 'السبب', 'إيقاف', { danger: true, required: true }) : '';
    if (reason === null) return;
    await this.api.patch(`/members/${m.id}`, { status: m.status === 'active' ? 'inactive' : 'active', reason }); await this.load();
  }
  async branch(m: any, v: string) { await this.api.patch(`/members/${m.id}`, { branch_id: v ? +v : null }); await this.load(); }
  allowed(m: any, key: string) { return effective(m.operation_grants).has(key); }
  grantText(grants: string[] | null) { const s = effective(grants); return OPS.filter((op) => s.has(op[0])).map((op) => op[1]).join('، ') || 'بلا عمليات'; }
  async grant(m: any, key: string, on: boolean) {
    const next = effective(m.operation_grants);
    if (on) next.add(key); else next.delete(key);
    await this.api.patch(`/members/${m.id}`, { grants: [...next] });
    await this.load();
  }
  toggleInvite(key: string, on: boolean) { const next = new Set(this.inviteGrants()); if (on) next.add(key); else next.delete(key); this.inviteGrants.set(next); }
  beginEdit(i: any) { this.editing.set(i); this.editBranch.set(i.branch_id ? String(i.branch_id) : ''); this.editGrants.set(effective(i.operation_grants)); }
  toggleEdit(key: string, on: boolean) { const next = new Set(this.editGrants()); if (on) next.add(key); else next.delete(key); this.editGrants.set(next); }
  async saveInvite() {
    const i = this.editing(); if (!i) return;
    await this.api.patch(`/invitations/id/${i.id}`, { branch_id: this.editBranch() ? +this.editBranch() : null, grants: [...this.editGrants()] });
    this.editing.set(null);
    await this.load();
  }
}

const MODULE_LABEL: Record<string, string> = {
  rent: 'الإيجارات وعقود حق الاستخدام', fx: 'العملات الأجنبية', benefits: 'منافع الموظفين', deferred_tax: 'الضريبة المؤجلة',
};
const LINK_FIELDS: [string, string][] = [
  ['sales', 'مبيعات الأقمشة'], ['sales_returns', 'مردودات المبيعات'], ['allowances', 'خصومات المبيعات'],
  ['cogs', 'تكلفة الأقمشة المباعة'], ['inventory', 'مخزون الأقمشة'], ['customers', 'العملاء المحليون'], ['customers_foreign', 'العملاء الخارجيون (اختياري — الربط يفعّل التعامل)'],
  ['suppliers', 'الموردون المحليون'], ['suppliers_foreign', 'الموردون الخارجيون'],
  ['cash', 'الصندوق'], ['bank', 'البنك'], ['input_vat', 'ضريبة المدخلات'], ['output_vat', 'ضريبة المخرجات'],
];

// تأسيس دليل الحسابات: the company manager applies a published template or starts a manual chart.
@Component({
  imports: [Icon, Pager],
  selector: 'chart-setup',
  template: `
  <div class="win"><div class="win-body">
    @if (co(); as co) {
      @if (co.chart_state !== 'pending_template') {
        <div class="banner info">الدليل مؤسس ({{ co.chart_state === 'from_template' ? 'من القالب ' + co.template_name + ' إصدار ' + co.template_version : co.chart_state === 'manual' ? 'يدوي' : 'موروث' }}) وبداية استخدامه {{ co.chart_start_date }}. لا يُستبدل دليل قائم. الحسابات الجديدة تُضاف من دليل الحسابات.</div>
        @if (auth.isOwner() && co.chart_start_date) {
          <div class="filters"><label>تقديم البداية لتسجيل فترة أقدم</label>
            <input class="inp num" type="date" #earlier [value]="co.chart_start_date" />
            <button class="btn sm" (click)="advance(earlier.value)">تقديم البداية</button></div>
        }
        @if (repair(); as rep) {
          @if (rep.status === 'added') { <div class="banner info">أُضيف حساب الإيجار المصروف 54001 مرة واحدة، دون قيود أو أرصدة.</div> }
          @if (rep.status === 'conflict') {
            <div class="banner warn">{{ rep.reason }}
              @if (rep.account_id) { <button class="btn sm" (click)="linkRepair(rep.account_id)">ربط هذا الحساب ببند الإيجار المصروف</button> }
              @else {
                <div class="filters"><select class="inp" #parent><option value="">اختر الأب</option>
                  @for (a of groups(); track a.id) { <option [value]="a.id">{{ a.code }} — {{ a.name }}</option> }</select>
                  <button class="btn sm" (click)="repairUnder(+parent.value)"><icon name="plus" />إضافة البند تحت هذا الأب</button></div>
              }
            </div>
          }
        }
        @if (auth.isOwner() && (pv()?.modules?.length || co.template_id)) {
          @if (pv()?.modules?.length) {
            <b>وحدات اختيارية لم تُفعّل مع القالب</b>
            <div class="filters">
              @for (m of pv().modules; track m) {
                <label><input type="checkbox" [checked]="mods().includes(m)" (change)="toggleMod(m, $any($event.target).checked)" /> {{ ML[m] ?? m }}</label>
              }
              <button class="btn sm primary" (click)="enable()"><icon name="plus" />إضافة الوحدات المختارة</button>
            </div>
          }
        }
        @if (auth.isOwner()) {
          <b>ربط العمليات بالحسابات</b>
          <div class="muted">كل عملية تشير إلى حساب حركة. ترك الحقل فارغًا يبقي الربط ناقصًا ولا يختار النظام حسابًا بديلًا.</div>
          <div class="fields">
            @for (f of links; track f[0]) {
              <div class="f"><label>{{ f[1] }}</label>
                <select class="inp" (change)="setLink(f[0], $any($event.target).value)">
                  <option value="" [selected]="!link(f[0])">غير مربوط</option>
                  @for (a of posting(); track a.id) { <option [value]="'' + a.id" [selected]="link(f[0]) === '' + a.id">{{ a.code }} — {{ a.name }}</option> }
                </select>
              </div>
            }
          </div>
          <div><button class="btn primary" (click)="saveLinks()"><icon name="save" />حفظ الربط</button></div>
        }
      } @else {
        <div class="banner info">مدير المنشأة يختار قالبًا منشورًا أو يبدأ دليلًا يدويًا. الاختيار لا ينشئ أرصدة. الوحدات الاختيارية تبقى موقفة حتى تختارها.</div>
        @for (t of templates(); track t.id) {
          <div style="border:1px solid var(--line);background:var(--panel);border-radius:4px;padding:12px;display:flex;flex-direction:column;gap:6px">
            <b>{{ t.name }} <span class="chip">الإصدار {{ t.version }}</span> <span class="chip">{{ t.accounts }} حساب</span></b><div class="muted">{{ t.description }}</div>
            <div><button class="btn sm" (click)="preview(t.id)"><icon name="eye" />معاينة الدليل</button></div>
          </div>
        }
        @if (pv(); as p) {
          <div class="kpis"><div class="kpi"><div class="l">إجمالي</div><div class="v">{{ p.counts.total }}</div></div><div class="kpi"><div class="l">تجميعي</div><div class="v">{{ p.counts.groups }}</div></div>
            <div class="kpi"><div class="l">قابل للترحيل</div><div class="v">{{ p.counts.postable }}</div></div></div>
          @if (p.modules?.length) {
            <div class="filters">
              @for (m of p.modules; track m) {
                <label><input type="checkbox" [checked]="mods().includes(m)" (change)="toggleMod(m, $any($event.target).checked)" /> تفعيل {{ ML[m] ?? m }}</label>
              }
            </div>
          }
          <div class="grid-wrap" style="max-height:40vh"><table class="grid"><thead><tr><th>الرمز</th><th>الحساب</th><th>النوع</th><th>الطبيعة</th><th>الإقفال</th><th>الوصف</th></tr></thead>
            <tbody>@for (a of pvRows(); track a.code) { <tr [class.group]="a.is_group"><td class="num">{{ a.code }}</td><td>{{ a.name }}</td><td>{{ a.is_group ? 'تجميعي' : 'قابل للترحيل' }}</td>
              <td>{{ N[a.nature] ?? 'لا ينطبق' }}</td><td>{{ a.closing === 'temporary' ? 'مؤقت' : a.closing === 'permanent' ? 'دائم' : 'لا ينطبق' }}</td><td class="muted" style="white-space:normal">{{ a.description }}</td></tr> }</tbody></table></div>
          <pager [paging]="pvPaging" (changed)="showPv()" />
          <div class="filters"><label>تاريخ بدء استخدام الحسابات</label><input class="inp num" type="date" [value]="start()" (change)="start.set($any($event.target).value)" />
            <span class="muted">اختر أول تاريخ تريد تسجيل قيد فيه. ليس مفروضًا أن يكون 1 يناير من هذه السنة. الحساب يرفض أي قيد أقدم من بدايته.</span>
            @if (p.has_variable_presentation) { <label><input type="checkbox" (change)="policy.set($any($event.target).checked)" /> أؤكد سياسة العرض: الحسابات المتغيرة تُعرض بحسب رصيد كل حساب منفردًا دون مقاصة بين أطراف مستقلة</label> }
            <button class="btn primary" (click)="apply(p.id, p.has_variable_presentation)">تطبيق القالب</button></div>
        }
        <div><button class="btn sm" (click)="manual()">سأنشئ الدليل يدويًا بدل القالب</button></div>
      }
    }
  </div></div>`,
})
export class ChartSetup implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); auth = inject(Auth); ui = inject(Ui); lk = inject(Lookups);
  N: Record<string, string> = { debit: 'مدين', credit: 'دائن', variable: 'متغير' };
  ML = MODULE_LABEL; links = LINK_FIELDS;
  co = signal<any>(null); templates = signal<any[]>([]); pv = signal<any>(null); accounts = signal<any[]>([]); repair = signal<any>(null);
  start = signal(''); policy = signal(false); mods = signal<string[]>([]); linkVals = signal<Record<string, string>>({});
  posting = computed(() => this.accounts().filter((a) => !a.is_group));
  groups = computed(() => this.accounts().filter((a) => a.is_group));
  async ngOnInit() { await this.load(); }
  async load() {
    const co = await this.api.get('/company');
    this.co.set(co);
    this.mods.set([]);
    if (co.chart_state === 'pending_template') this.templates.set(await this.api.get('/templates'));
    else {
      this.accounts.set(await this.api.get('/accounts'));
      const pack = co.pack_accounts ?? {};
      const vals: Record<string, string> = {};
      for (const [k] of LINK_FIELDS) vals[k] = pack[k] ? String(pack[k]) : '';
      this.linkVals.set(vals);
      if (co.template_id) { this.pv.set(await this.api.get(`/templates/${co.template_id}`)); this.showPv(); }
      if (this.auth.isOwner() && co.template_id) this.repair.set(await this.api.post('/company/chart-repair', {}));
    }
  }
  async linkRepair(id: number) {
    const r = await this.api.post('/company/chart-repair', { link_account_id: id });
    this.ui.toast(r.status === 'linked' ? 'رُبط الحساب ببند الإيجار المصروف دون تغيير رمزه أو أرصدته' : (r.reason ?? 'تم'), r.status === 'conflict' ? 'bad' : 'ok');
    await this.lk.load(); await this.load();
  }
  async repairUnder(id: number) {
    if (!id) { this.ui.toast('اختر الحساب الأب', 'bad'); return; }
    const r = await this.api.post('/company/chart-repair', { parent_id: id });
    this.ui.toast(r.status === 'added' ? 'أُضيف حساب الإيجار المصروف دون قيود أو أرصدة' : (r.reason ?? 'تم'), r.status === 'conflict' ? 'bad' : 'ok');
    await this.lk.load(); await this.load();
  }
  async preview(id: number) { this.mods.set([]); this.pv.set(await this.api.get(`/templates/${id}`)); this.pvPaging.reset(); this.showPv(); }
  // the template's accounts come whole and are previewed a page at a time
  pvPaging = new Paging(); pvRows = signal<any[]>([]);
  showPv() { this.pvRows.set(this.pvPaging.slice(this.pv()?.accounts ?? [])); }
  toggleMod(id: string, on: boolean) { const s = new Set(this.mods()); on ? s.add(id) : s.delete(id); this.mods.set([...s]); }
  link(k: string) { return this.linkVals()[k] ?? ''; }
  setLink(k: string, v: string) { this.linkVals.update((m) => ({ ...m, [k]: v })); }
  async advance(date: string) {
    if (!date || date >= this.co().chart_start_date) { this.ui.toast('اختر تاريخًا يسبق البداية الحالية', 'bad'); return; }
    const reason = await this.ui.prompt('تقديم بداية الدليل', `ستصبح بداية الحسابات التي ما زالت على ${this.co().chart_start_date} هي ${date}. لا يتغير أي قيد أو رمز أو رصيد.`, 'السبب', 'تقديم');
    if (!reason) return;
    const r = await this.api.post('/company/chart-start', { start_date: date, reason });
    this.ui.toast(`قُدّمت البداية إلى ${r.to} لـ ${r.accounts} حساب`, 'ok');
    await this.load();
  }
  async apply(id: number, variable: boolean) {
    if (!this.start()) { this.ui.toast('حدد تاريخ بدء استخدام الحسابات', 'bad'); return; }
    if (variable && !this.policy()) { this.ui.toast('أكد سياسة العرض أولًا', 'bad'); return; }
    if (!(await this.ui.confirm('تطبيق القالب', 'سيُنشأ دليل مستقل لهذه الشركة من القالب. لا ينشئ أي أرصدة. متابعة؟', 'تطبيق'))) return;
    const r = await this.api.post('/company/template', { template_id: id, start_date: this.start(), accept_policy: this.policy(), modules: this.mods() });
    this.ui.toast(`أُسس الدليل: ${r.accounts} حساب`, 'ok'); await this.auth.enter(this.co().id); await this.lk.load(); await this.load();
  }
  async enable() {
    if (!this.mods().length) { this.ui.toast('اختر وحدة', 'bad'); return; }
    const r = await this.api.post('/company/modules', { modules: this.mods() });
    this.ui.toast(`أُضيف ${r.added} حساب`, 'ok'); await this.lk.load(); await this.load();
  }
  async saveLinks() {
    const body: Record<string, number | null> = {};
    for (const [k] of LINK_FIELDS) body[k] = this.linkVals()[k] ? +this.linkVals()[k] : null;
    await this.api.post('/company/posting-links', body);
    this.ui.toast('حُفظ ربط العمليات', 'ok'); await this.auth.enter(this.co().id); await this.lk.load();
  }
  async manual() { if (await this.ui.confirm('دليل يدوي', 'ستنشئ الحسابات بنفسك من شاشة دليل الحسابات.', 'متابعة')) { await this.api.post('/company/manual-chart'); await this.auth.enter(this.co().id); await this.lk.load(); await this.load(); } }
}
