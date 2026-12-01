import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, input, signal } from '@angular/core';

// The assistant's face: a round body with two eyes. It is never quite still: it blinks and glances while idle,
// follows the pointer when it is large, looks at the composer while the person types, ponders while thinking,
// scans while a tool runs, bobs while it talks, looks down at a card waiting for a decision, smiles after a save,
// and flattens its eyes on an error. 'rest' is the calmer idle of older messages. It is flat, in the theme colour.
export type Mood = 'idle' | 'listen' | 'think' | 'work' | 'talk' | 'wait' | 'happy' | 'error' | 'rest';

@Component({
  selector: 'ai-avatar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[style.--s.px]': 'size()', '[class]': '"mood-" + current() + (quirk() ? " q-" + quirk() : "")', 'aria-hidden': 'true' },
  styles: [`
    :host { --s: 32px; display: inline-block; width: var(--s); height: var(--s); flex: none; }
    svg { width: 100%; height: 100%; display: block; overflow: visible; }
    .body, .gaze, .eyes, .eye { transform-box: fill-box; transform-origin: center; }
    .gaze { transition: transform .35s cubic-bezier(.3, .7, .3, 1); }
    .eye { transition: transform .09s ease-in; }
    .eye.shut { transform: scaleY(.08); }
    .skin { fill: var(--ink, #0c0c0c); }

    /* idle: it floats and breathes, and every few seconds does something small (a quirk) */
    :host(.mood-idle) .body, :host(.mood-rest) .body { animation: float 3.6s ease-in-out infinite; }
    :host(.mood-rest) .body { animation-duration: 5.2s; }
    @keyframes float { 0%, 100% { transform: translateY(0) scale(1, 1); } 50% { transform: translateY(-4%) scale(1.03, .97); } }
    :host(.mood-listen) .body { animation: breathe 2.4s ease-in-out infinite; }
    @keyframes breathe { 50% { transform: scale(1.04); } }
    :host(.q-tilt) .body { animation: tilt 1.4s ease-in-out 1; }
    @keyframes tilt { 30%, 70% { transform: rotate(-12deg); } }
    :host(.q-hop) .body { animation: hop .7s cubic-bezier(.3, 1.6, .5, 1) 1; }
    :host(.q-stretch) .body { animation: stretch 1.3s ease-in-out 1; }
    @keyframes stretch { 35% { transform: scale(.92, 1.1) translateY(-4%); } 70% { transform: scale(1.06, .94); } }
    :host(.q-peek) .body { animation: peek 1.6s ease-in-out 1; }
    @keyframes peek { 25%, 75% { transform: translateX(-8%) rotate(-6deg); } }
    :host(.q-peek) .eyes { animation: peekeyes 1.6s ease-in-out 1; }
    @keyframes peekeyes { 25%, 75% { transform: translateX(-8px); } }
    :host(.q-squint) .eyes { animation: squint 1.5s ease-in-out 1; }
    @keyframes squint { 25%, 75% { transform: scaleY(.45); } }
    :host(.q-around) .eyes { animation: around 2s ease-in-out 1; }
    @keyframes around { 20% { transform: translate(-8px, -3px); } 45% { transform: translate(-8px, -3px); } 65% { transform: translate(8px, -4px); } 85% { transform: translate(8px, -4px); } }
    /* listening: eyes a little wider */
    :host(.mood-listen) .eyes { transform: scale(1.12, 1.14); transition: transform .25s; }
    /* thinking: eyes wander up, left to right */
    :host(.mood-think) .eyes { animation: ponder 2.6s ease-in-out infinite; }
    @keyframes ponder { 0%, 100% { transform: translate(-7px, -7px); } 45%, 55% { transform: translate(7px, -8px); } }
    :host(.mood-think) .body { animation: breathe 2.6s ease-in-out infinite; }
    /* working: quick scan, eyes narrowed */
    :host(.mood-work) .eyes { animation: scan 1s ease-in-out infinite; }
    @keyframes scan { 0%, 100% { transform: translate(-8px, 1px) scaleY(.78); } 50% { transform: translate(8px, 1px) scaleY(.78); } }
    /* talking: a light bob */
    :host(.mood-talk) .eyes { animation: bob .46s ease-in-out infinite alternate; }
    @keyframes bob { from { transform: translateY(-1.5px) scaleY(1); } to { transform: translateY(2px) scaleY(.86); } }
    /* waiting for the person: look down at the card, a small nudge now and then */
    :host(.mood-wait) .eyes { transform: translate(0, 7px); transition: transform .4s; }
    :host(.mood-wait) .body { animation: nudge 3.2s ease-in-out infinite; }
    @keyframes nudge { 0%, 78%, 100% { transform: translateY(0); } 84% { transform: translateY(-5%); } 90% { transform: translateY(0); } 94% { transform: translateY(-2%); } }
    /* happy: a hop */
    :host(.mood-happy) .body { animation: hop .7s cubic-bezier(.3, 1.6, .5, 1) 1; }
    @keyframes hop { 40% { transform: translateY(-12%) scale(1.04, .96); } }
    :host(.mood-error) .body { animation: shake .5s ease-in-out 1; }
    @keyframes shake { 25% { transform: translateX(-4%); } 50% { transform: translateX(3%); } 75% { transform: translateX(-2%); } }

    @media (prefers-reduced-motion: reduce) {
      .body, .eyes, .gaze, .eye { animation: none !important; transition: none !important; }
    }
  `],
  template: `
    <svg viewBox="0 0 100 100">
      <g class="body">
        <circle class="skin" cx="50" cy="50" r="46" />
        <g class="gaze" [style.transform]="gaze()">
          <g class="eyes">
            @switch (current()) {
              @case ('happy') {
                <path d="M33.5 53 Q40 42 46.5 53" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round" />
                <path d="M53.5 53 Q60 42 66.5 53" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round" />
              }
              @case ('error') {
                <path d="M34 51 h12 M54 51 h12" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round" />
              }
              @default {
                <rect class="eye" [class.shut]="shut()" x="34" y="36" width="11" height="26" rx="5.5" fill="#fff" />
                <rect class="eye" [class.shut]="shut()" x="55" y="36" width="11" height="26" rx="5.5" fill="#fff" />
              }
            }
          </g>
        </g>
      </g>
    </svg>
  `,
})
export class AiAvatar {
  size = input(32);
  mood = input<Mood>('idle');
  /** older call sites: busy means thinking */
  busy = input(false);
  name = input('');
  current = computed<Mood>(() => (this.busy() && this.mood() === 'idle' ? 'think' : this.mood()));

