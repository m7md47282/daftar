import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Api, ApiError } from '../core/api';
import { Pager, Paging } from '../core/pager';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { today } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { ledgerUrl } from '../core/urls';
import { Icon } from '../core/icon';

type Acc = {
  id: number; parent_id: number | null; code: string; name: string; classification: string; is_group: boolean;
  nature: string | null; closing: string | null; start_date: string; stop_date: string | null; active: boolean;
  used: boolean; template_origin: string | null; is_result_account: boolean; unmapped: boolean;
};
type Errs = Partial<Record<'parent' | 'code' | 'name' | 'nature' | 'from', string>>;
type Row = { a: Acc; level: number; match: boolean; kids: boolean; open: boolean };

const N: Record<string, string> = { debit: 'مدين', credit: 'دائن', variable: 'متغير' };
const C: Record<string, string> = { asset: 'الأصول', liability: 'الالتزامات', equity: 'حقوق الملكية', revenue: 'الإيرادات والمكاسب', expense: 'التكاليف والمصروفات والخسائر' };
const ACTION: Record<string, string> = {
  'account.create': 'إنشاء', 'account.definition': 'تعريف جديد', 'account.structure': 'تعديل البنية', 'account.stop': 'إيقاف الاستخدام الجديد',
  'account.reactivate': 'إعادة السماح', 'account.delete': 'حذف',
};
// Search matches Arabic-Indic or Western digits and ignores diacritics, tatweel and extra spaces. The record is never rewritten.
const norm = (s: string) => s
  .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
  .replace(/[ً-ٰٟـ]/g, '')
  .replace(/\s+/g, ' ').trim().toLowerCase();

