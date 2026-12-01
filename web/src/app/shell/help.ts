import { Component, input } from '@angular/core';
import { Icon } from '../core/icon';

const KEYS: [string, string][] = [
  ['F2', 'مستند جديد'], ['F3', 'حفظ'], ['F4', 'تعديل'], ['F5', 'بحث عن مستند'], ['F6', 'حذف السطر / إلغاء السند'], ['F7', 'طباعة'],
  ['F9', 'إدخال بالباركود'], ['F11', 'إدراج صنف / حساب'], ['F12', 'إدراج وحدة صنف'], ['Enter', 'الانتقال للخانة التالية'], ['Esc', 'إغلاق الشاشة'],
];

// اختصارات لوحة المفاتيح وخصوصية البيانات — pages of their own so they can be linked and survive a refresh.
@Component({
  selector: 'help-page',
  imports: [Icon],
  styles: [`
    .page { max-width: 760px; }
    h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 10px; }
    h1 icon { color: var(--accent); }
    .lead { color: var(--ink-2); margin: 0; }
    .keys { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
    .key { display: flex; align-items: center; gap: 12px; padding: 10px 12px; background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius); }
    kbd { min-width: 52px; text-align: center; font: 600 12px var(--num); padding: 4px 8px; border-radius: 6px; background: var(--surface-2); border: 1px solid var(--line); border-bottom-width: 2px; direction: ltr; }
    ul { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 10px; }
    li { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius); line-height: 1.7; }
    li icon { color: var(--ok); margin-top: 4px; }
  `],
  template: `
  <div class="win"><div class="win-body page">
    @if (topic() === 'keys') {
      <h1><icon name="keyboard" />اختصارات لوحة المفاتيح</h1>
      <p class="lead">تعمل في كل شاشة مفتوحة. مفتاح Esc يغلق الشاشة الحالية.</p>
      <div class="keys">
        @for (k of keys; track k[0]) { <div class="key"><kbd>{{ k[0] }}</kbd><span>{{ k[1] }}</span></div> }
      </div>
    } @else {
      <h1><icon name="shield" />خصوصية بياناتك</h1>
      <ul>
        <li><icon name="lock" /><span>بيانات منشأتك معزولة داخل قاعدة البيانات عن أي منشأة أخرى، وتفرض قاعدة البيانات نفسها هذا العزل في كل طلب.</span></li>
        <li><icon name="users" /><span>لا يرى بياناتك إلا أنت ومن تمنحه صلاحية، والمحاسب يرى فرعه فقط.</span></li>
        <li><icon name="user-cog" /><span>فريق الدعم الفني في إدارة المنصة قد يدخل حساب منشأتك عند الحاجة لإصلاح عطل؛ يظهر كل دخول له في سجل الدخول باسمه وتُنسب إليه كل إجراءاته.</span></li>
        <li><icon name="history" /><span>كل دخول إلى حسابك مسجّل، وتراه من: الإعدادات ← سجل الدخول.</span></li>
        <li><icon name="sparkles" /><span>المحاسب الذكي متوقف افتراضياً. عند تفعيله تُعالَج البيانات التي تسأل عنها لدى Claude (Anthropic).</span></li>
      </ul>
    }
  </div></div>`,
})
export class HelpPage {
  topic = input<'keys' | 'privacy'>('keys');
  tabId = input<number>();
  keys = KEYS;
}
