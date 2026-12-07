import { Component, OnInit, inject, input, signal } from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { Tabs } from '../shell/tabs';
import { Icon } from '../core/icon';

// قوالب طباعة الفاتورة. The tax body stays the system's; the template only adds the company's marks around it.
@Component({
  selector: 'invoice-templates',
  imports: [Icon],
  styles: [`
    .layout { display: grid; grid-template-columns: 240px 1fr; gap: 16px; align-items: start; }
    .fields { grid-template-columns: 1fr 1fr; max-width: 920px; }
    @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
    .list { border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
    .list button { display: flex; width: 100%; text-align: right; gap: 8px; align-items: center; padding: 8px 10px; border: 0; border-bottom: 1px solid var(--line); background: transparent; cursor: pointer; }
    .list button.on { background: var(--surface-2); }
    textarea.inp { min-height: 88px; font-family: ui-monospace, monospace; font-size: 12px; }
    .slots { color: var(--ink-2); font-size: 12px; line-height: 1.7; }
    .slots code { font-family: ui-monospace, monospace; }
    iframe.sheet { width: 100%; height: 640px; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
  `],
  template: `
  <div class="win"><div class="win-body">
    <div class="banner info">هيكل الفاتورة الضريبية ثابت حسب متطلبات الهيئة: البائع، والمشتري في الفاتورة القياسية، وتاريخ الإصدار، والبنود، والضريبة، والإجمالي، ورمز QR. القالب يضع شعارك وترويستك وتذييلك وتوقيعك حول هذا الهيكل ولا يستبدله.</div>
    <div class="layout">
      <div>
        <button class="btn sm" type="button" (click)="fresh()"><icon name="plus" />قالب جديد</button>
        <div class="list" style="margin-top:8px">
          @for (t of templates(); track t.id) {
            <button type="button" [class.on]="draft().id === t.id" (click)="open(t.id)">
              <span>{{ t.name }}</span>
              @if (t.is_default) { <span class="chip ok">معتمد</span> }
            </button>
          } @empty { <div class="muted" style="padding:10px">لا يوجد قالب بعد. الطباعة تستخدم الشكل النظامي.</div> }
        </div>
      </div>
      <div class="fields">
        <div class="f"><label>اسم القالب</label><input class="inp req" [value]="draft().name" (input)="set('name', $any($event.target).value)" /></div>
        <div class="f"><label>الشعار</label>
          <input type="file" accept="image/png,image/jpeg,image/webp" (change)="image('logo', $event)" />
          @if (draft().logo) { <button class="btn sm" type="button" (click)="set('logo', null)">إزالة الشعار</button> }
        </div>
        <div class="f"><label>التوقيع</label>
          <input type="file" accept="image/png,image/jpeg,image/webp" (change)="image('signature', $event)" />
          @if (draft().signature) { <button class="btn sm" type="button" (click)="set('signature', null)">إزالة التوقيع</button> }
        </div>
        <div class="f wide"><label>الترويسة (HTML)</label><textarea class="inp" [value]="draft().header_html" (input)="set('header_html', $any($event.target).value)"></textarea></div>
        <div class="f wide"><label>التذييل (HTML)</label><textarea class="inp" [value]="draft().footer_html" (input)="set('footer_html', $any($event.target).value)"></textarea></div>
        <div class="f wide"><label>قالب الصفحة (HTML)</label>
          <textarea class="inp" style="min-height:160px" [value]="draft().html" (input)="set('html', $any($event.target).value)"></textarea>
          <div class="slots"><code>{{ '{{document}}' }}</code> نص الفاتورة، إلزامي ومرة واحدة.
            <code>{{ '{{logo}}' }}</code> الشعار، <code>{{ '{{header}}' }}</code> الترويسة، <code>{{ '{{footer}}' }}</code> التذييل، <code>{{ '{{signature}}' }}</code> التوقيع.</div>
        </div>
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" [checked]="draft().is_default" (change)="set('is_default', $any($event.target).checked)" /> اعتماد هذا القالب للطباعة</label>
      </div>
    </div>
    @if (sheet()) { <iframe class="sheet" sandbox="" [srcdoc]="sheet()" title="معاينة القالب"></iframe> }
  </div>
  <div class="actions">
    <button class="btn primary" type="button" (click)="save()"><icon name="save" />حفظ</button>
    <button class="btn" type="button" (click)="preview()"><icon name="printer" />معاينة</button>
    @if (draft().id) { <button class="btn danger" type="button" (click)="remove()"><icon name="trash" />حذف</button> }
    <span class="spacer"></span>
    <button class="btn" type="button" (click)="tabs.close(tabId())"><icon name="x" />خروج</button>
  </div></div>`,
})
export class InvoiceTemplates implements OnInit {
  tabId = input.required<number>();
  private api = inject(Api);
  private ui = inject(Ui);
  private sanitizer = inject(DomSanitizer);
  tabs = inject(Tabs);
  templates = signal<any[]>([]);
  starter = '';
  draft = signal<any>({ name: '', html: '', header_html: '', footer_html: '', logo: null, signature: null, is_default: true });
  sheet = signal<SafeHtml | null>(null);

  async ngOnInit() {
    const r = await this.api.get('/invoice-templates');
    this.starter = r.starter;
    this.templates.set(r.templates);
    if (r.templates.length) await this.open(r.templates.find((t: any) => t.is_default)?.id ?? r.templates[0].id);
    else this.fresh();
  }

  fresh() {
    this.sheet.set(null);
    this.draft.set({ name: '', html: this.starter, header_html: '', footer_html: '', logo: null, signature: null, is_default: this.templates().length === 0 });
  }

  set(key: string, value: unknown) { this.draft.update((d) => ({ ...d, [key]: value })); }

  image(key: 'logo' | 'signature', event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    if (file.size > 120_000) { this.ui.toast('الصورة أكبر من 120 كيلوبايت', 'bad'); return; }
    const reader = new FileReader();
    reader.onload = () => this.set(key, String(reader.result));
    reader.readAsDataURL(file);
  }

  async open(id: number) {
    this.sheet.set(null);
    this.draft.set(await this.api.get(`/invoice-templates/${id}`));
  }

  private body() {
    const d = this.draft();
    return { name: d.name, html: d.html, header_html: d.header_html, footer_html: d.footer_html, logo: d.logo, signature: d.signature, is_default: !!d.is_default };
  }

  async save() {
    const d = this.draft();
    const saved = d.id ? await this.api.patch(`/invoice-templates/${d.id}`, this.body()) : await this.api.post('/invoice-templates', this.body());
    this.draft.set(saved);
    const r = await this.api.get('/invoice-templates');
    this.templates.set(r.templates);
    this.ui.toast('حُفظ القالب', 'ok');
  }

  async preview() {
    const r = await this.api.post('/invoice-templates/preview', this.body());
    this.sheet.set(this.sanitizer.bypassSecurityTrustHtml(r.html));
  }

  async remove() {
    const d = this.draft();
    if (!d.id || !(await this.ui.confirm('حذف القالب', `سيُحذف «${d.name}». الفواتير المطبوعة سابقاً لا تتغير.`, 'حذف', true))) return;
    await this.api.del(`/invoice-templates/${d.id}`);
    const r = await this.api.get('/invoice-templates');
    this.templates.set(r.templates);
    if (r.templates.length) await this.open(r.templates[0].id);
    else this.fresh();
    this.ui.toast('حُذف القالب', 'ok');
  }
}
