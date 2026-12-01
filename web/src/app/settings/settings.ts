import { Component, OnInit, inject, input, signal } from '@angular/core';
import { DatePipe, JsonPipe } from '@angular/common';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { Lookups } from '../core/lookups';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';
import { AiAvatar } from '../ai/avatar';
import { Pager, Paging } from '../core/pager';

// إعدادات الشركة وإعدادات الطباعة
@Component({
  imports: [Icon],
  selector: 'company-settings',
  styles: [`.fields { grid-template-columns: 1fr 1fr; max-width: 900px; } @media (max-width: 900px) { .fields { grid-template-columns: 1fr; } }`],
  template: `
  <div class="win"><div class="win-body">
    <h3 style="margin:0">بيانات المنشأة (تظهر على الفواتير)</h3>
    <div class="fields">
      <div class="f"><label>اسم المنشأة</label><input class="inp req" readonly [value]="(c().name ?? '') + ' — ' + (c().code ?? '')" title="الاسم والرمز تعدلهما إدارة المنصة" /></div>
      <div class="f"><label>الاسم بالإنجليزي</label><input class="inp" [value]="c().name_en ?? ''" (input)="c().name_en = $any($event.target).value" /></div>
      <div class="f"><label>الرقم الضريبي</label><input class="inp num" [value]="c().vat_number ?? ''" (input)="c().vat_number = $any($event.target).value" /></div>
      <div class="f"><label>السجل التجاري</label><input class="inp num" [value]="c().cr_number ?? ''" (input)="c().cr_number = $any($event.target).value" /></div>
      <div class="f"><label>العنوان</label><input class="inp" [value]="c().address ?? ''" (input)="c().address = $any($event.target).value" /></div>
      <div class="f"><label>الهاتف</label><input class="inp num" [value]="c().phone ?? ''" (input)="c().phone = $any($event.target).value" /></div>
    </div>
    <h3 style="margin:8px 0 0">إعدادات الطباعة</h3>
    <div class="fields">
      <div class="f"><label>حجم الورق</label>
        <select class="inp" (change)="c().paper = $any($event.target).value">
          <option value="A4" [selected]="c().paper === 'A4'">A4</option><option value="80mm" [selected]="c().paper === '80mm'">إيصال حراري 80 مم</option>
        </select></div>
      <div class="f wide"><label>تذييل الفاتورة</label><input class="inp" [value]="c().invoice_footer ?? ''" (input)="c().invoice_footer = $any($event.target).value" /></div>
      <div class="f wide"><label></label><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" [checked]="c().allow_negative_stock" (change)="c().allow_negative_stock = $any($event.target).checked" /> السماح بالبيع بكمية أكبر من المتوفر في المستودع</label></div>
    </div>
  </div>
  <div class="actions"><button class="btn primary" (click)="save()"><icon name="save" />حفظ <span class="k">F3</span></button><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button></div></div>`,
})
export class CompanySettings implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); lk = inject(Lookups); tabs = inject(Tabs);
  c = signal<any>({});
  async ngOnInit() { this.tabs.register(this.tabId(), { F3: () => this.save() }); await this.lk.load(); this.c.set({ ...this.lk.company() }); }
  async save() { await this.api.patch('/company', this.c()); await this.lk.load(); this.ui.toast('تم حفظ الإعدادات', 'ok'); }
}