  private host = inject(ElementRef<HTMLElement>);
  private look = signal({ x: 0, y: 0 });
  private pointer = signal<{ x: number; y: number } | null>(null);
  shut = signal(false);
  quirk = signal<string | null>(null);
  private timers: ReturnType<typeof setTimeout>[] = [];
  private still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  // where the eyes point while idle or listening (other moods animate the eyes themselves)
  gaze = computed(() => {
    const m = this.current();
    if (m === 'listen') return 'translate(0px, 5px)';
    if (m !== 'idle' && m !== 'rest') return 'translate(0px, 0px)';
    const p = this.pointer(), l = this.look();
    return `translate(${(p?.x ?? l.x).toFixed(1)}px, ${(p?.y ?? l.y).toFixed(1)}px)`;
  });

  constructor() {
    const destroy = inject(DestroyRef);
    destroy.onDestroy(() => { this.timers.forEach(clearTimeout); window.removeEventListener('pointermove', this.onPointer); });
    if (this.still) return;
    this.scheduleBlink();
    this.scheduleGlance();
    this.scheduleQuirk();
    // a large face follows the pointer; small ones only glance
    effect(() => {
      window.removeEventListener('pointermove', this.onPointer);
      if (this.size() >= 48) window.addEventListener('pointermove', this.onPointer, { passive: true });
    });
  }

  private later(fn: () => void, ms: number) { this.timers.push(setTimeout(fn, ms)); }
  private alive() { const m = this.current(); return m !== 'happy' && m !== 'error'; }

  private scheduleBlink() {
    this.later(() => {
      if (this.alive()) {
        this.shut.set(true);
        this.later(() => this.shut.set(false), 110);
        // sometimes a double blink
        if (Math.random() < .25) this.later(() => { this.shut.set(true); this.later(() => this.shut.set(false), 100); }, 260);
      }
      this.scheduleBlink();
    }, 2200 + Math.random() * 3800);
  }
  private scheduleGlance() {
    this.later(() => {
      if ((this.current() === 'idle' || this.current() === 'rest') && !this.pointer() && !this.quirk()) {
        const r = Math.random();
        this.look.set(r < .45 ? { x: 0, y: 0 } : { x: (Math.random() * 2 - 1) * 7, y: (Math.random() * 2 - 1) * 4 });
      }
      this.scheduleGlance();
    }, 1600 + Math.random() * 2600);
  }
  // a small random act while idle; calmer and rarer on older messages
  private scheduleQuirk() {
    const rest = this.current() === 'rest';
    this.later(() => {
      const m = this.current();
      if ((m === 'idle' || m === 'rest') && !this.quirk()) {
        const all = ['tilt', 'hop', 'stretch', 'peek', 'squint', 'around'];
        const pick = rest ? ['tilt', 'squint', 'around'][Math.floor(Math.random() * 3)] : all[Math.floor(Math.random() * all.length)];
        this.quirk.set(pick);
        this.later(() => this.quirk.set(null), 2100);
      }
      this.scheduleQuirk();
    }, (rest ? 9000 : 3500) + Math.random() * (rest ? 9000 : 5000));
  }
  private onPointer = (e: PointerEvent) => {
    const r = this.host.nativeElement.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const d = Math.hypot(dx, dy);
    if (d > 700) { this.pointer.set(null); return; }
    const k = Math.min(1, d / 260);
    this.pointer.set({ x: (dx / (d || 1)) * 8 * k, y: (dy / (d || 1)) * 6 * k });
  };
}
