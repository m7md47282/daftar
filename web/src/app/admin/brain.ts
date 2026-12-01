import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { Pager, Paging } from '../core/pager';
import { DatePipe } from '@angular/common';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { LessonsAdmin } from './lessons';

// What the AI accountant works by, open to the platform admin: its rules, the checks it makes before each job, what it
// learned (from the experts and in each company), and the exact instructions one person's chat gets. Every text here is
// editable; the original stays one click away, and each change is kept.
type Row = {
  key: string; kind: 'rule' | 'procedure'; title: string; trigger: string | null; body: string; only?: 'onboarding' | 'expert';
  active: boolean; custom: boolean; edited: boolean; updated_at: string | null; updated_by: string | null;
  default: { title: string; trigger: string | null; body: string } | null;
};
type View = 'rules' | 'procedures' | 'learning' | 'preview';
type Member = { company_id: number; company: string; user_id: number; full_name: string; role: string };

@Component({
  selector: 'admin-brain', imports: [Icon, DatePipe, LessonsAdmin, Pager],
  styles: [`
    :host { display: contents; }
    .group { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .group h3 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .tabs2 { display: flex; gap: 6px; flex-wrap: wrap; }
    .tabs2 button.on { border-color: var(--accent); color: var(--accent); }
    .sec { border: 1px solid var(--line); border-radius: 6px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .sec.off { opacity: .6; }
    .sec.edited { box-shadow: inset 3px 0 0 var(--accent); }
    .head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .head b { font-size: 14px; }
    .meta { font-size: 12px; color: var(--ink-3); }
    textarea.inp { width: 100%; line-height: 1.8; font-size: 13px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .switch { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px; }
    .switch input { width: 34px; height: 18px; accent-color: var(--ok); }
    .hist { border-top: 1px dashed var(--line); padding-top: 8px; display: grid; gap: 6px; }
    .hist div { font-size: 12.5px; background: var(--bg, #f7f8fa); border-radius: 4px; padding: 6px 8px; white-space: pre-wrap; max-height: 8em; overflow: auto; }
    .kpis2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; }
    .kpis2 div { border: 1px solid var(--line); border-radius: 6px; padding: 10px; }
    .kpis2 b { display: block; font-size: 20px; }
    pre.prompt { white-space: pre-wrap; background: var(--bg, #f7f8fa); border: 1px solid var(--line); border-radius: 6px; padding: 12px; font: 13px/1.8 inherit; max-height: 70vh; overflow: auto; margin: 0; }
    .mem { display: flex; gap: 8px; align-items: flex-start; border-bottom: 1px solid var(--line); padding: 6px 0; }
    .mem input { flex: 1; }
    @media (max-width: 700px) { .actions .inp { width: 100% !important; } }
  `],
  template: `
    <div class="group">
      <h3><icon name="brain" />عقل المساعد</h3>
      <p class="muted" style="margin:0">هنا كل ما يعمل به المساعد: طريقة كلامه، وما يفحصه في النظام قبل كل مهمة، وما تعلّمه من الخبراء ومن كل منشأة. أي تعديل يطبّقه المساعد من الطلب التالي في كل المنشآت، والنص الأصلي يبقى قابلاً للاستعادة.</p>
      <div class="tabs2">
        <button class="btn sm" [class.on]="view() === 'rules'" (click)="view.set('rules')"><icon name="message-circle" />طريقة عمله ({{ rules().length }})</button>
        <button class="btn sm" [class.on]="view() === 'procedures'" (click)="view.set('procedures')"><icon name="list-checks" />إجراءات العمل ({{ procedures().length }})</button>
        <button class="btn sm" [class.on]="view() === 'learning'" (click)="openLearning()"><icon name="graduation-cap" />ما تعلّمه</button>
        <button class="btn sm" [class.on]="view() === 'preview'" (click)="openPreview()"><icon name="eye" />ما يراه المساعد</button>
      </div>
    </div>

    @switch (view()) {
      @case ('rules') { <div class="group">
        <p class="muted" style="margin:0">التعليمات الثابتة بالترتيب الذي يقرؤه المساعد. <code>{{ '{' + '{name}' + '}' }}</code> يُستبدل باسم المساعد. ما يضيفه النظام حولها (من يخدم، الدروس، المراجع، الذاكرة) يظهر في «ما يراه المساعد».</p>
        @for (s of rules(); track s.key) {
          <div class="sec" [class.off]="!s.active" [class.edited]="s.edited">
            <div class="head"><b>{{ s.title }}</b>
              @if (s.only === 'onboarding') { <span class="chip">لمنشأة جديدة فقط</span> }
              @if (s.only === 'expert') { <span class="chip">للمحاسب الخبير فقط</span> }
              @if (s.edited) { <span class="chip">معدّل</span> }
              <span class="meta">@if (s.updated_at) { {{ s.updated_by }} · {{ s.updated_at | date: 'yyyy-MM-dd HH:mm' }} }</span>
            </div>
            <textarea class="inp" [rows]="rowsFor(s.body)" #b [value]="s.body"></textarea>
            <div class="actions">
              <label class="switch"><input type="checkbox" [checked]="s.active" (change)="toggle(s, $any($event.target))" />{{ s.active ? 'يعمل به' : 'موقوف' }}</label>
              <button class="btn sm primary" (click)="save(s, { body: b.value })"><icon name="save" />حفظ</button>
              @if (s.edited) { <button class="btn sm" (click)="reset(s)"><icon name="rotate-ccw" />استعادة الأصل</button> }
              <button class="btn sm" (click)="showHistory(s)"><icon name="history" />السجل</button>
            </div>
            @if (histKey() === s.key) { <div class="hist">@for (h of hist(); track h.id) { <div><b>{{ h.note }}</b> — {{ h.by }} · {{ h.changed_at | date: 'yyyy-MM-dd HH:mm' }}<br />{{ h.body }}</div> } @empty { <span class="muted">لم يُعدَّل بعد.</span> }</div> }
          </div>
        }
      </div> }

      @case ('procedures') { <div class="group">
        <p class="muted" style="margin:0">ما يفحصه المساعد في النظام قبل كل مهمة، خطوة خطوة، بالترتيب نفسه في كل مرة. «متى» هي الكلمات التي يقولها صاحب العمل فيعرف المساعد أن هذا الإجراء هو المطلوب. دروس الخبراء تتقدم عليها إذا تعارضت.</p>
        @for (s of procedures(); track s.key) {
          <div class="sec" [class.off]="!s.active" [class.edited]="s.edited">
            <div class="actions"><input class="inp" style="flex:1;min-width:200px;font-weight:600" #t [value]="s.title" aria-label="العنوان" />
              @if (s.custom) { <span class="chip">أضفته الإدارة</span> } @else if (s.edited) { <span class="chip">معدّل</span> }
              <span class="meta">@if (s.updated_at) { {{ s.updated_by }} · {{ s.updated_at | date: 'yyyy-MM-dd' }} }</span></div>
            <input class="inp" #tr [value]="s.trigger ?? ''" placeholder="متى: عندما يقول صاحب العمل…" aria-label="متى" />
            <textarea class="inp" [rows]="rowsFor(s.body)" #b [value]="s.body"></textarea>
            <div class="actions">
              <label class="switch"><input type="checkbox" [checked]="s.active" (change)="toggle(s, $any($event.target))" />{{ s.active ? 'يعمل به' : 'موقوف' }}</label>
              <button class="btn sm primary" (click)="save(s, { title: t.value, trigger: tr.value, body: b.value })"><icon name="save" />حفظ</button>
              @if (s.custom) { <button class="btn sm danger" (click)="reset(s)"><icon name="trash" />حذف</button> }
              @else if (s.edited) { <button class="btn sm" (click)="reset(s)"><icon name="rotate-ccw" />استعادة الأصل</button> }
              <button class="btn sm" (click)="showHistory(s)"><icon name="history" />السجل</button>
            </div>
            @if (histKey() === s.key) { <div class="hist">@for (h of hist(); track h.id) { <div><b>{{ h.note }}</b> — {{ h.by }} · {{ h.changed_at | date: 'yyyy-MM-dd HH:mm' }}<br />{{ h.body }}</div> } @empty { <span class="muted">لم يُعدَّل بعد.</span> }</div> }
          </div>
        }
        <div class="sec">
          <b>إجراء جديد</b>
          <input class="inp" #nt placeholder="العنوان: مثل «تحويل بضاعة بين الفروع»" />
          <input class="inp" #ntr placeholder="متى: عندما يقول: انقل، حوّل البضاعة للفرع…" />
          <textarea class="inp" rows="5" #nb placeholder="1. …&#10;2. …&#10;3. …"></textarea>
          <div class="actions"><button class="btn sm primary" (click)="add(nt, ntr, nb)"><icon name="plus" />إضافة الإجراء</button></div>
        </div>
      </div> }

      @case ('learning') {
        <div class="group">
          <h3><icon name="chart-column" />ما تعلّمه المساعد</h3>
          @if (learning(); as L) {
            <div class="kpis2">
              <div><span class="muted">دروس من الخبراء (تعمل)</span><b>{{ sum(L.experts, 'active') }}</b></div>
              <div><span class="muted">ما يعرفه عن المنشآت</span><b>{{ sum(L.companies, 'company') }}</b></div>
              <div><span class="muted">ما يعرفه عن الأشخاص</span><b>{{ sum(L.companies, 'person') }}</b></div>
              <div><span class="muted">محادثات</span><b>{{ sum(L.companies, 'chats') }}</b></div>
            </div>
            <div class="grid-wrap"><table class="grid">
              <thead><tr><th>الخبير</th><th class="n">دروس</th><th class="n">تعمل الآن</th><th>آخر درس</th></tr></thead>
              <tbody>@for (e of expertRows(); track e.id) { <tr><td>{{ e.full_name }} <span class="muted">{{ e.username }}</span></td><td class="n">{{ e.lessons }}</td><td class="n">{{ e.active }}</td><td>{{ e.last ? (e.last | date: 'yyyy-MM-dd') : '—' }}</td></tr> }
              @empty { <tr><td colspan="4" class="muted">لا يوجد خبراء بعد.</td></tr> }</tbody>
            </table></div>
            <pager [paging]="expertPaging" />
            <div class="grid-wrap"><table class="grid">
              <thead><tr><th>المنشأة</th><th class="n">عن المنشأة</th><th class="n">عن الأشخاص</th><th class="n">أشخاص</th><th class="n">محادثات</th><th>آخر تعلّم</th><th></th></tr></thead>
              <tbody>@for (c of companyRows(); track c.id) { <tr><td>{{ c.name }}</td><td class="n">{{ c.company }}</td><td class="n">{{ c.person }}</td><td class="n">{{ c.people }}</td><td class="n">{{ c.chats }}</td><td>{{ c.last ? (c.last | date: 'yyyy-MM-dd') : '—' }}</td>
                <td><button class="btn sm" (click)="openCompany(c)"><icon name="eye" />عرض وتعديل</button></td></tr> }</tbody>
            </table></div>
            <pager [paging]="companyPaging" />
          }
        </div>
        @if (company(); as C) {
          <div class="group">
            <h3>ما يعرفه في «{{ C.name }}»</h3>
            @for (m of C.memories; track m.id) {
              <div class="mem"><span class="chip">{{ m.about_user ? 'عن ' + m.about_user : 'عن المنشأة' }}</span>
                <input class="inp" #mt [value]="m.text" />
                <button class="btn sm" (click)="editMemory(C, m, mt.value)"><icon name="save" /></button>
                <button class="btn sm danger" (click)="deleteMemory(C, m)" aria-label="حذف"><icon name="trash" /></button></div>
            } @empty { <p class="muted" style="margin:0">لم يتعلم شيئاً هنا بعد.</p> }
            @if (C.summaries.length) {
              <b>ملخصات آخر المحادثات</b>
              @for (s of C.summaries; track $index) { <div class="meta"><b>{{ s.by }}</b> · {{ s.updated_at | date: 'yyyy-MM-dd' }} — {{ s.title }}<br />{{ s.summary }}</div> }
            }
          </div>
        }
        <admin-lessons />
      }

      @case ('preview') { <div class="group">
        <p class="muted" style="margin:0">التعليمات الكاملة كما يقرؤها المساعد الآن لشخص في منشأة: نصوصك، وإجراءات العمل، ودروس الخبراء، وتعليمات المنصة، وفهرس المراجع، وما يتذكره عن هذا الشخص ومنشأته.</p>
        <div class="actions">
          <select class="inp" style="min-width:320px" #who (change)="preview(who.value)">
            <option value="">اختر المنشأة والمستخدم…</option>
            @for (m of members(); track m.company_id + '-' + m.user_id) { <option [value]="m.company_id + ':' + m.user_id">{{ m.company }} — {{ m.full_name }} ({{ m.role === 'manager' ? 'المالك' : 'موظف' }})</option> }
          </select>
          @if (shown(); as P) { <span class="meta">{{ P.chars.toLocaleString('en-US') }} حرف · {{ P.lessons }} درس · {{ P.memories }} ذاكرة · {{ P.tools.length }} أداة@if (P.onboarding) { · يتعرّف على المنشأة } @if (P.expert) { · خبير }</span> }
        </div>
        @if (shown(); as P) { <pre class="prompt">{{ P.system }}</pre> }
      </div> }
    }
  `,
})
export class BrainAdmin implements OnInit {
  api = inject(Api); ui = inject(Ui);
  rows = signal<Row[]>([]); view = signal<View>('rules');
  rules = computed(() => this.rows().filter((r) => r.kind === 'rule'));
  procedures = computed(() => this.rows().filter((r) => r.kind === 'procedure'));
  histKey = signal<string | null>(null); hist = signal<any[]>([]);
  learning = signal<any>(null); company = signal<any>(null);
  // the learning overview comes whole (the totals above add every row); its two tables are shown a page at a time
  expertPaging = new Paging(); companyPaging = new Paging();
  expertRows = signal<any[]>([]); companyRows = signal<any[]>([]);
  private learningView = effect(() => {
    this.expertRows.set(this.expertPaging.slice(this.learning()?.experts ?? []));
    this.companyRows.set(this.companyPaging.slice(this.learning()?.companies ?? []));
  });
  members = signal<Member[]>([]); shown = signal<any>(null);