// شجرة الحسابات: one chart per company. Tree and list read the same records; viewing, searching and expanding post nothing.
@Component({
  imports: [Icon, DatePipe, Pager],
  selector: 'accounts-view',
  styles: [`
    .head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .head h2 { margin: 0; font-size: 17px; } .head .spacer { flex: 1; }
    .seg { display: inline-flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
    .seg button { border: 0; background: var(--panel); height: 30px; padding: 0 10px; cursor: pointer; display: inline-flex; gap: 5px; align-items: center; color: var(--ink-2); }
    .seg button.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
    .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .bar .inp { height: 32px; width: auto; max-width: 100%; } .bar .q { width: 260px; }
    .layout { display: grid; grid-template-columns: minmax(0, 2fr) minmax(300px, 1fr); gap: 14px; align-items: start; }
    .card { background: var(--panel); border: 1px solid var(--line-soft); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .card h3 { margin: 0; font-size: 15px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .card h4 { margin: 4px 0 0; font-size: 13px; color: var(--ink-2); }
    .kv { display: grid; grid-template-columns: 130px 1fr; gap: 4px 10px; font-size: 13px; } .kv > span:nth-child(odd) { color: var(--ink-3); }
    .kv > span { white-space: normal; overflow-wrap: anywhere; }
    .code { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; font-family: var(--num, inherit); }
    td.name { white-space: normal !important; min-width: 230px; padding-block: 6px !important; height: auto !important; }
    .cell { display: flex; align-items: center; gap: 6px; }
    .caret { width: 24px; height: 24px; border: 0; background: transparent; border-radius: 6px; cursor: pointer; display: inline-grid; place-items: center; color: var(--ink-2); flex: none; }
    .caret:hover { background: var(--surface-2); } .caret:focus-visible { outline: 2px solid var(--accent); }
    .caret.none { visibility: hidden; cursor: default; }
    .nm { border: 0; background: transparent; padding: 2px 0; cursor: pointer; text-align: start; color: inherit; font: inherit; }
    .nm:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
    tr.g .nm { font-weight: 700; } tr.ctx td { color: var(--ink-3); } tr.ctx .nm { font-weight: 500; }
    table.grid tbody tr.sel td { background: var(--row-sel); box-shadow: inset 0 1px 0 var(--accent), inset 0 -1px 0 var(--accent); }
    table.grid tbody tr:not(.sel):hover td { background: var(--surface-2); }
    table.grid tbody tr:focus-within:not(.sel) td { background: var(--panel); }
    .tag { font-size: 11.5px; padding: 1px 7px; border-radius: 99px; border: 1px solid var(--line); color: var(--ink-2); white-space: nowrap; }
    .tag.stop { border-color: #f1b8bb; color: var(--danger); background: var(--danger-soft); }
    .tag.match { border-color: var(--accent); color: var(--accent); }
    .acts { display: flex; gap: 4px; } .acts .btn.sm { padding: 0 7px; }
    .err { color: var(--danger); font-size: 12px; grid-column: 2; }
    .f .hint { grid-column: 2; font-size: 12px; color: var(--ink-3); }
    .picker { border: 1px solid var(--line); border-radius: 8px; max-height: 220px; overflow: auto; grid-column: 2; }
    .picker button { display: block; width: 100%; text-align: start; border: 0; background: transparent; padding: 6px 8px; cursor: pointer; white-space: normal; }
    .picker button:hover, .picker button:focus-visible { background: var(--accent-soft); outline: none; }
    .picker small { color: var(--ink-3); display: block; }
    .empty { padding: 28px; text-align: center; display: flex; flex-direction: column; gap: 10px; align-items: center; }
    .close-panel { display: none; }
    th.sort { cursor: pointer; } th.sort:hover { color: var(--accent); }
    @media (max-width: 1000px) {
      .layout { grid-template-columns: 1fr; }
      .layout > .card.open { position: fixed; inset: 0; z-index: 30; border-radius: 0; overflow: auto; }
      .layout > .card:not(.open) { display: none; }
      .close-panel { display: inline-flex; }
    }`],
  template: `
  <div class="win"><div class="win-body">
    <div class="muted">المحاسبة / شجرة الحسابات</div>
    <div class="head">
      <h2>شجرة الحسابات</h2>
      <span class="muted">دليل حسابات المنشأة وتصنيفاتها وروابطها المحاسبية</span>
      <span class="spacer"></span>
      @if (canEdit()) { <button class="btn sm primary" (click)="startAdd(null)"><icon name="plus" />إضافة حساب</button> }
      <div class="seg" role="group" aria-label="طريقة العرض">
        <button [class.on]="view() === 'tree'" (click)="setView('tree')"><icon name="list-tree" />شجرة</button>
        <button [class.on]="view() === 'list'" (click)="setView('list')"><icon name="list" />قائمة</button>
      </div>
      @if (view() === 'tree') {
        <button class="btn sm" (click)="expandAll()"><icon name="chevrons-up-down" />فتح الكل</button>
        <button class="btn sm" (click)="collapseAll()"><icon name="chevrons-down-up" />طي الكل</button>
      }
    </div>

    <div class="bar">
      <input class="inp q" placeholder="ابحث برقم الحساب أو اسمه" aria-label="ابحث برقم الحساب أو اسمه" [value]="q()" (input)="q.set($any($event.target).value)" />
      <select class="inp" aria-label="التصنيف الرئيسي" (change)="root.set($any($event.target).value)">
        <option value="" [selected]="!root()">كل التصنيفات</option>
        @for (r of roots(); track r.id) { <option [value]="r.classification" [selected]="root() === r.classification">{{ r.code }} — {{ r.name }}</option> }
      </select>
      <select class="inp" aria-label="نوع الحساب" (change)="type.set($any($event.target).value)">
        <option value="" [selected]="!type()">كل الأنواع</option><option value="group" [selected]="type() === 'group'">أب</option><option value="post" [selected]="type() === 'post'">حركة</option>
      </select>
      <select class="inp" aria-label="الحالة التشغيلية" (change)="status.set($any($event.target).value)">
        <option value="" [selected]="!status()">كل الحالات</option><option value="active" [selected]="status() === 'active'">نشط</option><option value="stopped" [selected]="status() === 'stopped'">موقوف</option>
      </select>
      <select class="inp" aria-label="مستوى العرض" (change)="setLevel(+$any($event.target).value)">
        <option value="0" [selected]="!level()">كل المستويات</option>
        @for (l of levels(); track l) { <option [value]="l" [selected]="level() === l">حتى المستوى {{ l }}</option> }
      </select>
      @if (filtered()) { <button class="btn sm" (click)="resetFilters()"><icon name="rotate-ccw" />إعادة التعيين</button> }
      @if (filtered()) { <span class="muted">{{ matches() }} حساب مطابق</span> } @else if (loaded()) { <span class="muted">{{ all().length }} حساب</span> }
    </div>

    <div class="layout">
      <div>
        @if (!loaded()) {
          <div class="grid-wrap"><div class="empty muted">جارٍ تحميل الدليل…</div></div>
        } @else if (!rows().length) {
          <div class="grid-wrap"><div class="empty"><b>لا توجد حسابات مطابقة</b><span class="muted">البحث والفلاتر لا تغيّر الدليل.</span>
            <button class="btn sm" (click)="resetFilters()"><icon name="rotate-ccw" />إعادة التعيين</button></div></div>
        } @else {
          <div class="grid-wrap" style="max-height:68vh"><table class="grid">
            <thead><tr>
              @if (view() === 'list') {
                <th class="sort" (click)="sortBy('name')">اسم الحساب {{ arrow('name') }}</th><th class="sort" (click)="sortBy('code')">رقم الحساب {{ arrow('code') }}</th>
                <th class="sort" (click)="sortBy('type')">النوع {{ arrow('type') }}</th><th>الأب / المسار</th><th>التصنيف</th>
              } @else { <th>اسم الحساب</th><th>رقم الحساب</th><th>النوع</th> }
              <th>الطبيعة المعتادة</th><th>الحالة التشغيلية</th><th>الإجراءات</th>
            </tr></thead>
            <tbody>@for (r of shown(); track r.a.id) {
              <tr [class.sel]="r.a.id === sel()" [class.g]="r.a.is_group" [class.ctx]="filtered() && !r.match" [attr.aria-level]="r.level"
                  (keydown)="key($event, r)">
                <td class="name"><div class="cell" [style.padding-inline-start.px]="view() === 'tree' ? (r.level - 1) * 18 : 0">
                  @if (view() === 'tree') {
                    <button class="caret" [class.none]="!r.kids" [attr.aria-expanded]="r.kids ? r.open : null" [attr.aria-label]="r.open ? 'طي ' + r.a.name : 'فتح ' + r.a.name"
                      [attr.tabindex]="r.kids ? 0 : -1" (click)="toggle(r)"><icon [name]="r.open ? 'chevron-down' : 'chevron-left'" /></button>
                  }
                  <icon [name]="r.a.is_group ? (r.open ? 'folder-open' : 'folder') : 'file'" />
                  <button class="nm" (click)="select(r.a.id)">{{ r.a.name }}</button>
                  @if (filtered() && r.match && q()) { <span class="tag match">مطابق</span> }
                </div></td>
                <td><span class="code">{{ r.a.code }}</span></td>
                <td>{{ r.a.is_group ? 'أب' : 'حركة' }}</td>
                @if (view() === 'list') { <td style="white-space:normal;min-width:180px" class="muted">{{ pathOf(r.a) }}</td><td>{{ C[r.a.classification] }}</td> }
                <td>{{ r.a.is_group ? 'لا ينطبق' : (N[r.a.nature!] ?? '—') }}</td>
                <td>@if (r.a.active) { <span class="tag">نشط</span> } @else { <span class="tag stop">موقوف</span> }</td>
                <td><div class="acts">
                  <button class="btn sm" (click)="select(r.a.id)" aria-label="عرض"><icon name="eye" /></button>
                  @if (canEdit() && r.a.is_group) { <button class="btn sm" (click)="startAdd(r.a.id)" title="إضافة فرع" aria-label="إضافة فرع"><icon name="plus" /></button> }
                  @if (canEdit()) { <button class="btn sm" (click)="startEdit(r.a.id)" title="تعديل" aria-label="تعديل"><icon name="pencil" /></button> }
                </div></td>
              </tr>
            }</tbody></table></div>
          @if (view() === 'list') { <pager [paging]="listPaging" /> }
        }
      </div>

      <div class="card" [class.open]="mode() !== 'none'">
        <div><button class="btn sm close-panel" (click)="closePanel()"><icon name="x" />إغلاق</button></div>
        @switch (mode()) {
          @case ('add') {
            <h3><icon name="plus" />إضافة حساب للمنشأة</h3>
            <div class="muted">الحساب المضاف يخص هذه المنشأة ولا يغيّر الشجرة الافتراضية. حفظ البطاقة لا ينشئ قيدًا ولا رصيدًا ولا يربطه بأي دورة.</div>
            @if (formError()) { <div class="banner bad"><icon name="alert" />{{ formError() }}</div> }
            <div class="f"><label>الحساب الأب</label>
              @if (parentOf(); as p) {
                <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><span class="code">{{ p.code }}</span> {{ p.name }} <button class="btn sm" (click)="setForm('parent_id', null)">تغيير</button></div>
              } @else {
                <input class="inp req" placeholder="ابحث بين الحسابات الأب" [class.bad]="errors().parent" (input)="parentQ.set($any($event.target).value)" />
              }
              @if (errors().parent) { <span class="err">{{ errors().parent }}</span> }
              @if (!parentOf()) { <div class="picker">@for (g of parentChoices(); track g.id) {
                <button (click)="pickParent(g.id)"><span class="code">{{ g.code }}</span> — {{ g.name }}<small>{{ pathOf(g) }}</small></button>
              } @empty { <div class="muted" style="padding:8px">لا يوجد حساب أب مطابق</div> }</div> }
            </div>
            @if (parentOf(); as p) {
              <div class="kv"><span>التصنيف الرئيسي</span><span>{{ C[p.classification] }}</span><span>المستوى</span><span>{{ levelOf(p) + 1 }}</span>
                <span>المسار</span><span>{{ pathOf(p) }} / {{ p.name }}</span></div>
            }
            <div class="f"><label>رقم الحساب</label><input class="inp req code" maxlength="50" [class.bad]="errors().code" [value]="form().code" (input)="setForm('code', $any($event.target).value)" />
              @if (errors().code) { <span class="err">{{ errors().code }}</span> }</div>
            <div class="f"><label>اسم الحساب</label><input class="inp req" maxlength="200" [class.bad]="errors().name" [value]="form().name" (input)="setForm('name', $any($event.target).value)" />
              @if (errors().name) { <span class="err">{{ errors().name }}</span> }</div>
            <div class="f"><label>النوع</label>
              <select class="inp" (change)="setForm('is_group', $any($event.target).value === '1')"><option value="0" [selected]="!form().is_group">حركة</option><option value="1" [selected]="form().is_group">أب</option></select></div>
            <div class="f"><label>الطبيعة المعتادة</label>
              @if (form().is_group) { <input class="inp" readonly value="لا ينطبق" /> }
              @else {
                <select class="inp" [class.bad]="errors().nature" (change)="setForm('nature', $any($event.target).value)">
                  <option value="" [selected]="!form().nature">اختر الطبيعة</option>
                  <option value="debit" [selected]="form().nature === 'debit'">مدين</option><option value="credit" [selected]="form().nature === 'credit'">دائن</option>
                  <option value="variable" [selected]="form().nature === 'variable'">متغير بحسب الرصيد</option>
                </select>
                @if (errors().nature) { <span class="err">{{ errors().nature }}</span> }
                <span class="hint">لا تُستنتج من التصنيف: توجد حسابات مقابلة دائنة تحت الأصول ومدينة تحت الإيرادات.</span>
              }
            </div>
            <div class="f"><label>بداية الاستخدام</label><input class="inp code" type="date" [value]="form().start_date" (change)="setForm('start_date', $any($event.target).value)" /></div>
            <div style="display:flex;gap:6px"><button class="btn primary" [disabled]="saving()" (click)="create()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : 'حفظ الحساب' }}</button>
              <button class="btn" [disabled]="saving()" (click)="cancel()">إلغاء</button></div>
          }
          @case ('edit') {
            @if (card(); as a) {
              <h3><icon name="pencil" />تعديل <span class="code">{{ last(a).code }}</span> {{ last(a).name }}</h3>
              <div class="muted">التعديل على البطاقة نفسها ومعرفها؛ يُحفظ تعريفًا جديدًا بتاريخ سريان ولا يمس القيود السابقة. البنية (الأب والنوع والطبيعة) لا تتغير من هنا.</div>
              @if (conflict()) { <div class="banner warn"><icon name="alert" />{{ conflict() }} <button class="btn sm" (click)="refreshCard()"><icon name="refresh" />تحديث بيانات الحساب</button></div> }
              @if (formError()) { <div class="banner bad"><icon name="alert" />{{ formError() }}</div> }
              <div class="f"><label>رقم الحساب</label>
                <input class="inp code" [readonly]="a.source === 'template'" [class.bad]="errors().code" [value]="edit().code" (input)="setEdit('code', $any($event.target).value)" />
                @if (a.source === 'template') { <span class="hint">رقم الحساب الافتراضي محمي؛ لا يُعاد ترقيم الشجرة المعتمدة.</span> }
                @if (errors().code) { <span class="err">{{ errors().code }}</span> }</div>
              <div class="f"><label>اسم الحساب</label><input class="inp req" maxlength="200" [class.bad]="errors().name" [value]="edit().name" (input)="setEdit('name', $any($event.target).value)" />
                @if (a.reference?.name && a.reference.name !== edit().name) { <span class="hint">الاسم المعتمد في القالب: {{ a.reference.name }}</span> }
                @if (errors().name) { <span class="err">{{ errors().name }}</span> }</div>
              <div class="f"><label>يسري من</label><input class="inp code req" type="date" [class.bad]="errors().from" [value]="edit().from" (change)="setEdit('from', $any($event.target).value)" />
                @if (errors().from) { <span class="err">{{ errors().from }}</span> }</div>
              <div class="f"><label>السبب</label><input class="inp" maxlength="300" [value]="edit().reason" (input)="setEdit('reason', $any($event.target).value)" /></div>
              <div style="display:flex;gap:6px"><button class="btn primary" [disabled]="saving() || !dirty()" (click)="saveEdit()"><icon name="save" />{{ saving() ? 'جارٍ الحفظ…' : 'حفظ التعديل' }}</button>
                <button class="btn" [disabled]="saving()" (click)="cancel()">إلغاء</button></div>
            }
          }
          @case ('view') {
            @if (card(); as a) {
              <h3><icon [name]="a.is_group ? 'folder' : 'file'" /><span class="code">{{ last(a).code }}</span> {{ last(a).name }}
                <span class="chip">{{ a.source === 'template' ? 'افتراضي معتمد' : 'مضاف بواسطة المنشأة' }}</span>
                @if (!a.active) { <span class="chip bad">موقوف</span> }</h3>
              <h4>الهوية والموضع</h4>
              <div class="kv">
                <span>رقم الحساب</span><span class="code">{{ last(a).code }}</span>
                <span>المعرف الداخلي</span><span class="code">{{ a.id }}</span>
                <span>الأب</span><span>@if (parentPath(a); as p) { <span class="code">{{ p.code }}</span> {{ p.name }} } @else { — جذر }</span>
                <span>المسار</span><span>{{ pathText(a) }}</span>
                <span>المستوى</span><span>{{ a.level }}</span>
                <span>التصنيف الرئيسي</span><span>{{ C[a.classification] }}</span>
                <span>النوع</span><span>{{ a.is_group ? 'أب — للتجميع، لا يرحّل عليه' : 'حركة' }}</span>
              </div>
              <h4>الخصائص</h4>
              <div class="kv">
                <span>الطبيعة المعتادة</span><span>{{ a.is_group ? 'لا ينطبق' : (N[a.nature] ?? '—') }}</span>
                <span>شرط الاستخدام</span><span>{{ a.reference?.condition ?? 'غير محدد في هذا المرجع' }}</span>
                <span>الحالة الفعلية</span><span>{{ a.active ? 'نشط' : 'موقوف' }} @if (a.stop_date) { — بعد {{ a.stop_date }} }</span>
                <span>بداية الاستخدام</span><span class="code">{{ a.start_date }}</span>
                <span>قاعدة الإقفال</span><span>{{ a.closing === 'temporary' ? 'يقفل ضمن نتيجة السنة' : a.closing === 'permanent' ? 'دائم' : 'لا ينطبق' }}</span>
                <span>سطر القوائم</span><span>{{ a.is_group ? 'لا ينطبق' : (pres(last(a).presentation) || 'غير محدد في هذا المرجع') }}</span>
              </div>
              @if (a.reference; as ref) {
                <h4>الوظيفة والضوابط ({{ ref.template }})</h4>
                <div class="kv">
                  <span>وظيفة الحساب والربط</span><span>{{ ref.function ?? '—' }}</span>
                  <span>ضابط الاستخدام</span><span>{{ ref.control ?? ref.description ?? '—' }}</span>
                  <span>ملاحظات معتمدة</span><span>{{ ref.notes ?? '—' }}</span>
                </div>
              }
              <h4>الاستعمال الحالي</h4>
              <div class="kv">
                <span>الحركات</span><span>@if (a.usage.n) { {{ a.usage.n }} سطر قيد من {{ a.usage.first | date:'yyyy-MM-dd' }} إلى {{ a.usage.last | date:'yyyy-MM-dd' }} } @else { لا حركات عليه }</span>
                <span>الروابط</span><span>@for (l of a.links; track $index) { <span class="tag" style="margin-inline-end:4px">{{ l.label }}</span> } @empty { لا روابط مسجلة }</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                @if (!a.is_group) { <button class="btn sm" (click)="ledger(a)"><icon name="library" />دفتر الأستاذ</button> }
                @if (canEdit()) {
                  @if (a.is_group) { <button class="btn sm" (click)="startAdd(a.id)"><icon name="plus" />إضافة فرع</button> }
                  <button class="btn sm" (click)="startEdit(a.id)"><icon name="pencil" />تعديل</button>
                  <button class="btn sm" (click)="stop(a)">{{ a.stop_date ? 'إعادة السماح بالاستخدام' : 'إيقاف الاستخدام الجديد' }}</button>
                  @if (!a.is_group && a.classification === 'equity' && a.closing === 'permanent' && !a.links.length) { <button class="btn sm" (click)="resultAcc(a)">تعيينه حساب تحويل النتيجة</button> }
                  @if (a.source === 'company' && !a.usage.n && !a.links.length) { <button class="btn sm danger" (click)="remove(a)"><icon name="trash" />حذف</button> }
                }
              </div>
              @if (!canEdit()) { <div class="muted">عرض فقط — الإضافة والتعديل لمن يملك صلاحية إدارة الدليل.</div> }
              <h4>السجل</h4>
              <table class="grid"><thead><tr><th>من</th><th>الرقم</th><th>الاسم</th></tr></thead>
                <tbody>@for (d of a.definitions; track d.id) { <tr><td class="code">{{ d.valid_from }}</td><td class="code">{{ d.code }}</td><td style="white-space:normal">{{ d.name }}</td></tr> }</tbody></table>
              @for (h of a.history; track $index) {
                <div class="muted" style="font-size:12.5px">{{ h.at | date:'yyyy-MM-dd HH:mm' }} — {{ h.user_name }} — {{ ACTION[h.action] ?? h.action }}@if (h.reason) { — {{ h.reason }} }</div>
              }
            }
          }
          @default { <div class="muted">اختر حسابًا لعرض بطاقته: موضعه، خصائصه، وظيفته، روابطه الفعلية، وسجله.</div> }
        }
      </div>
    </div>
  </div></div>`,
})
export class AccountsView implements OnInit {
  tabId = input.required<number>();
  accountId = input<number | null>(null);
  api = inject(Api); auth = inject(Auth); ui = inject(Ui); tabs = inject(Tabs);
  N = N; C = C; ACTION = ACTION;

