import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Icon } from '../core/icon';
import type { Job } from './stream';

// Messages sent while the assistant is still answering. They show in the chat at once, marked as waiting: the running
// reply takes them in at its next step, or they run right after it. Each can be taken back until then.
@Component({
  selector: 'ai-queue',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'list', 'aria-label': 'رسائل في الانتظار' },
  styles: [`
    :host { display: flex; flex-direction: column; align-items: flex-start; gap: 14px; }
    .qi { max-width: 80%; display: flex; flex-direction: column; align-items: flex-start; gap: 5px; }
    .bubble { background: #eef6f3; border: 1px dashed #b9c6ea; border-radius: 16px; border-start-start-radius: 6px; padding: 10px 14px; line-height: 1.75; white-space: pre-wrap; word-break: break-word; opacity: .78; }
    .files { display: flex; flex-wrap: wrap; gap: 6px; }
    .thumb { width: 64px; height: 64px; border-radius: 10px; object-fit: cover; border: 1px solid var(--line-soft); opacity: .78; }
    .fchip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 8px; background: var(--surface-2); border: 1px solid var(--line-soft); font-size: 12px; max-width: 220px; }
    .fchip span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .meta { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--ink-3); }
    .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); animation: pulse 1.2s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .x { border: 0; background: none; color: var(--ink-3); font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; padding: 2px 4px; border-radius: 6px; }
    .x:hover { color: var(--danger); background: var(--danger-soft); }
    @media (max-width: 860px) { .qi { max-width: 92%; } }
    @media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
  `],
  template: `
    @for (j of queue(); track j.id) {
      <div class="qi" role="listitem">
        @if (j.files.length) {
          <div class="files">
            @for (f of j.files; track f.id) {
              @if (f.mime.startsWith('image/')) { <img class="thumb" [src]="fileUrl()(f.id)" [alt]="f.name" /> }
              @else { <span class="fchip"><icon name="file" /><span>{{ f.name }}</span></span> }
            }
          </div>
        }
        @if (j.text) { <div class="bubble">{{ j.text }}</div> }
        <div class="meta">
          <span class="dot"></span>في الانتظار — يقرؤها {{ name() }} في خطوته التالية أو بعد رده
          <button class="x" type="button" (click)="cancel.emit(j)" title="إلغاء هذه الرسالة"><icon name="x" />إلغاء</button>
        </div>
      </div>
    }
  `,
})
export class AiQueue {
  queue = input.required<Job[]>();
  name = input('');
  fileUrl = input.required<(id: string) => string>();
  cancel = output<Job>();
}