@Component({
  selector: 'access-log', imports: [Icon, DatePipe, JsonPipe, Pager],
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">بيانات منشأتك معزولة عن أي منشأة أخرى. هذا السجل يعرض كل دخول إلى حساب الشركة وكل عملية للمحاسب الذكي، ويُظهر أي دخول دعم فني من إدارة المنصة باسم صاحبه.</div>
    <div class="filters"><button class="btn sm" [class.primary]="tab() === 'access'" (click)="tab.set('access')"><icon name="history" />سجل الدخول</button>
      <button class="btn sm" [class.primary]="tab() === 'audit'" (click)="tab.set('audit')"><icon name="history" />سجل الإجراءات</button></div>
    @if (tab() === 'access') {
      <div class="grid-wrap" style="max-height:62vh"><table class="grid">
        <thead><tr><th>الوقت</th><th>المستخدم</th><th>الصفة</th><th>عبر</th><th>العملية</th><th>عنوان IP</th></tr></thead>
        <tbody>@for (r of rows(); track r.id) {
          <tr><td class="num">{{ r.at | date: 'yyyy-MM-dd HH:mm' }}</td><td>{{ r.user_name }}</td><td>{{ ROLE[r.role] ?? r.role }}</td>
            <td>{{ r.via === 'ai' ? 'المحاسب الذكي' : 'المتصفح' }}</td><td>{{ r.action }}</td><td class="num muted">{{ r.ip }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="accessPaging" (changed)="loadAccess()" />
    } @else {
      <div class="grid-wrap" style="max-height:62vh"><table class="grid">
        <thead><tr><th>الوقت</th><th>الفاعل</th><th>عبر</th><th>الإجراء</th><th>العنصر</th><th>السبب</th><th>قبل / بعد</th></tr></thead>
        <tbody>@for (r of audit(); track r.id) {
          <tr><td class="num">{{ r.at | date: 'yyyy-MM-dd HH:mm' }}</td><td>{{ r.user_name }}</td><td>{{ r.via }}</td><td class="num">{{ r.action }}</td><td class="num">{{ r.entity }} {{ r.entity_id }}</td>
            <td>{{ r.reason }}</td><td class="num muted" style="white-space:normal;max-width:420px;font-size:11px">{{ r.before ? (r.before | json) : '' }} → {{ r.after ? (r.after | json) : '' }}</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="auditPaging" (changed)="loadAudit()" />
    }
  </div>
  <div class="actions"><span class="spacer"></span><button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button></div></div>`,
})
export class AccessLog implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); tabs = inject(Tabs);
  ROLE: Record<string, string> = { manager: 'مدير الشركة', employee: 'موظف', platform: 'دعم فني — إدارة المنصة' };
  tab = signal<'access' | 'audit'>('access'); rows = signal<any[]>([]); audit = signal<any[]>([]);
  accessPaging = new Paging(); auditPaging = new Paging();
  async ngOnInit() { await Promise.all([this.loadAccess(), this.loadAudit()]); }
  async loadAccess() { this.rows.set(this.accessPaging.take(await this.api.get('/access-log', this.accessPaging.params()))); }
  async loadAudit() { this.audit.set(this.auditPaging.take(await this.api.get('/audit-log', this.auditPaging.params()))); }
}
// المساعد الذكي — the owner switches it on, chooses which employees may use it (each only within their own grants),
// and follows credits and usage. The provider and its key belong to the platform admin.
@Component({
  selector: 'ai-settings', imports: [Icon, DatePipe, AiAvatar, Pager],
  styles: [`
    .hero { display: flex; gap: 14px; align-items: center; }
    .hero b { font-size: 17px; display: block; } .hero p { margin: 2px 0 0; color: var(--ink-2); }
    .switch { display: flex; gap: 10px; align-items: center; font-weight: 600; }
    .who td:last-child { width: 120px; }
    .tag { font-size: 11.5px; border-radius: 6px; padding: 2px 8px; background: var(--surface-2); color: var(--ink-2); }
    .bar { height: 8px; border-radius: 4px; background: #e3e7ee; overflow: hidden; margin-top: 8px; } .bar i { display: block; height: 100%; background: var(--accent); }
  `],
  template: `
  <div class="win"><div class="win-body" style="max-width:960px">
    <div class="hero"><ai-avatar [size]="56" />
      <div><b>{{ status()?.name ?? 'أحمد' }} — المحاسب الذكي</b><p>يستخدم النظام نيابةً عن كل مستخدم وبصلاحياته هو فقط، ولا يحفظ أي عملية قبل تأكيد المستخدم.</p></div></div>
    <div class="banner warn">عند استخدام المساعد تُرسل البيانات التي يحتاجها لطلبك إلى مزود الذكاء الاصطناعي الذي تعتمده إدارة المنصة لمعالجتها والرد. يمكنك إيقافه في أي وقت.</div>
    @if (!status()?.platform_ready) { <div class="banner bad">الخدمة غير مهيأة على المنصة بعد. تواصل مع الدعم.</div> }
    @if (auth.isOwner()) {
      <label class="switch"><input type="checkbox" [checked]="status()?.enabled" (change)="toggle($any($event.target).checked)" /> تفعيل المساعد الذكي للمنشأة</label>
    }
    @if (status()?.enabled && status()?.available) {
      <div class="filters"><label style="font-weight:600">طريقة العمل الافتراضية</label>
        <div class="radio-row">
          <label><input type="radio" name="uimode" [checked]="!auth.aiMode()" (change)="auth.setMode('system')" /> النظام (الشاشات)</label>
          <label><input type="radio" name="uimode" [checked]="auth.aiMode()" (change)="auth.setMode('ai')" /> المساعد (المحادثة هي الشاشة الرئيسية)</label>
        </div>
      </div>
    }
    @if (auth.isOwner() && status()?.enabled) {
      <h3 style="margin:10px 0 0">من يستخدم المساعد</h3>
      <p class="muted" style="margin:0">المالك يستخدمه دائماً. الموظف يحتاج إذنك هنا، ويبقى المساعد عنده محدوداً بصلاحياته وفرعه.</p>
      <div class="grid-wrap"><table class="grid who">
        <thead><tr><th>المستخدم</th><th>الدور</th><th>الفرع</th><th>المساعد</th></tr></thead>
        <tbody>@for (m of members(); track m.id) {
          <tr><td>{{ m.full_name }} <span class="muted num">{{ m.username }}</span></td><td><span class="tag">{{ m.role === 'manager' ? 'المالك' : 'موظف' }}</span></td><td>{{ m.branch_name ?? 'كل الفروع' }}</td>
            <td>@if (m.role === 'manager') { <span class="chip ok">دائماً</span> } @else {
              <label class="switch" style="font-weight:500"><input type="checkbox" [checked]="m.ai_access" (change)="setAccess(m, $any($event.target).checked)" />{{ m.ai_access ? 'مسموح' : 'غير مسموح' }}</label> }</td></tr>
        }</tbody>
      </table></div>
      <pager [paging]="membersPaging" (changed)="showMembers()" />
    }
    @if (auth.isOwner() && usage(); as u) {
      <h3 style="margin:10px 0 0">الرصيد والاستخدام</h3>
      <div class="kpis">
        <div class="kpi"><div class="l">الرصيد المتاح</div><div class="v">{{ fmt(u.balance.available) }}</div><div class="s">يُخصم حسب حجم كل طلب</div></div>
        <div class="kpi"><div class="l">رصيد الباقة الشهري</div><div class="v">{{ fmt(u.balance.plan) }} / {{ fmt(u.balance.monthly) }}</div>
          <div class="s">{{ u.balance.period_end ? 'يتجدد في ' + (u.balance.period_end | date: 'yyyy-MM-dd') : 'لا توجد باقة شهرية' }}</div>
          @if (u.balance.monthly > 0) { <div class="bar"><i [style.width.%]="100 * u.balance.plan / u.balance.monthly"></i></div> }</div>
        <div class="kpi"><div class="l">رصيد إضافي</div><div class="v">{{ fmt(u.balance.extra) }}</div><div class="s">لا ينتهي بنهاية الشهر</div></div>
      </div>
      @if (u.balance.available <= 0) { <div class="banner bad">الرصيد منتهٍ — المساعد متوقف حتى يتجدد رصيد الباقة أو يُضاف رصيد.</div> }
      <div class="grid-wrap" style="max-height:44vh"><table class="grid">
        <thead><tr><th>الوقت</th><th>المستخدم</th><th>الطلب</th><th>التفكير</th><th class="n">الخطوات</th><th class="n">الرصيد</th><th>الحالة</th></tr></thead>
        <tbody>@for (r of runs(); track r.id) {
          <tr><td class="num">{{ r.started_at | date: 'yyyy-MM-dd HH:mm' }}</td><td>{{ r.user_name }}</td><td style="max-width:360px;white-space:normal">{{ r.request }}</td>
            <td>{{ effortLabel(r.effort) }}</td><td class="n">{{ r.steps }}</td><td class="n">{{ fmt(+r.credits) }}</td><td>{{ r.status === 'done' ? 'تم' : r.status === 'running' ? 'يعمل' : 'تعذّر' }}</td></tr>
        } @empty { <tr><td colspan="7" class="muted">لا يوجد استخدام بعد</td></tr> }</tbody>
      </table></div>
      <pager [paging]="runsPaging" (changed)="showRuns()" />
    }
  </div>
  <div class="actions"><span class="spacer"></span>
    @if (status()?.available) { <button class="btn primary" (click)="tabs.go('/assistant')"><icon name="sparkles" />فتح المساعد</button> }
    <button class="btn" (click)="tabs.close(tabId())"><icon name="x" />خروج <span class="k">Esc</span></button></div></div>`,
})
export class AiSettings implements OnInit {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui); auth = inject(Auth); tabs = inject(Tabs);
  status = signal<any>(null); members = signal<any[]>([]); usage = signal<any>(null);
  // both lists come whole (a company's people, the last runs) and are shown a page at a time
  private allMembers: any[] = [];
  membersPaging = new Paging(); runsPaging = new Paging(); runs = signal<any[]>([]);
  showMembers() { this.members.set(this.membersPaging.slice(this.allMembers)); }
  showRuns() { this.runs.set(this.runsPaging.slice(this.usage()?.runs ?? [])); }
  fmt = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 }));
  effortLabel = (e: string | null) => ({ low: 'سريع', medium: 'متوازن', high: 'عميق' } as Record<string, string>)[e ?? ''] ?? '';
  async ngOnInit() { await this.load(); }
  async load() {
    this.status.set(await this.api.get('/ai/status'));
    if (!this.auth.isOwner()) return;
    this.allMembers = this.status().enabled ? await this.api.get('/ai/members', undefined, { quiet: true }).catch(() => []) : [];
    this.showMembers();
    this.usage.set(!this.status().is_demo ? await this.api.get('/ai/usage', undefined, { quiet: true }).catch(() => null) : null);
    this.showRuns();
  }
  async toggle(enabled: boolean) {
    if (enabled && !(await this.ui.confirm('تفعيل المساعد الذكي', 'البيانات التي يحتاجها لطلباتكم ستُعالج لدى مزود الذكاء الاصطناعي الذي تعتمده المنصة. هل توافق؟', 'موافق، فعّل'))) { await this.load(); return; }
    await this.api.patch('/ai/settings', { enabled });
    await this.auth.refreshAi(); await this.load();
  }
  async setAccess(m: any, allow: boolean) {
    await this.api.patch(`/ai/members/${m.id}`, { ai_access: allow });
    this.ui.toast(allow ? `يمكن لـ${m.full_name} استخدام المساعد ضمن صلاحياته` : `أُوقف المساعد لـ${m.full_name}`, 'ok');
    await this.load();
  }
}

// تغيير كلمة المرور الشخصية (§6.3): only the person changes their own password.
@Component({
  selector: 'password-settings',
  template: `
  <div class="win"><div class="win-body" style="max-width:480px">
    <div class="f"><label>كلمة المرور الحالية</label><input class="inp" type="password" #a /></div>
    <div class="f"><label>كلمة المرور الجديدة</label><input class="inp" type="password" #b /></div>
    <div><button class="btn primary" (click)="save(a.value, b.value); a.value = ''; b.value = ''">تغيير كلمة المرور</button></div>
  </div></div>`,
})
export class PasswordSettings {
  tabId = input.required<number>();
  api = inject(Api); ui = inject(Ui);
  async save(current: string, next: string) { await this.api.post('/auth/password', { current, next }); this.ui.toast('تم تغيير كلمة المرور', 'ok'); }
}
