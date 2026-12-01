import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { Icon } from '../core/icon';
import type { Plan } from './stream';

// The steps of a longer task the assistant is walking the person through: done steps ticked, the current one ringed.
@Component({
  selector: 'ai-plan',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'list', 'aria-label': 'خطوات العمل' },
  styles: [`
    :host { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 0; padding: 10px 12px; border: 1px solid var(--line-soft); border-radius: 12px; background: var(--surface-2); }
    .ps { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--ink-3); }
    .n { width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; font-weight: 700; border: 1.5px solid var(--line); background: var(--surface); flex: none; }
    .done { color: var(--ink-2); } .done .n { background: var(--ok); border-color: var(--ok); color: #fff; }
    .now { color: var(--ink); font-weight: 600; } .now .n { border-color: var(--accent); color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
    .ps + .ps::before { content: ''; width: 18px; height: 1.5px; background: var(--line); margin-inline: 6px; }
    .done + .ps::before { background: var(--ok); }
  `],
  template: `
    @let p = plan();
    @for (s of p.steps; track $index; let i = $index) {
      <span class="ps" role="listitem" [class.done]="p.done || i < p.current" [class.now]="!p.done && i === p.current" [attr.aria-current]="!p.done && i === p.current ? 'step' : null">
        <span class="n">@if (p.done || i < p.current) { <icon name="check" /> } @else { {{ i + 1 }} }</span>{{ s }}</span>
    }
  `,
})
export class AiPlan { plan = input.required<Plan>(); }
