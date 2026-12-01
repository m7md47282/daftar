import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Icon } from '../core/icon';

// The first time the owner of a new company opens the assistant: an offer to get to know the business in a few easy
// questions, instead of setting up screens.
@Component({
  selector: 'ai-onboard',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: block; width: 100%; margin-top: 14px; }
    .card { border: 1px solid var(--accent); background: var(--accent-soft); border-radius: 14px; padding: 16px 18px; text-align: start; display: flex; flex-direction: column; gap: 10px; }
    b { font-size: 16px; } p { margin: 0; color: var(--ink-2); line-height: 1.8; }
    ul { margin: 0; padding-inline-start: 18px; color: var(--ink-2); line-height: 1.9; font-size: 13.5px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; }
  `],
  template: `
    <div class="card">
      <b>{{ practice() ? 'تجربة التعرّف على منشأة جديدة' : 'خلّنا نتعرف على شغلك' }}</b>
      <p>{{ practice() ? 'جرّب كيف يتعرف ' + name() + ' على صاحب منشأة جديدة، وصحّح له طريقته.' : 'بأسئلة سهلة تجاوب عليها بضغطة، يرتّب ' + name() + ' دفترك من البداية. تقدر تتخطى أي سؤال.' }}</p>
      <ul><li>وش تبيع وكيف تبيع</li><li>كم في الدرج والبنك اليوم</li><li>اللي لك عند الناس واللي عليك</li><li>البضاعة والضريبة</li></ul>
      <div class="row">
        <button class="btn primary" type="button" (click)="start.emit()"><icon name="sparkles" />يلا نبدأ</button>
        @if (!practice()) { <button class="btn" type="button" (click)="later.emit()">بعدين</button> }
      </div>
    </div>
  `,
})
export class AiOnboard {
  name = input('');
  practice = input(false);
  start = output<void>();
  later = output<void>();
}
