import { Component, OnDestroy, OnInit, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Pager, Paging } from '../core/pager';
import { Api, openBinary } from '../core/api';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';

// The AI accountant's professional knowledge, kept by the platform admin: the standing instructions it always follows,
// and the reference library it searches (regulations, standards, guidance). Every company's agent uses the same library.
const toBase64 = (f: File) => new Promise<string>((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] ?? '');
  r.onerror = () => bad(r.error);
  r.readAsDataURL(f);
});
const ACCEPT = '.pdf,.docx,.xlsx,.txt,.md,.csv,.json,.xml,.png,.jpg,.jpeg,.webp';
const CATEGORIES = ['ضريبة القيمة المضافة', 'الزكاة', 'الفوترة الإلكترونية', 'ضريبة الاستقطاع', 'المعايير المحاسبية', 'الأنظمة واللوائح', 'إرشادات المنصة'];
const STATUS: Record<string, [string, string]> = {
  ready: ['جاهز', 'ok'], empty: ['بلا نص', 'warn'], processing: ['قيد القراءة…', 'info'], failed: ['تعذّرت القراءة', 'bad'],
};
type Doc = {
  id: number; title: string; category: string; source: string | null; source_url: string | null; effective_date: string | null; summary: string | null;
  file_name: string | null; file_mime: string | null; file_size: number | null; status: string; status_note: string | null; active: boolean; version: number;
  updated_at: string; chars: number; sections: number; body?: string;
};

