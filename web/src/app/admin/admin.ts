import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { Pager, Paging } from '../core/pager';
import { DatePipe, JsonPipe, NgTemplateOutlet } from '@angular/common';
import { Api } from '../core/api';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { KnowledgeAdmin } from './knowledge';
import { BrainAdmin } from './brain';

const TABS = ['tenants', 'templates', 'ai', 'brain', 'knowledge', 'keys', 'audit'] as const;
type Tab = typeof TABS[number];

// Platform console: companies, seats, manager invitations, templates, keys. Opening a company's books is an explicit, logged support action.
@Component({
  selector: 'admin-console', imports: [Icon, DatePipe, JsonPipe, NgTemplateOutlet, KnowledgeAdmin, BrainAdmin, Pager],
  styles: [`
    :host { display: flex; flex-direction: column; height: 100vh; }
    .top { display: flex; align-items: center; justify-content: space-between; padding: 0 16px; height: 46px; background: #2a2f3a; color: #fff; }
    .top b { font-size: 15px; } .top .btn { height: 30px; color: var(--ink); }
    .adm-nav { display: flex; gap: 2px; padding: 0 12px; background: #eceef2; border-bottom: 1px solid var(--line); }
    .adm-nav button { border: 0; background: transparent; padding: 10px 14px; cursor: pointer; border-bottom: 2px solid transparent; }
    .adm-nav button.on { border-bottom-color: var(--accent); color: var(--accent); font-weight: 600; }
    main { padding: 16px; overflow: auto; flex: 1; display: flex; flex-direction: column; gap: 14px; max-width: 1200px; width: 100%; margin: 0 auto; }
    .group { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .group h3 { margin: 0; font-size: 15px; }
    .set { display: grid; grid-template-columns: 220px 1fr auto; gap: 10px; align-items: center; }
    .providers { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
    .prov { text-align: start; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 12px 14px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; }
    .prov.on { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); } .prov small { color: var(--ink-3); }
    @media (max-width: 800px) { .providers { grid-template-columns: 1fr; } }
    @media (max-width: 800px) { .set { grid-template-columns: 1fr; } }
  `],
  template: `
  <div class="top"><b>ترينازا — لوحة إدارة المنصة</b><div style="display:flex;gap:10px;align-items:center"><span>{{ auth.user()?.full_name }}</span><button class="btn sm" (click)="auth.logout()"><icon name="x" />خروج</button></div></div>
  <div class="adm-nav">
    <button [class.on]="tab() === 'tenants'" (click)="go('tenants')">المنشآت المشتركة</button>
    <button [class.on]="tab() === 'templates'" (click)="go('templates')">قوالب الدليل</button>
    <button [class.on]="tab() === 'ai'" (click)="go('ai')">المساعد الذكي</button>
    <button [class.on]="tab() === 'brain'" (click)="go('brain')">عقل المساعد</button>
    <button [class.on]="tab() === 'knowledge'" (click)="go('knowledge')">المعرفة المهنية</button>
    <button [class.on]="tab() === 'keys'" (click)="go('keys')">المفاتيح والتكاملات</button>
    <button [class.on]="tab() === 'audit'" (click)="go('audit')">سجل المنصة</button>
  </div>
  <main>
    @switch (tab()) {
      @case ('tenants') {
        <div class="banner info">تدير اللوحة الشركات والمقاعد والقوالب والمفاتيح. الدخول إلى دفاتر شركة يكون صريحًا للدعم الفني، ويُسجَّل في سجل دخول الشركة وسجل المنصة باسمك.</div>
        <div class="kpis"><div class="kpi"><div class="l">شركات</div><div class="v">{{ tenants().length }}</div></div><div class="kpi"><div class="l">نسخ تجريبية نشطة</div><div class="v">{{ demos() }}</div></div></div>
        @if (link()) { <div class="banner warn"><div>رابط دعوة المدير (يظهر مرة واحدة، صالح 24 ساعة) — أرسله له بنفسك:<br /><input class="inp num" readonly [value]="link()" (focus)="$any($event.target).select()" /></div></div> }
        <div class="grid-wrap"><table class="grid">
          <thead><tr><th>الرمز</th><th>الشركة</th><th>النشاط</th><th>المدير</th><th>الدليل</th><th class="n">المقاعد</th><th class="n">رصيد الذكاء</th><th>الفوترة الإلكترونية</th><th>الحالة</th><th></th></tr></thead>
          <tbody>@for (t of tenantRows(); track t.id) {
            <tr><td class="num">{{ t.code }}</td><td>{{ t.name }}</td><td>{{ t.activity }}</td><td>{{ t.manager_name ?? '— (بانتظار قبول الدعوة)' }}</td>
              <td>{{ CH[t.chart_state] }} <span class="muted">({{ t.template_choice === 'manager' ? 'يختاره المدير' : 'تختاره المنصة' }})</span></td>
              <td class="n"><button class="btn sm" (click)="seats(t)">{{ t.employees + t.pending_invites }} / {{ t.seat_limit }}</button></td>
              <td class="n"><button class="btn sm" (click)="openCredits(t)">{{ fmt(+t.ai_credits) }}</button></td>
              <td><button class="btn sm" (click)="openZatca(t)">@if (t.einvoice_environment) { <span class="chip ok">مربوطة — {{ ENV[t.einvoice_environment] }}</span> } @else { <span class="chip bad">غير مربوطة</span> }</button></td>
              <td>@if (t.status === 'active') { <span class="chip ok">فعّال</span> } @else { <span class="chip bad">موقوف</span> }</td>
              <td style="display:flex;gap:4px">
                <button class="btn sm" (click)="enter(t)">دخول دعم فني</button>
                <button class="btn sm" (click)="inviteManager(t)"><icon name="user-cog" />دعوة مدير</button>
                <button class="btn sm" (click)="setStatus(t, t.status === 'active' ? 'suspended' : 'active')">{{ t.status === 'active' ? 'إيقاف' : 'تفعيل' }}</button></td></tr>
          } @empty { <tr><td colspan="10" class="muted">لا توجد شركات بعد</td></tr> }</tbody>
        </table></div>
        <pager [paging]="tenantPaging" />
        @if (zsel(); as t) {
          <div class="group">
            <div style="display:flex;justify-content:space-between;align-items:center"><h3>الربط مع هيئة الزكاة والضريبة والجمارك — {{ t.name }}</h3><button class="x" (click)="zsel.set(null)" aria-label="إغلاق"><icon name="x" /></button></div>
            @if (zst(); as z) {
              @if (z.connected) {
                <div class="banner info">مربوطة منذ {{ z.connected_at | date: 'yyyy-MM-dd HH:mm' }} في بيئة {{ ENV[z.environment] }} — الشهادة سارية حتى {{ (z.summary?.expires ?? '').slice(0, 10) }}، عدّاد الجهاز {{ z.chain.counter }}.
                  بانتظار الإرسال {{ z.counts.waiting }} · مرسلة {{ z.counts.sent }} · مرفوضة {{ z.counts.rejected }}. إعادة الربط بالأسفل تجدد الشهادة ويستمر العداد في نفس البيئة.</div>
              } @else { <div class="banner warn">الشركة غير مربوطة بالهيئة؛ لا تُرسل فواتيرها. البيئة الحالية للربط الجديد: {{ ENV[z.platform_environment] }}.</div> }
            }
            <ng-container *ngTemplateOutlet="zatcaFields; context: { f: zf }" />
            <div><button class="btn primary" [disabled]="zbusy()" (click)="connectZatca(t)"><icon name="link" />{{ zbusy() ? 'جارٍ الربط مع الهيئة…' : (zst()?.connected ? 'إعادة الربط / تجديد الشهادة' : 'ربط مع الهيئة') }}</button></div>
            @if (zerr()) { <div class="banner bad">{{ zerr() }}</div> }
          </div>
        }
        @if (sel(); as t) {
          <div class="group">
            <div style="display:flex;justify-content:space-between;align-items:center"><h3>رصيد المحاسب الذكي — {{ t.name }}</h3><button class="x" (click)="sel.set(null)" aria-label="إغلاق"><icon name="x" /></button></div>
            <div class="kpis">
              <div class="kpi"><div class="l">الرصيد المتاح</div><div class="v">{{ fmt(credit()?.balance?.available) }}</div><div class="s">الرصيد الواحد = {{ creditUsd() }} دولار من تكلفة المزود الفعلية</div></div>
              <div class="kpi"><div class="l">رصيد الباقة</div><div class="v">{{ fmt(credit()?.balance?.plan) }} / {{ fmt(credit()?.balance?.monthly) }}</div>
                <div class="s">{{ credit()?.balance?.period_end ? 'يتجدد في ' + (credit()!.balance.period_end | date: 'yyyy-MM-dd') : 'لا توجد باقة شهرية' }}</div></div>
              <div class="kpi"><div class="l">رصيد إضافي</div><div class="v">{{ fmt(credit()?.balance?.extra) }}</div><div class="s">يبقى حتى يُستهلك</div></div>
            </div>
            <div class="filters">
              <label style="font-weight:600">الرصيد الشهري للباقة</label>
              <input class="inp num" #monthly type="number" min="0" step="1" [value]="credit()?.balance?.monthly ?? 0" style="width:160px" />
              <button class="btn sm" (click)="setMonthly(t, +monthly.value)"><icon name="refresh" />حفظ وتجديد الفترة الآن</button>
            </div>
            <div class="filters">
              <input class="inp num" #amt type="number" step="1" placeholder="عدد الأرصدة (سالب للتصحيح)" style="width:220px" />
              <input class="inp" #note placeholder="ملاحظة، مثل: تحويل بنكي 500 ر.س" style="width:280px" />
              <button class="btn sm primary" (click)="addCredits(t, +amt.value, note.value); amt.value = ''; note.value = ''"><icon name="plus" />إضافة للرصيد</button>
            </div>
            <div class="grid-wrap" style="max-height:45vh"><table class="grid">
              <thead><tr><th>الوقت</th><th>العملية</th><th>المستخدم</th><th>البيان</th><th>النموذج</th><th class="n">التوكنز (دخل/خرج)</th><th class="n">التكلفة $</th><th class="n">الرصيد</th><th class="n">بعدها</th></tr></thead>
              <tbody>@for (l of ledgerRows(); track l.id) {
                <tr><td class="num">{{ l.at | date: 'yyyy-MM-dd HH:mm' }}</td><td>{{ KIND[l.kind] }}</td><td>{{ l.user_name }}</td><td>{{ l.note }}</td>
                  <td class="num muted">{{ l.model ?? '' }}</td><td class="n">{{ l.input_tokens != null ? (l.input_tokens + l.cache_read_tokens + l.cache_write_tokens) + ' / ' + l.output_tokens : '' }}</td>
                  <td class="n">{{ l.cost_usd != null ? l.cost_usd.toFixed(4) : '' }}</td>
                  <td class="n" [style.color]="l.credits < 0 ? 'var(--danger)' : 'var(--ok)'">{{ fmt(l.credits) }}</td><td class="n">{{ fmt(l.balance_after) }}</td></tr>
              } @empty { <tr><td colspan="9" class="muted">لا توجد حركات</td></tr> }</tbody>
            </table></div>
            <pager [paging]="ledgerPaging" />
          </div>
        }
        <div class="group"><h3>إنشاء شركة</h3>
          <div class="fields" style="grid-template-columns: repeat(auto-fit, minmax(280px, 1fr))">
            <div class="f"><label>رمز الشركة</label><input class="inp req num" #c /></div>
            <div class="f"><label>اسم الشركة</label><input class="inp req" #n /></div>
            <div class="f"><label>النشاط</label><input class="inp" value="تجارة الأقمشة" #ac /></div>
            <div class="f"><label>الرقم الضريبي</label><input class="inp num" #v (input)="cf.vat_number = $any($event.target).value" /></div>
            <div class="f"><label>رقم السجل التجاري</label><input class="inp num" (input)="cf.cr_number = $any($event.target).value" /></div>
            <div class="f"><label>اسم المدير</label><input class="inp req" #mn /></div>
            <div class="f"><label>بريد المدير</label><input class="inp req num" #me /></div>
            <div class="f"><label>مقاعد الموظفين</label><input class="inp num" type="number" value="2" #st /></div>
            <div class="f"><label>اختيار القالب</label><select class="inp" #tc><option value="platform">تختاره المنصة</option><option value="manager">يُفوَّض لمدير الشركة</option></select></div>
          </div>
          <label style="display:flex;gap:8px;align-items:center;font-weight:600"><input type="checkbox" [checked]="onboardNow()" (change)="onboardNow.set($any($event.target).checked)" />
            ربط الشركة مع هيئة الزكاة (الفوترة الإلكترونية) عند الإنشاء</label>
          @if (onboardNow()) {
            <div class="banner info">من بوابة فاتورة للشركة (fatoora.zatca.gov.sa) ← «إضافة جهاز جديد» يُصدر رمز OTP صالحًا ساعة. البيئة الحالية: {{ ENV[val('zatca_environment', 'sandbox')] ?? 'تجريبية' }}
              @if (val('zatca_environment', 'sandbox') === 'sandbox') { — الرمز التجريبي 123345 }.</div>
            <ng-container *ngTemplateOutlet="zatcaFields; context: { f: cf }" />
          }
          <div><button class="btn primary" [disabled]="creating()" (click)="create(c.value, n.value, ac.value, v.value, mn.value, me.value, +st.value, tc.value)">{{ creating() ? 'جارٍ الإنشاء والربط…' : 'إنشاء الشركة ودعوة مديرها' }}</button></div>
        </div>
        <ng-template #zatcaFields let-f="f">
          <div class="fields" style="grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))">
            <div class="f"><label>رمز التحقق OTP</label><input class="inp num" maxlength="6" [value]="f.otp" (input)="f.otp = $any($event.target).value" /></div>
            @if (f !== cf) { <div class="f"><label>الرقم الضريبي</label><input class="inp num" [value]="f.vat_number" (input)="f.vat_number = $any($event.target).value" /></div>
              <div class="f"><label>رقم السجل التجاري</label><input class="inp num" [value]="f.cr_number" (input)="f.cr_number = $any($event.target).value" /></div> }
            <div class="f"><label>اسم الفرع / وحدة الإصدار</label><input class="inp" [value]="f.unit_name" (input)="f.unit_name = $any($event.target).value" /></div>
            <div class="f"><label>أنواع الفواتير</label><select class="inp" (change)="f.types = $any($event.target).value"><option value="both" [selected]="f.types === 'both'">العادية والمبسطة</option>
              <option value="standard" [selected]="f.types === 'standard'">العادية فقط</option><option value="simplified" [selected]="f.types === 'simplified'">المبسطة فقط</option></select></div>
            <div class="f"><label>الشارع</label><input class="inp" [value]="f.street" (input)="f.street = $any($event.target).value" /></div>
            <div class="f"><label>رقم المبنى (4 أرقام)</label><input class="inp num" maxlength="4" [value]="f.building" (input)="f.building = $any($event.target).value" /></div>
            <div class="f"><label>الحي</label><input class="inp" [value]="f.district" (input)="f.district = $any($event.target).value" /></div>
            <div class="f"><label>المدينة</label><input class="inp" [value]="f.city" (input)="f.city = $any($event.target).value" /></div>
            <div class="f"><label>الرمز البريدي (5 أرقام)</label><input class="inp num" maxlength="5" [value]="f.postal_code" (input)="f.postal_code = $any($event.target).value" /></div>
          </div>
        </ng-template>
      }
      @case ('templates') {
        <div class="banner info">القالب المنشور ثابت؛ التحسين يُنشر إصدارًا جديدًا ولا يحدّث الشركات القائمة تلقائيًا. النشر إجراء صريح (pnpm db:setup ينشر قالب الأقمشة 1.0.0 والقالب المعتمد 2.1.0).</div>
        <table class="grid"><thead><tr><th>القالب</th><th>الإصدار</th><th>النشاط</th><th class="n">الحسابات</th><th>تاريخ النشر</th></tr></thead>
          <tbody>@for (t of templates(); track t.id) { <tr><td>{{ t.name }}</td><td class="num">{{ t.version }}</td><td>{{ t.activity }}</td><td class="n">{{ t.accounts }}</td><td class="num">{{ t.published_at | date: 'yyyy-MM-dd' }}</td></tr> }</tbody></table>
        <pager [paging]="templatePaging" (changed)="loadTemplates()" />
      }
      @case ('ai') {
        <div class="banner info">المساعد الذكي يعمل داخل التطبيق فقط، وبصلاحيات كل مستخدم. هنا تختار المزود والنموذج وتضع المفتاح؛ أصحاب المنشآت لا يرون المفتاح ولا يضعونه.</div>
        <div class="group">
          <h3>المزود</h3>
          <div class="providers">
            @for (p of PROVIDERS; track p.key) {
              <button class="prov" [class.on]="val('ai_provider', 'anthropic') === p.key" (click)="save('ai_provider', p.key)">
                <b>{{ p.label }}</b><small>{{ isSet(p.secret) ? 'المفتاح مضبوط' : 'المفتاح غير مضبوط' }}</small>
              </button>
            }
          </div>
          @for (k of aiKeys(); track k.key) {
            <div class="set">
              <label>{{ k.label }} @if (k.set) { <span class="chip ok">مضبوط</span> }</label>
              <input class="inp num" [type]="k.secret ? 'password' : 'text'" [placeholder]="k.secret ? (k.masked ?? 'غير مضبوط') : (k.hint ?? '')" [value]="k.secret ? '' : (k.value ?? '')" #ki autocomplete="off" />
              <button class="btn sm primary" (click)="save(k.key, ki.value); k.secret && (ki.value = '')"><icon name="save" />حفظ</button>
            </div>
          }
          <div class="filters">
            <button class="btn primary" [disabled]="testing()" (click)="test()"><icon name="zap" />{{ testing() ? 'جارٍ الاختبار…' : 'اختبار الاتصال' }}</button>
            @if (tested(); as r) {
              @if (r.ok) { <span class="chip ok">يعمل — {{ r.provider }} / {{ r.model }} ({{ r.ms }} ms)</span><span class="muted">{{ r.reply }}</span> }
              @else { <span class="chip bad">تعذّر: {{ r.message }}</span> }
            }
          </div>
        </div>
        <div class="group"><h3>الهوية والحدود والتسعير</h3>
          @for (k of aiRest(); track k.key) {
            <div class="set">
              <label>{{ k.label }}</label>
              <input class="inp num" type="text" [placeholder]="k.hint ?? ''" [value]="k.value ?? ''" #ri autocomplete="off" />
              <button class="btn sm primary" (click)="save(k.key, ri.value)"><icon name="save" />حفظ</button>
            </div>
          }
          <p class="muted" style="margin:0">أسعار Claude معروفة للنظام. عند اختيار GPT أو Gemini اضبط سعر المدخلات والمخرجات بالدولار لكل مليون رمز، وإلا حُسبت التكلفة بأعلى سعر معروف.</p>
        </div>
      }
      @case ('brain') { <admin-brain /> }
      @case ('knowledge') { <admin-knowledge [docId]="docId()" (opened)="docOpened($event)" /> }
      @case ('keys') {
        <div class="banner warn">المفاتيح السرية تُشفّر قبل حفظها ولا تُعرض مرة أخرى (يظهر آخر 4 أحرف فقط). اتركها فارغة واضغط حفظ لحذفها.</div>
        @for (g of groups(); track g) {
          <div class="group"><h3>{{ g }}</h3>
            @for (s of byGroup(g); track s.key) {
              <div class="set">
                <label>{{ s.label }} @if (s.set) { <span class="chip ok">مضبوط</span> }</label>
                <input class="inp num" [type]="s.secret ? 'password' : 'text'" [placeholder]="s.secret ? (s.masked ?? 'غير مضبوط') : (s.hint ?? '')" [value]="s.secret ? '' : (s.value ?? '')" #inp autocomplete="off" />
                <button class="btn sm primary" (click)="save(s.key, inp.value); s.secret && (inp.value = '')"><icon name="save" />حفظ</button>
              </div>
            }
          </div>
        }
      }
      @case ('audit') {
        <div class="grid-wrap"><table class="grid">
          <thead><tr><th>الوقت</th><th>المستخدم</th><th>العملية</th><th>الشركة</th><th>التفاصيل</th></tr></thead>
          <tbody>@for (a of audit(); track a.id) { <tr><td class="num">{{ a.at | date: 'yyyy-MM-dd HH:mm' }}</td><td class="num">{{ a.username }}</td><td>{{ a.action }}</td><td>{{ a.company_name }}</td><td class="num muted">{{ a.detail | json }}</td></tr> }</tbody>
        </table></div>
        <pager [paging]="auditPaging" (changed)="loadAudit()" />
      }
    }
  </main>`,
})
export class AdminConsole implements OnInit {
  api = inject(Api); auth = inject(Auth); ui = inject(Ui);
  tab = signal<Tab>('tenants'); docId = signal<number | null>(null);
  templates = signal<any[]>([]); link = signal('');
  tenants = signal<any[]>([]); demos = signal(0); settings = signal<any[]>([]); audit = signal<any[]>([]);
  sel = signal<any>(null); credit = signal<any>(null);
  ENV: Record<string, string> = { sandbox: 'تجريبية', simulation: 'محاكاة', production: 'إنتاج' };
  private blankZatca = () => ({ otp: '', vat_number: '', cr_number: '', unit_name: '', types: 'both', street: '', building: '', district: '', city: '', postal_code: '' });
  cf: any = this.blankZatca(); zf: any = this.blankZatca();
  onboardNow = signal(true); creating = signal(false);
  zsel = signal<any>(null); zst = signal<any>(null); zbusy = signal(false); zerr = signal('');
  private zatcaBody = (f: any) => ({ otp: f.otp.trim(), unit_name: f.unit_name || undefined, types: f.types, vat_number: f.vat_number || undefined, cr_number: f.cr_number || undefined,
    address: { street: f.street, building: f.building, district: f.district, city: f.city, postal_code: f.postal_code } });
  KIND: Record<string, string> = { topup: 'شحن رصيد', usage: 'استخدام', adjust: 'تصحيح', plan: 'تجديد الباقة' };
  PROVIDERS = [
    { key: 'anthropic', label: 'Claude — Anthropic', secret: 'anthropic_api_key' },
    { key: 'openai', label: 'GPT — OpenAI', secret: 'openai_api_key' },
    { key: 'gemini', label: 'Gemini — Google', secret: 'gemini_api_key' },
  ];
  private AI_GROUP = 'الذكاء الاصطناعي';
  testing = signal(false); tested = signal<any>(null);
  val = (key: string, d = '') => this.settings().find((s) => s.key === key)?.value || d;
  isSet = (key: string) => !!this.settings().find((s) => s.key === key)?.set;
  // the chosen provider's key (and base address) and the model; the rest of the AI settings below
  aiKeys = computed(() => {
    const p = this.val('ai_provider', 'anthropic');
    const want = [`${p}_api_key`, ...(p === 'openai' ? ['openai_base_url'] : []), 'ai_model', 'ai_effort'];
    return want.map((k) => this.settings().find((s) => s.key === k)).filter(Boolean);
  });
  aiRest = computed(() => this.settings().filter((s) => s.group === this.AI_GROUP && !s.secret && !['ai_provider', 'openai_base_url', 'ai_model', 'ai_effort'].includes(s.key)));
  creditUsd = computed(() => this.settings().find((s) => s.key === 'ai_credit_usd')?.value ?? '0.01');
  fmt = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 }));
  groups = computed(() => [...new Set(this.settings().filter((s) => s.group !== this.AI_GROUP).map((s) => s.group))]);
  byGroup = (g: string) => this.settings().filter((s) => s.group === g);
  // each tab is its own address (/admin/<tab>, /admin/knowledge/<id>), so a refresh comes back to it
  async ngOnInit() {
    this.fromUrl();
    addEventListener('popstate', () => this.fromUrl());
    await this.load(); this.settings.set(await this.api.get('/admin/settings'));
  }
  private fromUrl() {
    const [, tab, id] = location.pathname.match(/^\/admin\/([a-z]+)(?:\/(\d+))?/) ?? [];
    this.tab.set(TABS.includes(tab as Tab) ? tab as Tab : 'tenants'); this.docId.set(id ? Number(id) : null); this.enterTab();
  }
  go(tab: Tab) {
    this.tab.set(tab); this.docId.set(null);
    history.pushState(null, '', `/admin/${tab}`);
    this.enterTab();
  }
  private enterTab() {
    if (this.tab() === 'templates') this.loadTemplates();
    if (this.tab() === 'audit') this.loadAudit();
  }
  docOpened(id: number | null) { history.replaceState(null, '', id ? `/admin/knowledge/${id}` : '/admin/knowledge'); }
  CH: Record<string, string> = { pending_template: 'بانتظار التأسيس', manual: 'يدوي', inherited: 'موروث', from_template: 'من قالب' };
  async load() { const r = await this.api.get('/admin/companies'); this.tenants.set(r.companies); this.demos.set(r.active_demos); }
  async loadTemplates() { this.templates.set(this.templatePaging.take(await this.api.get('/admin/templates', this.templatePaging.params()))); }
  // the companies list comes whole (its count is shown above it), the credit ledger with its balance; both shown a page at a time
  tenantPaging = new Paging(); ledgerPaging = new Paging(); templatePaging = new Paging(); auditPaging = new Paging();
  tenantRows = computed(() => { const at = (this.tenantPaging.page() - 1) * this.tenantPaging.size(); return this.tenants().slice(at, at + this.tenantPaging.size()); });
  ledgerRows = computed(() => { const at = (this.ledgerPaging.page() - 1) * this.ledgerPaging.size(); return (this.credit()?.ledger ?? []).slice(at, at + this.ledgerPaging.size()) as any[]; });
  private keepTotals = effect(() => {
    this.tenantPaging.total.set(this.tenants().length); if (this.tenantPaging.page() > this.tenantPaging.pages()) this.tenantPaging.go(this.tenantPaging.pages());
    this.ledgerPaging.total.set(this.credit()?.ledger?.length ?? 0); if (this.ledgerPaging.page() > this.ledgerPaging.pages()) this.ledgerPaging.go(this.ledgerPaging.pages());
  });
  async seats(t: any) {
    const v = await this.ui.prompt('حد المقاعد', `${t.name}: المستخدم حاليًا ${t.employees} موظف + ${t.pending_invites} دعوة. خفض الحد لا يوقف أحدًا، ويمنع إضافة استخدام جديد فوقه.`, 'عدد مقاعد الموظفين', 'حفظ');
    if (v === null) return;
    await this.api.post(`/admin/companies/${t.id}/seats`, { limit: Number(v) }); await this.load();
  }
  async inviteManager(t: any) {
    const name = await this.ui.prompt('دعوة مدير', 'عند القبول يصبح المدعو المدير الفعال الوحيد، ويتوقف المدير السابق دون فقد نسبة قيوده.', 'اسم المدير', 'التالي');
    if (!name) return;
    const email = await this.ui.prompt('دعوة مدير', name, 'البريد الإلكتروني', 'إنشاء الدعوة');
    if (!email) return;
    this.link.set((await this.api.post(`/admin/companies/${t.id}/manager-invite`, { name, email })).link);
  }
  async enter(t: any) {
    const reason = await this.ui.prompt('دخول الدعم الفني', `سيظهر دخولك في سجل دخول "${t.name}" باسمك، وتُنسب إليك كل إجراءاتك.`, 'سبب الدخول (مثل رقم البلاغ)', 'دخول');
    if (!reason) return;
    await this.api.post(`/admin/companies/${t.id}/enter`, { reason });
    await this.auth.enter(t.id);
  }
  async loadAudit() { this.audit.set(this.auditPaging.take(await this.api.get('/admin/audit', this.auditPaging.params()))); }
  async test() {
    this.testing.set(true); this.tested.set(null);
    try { this.tested.set(await this.api.post('/admin/ai/test', {})); } finally { this.testing.set(false); }
  }
  async setMonthly(t: any, credits: number) {
    if (!Number.isFinite(credits) || credits < 0) { this.ui.toast('أدخل رصيداً شهرياً صحيحاً', 'bad'); return; }
    await this.api.put(`/admin/companies/${t.id}/ai-plan`, { monthly_credits: credits });
    this.ui.toast('حُفظت الباقة وبدأت فترة جديدة', 'ok');
    await this.openCredits(t); await this.load();
  }
  async setStatus(t: any, status: string) {
    if (status === 'suspended' && !(await this.ui.confirm('إيقاف المنشأة', `سيتم منع جميع مستخدمي "${t.name}" من الدخول. البيانات لا تُحذف.`, 'إيقاف', true))) return;
    await this.api.patch(`/admin/companies/${t.id}`, { status }); await this.load();
  }
  async create(code: string, name: string, activity: string, vat_number: string, manager_name: string, manager_email: string, seat_limit: number, template_choice: string) {
    const zatca = this.onboardNow() ? this.zatcaBody(this.cf) : null;
    if (zatca && !/^\d{6}$/.test(zatca.otp)) { this.ui.toast('أدخل رمز OTP (6 أرقام) أو ألغِ خيار الربط عند الإنشاء', 'bad'); return; }
    this.creating.set(true);
    try {
      const r = await this.api.post('/admin/companies', { code, name, activity, vat_number: vat_number || undefined, cr_number: this.cf.cr_number || undefined,
        manager_name, manager_email, seat_limit, template_choice, zatca });
      this.link.set(r.manager_invite_link ?? '');
      if (r.einvoice_error) this.ui.toast(`أُنشئت الشركة، لكن لم يتم الربط مع الهيئة: ${r.einvoice_error} — أعد المحاولة من عمود الفوترة الإلكترونية`, 'bad');
      else this.ui.toast(r.einvoice ? 'أُنشئت الشركة ورُبطت مع الهيئة' : 'أُنشئت الشركة', 'ok');
      this.cf = this.blankZatca();
      await this.load();
    } finally { this.creating.set(false); }
  }
  async openZatca(t: any) {
    this.zsel.set(t); this.zst.set(null); this.zerr.set('');
    const z = await this.api.get(`/admin/companies/${t.id}/einvoice`);
    const a = z.seller?.address ?? {};
    this.zf = { ...this.blankZatca(), otp: z.sandbox_otp ?? '', vat_number: z.company.vat_number ?? '', cr_number: z.company.cr_number ?? '', unit_name: z.seller?.unit_name ?? '',
      types: z.seller?.types ?? 'both', street: a.street ?? '', building: a.building ?? '', district: a.district ?? '', city: a.city ?? '', postal_code: a.postal_code ?? '' };
    this.zst.set(z);
  }
  async connectZatca(t: any) {
    this.zbusy.set(true); this.zerr.set('');
    try { this.zst.set(await this.api.post(`/admin/companies/${t.id}/einvoice`, this.zatcaBody(this.zf), { quiet: true })); this.ui.toast('تم الربط مع الهيئة', 'ok'); await this.load(); }
    catch (e) { this.zerr.set((e as Error).message); } finally { this.zbusy.set(false); }
  }
  async openCredits(t: any) { if (this.sel()?.id !== t.id) this.ledgerPaging.reset(); this.sel.set(t); this.credit.set(await this.api.get(`/admin/companies/${t.id}/credits`)); }
  async addCredits(t: any, credits: number, note: string) {
    if (!credits) { this.ui.toast('أدخل عدد الأرصدة', 'bad'); return; }
    await this.api.post(`/admin/companies/${t.id}/credits`, { credits, note: note.trim() || undefined });
    this.ui.toast('تم تحديث الرصيد', 'ok');
    await this.openCredits(t); await this.load();
  }
  async save(key: string, value: string) {
    this.settings.set(await this.api.put(`/admin/settings/${key}`, { value: value.trim() || null }));
    this.ui.toast('تم الحفظ', 'ok');
  }
}
