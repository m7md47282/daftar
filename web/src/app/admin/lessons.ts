import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Pager, Paging } from '../core/pager';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';

// Feedback from the platform's expert accountants, and the switch that trains the AI accountant with it. An expert rates
// a reply (correct / needs correcting, with the right answer) or teaches the assistant in a chat. It applies at once: from
// the next request every company's assistant follows it. Here the platform admin edits the wording or switches it off.
type Lesson = {
  id: number; text: string; topic: string; trigger: string | null; rating: 'good' | 'bad' | null; question: string | null; answer: string | null; active: boolean;
  reviewed_at: string | null; reviewed_by: string | null; created_at: string; by: string; company: string | null;
};
type Expert = { id: number; username: string; full_name: string; email: string | null };
type View = 'on' | 'off';

@Component({
  selector: 'admin-lessons', imports: [Icon, DatePipe, Pager],
  styles: [`
    :host { display: contents; }
    .group { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .group h3 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .people { display: flex; flex-wrap: wrap; gap: 6px; }
    .people .chip { display: inline-flex; align-items: center; gap: 6px; }
    .people button { border: 0; background: none; cursor: pointer; padding: 0; color: inherit; display: inline-flex; }
    .tabs2 { display: flex; gap: 6px; flex-wrap: wrap; }
    .tabs2 button.on { border-color: var(--accent); color: var(--accent); }
    .fb { border: 1px solid var(--line); border-radius: 6px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .fb.live { border-color: var(--ok); box-shadow: inset 3px 0 0 var(--ok); }
    .meta { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 12px; color: var(--ink-3); }
    .qa { display: grid; gap: 6px; }
    .qa div { background: var(--bg, #f7f8fa); border-radius: 4px; padding: 8px 10px; font-size: 13px; line-height: 1.7; white-space: pre-wrap; max-height: 9em; overflow: auto; }
    .qa b { display: block; font-size: 11.5px; color: var(--ink-3); margin-bottom: 2px; }
    label.t { font-size: 12px; color: var(--ink-3); }
    textarea.inp { width: 100%; line-height: 1.7; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-weight: 600; font-size: 13px; }
    .switch input { width: 36px; height: 20px; accent-color: var(--ok); cursor: pointer; }
    .chip.good { background: var(--ok-soft); color: var(--ok); } .chip.bad { background: var(--danger-soft); color: var(--danger); }
    .chip.warn { background: #fff4d6; color: #7a5400; }
  `],
  template: `
    <div class="group">
      <h3><icon name="graduation-cap" />تدريب المساعد من ملاحظات المحاسبين الخبراء</h3>
      <p class="muted" style="margin:0">المحاسب الخبير من فريق المنصة يقيّم ردود المساعد (صحيح / يحتاج تصحيح مع الإجابة الصحيحة). ويعلّمه في المحادثة كيف يتعامل مع كل طلب. يعمل المساعد بكل درس <b>فوراً</b> في كل المنشآت ومع كل المستخدمين، وتصل الدروس هنا مع السؤال والرد؛ يمكنك تعديل صياغتها أو إيقافها في أي وقت.</p>

      <div class="people">
        <span class="muted">الخبراء:</span>
        @for (e of experts(); track e.id) {
          <span class="chip">{{ e.full_name }} <span class="muted">{{ e.username }}</span><button (click)="setExpert(e.username, false)" title="إزالة من الخبراء" aria-label="إزالة"><icon name="x" /></button></span>
        } @empty { <span class="muted">لا يوجد خبراء بعد.</span> }
      </div>
      <div class="actions">
        <input class="inp" style="width:260px" #lg placeholder="اسم المستخدم أو البريد" (keydown.enter)="setExpert(lg.value, true); lg.value = ''" />
        <button class="btn" (click)="setExpert(lg.value, true); lg.value = ''"><icon name="plus" />إضافة خبير</button>
        <span class="muted">يحتاج الخبير حساباً في منشأة مفعّل فيها المساعد (مثل منشأة التدريب).</span>
      </div>

      <div class="tabs2">
        <button class="btn sm" [class.on]="view() === 'on'" (click)="setView('on')">يتعلم منها المساعد ({{ count().on }})</button>
        <button class="btn sm" [class.on]="view() === 'off'" (click)="setView('off')">موقوفة ({{ count().off }})</button>
      </div>

      @for (l of shown(); track l.id) {
        <div class="fb" [class.live]="l.active">
          <div class="meta">
            @if (l.rating) { <span class="chip" [class]="l.rating">{{ l.rating === 'good' ? 'صحيح' : 'يحتاج تصحيح' }}</span> }
            <span>#{{ l.id }} · {{ l.by }}@if (l.company) { — {{ l.company }} } · {{ l.created_at | date: 'yyyy-MM-dd HH:mm' }}</span>
            @if (l.reviewed_at) { <span>· عدّلها {{ l.reviewed_by }} {{ l.reviewed_at | date: 'yyyy-MM-dd' }}</span> }
          </div>
          @if (l.question || l.answer) {
            <div class="qa">
              @if (l.question) { <div><b>سؤال المستخدم</b>{{ l.question }}</div> }
              @if (l.answer) { <div><b>رد المساعد</b>{{ l.answer }}</div> }
            </div>
          }
          @if (l.trigger) { <div class="muted"><b>متى:</b> {{ l.trigger }}</div> }
          <label class="t">ما يتبعه المساعد</label>
          <textarea class="inp" rows="6" #tx [value]="l.text" placeholder="لم يكتب الخبير تصحيحاً — اكتب القاعدة أو اتركها موقوفة"></textarea>
          <div class="actions">
            <input class="inp" #tp [value]="l.topic" style="width:200px" aria-label="الموضوع" />
            <label class="switch"><input type="checkbox" [checked]="l.active" (change)="train(l, $any($event.target), tx.value, tp.value)" />{{ l.active ? 'يتعلم منها المساعد' : 'تفعيل' }}</label>
            <button class="btn sm" (click)="save(l, tx.value, tp.value)"><icon name="save" />حفظ الصياغة</button>
            <button class="btn sm danger" (click)="remove(l)"><icon name="trash" />حذف</button>
          </div>
        </div>
      } @empty { <p class="muted" style="margin:0">{{ view() === 'on' ? 'لم يعلّم الخبراء المساعد شيئاً بعد.' : 'لا شيء هنا.' }}</p> }
      <pager [paging]="paging" />
    </div>
  `,
})
export class LessonsAdmin implements OnInit {
  api = inject(Api); ui = inject(Ui);
  lessons = signal<Lesson[]>([]); experts = signal<Expert[]>([]); view = signal<View>('on');
  private kind = (l: Lesson): View => (l.active ? 'on' : 'off');
  count = computed(() => {
    const c = { on: 0, off: 0 };
    for (const l of this.lessons()) c[this.kind(l)]++;
    return c;
  });
  // the lessons come whole (the counts on the two tabs need them all) and are shown a page at a time
  paging = new Paging(); shown = signal<Lesson[]>([]);
  private pageView = effect(() => { const v = this.view(); this.shown.set(this.paging.slice(this.lessons().filter((l) => this.kind(l) === v))); });
  setView(v: View) { this.view.set(v); this.paging.reset(); }

