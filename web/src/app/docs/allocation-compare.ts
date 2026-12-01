import { Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { Api } from '../core/api';
import { Ui } from '../core/ui';
import { money } from '../core/fmt';
import { Icon } from '../core/icon';

type MethodId = 'financial' | 'metres' | 'rolls' | 'manual' | 'ability' | 'margin' | 'turnover';
type Help = { features: string; when: string; inputs: string; use: string; example: string[] };

// The professional names the customer sees (spec 2026-10-20 «أسماء الطرق والإرشاد»); the ids are internal codes only.
const METHODS: { id: MethodId; name: string; group: 'common' | 'mgmt'; short: string; help: Help }[] = [
  { id: 'financial', name: 'التوزيع النسبي على أساس التكلفة', group: 'common', short: 'كل ريال شراء يحمل النسبة نفسها — مناسبة للتأمين والرسوم بنسبة القيمة', help: {
    features: 'يعكس نسبة الاستثمار المالي في تكلفة اقتناء كل قماش، ويوضح معدل التحميل على الشراء والتكاليف المباشرة، ويدعم مقارنة تكلفة الوصول بين الموردين وإعادة الطلب.',
    when: 'عندما تلائم القيمة محرك التكلفة المشتركة (تأمين، رسوم بنسبة القيمة).',
    inputs: 'الشراء والتكاليف المباشرة لكل صنف من مصادر الشحنة؛ لا إدخال إضافي.',
    use: 'راجع الشراء والمباشر لكل صنف ثم نسبته وحصته. لا تقدمه قياسًا لعبء نقل محسوب بالوزن أو الحجم.',
    example: ['البيانات: أساس صنف 2800 من مجموع أسس 13550، والتكاليف المشتركة 1500.', 'المعادلة: 1500 × 2800 ÷ 13550 = 309.963…', 'الحصة بعد توزيع الهللات: 309.96، والتكلفة 3109.96.', 'المعنى: كل ريال شراء يحمل النسبة نفسها من التكاليف المشتركة.'] } },
  { id: 'metres', name: 'التوزيع على أساس الكميات المادية', group: 'common', short: 'بحسب الأمتار — مناسبة للنقل والمناولة بالطول', help: {
    features: 'يظهر عبء النقل أو المناولة لكل وحدة مادية، ويساعد في مقارنة تكاليف الدفعات عند تجانس أساس الاستفادة.',
    when: 'عندما تستفيد الأصناف من التكلفة بحسب الطول المستلم.',
    inputs: 'أمتار مصدر كل صنف من الفاتورة (التحويل من الياردة موثق).',
    use: 'راجع وحدة الفاتورة والتحويل. لا تفترض أن المتر يعبر عن الوزن لأقمشة مختلفة الكثافة أو العرض.',
    example: ['البيانات: 182.88 م من 914.40 م والتكاليف المشتركة 1500.', 'المعادلة: 1500 × 182.88 ÷ 914.40 = 300', 'اختيار الياردة لنفس المصادر يعطي الحصص نفسها.'] } },
  { id: 'rolls', name: 'التوزيع على أساس عدد اللفات', group: 'common', short: 'بحسب عدد اللفات — عندما تكون المناولة باللفة', help: {
    features: 'يوزع بحسب عدد لفات الفاتورة الموثق.',
    when: 'عندما تكون المناولة باللفة لا بالطول.',
    inputs: 'عدد لفات المصدر لكل صنف.',
    use: 'لا يفترض أن اللفات متساوية الطول؛ العدد من الفاتورة لا من الأمتار.',
    example: ['البيانات: 4 لفات من 20 والتكاليف المشتركة 1500.', 'المعادلة: 1500 × 4 ÷ 20 = 300'] } },
  { id: 'manual', name: 'التوزيع المخصص الموثق', group: 'common', short: 'تُدخل حصة كل صنف من كشف موثق لمقدم الخدمة', help: {
    features: 'يربط الحصة بكشف مستفيد أو تحليل خدمة موثق عندما لا يعكس معدل واحد اختلاف الاستفادة.',
    when: 'عند وجود كشف من مقدم الخدمة يحدد نصيب كل صنف.',
    inputs: 'حصة كل صنف بالريال؛ مجموعها يساوي التكاليف المشتركة بالهللة.',
    use: 'راجع الوثيقة وأدخل الحصص وتحقق من مجموعها. ليس حقلًا لفرض ربح مرغوب.',
    example: ['البيانات: كشف خدمة يعطي 300 لكل صنف من 1500.', '[300،300،300،300،299] يرفض لفرق ريال واحد؛ لا يكمله النظام بصمت.'] } },
  { id: 'ability', name: 'التوزيع وفق القدرة على التحمل', group: 'mgmt', short: 'الأقمشة الأعلى ربحية تحمل أكثر — تحتاج أسعار بيع مرجعية', help: {
    features: 'يوضح العبء الذي تتحمله الأقمشة الأعلى قدرة ربحية مقارنة بمحدودة الهامش، ويساعد في تحليل التشكيلة وأثر أسعار السوق.',
    when: 'سيناريو إداري؛ يعتمد تكلفة مخزون فقط بسياسة مؤيدة ومبرر المدير.',
    inputs: 'سعر بيع مرجعي واقعي لكل صنف (للمتر أو الياردة) قبل الضريبة.',
    use: 'راجع الإيراد R والأساس B والربح قبل التكاليف المشتركة G = R − B والوزن والحصة والربح بعدها.',
    example: ['البيانات: R = 4400.09 و B = 2800 فـ G = 1600.09 من مجموع 8049.50.', 'المعادلة: 1500 × 1600.09 ÷ 8049.50 = 298.17', 'G صفري أو سالب يظهر خطأ ولا يصبح وزنًا صفريًا.'] } },
  { id: 'margin', name: 'توحيد نسبة مجمل الربح', group: 'mgmt', short: 'يوحّد نسبة مجمل الربح بين الأصناف — تحتاج أسعار بيع', help: {
    features: 'يساعد في مقارنة اتساق هامش التشكيلة. يعرض الهامش من الإيراد، لا الزيادة على التكلفة.',
    when: 'سيناريو إداري؛ تغيير السعر لا يغير تكلفة المخزون تلقائيًا.',
    inputs: 'سعر بيع مرجعي لكل صنف.',
    use: 'T = C × R ÷ ΣR ثم A = T − B. الحصة السالبة تمنع الاعتماد ولا تصفر لإخفاء السبب.',
    example: ['البيانات: C = 15050 و ΣR = 21599.50.', 'الهامش النظري: (21599.50 − 15050) ÷ 21599.50 = 30.32%'] } },
  { id: 'turnover', name: 'تخطيط التصفية وتغطية التكلفة', group: 'mgmt', short: 'خطة بيع للفات التصفية — لا تغير تكلفة المخزون', help: {
    features: 'يوضح النقص المتوقع من بيع لفات مخفضة وسعر البيع المعتاد اللازم لتغطية كامل تكلفة الوصول.',
    when: 'عند وجود لفات ستباع تصفية؛ خطة بيع لا تغير تكلفة المخزون.',
    inputs: 'عدد المعتاد والتصفية لكل صنف (يكمل أحدهما الآخر)، وسعر تصفية اللفة.',
    use: 'تغطية كامل تكلفة الوصول: الهدف = إجمالي التكلفة − إيراد التصفية، يوزع على اللفات المعتادة بالعدد أو بالقيمة.',
    example: ['مثال توضيحي: تكلفة 15050، تصفية لفة A بـ500 ولفتين C بـ300 = 1100.', 'نقص التصفية 621.586666…، وهدف المعتاد 13950.', 'لا تضاف التكاليف المشتركة أو المباشر للنقص مرة ثانية.'] } },
];

// The allocation workbench of one shipment. Comparing and previewing write nothing; «حفظ مسودة» keeps one version and
// «اعتماد» approves one. Inputs of each method stay in this window until saved or left on purpose.
@Component({
  selector: 'allocation-compare',
  imports: [Icon],
  styles: [`
    .dialog { width: min(1180px, calc(100vw - 32px)); max-width: calc(100vw - 32px); min-width: 0; }
    .dialog .body { min-width: 0; max-width: 100%; overflow-x: hidden; overflow-y: auto; padding: 20px 24px; }
    .pane, .pane > * { min-width: 0; max-width: 100%; }
    .pane { display: flex; flex-direction: column; gap: 18px; }
    .pane h4 { margin: 4px 0 0; font-size: 14.5px; color: var(--ink); display: flex; gap: 8px; align-items: baseline; }
    .row-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .row-actions .inp { width: auto; min-width: 160px; max-width: 100%; }
    .hint { color: var(--ink-2); font-size: 12.5px; line-height: 1.5; }
    .steps { display: flex; align-items: center; gap: 10px; }
    .steps i { flex: 0 0 40px; height: 1px; background: var(--line); }
    .step { display: inline-flex; align-items: center; gap: 8px; border: 0; background: none; font: inherit; color: var(--ink-3); padding: 0; cursor: default; }
    button.step { cursor: pointer; }
    .step > span { width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; font-size: 12px; font-weight: 700; background: var(--line-soft, #eef1f5); color: var(--ink-2); }
    .step.on { color: var(--ink); font-weight: 600; } .step.on > span { background: var(--accent); color: #fff; }
    .fixed-title { margin: 0; font-size: 17px; }
    .lead { font-size: 14px; color: var(--ink-2); } .lead b { color: var(--ink); }
    .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
    .card { border: 1px solid var(--line); border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 10px; text-align: start; background: var(--surface, #fff); font: inherit; color: inherit; cursor: pointer; transition: border-color .12s, box-shadow .12s, transform .12s; }
    .card:hover { border-color: var(--accent); box-shadow: 0 6px 18px rgba(36, 83, 166, .12); transform: translateY(-1px); }
    .card:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .card.off { background: var(--surface-2, #fafbfc); }
    .card-top { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; } .card-top b { font-size: 14px; }
    .tag { font-size: 11px; padding: 1px 8px; border-radius: 10px; font-weight: 600; }
    .tag.rec { background: var(--accent-soft, #eef6f3); color: var(--accent); } .tag.ok { background: #e6f4ea; color: var(--ok, #1a7f37); }
    .bar { display: flex; height: 8px; border-radius: 4px; overflow: hidden; gap: 1px; background: var(--line-soft, #eef1f5); }
    .bar i { min-width: 2px; }
    .state { font-size: 12px; color: #8a5a00; } .state.ready { color: var(--ok, #1a7f37); }
    .legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--ink-2); }
    .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-inline-end: 5px; vertical-align: middle; }
    .more { border: 1px solid var(--line-soft, #eef1f5); border-radius: 10px; padding: 12px 16px; font-size: 13px; color: var(--ink); }
    .more > summary { cursor: pointer; font-weight: 600; }
    .help { margin: 6px 0; } .help > summary { cursor: pointer; }
    footer { display: flex; gap: 8px; align-items: center; padding: 12px 24px; }
    details { font-size: 12.5px; color: var(--ink-2); } details p { margin: 4px 0; } details ol { margin: 4px 0; padding-inline-start: 18px; }
    .why { color: var(--danger); font-size: 12.5px; }
    .pane table.compare .why { display: block; margin-top: 2px; }
    .note { color: var(--ink-2); font-size: 13px; }
    .pane .grid-wrap { max-width: 100%; overflow: auto; scrollbar-width: thin; }
    /* direction on the cell itself (the global .n rule) collapses RTL columns onto each other */
    .pane table.grid th.n, .pane table.grid td.n { direction: rtl; }
    .pane table.grid td.n { text-align: left; }
    .pane table.grid th.n { text-align: start; }
    .pane table.sheet { width: max-content; min-width: 100%; }
    .pane table.sheet th { white-space: normal; line-height: 1.35; vertical-align: bottom; min-width: 96px; }
    .pane table.sheet th.item, .pane table.sheet td.item { min-width: 200px; max-width: 280px; white-space: normal; text-align: start; }
    .pane table.sheet tfoot td { white-space: normal; }
    .pane table.compare { table-layout: fixed; width: 100%; }
    .pane table.compare th.item { width: 22%; }
    .pane table.compare .mh { display: block; white-space: normal; }
    .pane table.compare th, .pane table.compare td { white-space: normal; height: auto; padding: 8px 10px; line-height: 1.35; vertical-align: top; }
    .pane table.compare th.item, .pane table.compare td.item { min-width: 168px; max-width: 240px; text-align: start; }
    input.cell { width: 88px; max-width: 100%; } td.pick { width: 220px; }
    td.na { color: var(--ink-3); font-size: 12px; text-align: center; }
    .ok-tag { color: var(--ok, #1a7f37); font-weight: 600; }
  `],
  template: `
  <div class="overlay" (click)="leave()">
    <div class="dialog" (click)="$event.stopPropagation()" (keydown.escape)="leave(); $event.stopPropagation()">
      <header>
        <span>توزيع تكاليف الشحنة {{ shipmentNumber() }}</span>
        <button class="x" (click)="leave()" aria-label="إغلاق"><icon name="x" /></button>
      </header>
      <div class="body pane">
        @if (loading() && !data()) { <div class="muted" style="padding:20px;text-align:center">جارٍ حساب الطرق…</div> }
        @else if (error()) { <div class="banner bad">{{ error() }} <button class="btn sm" (click)="load()">إعادة المحاولة</button></div> }
        @else if (data(); as d) {
          @if (!fixed()) {
          <div class="steps">
            <button class="step" [class.on]="!method()" (click)="method.set(null)"><span>1</span>اختيار الطريقة</button>
            <i></i>
            <span class="step" [class.on]="!!method()"><span>2</span>المراجعة والاعتماد{{ method() ? ': ' + nameOf(method()!) : '' }}</span>
          </div>
          } @else { <h3 class="fixed-title">{{ nameOf(method()!) }}</h3> }
          <div class="lead">توزيع <b class="ltr">{{ m(d.shared) }}</b> تكاليف مشتركة على <b>{{ d.items.length }}</b> أصناف. المعاينة لا ترحّل شيئًا؛ الاعتماد يثبت حصة كل صنف.
            @if (d.groups_by_order_line) { <span class="hint">يوزع على مستوى بنود الأمر لأن صنفًا ورد في أكثر من بند.</span> }</div>
          @if (approved(); as a) {
            <div class="banner ok"><icon name="check" />اعتُمد التوزيع {{ a.method === 'plan' ? 'بخطة مركبة' : nameOf(a.method) }}.</div>
          }

          @if (!method()) {
            @for (g of groups; track g.id) {
              <h4>{{ g.title }} <span class="hint">{{ g.hint }}</span></h4>
              <div class="cards">
                @for (mm of methodsOf(g.id); track mm.id) {
                  @let st = cardState(mm.id);
                  <button type="button" class="card" [class.off]="!st.ready" (click)="choose(mm.id)">
                    <div class="card-top"><b>{{ mm.name }}</b>
                      @if (mm.id === 'financial') { <span class="tag rec">الأكثر استخدامًا</span> }
                      @if (approvedMethod() === mm.id) { <span class="tag ok">المعتمدة</span> }</div>
                    <span class="note">{{ mm.short }}</span>
                    @if (shareBar(mm.id); as bars) {
                      <div class="bar" aria-hidden="true">@for (b of bars; track b.item_id) { <i [style.flex]="b.pct" [style.background]="b.color" [attr.title]="itemName(b.item_id) + ': ' + m(b.amount)"></i> }</div>
                    }
                    <span class="state" [class.ready]="st.ready">{{ st.text }}</span>
                  </button>
                }
              </div>
            }
            @if (legend().length) {
              <div class="legend">@for (l of legend(); track l.item_id) { <span><i [style.background]="l.color"></i>{{ itemName(l.item_id) }}</span> }</div>
            }
            <details class="more"><summary>كيف تعمل كل طريقة؟</summary>
              @for (mm of methods; track mm.id) {
                <details class="help"><summary>{{ mm.name }}</summary>
                  <p><b>المميزات:</b> {{ mm.help.features }}</p><p><b>متى تناسب:</b> {{ mm.help.when }}</p>
                  <p><b>المدخلات:</b> {{ mm.help.inputs }}</p><p><b>طريقة الاستخدام:</b> {{ mm.help.use }}</p>
                  <ol>@for (x of mm.help.example; track $index) { <li>{{ x }}</li> }</ol></details>
              }
            </details>
          } @else {
            <div class="row-actions">
              @if (!fixed()) { <button class="btn sm" (click)="method.set(null)"><icon name="arrow-right" />تغيير الطريقة</button> }
              <span class="note">{{ shortOf(method()!) }}</span>
              @if (dirty()[method()!]) { <span class="chip">مدخلات غير محفوظة</span> }
            </div>
            @switch (method()) {
              @case ('manual') {
                <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">الأساس B</th><th class="n">الحصة اليدوية</th></tr></thead>
                  <tbody>@for (i of d.items; track i.item_id) {
                    <tr><td>{{ itemName(i.item_id) }}</td><td class="n">{{ m(i.direct) }}</td>
                      <td class="n"><input class="inp num cell" [value]="manual()[i.item_id] ?? ''" (change)="setManual(i.item_id, val($event))" placeholder="0.00" /></td></tr>
                  }</tbody></table></div>
                <div class="note">مجموع الحصص {{ manualSum() }} من {{ m(d.shared) }} @if (manualSum() !== m(d.shared)) { <span class="why">— المجموع لا يساوي التكاليف المشتركة</span> }</div>
              }
            }
            @if (method() === 'ability' || method() === 'margin') {
              <div class="row-actions"><span>أسعار البيع المرجعية</span>
                <select class="inp" aria-label="نوع السعر" (change)="setTier(val($event))"><option value="wholesale" [selected]="tier() === 'wholesale'">جملة</option><option value="retail" [selected]="tier() === 'retail'">تجزئة</option></select>
                <select class="inp" aria-label="وحدة السعر" (change)="setPriceUnit(val($event))"><option value="metre" [selected]="priceUnit() === 'metre'">للمتر</option><option value="yard" [selected]="priceUnit() === 'yard'">للياردة</option></select>
                <button class="btn sm" (click)="restoreCardPrices()"><icon name="rotate-ccw" />استعادة أسعار البطاقة</button>
                <label class="hint" style="display:inline-flex;gap:6px;align-items:center"><input type="checkbox" [checked]="linkPrices()" (change)="linkPrices.set($any($event.target).checked)" />تعديل سعر صنف يعدّل الباقي بنفس الهامش</label></div>
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">الأمتار</th><th class="n">السعر المرجعي</th><th>مصدر السعر</th></tr></thead>
                <tbody>@for (i of d.items; track i.item_id) {
                  <tr><td>{{ itemName(i.item_id) }}</td><td class="n">{{ i.metres }}</td>
                    <td class="n"><input class="inp num cell" [value]="prices()[i.item_id] ?? ''" (change)="setPrice(i.item_id, val($event))" placeholder="0.00" /></td>
                    <td class="note">{{ priceSource(i) }}</td></tr>
                }</tbody></table></div>
            }
            @if (method() === 'rolls') {
              <div class="note">عدد لفات الأساس من الفاتورة إن وثقته، وإلا أدخل عددًا موثقًا (كشف التعبئة). لفات الاستلام للمعلومة فقط: أطوالها غير متجانسة ولا تصبح أساسًا تلقائيًا.</div>
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">لفات الفاتورة</th><th class="n">لفات مستلمة</th><th class="n">عدد الأساس الموثق</th></tr></thead>
                <tbody>@for (i of d.items; track i.item_id) {
                  <tr><td>{{ itemName(i.item_id) }}</td><td class="n">{{ i.rolls || '—' }}</td><td class="n">{{ i.received_rolls || '—' }}</td>
                    <td class="n"><input class="inp num cell" [value]="rollCounts()[i.item_id] ?? (i.rolls || '')" (change)="setRollCount(i.item_id, val($event))" placeholder="عدد صحيح" /></td></tr>
                }</tbody></table></div>
            }
            @if (method() === 'turnover') {
              <div class="row-actions"><span>أساس توزيع التغطية</span>
                <select class="inp" aria-label="أساس التغطية" (change)="setBasis(val($event))"><option value="count" [selected]="clearBasis() === 'count'">عدد اللفات المعتادة</option><option value="value" [selected]="clearBasis() === 'value'">قيمة اللفات المعتادة</option></select>
                <span>وحدة سعر التصفية</span>
                <select class="inp" aria-label="وحدة سعر التصفية" (change)="clearUnit.set(val($event) === 'total' ? 'total' : 'roll'); touch()"><option value="roll" [selected]="clearUnit() === 'roll'">سعر اللفة</option><option value="total" [selected]="clearUnit() === 'total'">إجمالي اللفات المحددة</option></select>
                <span class="hint">السعر المتوقع اختياري وتقديري؛ البيع الفعلي قد يختلف. الخطة لا ترحّل قيدًا ولا تغير تكلفة المخزون.</span></div>
              <div class="grid-wrap"><table class="grid"><thead><tr><th>الصنف</th><th class="n">لفات المصدر</th><th class="n">معتاد</th><th class="n">تصفية</th><th class="n">{{ clearUnit() === 'total' ? 'سعر إجمالي لفات التصفية المحددة' : 'سعر تصفية اللفة' }}</th></tr></thead>
                <tbody>@for (i of d.items; track i.item_id) {
                  <tr><td>{{ itemName(i.item_id) }}</td>
                    <td class="n">@if (i.rolls) { {{ i.rolls }} } @else { <input class="inp num cell" [value]="clear()[i.item_id]?.rolls ?? ''" (input)="setClear(i.item_id, 'rolls', val($event))" placeholder="عدد التخطيط" /> }</td>
                    <td class="n"><input class="inp num cell" [value]="clear()[i.item_id]?.normal ?? ''" (input)="setClear(i.item_id, 'normal', val($event))" /></td>
                    <td class="n"><input class="inp num cell" [value]="clear()[i.item_id]?.clear ?? ''" (input)="setClear(i.item_id, 'clear', val($event))" /></td>
                    <td class="n"><input class="inp num cell" [value]="clear()[i.item_id]?.clear_price ?? ''" (input)="setClear(i.item_id, 'clear_price', val($event))" placeholder="اختياري — تقديري" /></td></tr>
                }</tbody></table></div>
              @if (d.clearance; as p) {
                @if (!p.ok) { <div class="banner" [class.warn]="!p.savable" [class.info]="p.savable">{{ p.reason }}@if (p.savable) { — النتائج غير محسوبة، ويمكن حفظ الخطة. }</div> }
                @else {
                  @if (p.planning_rolls) { <div class="banner warn">عدد لفات إداري: «متوسط لفة للتخطيط» وليس تكلفة لفة فعلية.</div> }
                  <div class="note">مصدر التكلفة: {{ p.cost_source.startsWith('approved') ? 'التوزيع المعتمد' : 'معاينة غير معتمدة' }} — إجمالي التكلفة {{ m(p.total_cost) }}، إيراد التصفية {{ m(p.clear_revenue) }}، نقص التصفية {{ p.loss }}، هدف المعتاد {{ m(p.net_target) }}، فرق عرض المتوسط {{ p.shown_gap }}</div>
                  <div class="grid-wrap"><table class="grid sheet"><thead><tr><th class="item">الصنف</th><th>معتاد/تصفية</th><th class="n">تكلفة اللفة</th><th class="n">نقص التصفية</th><th class="n">أساس المعتاد</th><th class="n">زيادة التغطية</th><th class="n">إيراد المعتاد المستهدف</th><th class="n">متوسط سعر التعادل</th><th>أسعار البيع بالهللة</th><th class="n">ربح الصف</th></tr></thead>
                    <tbody>@for (r of p.rows; track r.item_id) {
                      <tr><td class="item">{{ itemName(r.item_id) }}</td><td>{{ r.normal }}/{{ r.clear }}</td><td class="n">{{ r.roll_cost }}</td><td class="n">{{ r.loss }}</td><td class="n">{{ r.normal_base }}</td><td class="n">{{ r.uplift }}</td>
                        <td class="n">{{ m(r.target) }}</td><td class="n">{{ r.no_normal ? 'لا يوجد معتاد' : m(r.average_price) }}</td>
                        <td>@for (x of r.prices; track $index) { <span class="chip">{{ x.count }} × {{ m(x.price) }}</span> }</td><td class="n">{{ m(r.profit) }}</td></tr>
                    }</tbody></table></div>
                  <div class="note">{{ p.note }}</div>
                }
              }
            } @else if (current(); as cur) {
              @if (!cur.available) { <div class="banner warn">{{ cur.reason }}</div> }
              @else {
                <div class="grid-wrap"><table class="grid sheet"><thead><tr><th class="item">الصنف</th><th class="n">الشراء P</th><th class="n">المباشر D</th><th class="n">الأساس B</th>
                  @if (method() === 'ability') { <th class="n">R</th><th class="n">G = R − B</th><th class="n">الوزن %</th> }
                  <th class="n">حصة التكاليف المشتركة A</th><th class="n">التكلفة T</th><th class="n">تكلفة المتر</th><th class="n">تكلفة الياردة</th><th class="n">عدد يدوي لمتوسط اللفة</th><th class="n">متوسط تكلفة اللفة</th>
                  @if (method() !== 'ability') { <th class="n">الإيراد R</th> }<th class="n">الربح R − T</th><th class="n">الهامش %</th></tr></thead>
                  <tbody>@for (r of cur.rows; track r.item_id) {
                    <tr><td class="item">{{ itemName(r.item_id) }}</td><td class="n">{{ m(r.purchase) }}</td><td class="n">{{ m(r.direct_cost) }}</td><td class="n">{{ m(r.base) }}</td>
                      @if (method() === 'ability') { <td class="n">{{ m(r.revenue) }}</td><td class="n">{{ m(r.gross) }}</td><td class="n">{{ r.weight ?? '—' }}</td> }
                      <td class="n">{{ m(r.amount) }}</td><td class="n"><b>{{ m(r.landed) }}</b></td><td class="n ltr">{{ r.unit_cost ?? '—' }}</td><td class="n ltr">{{ r.unit_cost_yard ?? '—' }}</td>
                      <td class="n"><input class="inp num cell" [value]="displayRolls()[r.item_id] ?? ''" (input)="setDisplayRolls(r.item_id, val($event))" placeholder="للعرض" /></td>
                      <td class="n ltr" [class.why]="rollAvg(r) === 'عدد غير صالح'">{{ rollAvg(r) }}</td>
                      @if (method() !== 'ability') { <td class="n">{{ r.revenue ? m(r.revenue) : '—' }}</td> }
                      <td class="n">{{ r.profit ? m(r.profit) : '—' }}</td><td class="n">{{ r.margin ? r.margin + '%' : '—' }}</td></tr>
                  }</tbody>
                  <tfoot><tr><td>الإجمالي</td><td></td><td></td><td></td>@if (method() === 'ability') { <td></td><td></td><td></td> }
                    <td class="n">{{ m(cur.totals.amount) }}</td><td class="n"><b>{{ m(cur.totals.landed) }}</b></td><td class="muted" colspan="4">لا يجمع متوسط الوحدة</td>
                    @if (method() !== 'ability') { <td class="n">{{ cur.totals.revenue ? m(cur.totals.revenue) : '—' }}</td> }
                    <td class="n">{{ cur.totals.profit ? m(cur.totals.profit) : '—' }}</td><td class="n">{{ cur.totals.margin ? cur.totals.margin + '%' : '—' }}</td></tr></tfoot></table></div>
                <div class="hint">تكلفة المتر بثماني منازل للعرض؛ القيمة من التكلفة الكلية ولا تعاد من المتوسط. عدد اللفات للعرض لا يغير الحصص ولا كمية المصدر؛ يُحفظ مع النسخة عند الحفظ أو الاعتماد.
                  @if (rollsFrom()) { <b>العدد مستعاد من {{ rollsFrom() }}؛ تعديله يُحفظ في نسخة جديدة ولا يغير النسخة المحفوظة.</b> }</div>
              }
            }
            @if (loading()) { <div class="banner info" role="status">جارٍ إعادة الحساب من المدخلات الجديدة…</div> }
            @if (actionError(); as e) { <div class="banner bad">{{ e }}</div> }
          }

          <details class="more"><summary>مقارنة تكلفة الوحدة بين الطرق</summary>
            <div class="row-actions" style="margin:6px 0">
              <select class="inp" aria-label="وحدة المقارنة" (change)="gridUnit.set($any(val($event)))"><option value="metre">للمتر</option><option value="yard">للياردة</option><option value="roll">لمتوسط اللفة (العدد اليدوي)</option></select></div>
          <div class="grid-wrap"><table class="grid compare">
            <thead><tr><th class="item">الصنف</th>
              @for (mm of d.methods; track mm.method) { <th class="n" [attr.title]="mm.available ? mm.name : mm.reason"><span class="mh">{{ mm.name }}</span>@if (!mm.available) { <span class="why">غير مكتملة</span> }</th> }
              @for (v of savedVersions(); track v.id) { <th class="n" [attr.title]="versionNote(v)">{{ v.name }} #{{ v.id }} @if (v.status === 'approved') { <span class="ok-tag">معتمد</span> } @else if (v.stale) { <span class="muted">قديم</span> } @else { <span class="muted">مسودة</span> }</th> }
            </tr></thead>
            <tbody>@for (i of d.items; track i.item_id) {
              <tr><td class="item">{{ itemName(i.item_id) }}</td>
                @for (mm of d.methods; track mm.method) {
                  @if (mm.available) { <td class="n ltr">{{ unitCost(mm, i.item_id) }}</td> } @else { <td class="na" [title]="mm.reason">—</td> }
                }
                @for (v of savedVersions(); track v.id) { <td class="n ltr" [attr.title]="versionWhy(v, i.item_id)">{{ versionCost(v, i.item_id) }}</td> }
              </tr>
            }</tbody></table></div>
          <div class="hint">SAR {{ gridUnit() === 'metre' ? 'للمتر' : gridUnit() === 'yard' ? 'للياردة' : 'لمتوسط اللفة بالعدد اليدوي (للعرض فقط)' }} لكل الأعمدة، الحية والمحفوظة. العمود المحفوظ يُحسب من لقطته: تكلفته الكلية وأمتاره وعدده التاريخي؛ «—» حيث لا مقام صالح (عدد غير محدد في النسخة).
            التفاصيل والربح والهامش في لوحة الطريقة المختارة.</div>

          </details>
          <details class="more"><summary>متقدم: خطة مركبة — طريقة لكل مصدر تكلفة</summary>
            @if (!sources().length) { <div class="note">لا توجد مصادر مشتركة على هذه الشحنة.</div> }
            @else {
              <div class="grid-wrap"><table class="grid"><thead><tr><th>المصدر</th><th class="n">المبلغ</th><th class="pick">الطريقة</th></tr></thead>
                <tbody>@for (s of sources(); track s.id) {
                  <tr><td>{{ s.description || 'تكلفة مشتركة' }} — مستند {{ s.document_number }}@if (s.line_no) { / سطر {{ s.line_no }} }@if (s.currency && s.currency !== 'SAR') { <span class="note">({{ s.original_net }} {{ s.currency }})</span> }</td><td class="n">{{ m(s.base_amount) }}</td>
                    <td class="pick"><select class="inp" [value]="pool()[s.id] ?? 'financial'" (change)="setPool(s.id, val($event))">
                      @for (mm of approvable; track mm.id) { <option [value]="mm.id">{{ mm.name }}</option> }</select></td></tr>
                }</tbody></table></div>
              <button class="btn" [disabled]="saving()" (click)="approvePlan()"><icon name="check" />اعتماد الخطة المركبة</button>
            }
          </details>
        }
      </div>
      <footer>
        @if (method()) {
          <button class="btn" [disabled]="saving()" (click)="saveDraft()"><icon name="save" />{{ method() === 'turnover' ? 'حفظ خطة التصفية' : 'حفظ مسودة' }}</button>
          @if (method() !== 'turnover') { <button class="btn primary" [disabled]="saving() || loading() || !current()?.available || badRolls()" [title]="badRolls() ? 'عدد متوسط اللفة غير صالح' : ''" (click)="approveMethod()"><icon name="check" />اعتماد هذه الطريقة</button> }
        }
        <span style="flex:1"></span>
        <button class="btn" (click)="load()" title="إعادة حساب المقارنة"><icon name="refresh" /></button>
        <button class="btn" (click)="leave()">إغلاق</button>
      </footer>
    </div>
  </div>`,
})
export class AllocationCompare implements OnInit {
  shipmentId = input.required<number>();
  shipmentNumber = input<number | string>('');
  // opened on one method from the shipment page: no choosing step, no switching
  startMethod = input<string | null>(null);
  // the sale prices set on the shipment page, so this window starts from the same scenario
  startPrices = input<Record<number, string> | null>(null);
  startPriceUnit = input<'metre' | 'yard'>('metre');
  fixed = computed(() => !!this.startMethod());
  items = input<any[]>([]);
  closed = output<void>();
  approvedPlan = output<any>();

  private api = inject(Api);
  private ui = inject(Ui);
  m = (v: string | null | undefined) => (v == null ? '—' : money(v as any));
  methods = METHODS;
  approvable = METHODS.filter((x) => x.id !== 'turnover');
  loading = signal(true);
  saving = signal(false);
  error = signal('');
  actionError = signal('');
  data = signal<any>(null);
  approved = signal<any>(null);
  method = signal<MethodId | null>(null);
  // each method's own unsaved inputs, kept while the person moves between methods
  manual = signal<Record<number, string>>({});
  prices = signal<Record<number, string>>({});
  priceUnit = signal<'metre' | 'yard'>('metre');
  clear = signal<Record<number, { rolls?: string; normal?: string; clear?: string; clear_price?: string }>>({});
  clearUnit = signal<'roll' | 'total'>('roll');
  clearBasis = signal<'count' | 'value'>('count');
  dirty = signal<Partial<Record<MethodId, boolean>>>({});
  tier = signal<'wholesale' | 'retail'>('wholesale');
  rollCounts = signal<Record<number, string>>({});
  displayRolls = signal<Record<number, string>>({});
  gridUnit = signal<'metre' | 'yard' | 'roll'>('metre');
  private priceFrom = signal<Record<number, string>>({});
  pool = signal<Record<number, string>>({});

  sources = computed(() => this.data()?.sources ?? []);
  current = computed(() => this.data()?.methods.find((x: any) => x.method === this.method()) ?? null);
  savedVersions = computed(() => (this.data()?.versions ?? []).filter((v: any) => !v.planning_only).slice(0, 6));
  manualSum = computed(() => {
    const cents = Object.values(this.manual()).reduce((t, v) => t + Math.round((Number(v) || 0) * 100), 0);
    return money((cents / 100).toFixed(2) as any);
  });
  groups = [{ id: 'common' as const, title: 'الطرق المعتادة', hint: 'تكلفة مخزون مباشرة' }, { id: 'mgmt' as const, title: 'سيناريوهات إدارية', hint: 'تحتاج مبررًا أو أسعار بيع' }];
  methodsOf = (g: 'common' | 'mgmt') => METHODS.filter((x) => x.group === g);
  shortOf = (id: string) => METHODS.find((x) => x.id === id)?.short ?? '';
  approvedMethod = computed(() => (this.data()?.versions ?? []).find((v: any) => v.status === 'approved' && !v.planning_only)?.method ?? null);
  cardState(id: MethodId) {
    if (id === 'turnover') return this.data()?.clearance?.ok ? { ready: true, text: 'خطة محسوبة' } : { ready: false, text: 'تحتاج أعداد المعتاد والتصفية' };
    const mm = this.data()?.methods.find((x: any) => x.method === id);
    if (!mm) return { ready: false, text: '' };
    return mm.available ? { ready: true, text: 'جاهزة — اضغط للمراجعة' } : { ready: false, text: mm.reason || 'تحتاج مدخلات' };
  }
  // one colour per item, the same in every card, so the split of each method can be compared at a glance
  private palette = ['#0c0c0c', '#057a37', '#c2410c', '#7c3aed', '#b45309', '#0e7490', '#be185d', '#4d7c0f', '#475569', '#9a3412'];
  legend = computed(() => (this.data()?.items ?? []).map((i: any, k: number) => ({ item_id: i.item_id, color: this.palette[k % this.palette.length] })));
  shareBar(id: MethodId) {
    const mm = this.data()?.methods.find((x: any) => x.method === id);
    if (!mm?.available || !mm.rows?.length) return null;
    const total = mm.rows.reduce((t: number, r: any) => t + Math.max(0, Number(r.amount) || 0), 0);
    if (!total) return null;
    const color = new Map(this.legend().map((l: any) => [l.item_id, l.color]));
    return mm.rows.map((r: any) => ({ item_id: r.item_id, amount: r.amount, pct: Math.max(0, Number(r.amount) || 0) / total, color: color.get(r.item_id) ?? '#999' }));
  }
  nameOf = (id: string) => METHODS.find((x) => x.id === id)?.name ?? (id === 'plan' ? 'خطة مركبة' : id);
  itemName = (id: number) => {
    const row = this.items().find((i: any) => i.id === id);
    return row ? `${row.code} — ${row.name_ar}` : `صنف ${id}`;
  };
  val(e: Event) { return (e.target as HTMLInputElement).value; }

  ngOnInit() {
    const m = this.startMethod();
    if (m && METHODS.some((x) => x.id === m)) this.method.set(m as MethodId);
    const start = this.startPrices();
    if (start && Object.keys(start).length) {
      this.priceUnit.set(this.startPriceUnit());
      this.prices.set({ ...start });
      this.priceFrom.set(Object.fromEntries(Object.keys(start).map((k) => [k, 'من صفحة الشحنة'])) as any);
    }
    void this.load();
  }

  // Editing two cells sends two comparisons. Only the newest may answer.
  private seq = 0;
  private body() {
    const items = (this.data()?.items ?? []) as any[];
    return {
      shipment_id: this.shipmentId(),
      method: this.method() && this.method() !== 'turnover' ? this.method() : 'financial',
      manual: Object.fromEntries(Object.entries(this.manual()).filter(([, v]) => v.trim())),
      prices: Object.entries(this.prices()).filter(([, v]) => v.trim()).map(([item_id, price]) => ({ item_id: +item_id, price, unit: this.priceUnit() })),
      roll_counts: Object.fromEntries(Object.entries(this.rollCounts()).filter(([, v]) => v.trim())),
      display_rolls: Object.fromEntries(Object.entries(this.displayRolls()).filter(([, v]) => v.trim())),
      clearance: Object.keys(this.clear()).length ? items.map((i) => ({ item_id: i.item_id, ...this.clear()[i.item_id] })) : [],
      clearance_basis: this.clearBasis(), clear_price_unit: this.clearUnit(),
    };
  }
  async load() {
    const mine = ++this.seq;
    this.loading.set(true);
    this.error.set('');
    try {
      const row = await this.api.post('/purchasing/allocations/compare', this.body(), { quiet: true });
      if (mine !== this.seq) return;
      this.data.set(row);
      if (!this.priceFrom()['init' as any]) {
        this.restoreVersionRolls(row);
        if (!Object.keys(this.startPrices() ?? {}).length) this.pickCardUnit(row);
        this.fillCardPrices(false);
        if (Object.keys(this.prices()).length) void this.load();
      }
    } catch (e: any) {
      if (mine !== this.seq) return;
      this.error.set(e?.message ?? 'تعذر حساب المقارنة');
    } finally { if (mine === this.seq) this.loading.set(false); }
  }

  statusOf(id: MethodId) {
    if (id === 'turnover') return this.data()?.clearance?.ok ? 'خطة محسوبة' : 'تحتاج أعداد المعتاد والتصفية';
    const mm = this.data()?.methods.find((x: any) => x.method === id);
    return !mm ? '' : mm.available ? 'جاهزة للمعاينة' : mm.reason;
  }
  unitCost(mm: any, itemId: number) {
    const r = mm.rows.find((x: any) => x.item_id === itemId);
    if (!r) return '—';
    if (this.gridUnit() === 'yard') return r.unit_cost_yard ?? '—';
    if (this.gridUnit() === 'roll') return this.rollAvg(r);
    return r.unit_cost ?? '—';
  }
  // reference prices start from the item cards (the chosen tier and unit) and say so; an edit stays in this scenario
  fillCardPrices(force: boolean) {
    const items = (this.data()?.items ?? []) as any[];
    const prices = { ...this.prices() }, from: Record<number, string> = { ['init' as any]: '1' };
    for (const i of items) {
      const card = i.card?.[this.priceUnit()];
      const p = card?.[this.tier()];
      if ((force || !prices[i.item_id]) && p) { prices[i.item_id] = p; from[i.item_id] = `بطاقة الصنف — ${this.tier() === 'wholesale' ? 'جملة' : 'تجزئة'} ${this.priceUnit() === 'yard' ? 'للياردة' : 'للمتر'} ${card.includes_tax ? 'شامل الضريبة' : 'قبل الضريبة'}`; }
      // a price typed for another unit or tier is not carried over silently: the field empties and says why
      else if (force) { delete prices[i.item_id]; from[i.item_id] = 'لا سعر في البطاقة لهذه الوحدة؛ أدخله'; }
      else if (prices[i.item_id]) from[i.item_id] = this.priceFrom()[i.item_id] ?? 'مدخل في السيناريو';
      else from[i.item_id] = 'لا سعر في البطاقة لهذه الوحدة؛ أدخله';
    }
    this.prices.set(prices); this.priceFrom.set(from);
  }
  priceSource(i: any) { return this.priceFrom()[i.item_id] ?? ''; }
  restoreCardPrices() { this.fillCardPrices(true); this.touch(); }
  setTier(t: string) { this.tier.set(t === 'retail' ? 'retail' : 'wholesale'); this.fillCardPrices(true); this.touch(); }
  setRollCount(itemId: number, value: string) { this.rollCounts.set({ ...this.rollCounts(), [itemId]: value }); this.touch(); }
  // display only: the landed cost over a count typed for showing an average roll cost; it changes no base or share
  setDisplayRolls(itemId: number, value: string) {
    this.displayRolls.set({ ...this.displayRolls(), [itemId]: value });
    const id = this.method(); if (id) this.dirty.set({ ...this.dirty(), [id]: true });
  }
  badRolls = computed(() => Object.values(this.displayRolls()).some((v) => v.trim() !== '' && (!/^\d+$/.test(v.trim()) || Number(v) <= 0)));
  // the approved version's display counts come back with it (R03): the column it shows can be reviewed from its inputs
  rollsFrom = signal('');
  private restoreVersionRolls(row: any) {
    if (Object.keys(this.displayRolls()).length) return;
    const v = (row.versions ?? []).find((x: any) => x.status === 'approved' && !x.planning_only) ?? null;
    const counts = Object.fromEntries((v?.unit_costs ?? []).filter((r: any) => r.display_rolls).map((r: any) => [r.item_id, String(r.display_rolls)]));
    if (Object.keys(counts).length) { this.displayRolls.set(counts); this.rollsFrom.set(`النسخة المعتمدة #${v.id}`); }
  }
  // the cards decide the starting unit: when they price no item per metre for the tier but do per yard, start per yard
  private pickCardUnit(row: any) {
    const items = (row.items ?? []) as any[];
    const has = (u: 'metre' | 'yard') => items.some((i) => i.card?.[u]?.[this.tier()]);
    if (this.priceUnit() === 'metre' && !has('metre') && has('yard')) this.priceUnit.set('yard');
  }
  rollAvg(r: any) {
    const raw = (this.displayRolls()[r.item_id] ?? '').trim();
    if (!raw) return '—';
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) return 'عدد غير صالح';
    return (Math.round(Number(r.landed) * 100 / Number(raw)) / 100).toFixed(2);
  }
  // one converter for saved columns, from the version's own landed cost, metres and display count (R02)
  versionCost(v: any, itemId: number) {
    const r = v.unit_costs.find((x: any) => x.item_id === itemId);
    if (!r) return '—';
    if (this.gridUnit() === 'yard') return r.unit_cost_yard ?? '—';
    if (this.gridUnit() === 'roll') return r.roll_avg ?? '—';
    return r.unit_cost ?? '—';
  }
  versionWhy(v: any, itemId: number) {
    const r = v.unit_costs.find((x: any) => x.item_id === itemId);
    if (!r) return '';
    if (this.gridUnit() === 'roll' && !r.roll_avg) return 'لم يُحدد عدد لمتوسط اللفة في هذه النسخة';
    if (!r.metres) return 'لم تُحفظ أمتار المصدر مع هذه النسخة القديمة وقد تغيرت الشحنة بعدها';
    return `التكلفة ${r.landed} على ${r.metres} م${r.display_rolls ? ` و${r.display_rolls} لفة للعرض` : ''}`;
  }
  versionNote(v: any) { return v.unit_costs.some((r: any) => r.metres_source === 'current') ? 'نسخة قديمة: أمتارها من لقطة الشحنة الحالية المطابقة لتوقيعها' : 'من لقطة النسخة نفسها'; }

  choose(id: MethodId) { this.method.set(id); this.actionError.set(''); }
  private touch() { const id = this.method(); if (id) this.dirty.set({ ...this.dirty(), [id]: true }); void this.load(); }
  setManual(itemId: number, value: string) { this.manual.set({ ...this.manual(), [itemId]: value }); this.touch(); }
  // one item's price sets the others at the same margin over cost, as the shipment page's reference pricing does:
  // price = its cost per unit × (the edited price ÷ the edited item's cost per unit); off, each price stands alone
  linkPrices = signal(true);
  setPrice(itemId: number, value: string) {
    const prices: Record<number, string> = { ...this.prices(), [itemId]: value };
    const from: Record<number, string> = { ...this.priceFrom(), [itemId]: 'تعديل في السيناريو (لا يكتب البطاقة)' };
    const items = (this.data()?.items ?? []) as any[];
    const unitCost = (i: any) => { const m = Number(i?.metres); const b = Number(i?.direct); return m > 0 && b > 0 ? b / m : null; };
    const anchor = items.find((i) => i.item_id === itemId), base = unitCost(anchor), p = Number(value);
    if (this.linkPrices() && base && p > 0) {
      for (const i of items) {
        if (i.item_id === itemId) continue;
        const cost = unitCost(i);
        if (cost == null) continue;
        prices[i.item_id] = (Math.round((cost / base) * p * 100) / 100).toFixed(2);
        from[i.item_id] = `بنفس هامش ${this.itemName(itemId)}`;
      }
    }
    this.prices.set(prices); this.priceFrom.set(from); this.touch();
  }
  setPriceUnit(u: string) { this.priceUnit.set(u === 'yard' ? 'yard' : 'metre'); this.fillCardPrices(true); this.touch(); }
  setBasis(b: string) { this.clearBasis.set(b === 'value' ? 'value' : 'count'); this.touch(); }
  // editing one of the normal / clearance counts completes the other to the source roll count; a blank, fraction,
  // negative or excess count is left as typed so the server's reason shows instead of a silent correction
  setClear(itemId: number, field: 'rolls' | 'normal' | 'clear' | 'clear_price', value: string) {
    const item = (this.data()?.items ?? []).find((i: any) => i.item_id === itemId);
    const row = { ...(this.clear()[itemId] ?? {}), [field]: value.trim() };
    const total = Number(item?.rolls || row.rolls || 0);
    if ((field === 'normal' || field === 'clear') && /^\d+$/.test(value.trim()) && total && Number(value) <= total) {
      const other = field === 'normal' ? 'clear' : 'normal';
      row[other] = String(total - Number(value));
    }
    this.clear.set({ ...this.clear(), [itemId]: row });
    this.touch();
  }
  setPool(sourceId: number, method: string) { this.pool.set({ ...this.pool(), [sourceId]: method }); }

  // Leaving with unsaved inputs asks first: save a draft of the current method, or leave them.
  async leave() {
    if (Object.values(this.dirty()).some(Boolean)) {
      const pick = await this.ui.choose('مدخلات غير محفوظة', 'في هذه النافذة مدخلات لطريقة أو أكثر لم تُحفظ.', [
        { id: 'save', label: 'حفظ مسودة للطريقة الحالية ثم الخروج' }, { id: 'drop', label: 'الخروج دون حفظ' }]);
      if (!pick) return;
      if (pick === 'save' && this.method()) { if (!(await this.saveDraft())) return; }
    }
    this.closed.emit();
  }

  async saveDraft(): Promise<boolean> {
    const id = this.method();
    if (!id) return true;
    const label = await this.ui.prompt('حفظ مسودة توزيع', 'اسم يميز هذه المسودة عند المقارنة (اختياري).', 'الاسم', 'حفظ');
    if (label === null) return false;
    this.saving.set(true); this.actionError.set('');
    try {
      await this.api.post('/purchasing/allocations/draft', { ...this.body(), method: id, label: label || undefined }, { quiet: true });
      this.dirty.set({ ...this.dirty(), [id]: false });
      this.ui.toast('حُفظت المسودة', 'ok');
      await this.load();
      return true;
    } catch (e: any) { this.actionError.set(e?.message ?? 'تعذر الحفظ'); return false; } finally { this.saving.set(false); }
  }

  private async policy(profit: boolean) {
    if (!profit) return '';
    return this.ui.prompt('مبرر سياسة التحميل', 'القدرة على التحمل وتوحيد الهامش سيناريوهات إدارية. اعتمادها كتكلفة مخزون يحتاج مبررًا يوضح أن الأساس يعكس منفعة التكلفة الفعلية (IAS 2).', 'المبرر', 'اعتماد', { required: true });
  }
  async approveMethod() {
    const id = this.method();
    if (!id || this.saving()) return;
    const policy = await this.policy(id === 'ability' || id === 'margin');
    if (policy === null) return;
    await this.send({ ...this.body(), method: id, ...(policy ? { policy_reason: policy } : {}) });
  }
  async approvePlan() {
    if (this.saving()) return;
    const profit = this.sources().some((s: any) => ['ability', 'margin'].includes(this.pool()[s.id] ?? 'financial'));
    const policy = await this.policy(profit);
    if (policy === null) return;
    await this.send({ ...this.body(), ...(policy ? { policy_reason: policy } : {}),
      pools: this.sources().map((s: any) => ({ source_id: s.id, method: this.pool()[s.id] ?? 'financial', manual: this.body().manual })) });
  }
  private async send(body: any) {
    this.saving.set(true); this.actionError.set('');
    try {
      const row = await this.api.post('/purchasing/allocations', body, { quiet: true });
      this.approved.set(row);
      this.dirty.set({});
      this.approvedPlan.emit(row);
      await this.load();
    } catch (e: any) { this.actionError.set(e?.message ?? 'تعذر الاعتماد'); } finally { this.saving.set(false); }
  }
}