@Component({
  selector: 'admin-knowledge', imports: [Icon, DatePipe, Pager],
  styles: [`
    :host { display: flex; flex-direction: column; gap: 14px; }
    .group { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .group h3 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .count { color: var(--ink-3); font-size: 12px; }
    .count.over { color: var(--danger); }
    textarea.inp { width: 100%; line-height: 1.7; }
    .drop { border: 1.5px dashed var(--line); border-radius: 8px; padding: 18px; text-align: center; color: var(--ink-3); cursor: pointer; display: flex; flex-direction: column; gap: 6px; align-items: center; }
    .drop.on { border-color: var(--accent); background: var(--accent-soft); color: var(--ink); }
    .files { display: flex; flex-wrap: wrap; gap: 6px; }
    .files .chip { display: inline-flex; gap: 6px; align-items: center; }
    .files button { border: 0; background: none; cursor: pointer; padding: 0; color: inherit; display: inline-flex; }
    td .muted { font-size: 12px; }
    tr.sel td { background: var(--accent-soft); }
    .hit { border-inline-start: 3px solid var(--accent); padding: 6px 10px; background: var(--bg, #f7f8fa); border-radius: 4px; }
    .hit b { display: block; font-size: 13px; margin-bottom: 4px; }
    .hit p { margin: 0; white-space: pre-wrap; font-size: 13px; color: var(--ink-2, var(--ink)); max-height: 7.5em; overflow: hidden; }
    .tabs2 { display: flex; gap: 6px; }
    .tabs2 button.on { border-color: var(--accent); color: var(--accent); }
    .actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .chip.warn { background: #fff4d6; color: #7a5400; } .chip.info { background: var(--accent-soft); color: #1b3f62; }
  `],
  template: `
    <div class="banner info">هنا تبني خبرة المحاسب الذكي لكل المنشآت: <b>تعليمات دائمة</b> يلتزم بها في كل محادثة، و<b>مكتبة مراجع</b> (أنظمة ولوائح ومعايير وأدلة) يبحث فيها قبل أن يجيب عن أي سؤال ضريبي أو زكوي أو محاسبي ويذكر مصدره. المراجع تُقسَّم تلقائياً إلى أقسام عند عناوينها (الباب، الفصل، المادة)، فيقرأ المساعد الأقسام التي يحتاجها السؤال فقط.</div>

    <div class="group">
      <div class="head"><h3><icon name="notebook-pen" />التعليمات الدائمة للمحاسب</h3>
        <span class="count" [class.over]="playbook().length > max()">{{ playbook().length.toLocaleString('en-US') }} / {{ max().toLocaleString('en-US') }} حرف</span></div>
      <p class="muted" style="margin:0">قواعد قصيرة يتبعها في كل محادثة: سياسات المنصة، طريقة الإجابة، ما يجب التنبيه عليه. التفاصيل الطويلة (نصوص الأنظمة) مكانها المكتبة لا هنا، لأن هذه التعليمات تُرسل مع كل طلب.</p>
      <textarea class="inp" rows="9" [value]="playbook()" (input)="playbook.set($any($event.target).value)"
        placeholder="مثال:&#10;- المنشآت المشتركة تجارية وتطبق ضريبة القيمة المضافة بنسبة 15% ما لم يُذكر غير ذلك.&#10;- عند السؤال عن الزكاة ذكّر بأن الحساب النهائي يعتمد على القوائم المالية المدققة.&#10;- لا تفتِ في الغرامات؛ اذكر المادة وانصح بمراجعة الهيئة."></textarea>
      <div><button class="btn primary" [disabled]="playbook().length > max()" (click)="savePlaybook()"><icon name="save" />حفظ التعليمات</button></div>
    </div>

    <div class="group">
      <div class="head">
        <h3><icon name="library" />مكتبة المراجع <span class="count">{{ docs().length }} مرجع · {{ activeCount() }} مفعّل</span></h3>
        <div class="actions">
          <input class="inp" placeholder="بحث في العناوين" style="width:200px" [value]="filter()" (input)="filter.set($any($event.target).value)" />
          <select class="inp" style="width:180px" [value]="cat()" (change)="cat.set($any($event.target).value)">
            <option value="">كل التصنيفات</option>@for (c of usedCategories(); track c) { <option [value]="c">{{ c }}</option> }
          </select>
          <button class="btn primary" (click)="adding.set(!adding()); sel.set(null)"><icon name="plus" />إضافة مرجع</button>
        </div>
      </div>

      @if (adding()) {
        <div class="group" style="background:transparent">
          <div class="tabs2">
            <button class="btn sm" [class.on]="mode() === 'file'" (click)="mode.set('file')"><icon name="upload" />رفع ملفات</button>
            <button class="btn sm" [class.on]="mode() === 'text'" (click)="mode.set('text')"><icon name="pencil" />لصق نص</button>
          </div>
          @if (mode() === 'file') {
            <label class="drop" [class.on]="dragging()" (dragover)="$event.preventDefault(); dragging.set(true)" (dragleave)="dragging.set(false)" (drop)="drop($event)">
              <icon name="upload" [size]="22" />
              <span>اسحب الملفات هنا أو اضغط للاختيار — PDF، Word، Excel، نص، Markdown، صور (حتى 12 ميجابايت للملف)</span>
              <span class="muted">كل ملف يصبح مرجعاً مستقلاً بالتصنيف والمصدر أدناه. أفضل النتائج من Word أو Markdown أو PDF نصي؛ الملفات الممسوحة تُقرأ بالذكاء الاصطناعي.</span>
              <input type="file" multiple [accept]="ACCEPT" hidden (change)="pick($any($event.target).files); $any($event.target).value = ''" />
            </label>
            @if (picked().length) {
              <div class="files">@for (f of picked(); track $index) {
                <span class="chip">{{ f.name }} <span class="muted">{{ size(f.size) }}</span><button (click)="unpick($index)" aria-label="إزالة"><icon name="x" /></button></span>
              }</div>
            }
          } @else {
            <textarea class="inp" rows="10" [value]="pasted()" (input)="pasted.set($any($event.target).value)" placeholder="الصق نص المرجع. اكتب كل عنوان في سطر مستقل (مثل: المادة 29) أو بصيغة Markdown (## عنوان) ليُقسَّم عنده."></textarea>
          }
          <div class="fields" style="grid-template-columns: repeat(auto-fit, minmax(240px, 1fr))">
            <div class="f"><label>العنوان {{ mode() === 'file' && picked().length > 1 ? '(يُترك فارغاً: اسم كل ملف)' : '' }}</label><input class="inp" #nt [placeholder]="mode() === 'file' ? 'اسم الملف إن تُرك فارغاً' : ''" /></div>
            <div class="f"><label>التصنيف</label><input class="inp" #nc list="kb-cats" [value]="cat() || CATEGORIES[0]" /></div>
            <div class="f"><label>المصدر (الجهة والوثيقة)</label><input class="inp" #ns placeholder="هيئة الزكاة والضريبة والجمارك — اللائحة التنفيذية" /></div>
            <div class="f"><label>رابط المصدر</label><input class="inp num" #nu placeholder="https://" /></div>
            <div class="f"><label>نافذ من</label><input class="inp num" type="date" #nd /></div>
          </div>
          <div class="f"><label>ملخص في سطر (يراه المساعد في فهرس المكتبة ليعرف متى يرجع إليه)</label><input class="inp" #nm maxlength="600" placeholder="أحكام التوريدات الخاضعة لنسبة الصفر والمعفاة ومكان التوريد" /></div>
          <div class="actions">
            <button class="btn primary" [disabled]="busy()" (click)="add(nt.value, nc.value, ns.value, nu.value, nd.value, nm.value, mode() === 'text' ? pasted() : undefined)">
              <icon name="save" />{{ busy() ? 'جارٍ الحفظ…' : 'حفظ في المكتبة' }}</button>
            <button class="btn" (click)="adding.set(false); picked.set([])">إلغاء</button>
          </div>
        </div>
      }

      <div class="grid-wrap" style="max-height:52vh"><table class="grid">
        <thead><tr><th>العنوان</th><th>التصنيف</th><th>المصدر</th><th>نافذ من</th><th class="n">الأقسام</th><th>الحالة</th><th>مفعّل</th><th>آخر تحديث</th></tr></thead>
        <tbody>@for (d of shown(); track d.id) {
          <tr [class.sel]="sel()?.id === d.id" style="cursor:pointer" (click)="open(d.id)">
            <td><b>{{ d.title }}</b>@if (d.file_name) { <div class="muted"><icon name="file-text" /> {{ d.file_name }}</div> }</td>
            <td>{{ d.category }}</td><td class="muted">{{ d.source }}</td><td class="num">{{ d.effective_date ?? '' }}</td><td class="n">{{ d.sections }}</td>
            <td><span [class]="'chip ' + ST[d.status][1]" [title]="d.status_note ?? ''">{{ ST[d.status][0] }}</span></td>
            <td (click)="$event.stopPropagation()"><input type="checkbox" [checked]="d.active" (change)="toggle(d, $any($event.target).checked)" /></td>
            <td class="num muted">{{ d.updated_at | date: 'yyyy-MM-dd HH:mm' }} · ن{{ d.version }}</td>
          </tr>
        } @empty { <tr><td colspan="8" class="muted">{{ docs().length ? 'لا توجد نتائج' : 'المكتبة فارغة — أضف أول مرجع (مثل نظام ضريبة القيمة المضافة ولائحته التنفيذية).' }}</td></tr> }</tbody>
      </table></div>
      <pager [paging]="paging" />
    </div>

    @if (sel(); as d) {
      <div class="group">
        <div class="head"><h3><icon name="book-open" />{{ d.title }}</h3>
          <div class="actions">
            @if (d.file_name) { <button class="btn sm" (click)="download(d)"><icon name="download" />الملف الأصلي</button> }
            @if (canRead(d)) { <button class="btn sm" [disabled]="d.status === 'processing'" (click)="readWithAi(d)"><icon name="sparkles" />قراءة بالذكاء الاصطناعي</button> }
            <label class="btn sm"><icon name="upload" />استبدال الملف<input type="file" [accept]="ACCEPT" hidden (change)="replace(d, $any($event.target).files?.[0]); $any($event.target).value = ''" /></label>
            <button class="btn sm danger" (click)="remove(d)"><icon name="trash" />حذف</button>
            <button class="x" (click)="close()" aria-label="إغلاق"><icon name="x" /></button>
          </div>
        </div>
        @if (d.status_note) { <div class="banner" [class.warn]="d.status !== 'processing'" [class.info]="d.status === 'processing'">{{ d.status_note }}</div> }
        <div class="fields" style="grid-template-columns: repeat(auto-fit, minmax(240px, 1fr))">
          <div class="f"><label>العنوان</label><input class="inp" #et [value]="d.title" /></div>
          <div class="f"><label>التصنيف</label><input class="inp" #ec list="kb-cats" [value]="d.category" /></div>
          <div class="f"><label>المصدر</label><input class="inp" #es [value]="d.source ?? ''" /></div>
          <div class="f"><label>رابط المصدر</label><input class="inp num" #eu [value]="d.source_url ?? ''" /></div>
          <div class="f"><label>نافذ من</label><input class="inp num" type="date" #ed [value]="d.effective_date ?? ''" /></div>
        </div>
        <div class="f"><label>ملخص في سطر</label><input class="inp" #em maxlength="600" [value]="d.summary ?? ''" /></div>
        <div class="f">
          <label>النص الذي يقرؤه المساعد — {{ d.sections }} قسم · {{ (d.chars ?? 0).toLocaleString('en-US') }} حرف · الإصدار {{ d.version }}</label>
          <p class="muted" style="margin:0 0 4px">صحّح النص إن كانت القراءة غير دقيقة. كل عنوان في سطر مستقل (الباب، الفصل، المادة، أو ## عنوان) يبدأ قسماً جديداً، و[[صفحة 3]] يحدد رقم الصفحة للاستشهاد.</p>
          <textarea class="inp" rows="16" #eb [value]="d.body ?? ''" [disabled]="d.status === 'processing'"></textarea>
        </div>
        <div class="actions">
          <button class="btn primary" [disabled]="d.status === 'processing'" (click)="save(d, et.value, ec.value, es.value, eu.value, ed.value, em.value, eb.value)"><icon name="save" />حفظ</button>
        </div>
      </div>
    }

    <div class="group">
      <h3><icon name="search" />جرّب ما يجده المساعد</h3>
      <p class="muted" style="margin:0">اكتب سؤالاً كما يسأله صاحب المنشأة؛ تظهر الأقسام نفسها التي يحصل عليها المساعد من المكتبة.</p>
      <div class="filters">
        <input class="inp" style="flex:1;min-width:240px" #sq placeholder="هل تصدير البضائع خارج المملكة خاضع للضريبة؟" (keydown.enter)="search(sq.value)" />
        <button class="btn" (click)="search(sq.value)"><icon name="search" />بحث</button>
      </div>
      @if (hits(); as h) {
        @for (x of h; track $index) {
          <div class="hit"><b>{{ x.title }}{{ x.heading ? ' › ' + x.heading : '' }}{{ x.page ? ' (ص ' + x.page + ')' : '' }} <span class="muted">#{{ x.doc_id }}:{{ x.section }}</span></b><p>{{ x.text }}</p></div>
        } @empty { <p class="muted" style="margin:0">لا يوجد قسم مطابق — سيقول المساعد إن المراجع لا تغطي السؤال.</p> }
      }
    </div>
    <datalist id="kb-cats">@for (c of allCategories(); track c) { <option [value]="c"></option> }</datalist>
  `,
})
export class KnowledgeAdmin implements OnInit, OnDestroy {
  api = inject(Api); ui = inject(Ui);
  docId = input<number | null>(null);
  opened = output<number | null>();
  ACCEPT = ACCEPT; CATEGORIES = CATEGORIES; ST = STATUS;
  playbook = signal(''); max = signal(12000);
  docs = signal<Doc[]>([]); sel = signal<Doc | null>(null);
  filter = signal(''); cat = signal('');
  adding = signal(false); mode = signal<'file' | 'text'>('file'); picked = signal<File[]>([]); pasted = signal(''); dragging = signal(false); busy = signal(false);
  hits = signal<any[] | null>(null);
  private timer: any = null;