  all = signal<Acc[]>([]); loaded = signal(false); startDate = signal(today());
  view = signal<'tree' | 'list'>('tree');
  q = signal(''); root = signal(''); type = signal(''); status = signal(''); level = signal(0);
  open = signal(new Set<number>()); searchOpen = signal(new Set<number>());
  sel = signal<number | null>(null); card = signal<any>(null);
  mode = signal<'none' | 'view' | 'add' | 'edit'>('none');
  sort = signal<{ key: 'code' | 'name' | 'type'; dir: 1 | -1 }>({ key: 'code', dir: 1 });
  form = signal({ parent_id: null as number | null, code: '', name: '', is_group: false, nature: '', start_date: '' });
  edit = signal({ code: '', name: '', from: '', reason: '' }); editBase = '';
  parentQ = signal(''); errors = signal<Errs>({}); formError = signal(''); conflict = signal(''); saving = signal(false);

  canEdit = computed(() => this.auth.can('chart'));
  byId = computed(() => new Map(this.all().map((a) => [a.id, a])));
  kids = computed(() => {
    const m = new Map<number | null, Acc[]>();
    for (const a of this.all()) { const k = a.parent_id ?? null; if (!m.has(k)) m.set(k, []); m.get(k)!.push(a); }
    for (const l of m.values()) l.sort((x, y) => x.code.localeCompare(y.code, 'en'));
    return m;
  });
  roots = computed(() => this.kids().get(null) ?? []);
  levelMap = computed(() => {
    const m = new Map<number, number>();
    const walk = (p: number | null, d: number) => { for (const a of this.kids().get(p) ?? []) { m.set(a.id, d); walk(a.id, d + 1); } };
    walk(null, 1);
    return m;
  });
  levels = computed(() => [...new Set(this.levelMap().values())].sort((a, b) => a - b));
  filtered = computed(() => !!(norm(this.q()) || this.root() || this.type() || this.status()));
  // What the search and filters match. Ancestors shown only for context are not counted.
  matched = computed(() => {
    const q = norm(this.q()), root = this.root(), type = this.type(), status = this.status();
    const out = new Set<number>();
    if (!this.filtered()) return out;
    for (const a of this.all()) {
      if (q && !norm(a.code).includes(q) && !norm(a.name).includes(q)) continue;
      if (root && a.classification !== root) continue;
      if (type === 'group' ? !a.is_group : type === 'post' ? a.is_group : false) continue;
      if (status === 'active' ? !a.active : status === 'stopped' ? a.active : false) continue;
      out.add(a.id);
    }
    return out;
  });
  matches = computed(() => this.matched().size);
  rows = computed<Row[]>(() => this.view() === 'tree' ? this.treeRows() : this.listRows());
  // The flat list is shown a page at a time; the tree stays whole (its branches open and close in place).
  listPaging = new Paging(); shown = signal<Row[]>([]);
  constructor() {
    effect(() => { const r = this.rows(); this.shown.set(this.view() === 'list' ? this.listPaging.slice(r) : r); });
    // a new search, filter or sort starts the list again at its first page
    effect(() => { this.q(); this.root(); this.type(); this.status(); this.level(); this.sort(); this.view(); untracked(() => this.listPaging.reset()); });
  }
  parentOf = computed(() => { const id = this.form().parent_id; return id ? this.byId().get(id) ?? null : null; });
  parentChoices = computed(() => {
    const q = norm(this.parentQ());
    return this.all().filter((a) => a.is_group && (!q || norm(a.code).includes(q) || norm(a.name).includes(q))).slice(0, 60);
  });
  dirty = computed(() => this.mode() === 'edit' ? JSON.stringify(this.edit()) !== this.editBase
    : this.mode() === 'add' ? !!(this.form().code || this.form().name) : false);

