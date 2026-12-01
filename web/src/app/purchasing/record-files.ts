import { Component, OnInit, inject, input, signal } from '@angular/core';
import { Api, openBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';

// Evidence attached to a purchasing record (an order, a shipment, a purchasing document or a claim). PDF, JPEG or PNG
// up to 10 MB, checked by its bytes on the server. A wrong file is excluded with a reason; it is never deleted.
@Component({
  selector: 'record-files',
  imports: [Icon],
  styles: [`
    .files { display: flex; flex-direction: column; gap: 6px; }
    .files .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .files .gone { text-decoration: line-through; color: var(--ink-3); }
  `],
  template: `
  <div class="files">
    <div class="sub" style="font-weight:600">المرفقات</div>
    @for (f of files(); track f.id) {
      <div class="row"><icon name="paperclip" />
        <a class="link" [class.gone]="f.excluded_at" (click)="open(f)">{{ f.filename }}</a>
        <span class="muted">{{ (f.size / 1024).toFixed(0) }} ك.ب · {{ f.uploaded_by_name }} · <span class="ltr">{{ f.uploaded_at?.slice(0, 16) }}</span></span>
        @if (f.excluded_at) { <span class="chip">مستبعد: {{ f.exclusion_reason }}</span> }
        @else { <button class="btn sm" (click)="exclude(f)">استبعاد</button> }
      </div>
    } @empty { <div class="muted">لا مرفقات.</div> }
    <div class="row"><label class="btn sm"><icon name="upload" />إرفاق ملف
      <input type="file" accept="application/pdf,image/jpeg,image/png" hidden (change)="upload($event)" /></label>
      @if (busy()) { <span class="muted">جارٍ الرفع…</span> }</div>
  </div>`,
})
export class RecordFiles implements OnInit {
  kind = input.required<'purchase_order' | 'shipment' | 'pur_document' | 'claim'>();
  ownerId = input.required<number>();
  private api = inject(Api);
  private ui = inject(Ui);
  files = signal<any[]>([]);
  busy = signal(false);

  ngOnInit() { void this.load(); }
  async load() {
    try { this.files.set(await this.api.get('/record-files', { kind: this.kind(), id: this.ownerId() }, { quiet: true })); } catch { this.files.set([]); }
  }
  async upload(e: Event) {
    const el = e.target as HTMLInputElement;
    const file = el.files?.[0];
    el.value = '';
    if (!file) return;
    this.busy.set(true);
    try {
      const data = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
        r.onerror = () => reject(r.error);
        r.readAsDataURL(file);
      });
      await this.api.post('/record-files', { kind: this.kind(), id: this.ownerId(), filename: file.name, data });
      this.ui.toast('أُرفق الملف', 'ok');
      await this.load();
    } catch { /* shown */ } finally { this.busy.set(false); }
  }
  async open(f: any) { await openBinary(this.api, `/record-files/${f.id}`); }
  async exclude(f: any) {
    const reason = await this.ui.prompt('استبعاد المرفق', 'يبقى الملف محفوظًا مع سبب الاستبعاد.', 'السبب', 'استبعاد', { required: true });
    if (!reason) return;
    try { await this.api.post(`/record-files/${f.id}/exclude`, { reason }); await this.load(); } catch { /* shown */ }
  }
}