  activeCount = computed(() => this.docs().filter((d) => d.active && d.status === 'ready').length);
  usedCategories = computed(() => [...new Set(this.docs().map((d) => d.category))].sort());
  allCategories = computed(() => [...new Set([...CATEGORIES, ...this.usedCategories()])]);
  matching = computed(() => {
    const f = this.filter().trim(), c = this.cat();
    return this.docs().filter((d) => (!c || d.category === c) && (!f || d.title.includes(f) || (d.source ?? '').includes(f) || (d.file_name ?? '').includes(f)));
  });
  // the library comes whole (its counts and categories need every document) and is shown a page at a time
  paging = new Paging(); shown = signal<any[]>([]);
  private pageView = effect(() => this.shown.set(this.paging.slice(this.matching())));
  private newSearch = effect(() => { this.filter(); this.cat(); untracked(() => this.paging.reset()); });

  async ngOnInit() {
    await this.load();
    if (this.docId()) await this.open(this.docId()!);
  }
  ngOnDestroy() { clearTimeout(this.timer); }

  async load() {
    const r = await this.api.get('/admin/knowledge');
    this.playbook.set(r.playbook); this.max.set(r.playbook_max); this.docs.set(r.docs);
    this.watch();
  }
  // a document being read by the AI is checked every few seconds until it is done
  private watch() {
    clearTimeout(this.timer);
    if (!this.docs().some((d) => d.status === 'processing')) return;
    this.timer = setTimeout(async () => {
      this.docs.set((await this.api.get('/admin/knowledge', undefined, { quiet: true })).docs);
      const s = this.sel();
      if (s && this.docs().find((d) => d.id === s.id)?.status !== s.status) this.sel.set(await this.api.get(`/admin/knowledge/${s.id}`));
      this.watch();
    }, 4000);
  }