  async ngOnInit() {
    this.restore();
    this.tabs.register(this.tabId(), { beforeClose: () => this.leave() });
    const [co] = await Promise.all([this.api.get('/company').catch(() => null), this.load()]);
    if (co?.chart_start_date) this.startDate.set(String(co.chart_start_date).slice(0, 10));
    const want = this.accountId() ?? this.sel();
    if (want && this.byId().has(want)) await this.select(want, true);
  }
  async load() { this.all.set(await this.api.get('/accounts')); this.loaded.set(true); }

  private treeRows(): Row[] {
    const out: Row[] = []; const kids = this.kids();
    if (!this.filtered()) {
      const walk = (p: number | null, level: number) => {
        for (const a of kids.get(p) ?? []) {
          const has = (kids.get(a.id) ?? []).length > 0, open = this.open().has(a.id);
          out.push({ a, level, match: true, kids: has, open });
          if (has && open) walk(a.id, level + 1);
        }
      };
      walk(null, 1);
      return out;
    }
    // Matches with their ancestors as context; a matched group's own branch opens only on request.
    const keep = new Set<number>();
    for (const id of this.matched()) { let x = this.byId().get(id); while (x) { keep.add(x.id); x = x.parent_id ? this.byId().get(x.parent_id) : undefined; } }
    const walk = (p: number | null, level: number, all: boolean) => {
      for (const a of kids.get(p) ?? []) {
        if (!all && !keep.has(a.id)) continue;
        const children = kids.get(a.id) ?? [];
        const asked = this.searchOpen().has(a.id), leads = children.some((k) => keep.has(k.id));
        const open = children.length > 0 && (asked || leads);
        out.push({ a, level, match: this.matched().has(a.id), kids: children.length > 0, open });
        if (open) walk(a.id, level + 1, all || asked);
      }
    };
    walk(null, 1, false);
    return out;
  }
  private listRows(): Row[] {
    const lv = this.levelMap(), L = this.level();
    let list = this.filtered() ? this.all().filter((a) => this.matched().has(a.id)) : this.all();
    if (L) list = list.filter((a) => (lv.get(a.id) ?? 1) <= L);
    const { key, dir } = this.sort();
    const val = (a: Acc) => key === 'name' ? a.name : key === 'type' ? (a.is_group ? '0' : '1') + a.code : a.code;
    list = [...list].sort((x, y) => val(x).localeCompare(val(y), key === 'name' ? 'ar' : 'en') * dir);
    return list.map((a) => ({ a, level: lv.get(a.id) ?? 1, match: true, kids: false, open: false }));
  }