  ngOnInit() { void this.load(); }
  async load() {
    const r = await this.api.get('/admin/ai/lessons');
    this.lessons.set(r.lessons); this.experts.set(r.experts);
  }
  async setExpert(login: string, expert: boolean) {
    if (!login.trim()) return;
    const u = await this.api.put('/admin/ai/experts', { login, expert });
    this.ui.toast(expert ? `${u.full_name} أصبح خبيراً` : `أُزيل ${u.full_name} من الخبراء`, 'ok');
    await this.load();
  }
  async train(l: Lesson, box: HTMLInputElement, text: string, topic: string) {
    try {
      await this.api.patch(`/admin/ai/lessons/${l.id}`, { text, topic, active: box.checked });
      this.ui.toast(box.checked ? 'فُعّلت — يتعلمها المساعد في كل المنشآت من الطلب التالي' : 'أُوقفت — لم يعد المساعد يعمل بها', 'ok');
      await this.load();
    } catch { box.checked = !box.checked; }
  }
  async save(l: Lesson, text: string, topic: string) {
    await this.api.patch(`/admin/ai/lessons/${l.id}`, { text, topic });
    this.ui.toast('حُفظت الصياغة', 'ok');
    await this.load();
  }
  async remove(l: Lesson) {
    if (!(await this.ui.confirm('حذف الملاحظة', 'ستُحذف نهائياً، ولن يعمل بها المساعد.', 'حذف', true))) return;
    await this.api.del(`/admin/ai/lessons/${l.id}`);
    await this.load();
  }
}