  async savePlaybook() {
    this.playbook.set((await this.api.put('/admin/knowledge/playbook', { text: this.playbook() })).playbook);
    this.ui.toast('حُفظت التعليمات — تسري على المحادثات من الطلب التالي', 'ok');
  }

  pick(list: FileList | null) { if (list) this.picked.update((p) => [...p, ...Array.from(list)]); }
  unpick(i: number) { this.picked.update((p) => p.filter((_, k) => k !== i)); }
  drop(e: DragEvent) { e.preventDefault(); this.dragging.set(false); this.pick(e.dataTransfer?.files ?? null); }
  size = (n: number) => (n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' م.ب' : Math.ceil(n / 1024) + ' ك.ب');

  async add(title: string, category: string, source: string, source_url: string, effective_date: string, summary: string, text?: string) {
    const meta = { category: category.trim(), source: source.trim() || null, source_url: source_url.trim() || null, effective_date: effective_date || null, summary: summary.trim() || null };
    if (this.mode() === 'text') {
      if (!text?.trim() || !title.trim()) { this.ui.toast('اكتب العنوان والنص', 'bad'); return; }
    } else if (!this.picked().length) { this.ui.toast('اختر ملفاً واحداً على الأقل', 'bad'); return; }
    this.busy.set(true);
    let last: Doc | null = null, done = 0;
    try {
      if (this.mode() === 'text') last = await this.api.post('/admin/knowledge', { ...meta, title: title.trim(), text });
      else for (const f of this.picked()) {
        last = await this.api.post('/admin/knowledge', { ...meta, title: this.picked().length === 1 ? title.trim() || undefined : undefined, file: { name: f.name, data: await toBase64(f) } });
        done++;
      }
    } finally {
      this.busy.set(false);
      if (done) this.picked.update((p) => p.slice(done));
    }
    this.adding.set(false); this.picked.set([]); this.pasted.set('');
    await this.load();
    if (last) {
      this.ui.toast(last.status === 'empty' ? 'حُفظ المرجع، لكن لا يوجد فيه نص مقروء — اقرأه بالذكاء الاصطناعي' : 'أُضيف إلى المكتبة', last.status === 'empty' ? 'bad' : 'ok');
      await this.open(last.id);
    }
  }

