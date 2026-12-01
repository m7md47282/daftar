import { ChangeDetectionStrategy, Component, OnDestroy, output, signal } from '@angular/core';
import { Icon } from '../core/icon';

// Talking instead of typing: the browser turns Arabic speech (Saudi) into text as the person speaks. What they say goes
// into the message box, so they see it and can fix it before sending. Shown only where the browser can do it.
type Rec = { lang: string; continuous: boolean; interimResults: boolean; start(): void; stop(): void; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: ((e: any) => void) | null };
const Ctor: (new () => Rec) | undefined = typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

@Component({
  selector: 'ai-mic',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: contents; }
    .on { background: var(--danger, #c0392b); color: #fff; border-color: transparent; animation: pulse 1.2s ease-in-out infinite; }
    @keyframes pulse { 50% { box-shadow: 0 0 0 6px rgba(192, 57, 43, .18); } }
  `],
  template: `
    @if (supported) {
      <button class="btn round" type="button" [class.on]="listening()" (click)="toggle()" [title]="listening() ? 'إيقاف التسجيل' : 'تكلّم بدل الكتابة'" [attr.aria-label]="listening() ? 'إيقاف التسجيل' : 'تكلّم'" [attr.aria-pressed]="listening()">
        <icon [name]="listening() ? 'square' : 'mic'" />
      </button>
    }
  `,
})
export class AiMic implements OnDestroy {
  supported = !!Ctor;
  listening = signal(false);
  // the words so far (said and still being said); the box shows them as they come
  heard = output<string>();
  began = output<void>();
  private rec: Rec | null = null;

  toggle() { this.listening() ? this.rec?.stop() : this.start(); }
  private start() {
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = 'ar-SA'; rec.continuous = true; rec.interimResults = true;
    rec.onresult = (e) => {
      let text = '';
      for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
      this.heard.emit(text.trim());
    };
    rec.onend = () => { this.listening.set(false); this.rec = null; };
    rec.onerror = () => { this.listening.set(false); };
    this.rec = rec;
    this.began.emit();
    rec.start();
    this.listening.set(true);
  }
  ngOnDestroy() { this.rec?.stop(); }
}