  levelOf(a: Acc) { return this.levelMap().get(a.id) ?? 1; }
  pathOf(a: Acc) {
    const names: string[] = []; let x = a.parent_id ? this.byId().get(a.parent_id) : undefined;
    while (x) { names.unshift(x.name); x = x.parent_id ? this.byId().get(x.parent_id) : undefined; }
    return names.join(' / ') || '—';
  }
  parentPath(a: any) { return a.path?.length > 1 ? a.path[a.path.length - 2] : null; }
  pathText(a: any) { return (a.path ?? []).map((p: any) => p.name).join(' / '); }
  last(a: any) { return a.definitions[a.definitions.length - 1]; }
  pres(p: any) { return !p ? '' : p.type === 'fixed' ? String(p.line) : `${p.debit_line}/${p.credit_line}`; }
  arrow(k: string) { const s = this.sort(); return s.key === k ? (s.dir === 1 ? '▲' : '▼') : ''; }
  sortBy(key: 'code' | 'name' | 'type') { const s = this.sort(); this.sort.set({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }); }

  setView(v: 'tree' | 'list') { this.view.set(v); this.persist(); }
  toggle(r: Row) {
    if (!r.kids) return;
    if (this.filtered()) { const s = new Set(this.searchOpen()); s.has(r.a.id) ? s.delete(r.a.id) : s.add(r.a.id); this.searchOpen.set(s); return; }
    const s = new Set(this.open()); s.has(r.a.id) ? s.delete(r.a.id) : s.add(r.a.id); this.open.set(s); this.persist();
  }
  expandAll() { this.open.set(new Set(this.all().filter((a) => a.is_group).map((a) => a.id))); this.persist(); }
  collapseAll() { this.open.set(new Set()); this.searchOpen.set(new Set()); this.persist(); }
  setLevel(l: number) {
    this.level.set(l);
    if (this.view() === 'tree') { const lv = this.levelMap(); this.open.set(new Set(this.all().filter((a) => a.is_group && (!l || (lv.get(a.id) ?? 1) < l)).map((a) => a.id))); this.persist(); }
  }
  resetFilters() { this.q.set(''); this.root.set(''); this.type.set(''); this.status.set(''); this.level.set(0); this.searchOpen.set(new Set()); }
  private reveal(id: number) {
    const s = new Set(this.open()); let x = this.byId().get(id);
    while (x?.parent_id) { s.add(x.parent_id); x = this.byId().get(x.parent_id); }
    this.open.set(s);
  }