  ngOnInit() { void this.load(); }
  async load() { this.rows.set(await this.api.get('/admin/ai/brain')); }
  rowsFor = (s: string) => Math.min(24, Math.max(4, s.split('\n').length + 1));
  sum = (rows: any[], k: string) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);

  async save(s: Row, e: { title?: string; trigger?: string; body: string }) {
    await this.api.put(`/admin/ai/brain/${s.key}`, e);
    this.ui.toast('حُفظ — يعمل به المساعد من الطلب التالي', 'ok');
    await this.load();
  }
  async toggle(s: Row, box: HTMLInputElement) {
    try { await this.api.put(`/admin/ai/brain/${s.key}`, { active: box.checked }); await this.load(); } catch { box.checked = !box.checked; }
  }
  async reset(s: Row) {
    const custom = s.custom;
    if (!(await this.ui.confirm(custom ? 'حذف الإجراء' : 'استعادة النص الأصلي', custom ? 'سيُحذف هذا الإجراء، ولن يعمل به المساعد.' : 'سيرجع هذا القسم إلى نصه الأصلي، ويبقى تعديلك في السجل.', custom ? 'حذف' : 'استعادة', custom))) return;
    await this.api.del(`/admin/ai/brain/${s.key}`);
    await this.load();
  }
  async showHistory(s: Row) {
    if (this.histKey() === s.key) { this.histKey.set(null); return; }
    this.hist.set(await this.api.get(`/admin/ai/brain/${s.key}/history`)); this.histKey.set(s.key);
  }
  async add(t: HTMLInputElement, tr: HTMLInputElement, b: HTMLTextAreaElement) {
    await this.api.post('/admin/ai/brain', { title: t.value, trigger: tr.value || null, body: b.value });
    t.value = tr.value = b.value = '';
    this.ui.toast('أُضيف الإجراء', 'ok');
    await this.load();
  }

  async openLearning() { this.view.set('learning'); this.learning.set(await this.api.get('/admin/ai/learning')); }
  async openCompany(c: { id: number; name: string }) { this.company.set({ ...c, ...(await this.api.get(`/admin/ai/learning/${c.id}`)) }); }
  async editMemory(C: any, m: any, text: string) { await this.api.patch(`/admin/ai/learning/${C.id}/${m.id}`, { text }); this.ui.toast('عُدّلت', 'ok'); await this.openCompany(C); }
  async deleteMemory(C: any, m: any) {
    if (!(await this.ui.confirm('حذف من الذاكرة', `«${m.text}»`, 'حذف', true))) return;
    await this.api.del(`/admin/ai/learning/${C.id}/${m.id}`);
    await this.openCompany(C); this.learning.set(await this.api.get('/admin/ai/learning'));
  }

  async openPreview() { this.view.set('preview'); if (!this.members().length) this.members.set(await this.api.get('/admin/ai/members')); }
  async preview(v: string) {
    if (!v) { this.shown.set(null); return; }
    const [company_id, user_id] = v.split(':');
    this.shown.set(await this.api.get('/admin/ai/preview', { company_id, user_id }));
  }
}
