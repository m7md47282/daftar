import { Component, input } from '@angular/core';

// A menu destination whose screen file has not been built yet. The name is real; the work is not.
@Component({
  selector: 'pending-screen',
  template: `
    <div class="win"><div class="win-body">
      <h1 style="margin:0">{{ title() }}</h1>
      <div class="banner info" style="margin-top:12px">{{ note() }}</div>
    </div></div>
  `,
})
export class PendingScreen {
  title = input('');
  note = input('هذه الوجهة ضمن هيكل القائمة. تفاصيل الحقول والاعتماد تأتي في ملف الشاشة، ولم يكتمل تنفيذها في هذه النسخة.');
  tabId = input<number>();
}