  key(e: KeyboardEvent, r: Row) {
    const rows = this.shown(), i = rows.findIndex((x) => x.a.id === r.a.id);
    const focus = (j: number) => { const tr = (e.currentTarget as HTMLElement).parentElement?.children[j] as HTMLElement | undefined; tr?.querySelector<HTMLElement>('.nm')?.focus(); };
    // RTL: left opens a branch, right closes it.
    if (e.key === 'ArrowDown' && i < rows.length - 1) { e.preventDefault(); focus(i + 1); }
    else if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); focus(i - 1); }
    else if (e.key === 'ArrowLeft' && r.kids && !r.open) { e.preventDefault(); this.toggle(r); }
    else if (e.key === 'ArrowRight' && r.kids && r.open) { e.preventDefault(); this.toggle(r); }
  }

  async select(id: number, initial = false) {
    if (!initial && !(await this.leave())) return;
    this.reveal(id); this.sel.set(id); this.persist();
    this.card.set(await this.api.get(`/accounts/${id}`)); this.mode.set('view');
  }
  closePanel() { void this.leave().then((ok) => { if (ok) this.mode.set(this.mode() === 'view' ? 'none' : this.card() ? 'view' : 'none'); }); }

  // Leaving a form with unsaved input asks first; nothing is saved by leaving.
  async leave(): Promise<boolean> {
    if (!this.dirty() || this.saving()) return true;
    return this.ui.confirm('تعديلات غير محفوظة', 'في النموذج مدخلات لم تُحفظ. تجاهلها والمتابعة، أو ارجع لإكمالها وحفظها.', 'تجاهل التعديلات', true);
  }
  private clearForm() { this.errors.set({}); this.formError.set(''); this.conflict.set(''); }

  async startAdd(parentId: number | null) {
    if (!(await this.leave())) return;
    this.clearForm(); this.parentQ.set('');
    this.form.set({ parent_id: parentId, code: '', name: '', is_group: false, nature: '', start_date: this.startDate() });
    this.mode.set('add');
  }
  setForm(k: string, v: unknown) { this.form.update((f) => ({ ...f, [k]: v })); this.errors.update((e) => ({ ...e, [k]: '' })); }
  pickParent(id: number) { this.setForm('parent_id', id); this.errors.update((e) => ({ ...e, parent: '' })); }
  async create() {
    if (this.saving()) return;
    const f = this.form(), errs: Errs = {};
    const p = this.parentOf();
    if (!p) errs.parent = 'اختر الحساب الأب';
    else if (!p.is_group) errs.parent = 'الأب يجب أن يكون حساب تجميع';
    if (!f.code.trim()) errs.code = 'رقم الحساب مطلوب';
    else if (this.all().some((a) => a.code === f.code.trim())) errs.code = 'الرقم مستخدم لحساب آخر';
    if (!f.name.trim()) errs.name = 'اسم الحساب مطلوب';
    if (!f.is_group && !f.nature) errs.nature = 'حدد الطبيعة المعتادة';
    this.errors.set(errs); this.formError.set('');
    if (Object.values(errs).some(Boolean)) return;
    const temporary = ['revenue', 'expense'].includes(p!.classification);
    this.saving.set(true);
    try {
      const a = await this.api.post('/accounts', {
        parent_id: p!.id, code: f.code.trim(), name: f.name.trim(), is_group: f.is_group,
        nature: f.is_group ? undefined : f.nature, closing: f.is_group ? undefined : temporary ? 'temporary' : 'permanent', start_date: f.start_date || undefined,
      }, { quiet: true });
      this.form.set({ parent_id: null, code: '', name: '', is_group: false, nature: '', start_date: this.startDate() });
      this.ui.toast('أُضيف الحساب إلى دليل المنشأة', 'ok');
      await this.load(); await this.select(a.id, true);
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : 'تعذر الحفظ';
      if (/الرمز|رمز/.test(msg)) this.errors.update((x) => ({ ...x, code: msg })); else this.formError.set(msg);
    } finally { this.saving.set(false); }
  }

  async startEdit(id: number) {
    if (this.sel() !== id || !this.card()) { if (!(await this.leave())) return; this.sel.set(id); this.reveal(id); this.card.set(await this.api.get(`/accounts/${id}`)); }
    else if (!(await this.leave())) return;
    this.clearForm(); this.fillEdit();
    this.mode.set('edit');
  }
  private fillEdit() {
    const d = this.last(this.card());
    this.edit.set({ code: d.code, name: d.name, from: today(), reason: '' });
    this.editBase = JSON.stringify(this.edit());
  }
  setEdit(k: string, v: string) { this.edit.update((f) => ({ ...f, [k]: v })); this.errors.update((e) => ({ ...e, [k]: '' })); }
  async refreshCard() {
    // Fresh record, the person's unsaved input kept for review.
    const keep = this.edit();
    this.card.set(await this.api.get(`/accounts/${this.sel()}`));
    const d = this.last(this.card());
    this.editBase = JSON.stringify({ code: d.code, name: d.name, from: keep.from, reason: keep.reason });
    this.conflict.set(''); await this.load();
  }
  async saveEdit() {
    if (this.saving()) return;
    const a = this.card(), f = this.edit(), d = this.last(a), errs: Errs = {};
    if (!f.name.trim()) errs.name = 'اسم الحساب مطلوب';
    if (!f.code.trim()) errs.code = 'رقم الحساب مطلوب';
    else if (f.code.trim() !== d.code && this.all().some((x) => x.code === f.code.trim())) errs.code = 'الرقم مستخدم لحساب آخر';
    if (!f.from) errs.from = 'حدد تاريخ السريان';
    else if (f.from <= String(d.valid_from).slice(0, 10)) errs.from = `يبدأ بعد آخر تعريف (${String(d.valid_from).slice(0, 10)})`;
    this.errors.set(errs); this.formError.set('');
    if (Object.values(errs).some(Boolean)) return;
    this.saving.set(true);
    try {
      const body: any = { name: f.name.trim(), valid_from: f.from, reason: f.reason || undefined, version: a.version };
      if (a.source !== 'template') body.code = f.code.trim();
      this.card.set(await this.api.post(`/accounts/${a.id}/definitions`, body, { quiet: true }));
      this.ui.toast('حُفظ التعديل — هوية الحساب وقيوده لم تتغير', 'ok');
      this.editBase = JSON.stringify(this.edit());
      this.mode.set('view'); await this.load();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) this.conflict.set(e.message);
      else this.formError.set(e instanceof ApiError ? e.message : 'تعذر الحفظ');
    } finally { this.saving.set(false); }
  }
  async cancel() {
    if (!(await this.leave())) return;
    this.clearForm(); this.editBase = JSON.stringify(this.edit());
    this.form.update((f) => ({ ...f, code: '', name: '' }));
    this.mode.set(this.card() ? 'view' : 'none');
  }

  async stop(a: any) {
    const used = `${a.usage.n ? `عليه ${a.usage.n} سطر قيد` : 'لا حركات عليه'}؛ ${a.links.length ? `مرتبط بـ: ${a.links.map((l: any) => l.label).join('، ')}` : 'لا روابط مسجلة'}.`;
    if (a.stop_date) {
      if (!(await this.ui.confirm('إعادة السماح بالاستخدام', `${used} يعود الحساب متاحًا للقيود الجديدة.`, 'إعادة السماح'))) return;
      this.card.set(await this.api.post(`/accounts/${a.id}/stop`, { date: null, version: a.version })); await this.load(); return;
    }
    const d = await this.ui.prompt('إيقاف الاستخدام الجديد', `${used} يبقى الحساب وتاريخه في التقارير؛ تُرفض القيود الجديدة بعد التاريخ.`, 'آخر تاريخ مسموح', 'إيقاف', { type: 'date' });
    if (!d) return;
    this.card.set(await this.api.post(`/accounts/${a.id}/stop`, { date: d, version: a.version })); await this.load();
  }
  async resultAcc(a: any) { await this.api.post('/company/result-account', { account_id: a.id }); this.ui.toast('عُيّن حساب تحويل النتيجة', 'ok'); await this.select(a.id, true); }
  async remove(a: any) {
    if (!(await this.ui.confirm('حذف الحساب', 'يُحذف فقط حساب أضافته المنشأة، غير مستخدم وبلا أبناء أو روابط. يبقى رقمه محجوزًا تاريخيًا.', 'حذف', true))) return;
    await this.api.del(`/accounts/${a.id}`); this.card.set(null); this.sel.set(null); this.mode.set('none'); this.persist(); await this.load();
  }
  ledger(a: any) { this.tabs.go(ledgerUrl(a.id)); }

  // Expansion, view and selection survive a refresh for this browser tab.
  private get storeKey() { return `daftar.chart.${this.api.companyId ?? 0}`; }
  private persist() {
    try { sessionStorage.setItem(this.storeKey, JSON.stringify({ view: this.view(), open: [...this.open()], sel: this.sel() })); } catch { /* storage off: state stays for this visit */ }
  }
  private restore() {
    try {
      const v = JSON.parse(sessionStorage.getItem(this.storeKey) ?? 'null');
      if (!v) return;
      if (v.view === 'list' || v.view === 'tree') this.view.set(v.view);
      if (Array.isArray(v.open)) this.open.set(new Set(v.open.filter(Number.isInteger)));
      if (Number.isInteger(v.sel)) this.sel.set(v.sel);
    } catch { /* nothing saved */ }
  }
}