  async open(id: number) {
    this.adding.set(false);
    this.sel.set(await this.api.get(`/admin/knowledge/${id}`));
    this.opened.emit(id);
  }
  close() { this.sel.set(null); this.opened.emit(null); }
  canRead = (d: Doc) => !!d.file_mime && (d.file_mime === 'application/pdf' || d.file_mime.startsWith('image/'));

  async save(d: Doc, title: string, category: string, source: string, source_url: string, effective_date: string, summary: string, body: string) {
    const r = await this.api.patch(`/admin/knowledge/${d.id}`, { title, category, source, source_url, effective_date, summary, ...(body !== d.body ? { body } : {}) });
    this.sel.set(r); this.ui.toast(`حُفظ — ${r.sections} قسم`, 'ok'); await this.load();
  }
  async toggle(d: Doc, active: boolean) {
    await this.api.patch(`/admin/knowledge/${d.id}`, { active });
    this.ui.toast(active ? 'المرجع مفعّل للمساعد' : 'أُوقف المرجع؛ لن يبحث فيه المساعد', 'ok'); await this.load();
  }
  async replace(d: Doc, f: File | undefined) {
    if (!f) return;
    if (!(await this.ui.confirm('استبدال الملف', `يُقرأ "${f.name}" ويحل نصه محل النص الحالي لـ "${d.title}" (إصدار جديد). التعديلات اليدوية على النص الحالي ستُستبدل.`, 'استبدال'))) return;
    this.sel.set(await this.api.patch(`/admin/knowledge/${d.id}`, { file: { name: f.name, data: await toBase64(f) } }));
    this.ui.toast('استُبدل الملف', 'ok'); await this.load();
  }
  async readWithAi(d: Doc) {
    if (!(await this.ui.confirm('قراءة بالذكاء الاصطناعي', 'يقرأ المزود المضبوط الملف كاملاً ويكتب نصه بعناوينه، ثم يحل محل النص الحالي. يستغرق دقائق للملفات الطويلة، وتُحتسب تكلفته على حساب المنصة لدى المزود.', 'ابدأ القراءة'))) return;
    this.sel.set(await this.api.post(`/admin/knowledge/${d.id}/read`, {}));
    await this.load();
  }
  async remove(d: Doc) {
    if (!(await this.ui.confirm('حذف المرجع', `سيُحذف "${d.title}" وملفه نهائياً، ولن يرجع إليه المساعد. لإيقافه مؤقتاً ألغِ "مفعّل" بدل الحذف.`, 'حذف', true))) return;
    await this.api.del(`/admin/knowledge/${d.id}`);
    this.close(); await this.load();
  }
  async download(d: Doc) { await openBinary(this.api, `/admin/knowledge/${d.id}/file`, d.file_name ?? 'file'); }
  async search(q: string) {
    if (!q.trim()) return;
    this.hits.set(await this.api.get('/admin/knowledge/search', { q }));
  }
}
