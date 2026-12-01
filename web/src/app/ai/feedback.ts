import { ChangeDetectionStrategy, Component, ElementRef, inject, input, signal, viewChild } from '@angular/core';
import { Api, ApiError } from '../core/api';
import { Icon } from '../core/icon';

// An expert accountant's verdict on one reply: correct, or needs correcting with the right answer. It goes to the
// platform admin with the question and the answer; the assistant learns it only once the admin switches it on.
@Component({
  selector: 'ai-feedback',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: flex; flex-direction: column; gap: 8px; }
    .row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .b { border: 1px solid var(--line-soft); background: var(--surface); color: var(--ink-2); height: 28px; padding: 0 10px; border-radius: 8px; font-size: 12.5px; display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
    .b:hover { border-color: var(--accent); color: var(--accent); }
    .b.on.good { background: var(--ok-soft); border-color: var(--ok); color: var(--ok); }
    .b.on.bad { background: var(--danger-soft); border-color: var(--danger); color: var(--danger); }
    .lbl { color: var(--ink-3); font-size: 12px; }
    .box { border: 1px solid var(--line); border-radius: 12px; padding: 10px; display: flex; flex-direction: column; gap: 8px; background: var(--surface); }
    textarea { width: 100%; border: 0; outline: none; resize: vertical; min-height: 64px; font: inherit; font-size: 13.5px; line-height: 1.7; background: none; color: var(--ink); }
    .acts { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .go { background: var(--accent); border-color: var(--accent); color: #fff; }
    .go:hover { color: #fff; }
    .hint { color: var(--ink-3); font-size: 11.5px; }
    .sent { color: var(--ok); font-size: 12.5px; display: inline-flex; align-items: center; gap: 5px; }
    .err { color: var(--danger); font-size: 12.5px; }
  `],
  template: `
    @if (state() === 'sent') {
      <span class="sent"><icon name="check" />حُفظ — يطبّقه {{ name() }} الآن في كل المنشآت</span>
    } @else {
      <div class="row">
        <span class="lbl">تقييم الخبير:</span>
        <button class="b good" type="button" [class.on]="rating() === 'good'" (click)="pick('good')"><icon name="thumbs-up" />صحيح</button>
        <button class="b bad" type="button" [class.on]="rating() === 'bad'" (click)="pick('bad')"><icon name="thumbs-down" />يحتاج تصحيح</button>
      </div>
      @if (rating(); as r) {
        <div class="box">
          <textarea #note [placeholder]="r === 'bad' ? 'ما الخطأ وما الإجابة أو الطريقة الصحيحة؟ اكتبها قاعدة عامة، واذكر المرجع إن وُجد.' : 'ما الذي أحسن فيه؟ (اختياري)'"
            [value]="text()" (input)="text.set($any($event.target).value)" aria-label="التصحيح"></textarea>
          <div class="acts">
            <button class="b go" type="button" [disabled]="state() === 'sending' || (r === 'bad' && text().trim().length < 10)" (click)="send()"><icon name="send" />حفظ ليتعلمه</button>
            <button class="b" type="button" (click)="rating.set(null)">إلغاء</button>
            <span class="hint">يراجعه مدير المنصة قبل أن يتعلمه {{ name() }} في كل المنشآت</span>
          </div>
          @if (error()) { <span class="err">{{ error() }}</span> }
        </div>
      }
    }
  `,
})
export class AiFeedback {
  api = inject(Api);
  conversationId = input.required<string>();
  item = input.required<number>();
  name = input('أحمد');
  rating = signal<'good' | 'bad' | null>(null);
  text = signal('');
  state = signal<'idle' | 'sending' | 'sent'>('idle');
  error = signal('');
  note = viewChild<ElementRef<HTMLTextAreaElement>>('note');

  pick(r: 'good' | 'bad') { this.rating.set(r); this.error.set(''); queueMicrotask(() => this.note()?.nativeElement.focus()); }
  async send() {
    this.state.set('sending'); this.error.set('');
    try {
      await this.api.post('/ai/feedback', { conversation_id: this.conversationId(), item: this.item(), rating: this.rating(), note: this.text() }, { quiet: true });
      this.state.set('sent');
    } catch (e) { this.state.set('idle'); this.error.set(e instanceof ApiError ? e.message : 'تعذّر الإرسال'); }
  }
}
