import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { Api, ApiError } from '../app/core/api';
import { Auth } from '../app/core/auth';
import { Ui } from '../app/core/ui';
import { Icon } from '../app/core/icon';
import { money } from '../app/core/fmt';
import { AiAvatar, type Mood } from '../app/ai/avatar';
import { AiPlan } from '../app/ai/plan';
import { markdown } from '../app/ai/markdown';
import { watchChat, type Card, type Download, type Job, type Plan, type Question, type Event as ChatEvent } from '../app/ai/stream';
import { MobileSession } from './session';
import { LINKS, appVersion, blobToBase64, haptic, openLink, hideKeyboard, native, onBack, onResume, onShared, openFile, downloadFile, pickPhotos, takeShared, takePhoto, voice, type Picked, type Recording } from './native';

type Tool = { id: string; label: string; state: 'running' | 'done' | 'error' };
// st: WhatsApp's ticks — sending (clock), sent (✓ the server has it), delivered (✓✓ the agent took it), failed (tap to retry).
// Messages from history carry no st: they were delivered. fresh: added live, so it animates in once.
type UserItem = { role: 'user'; text: string; files: { id: string; name: string; mime: string }[]; st?: 'sending' | 'sent' | 'delivered' | 'failed'; job?: string; fresh?: boolean };
type CardView = Card & { pw?: string };
type AiItem = { role: 'assistant'; fresh?: boolean; happy?: boolean; text: string; tools: Tool[]; cards: CardView[]; downloads: Download[]; choices?: Question[]; picked?: string[][]; plan?: Plan; streaming?: boolean; error?: string; open?: boolean };
type Item = UserItem | AiItem | { role: 'note'; text: string };
type Conv = { id: string; title: string; updated_at: string; running?: boolean; queued?: number };
type Effort = 'low' | 'medium' | 'high';
type Upload = { key: string; name: string; mime: string; id?: string; preview?: string; error?: string };
const EFFORTS: { id: Effort; label: string; hint: string }[] = [
  { id: 'low', label: 'سريع', hint: 'للطلبات البسيطة' },
  { id: 'medium', label: 'متوازن', hint: 'للعمل اليومي' },
  { id: 'high', label: 'عميق', hint: 'يراجع ويتحقق' },
];
const IMAGE = /^image\//;
// The app takes no payments and points to none (App Store 3.1, Google Play payments): when the company's AI allowance
// is used up, it says so plainly, without a way to buy more.
const plain = (msg: string) => (/رصيد/.test(msg) && /نفد|انتهى|غير كاف/.test(msg) ? 'انتهت حصة المساعد لمنشأتك حالياً. تواصل مع مدير منشأتك.' : msg);

// The whole app is this one screen: a chat with the agent. The history slides in from the side; attaching opens a
// sheet from the bottom (camera, photos, a file). Same agent, same rules as the website: it works with the person's
// own permissions and saves nothing before they confirm.
@Component({
  selector: 'm-chat',
  imports: [Icon, AiAvatar, AiPlan, NgTemplateOutlet],
  styles: [`
    /* ChatGPT's layout (history drawer, empty state, header) with WhatsApp's chat (wallpaper, bubbles with tails,
       ticks, "typing…", the mic that turns into send). Trenaza colours: ink, green signal, light gray. */
    :host { display: flex; flex-direction: column; height: 100%; color: var(--ink); position: relative; overflow: hidden;
      --wall: #f2f2f2; --mine: #0c0c0c; --tick: #07e05f; }

    /* header — WhatsApp: avatar, name, status line; ChatGPT: menu and new chat */
    .bar { flex: none; height: calc(60px + var(--sat)); box-sizing: border-box; padding: var(--sat) 6px 0; display: flex; align-items: center; gap: 4px; background: var(--surface); border-bottom: 1px solid var(--line-soft); z-index: 2; }
    .who { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; padding-inline: 2px; }
    .who b { display: block; font-size: 16.5px; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .who small { display: block; color: var(--ink-3); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .who small.live { color: var(--ok); font-weight: 600; }
    .ib { width: 44px; height: 44px; flex: none; border: 0; background: none; border-radius: 50%; display: grid; place-items: center; color: var(--ink); font-size: 21px; }
    .ib:active { background: var(--surface-2); }

    /* the conversation on WhatsApp's quiet wallpaper */
    .scroll { flex: 1; overflow-y: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch; background-color: var(--wall);
      background-image: radial-gradient(rgba(12,12,12,.05) 1px, transparent 1.4px); background-size: 18px 18px; }
    .col { padding: 12px 10px 10px; display: flex; flex-direction: column; gap: 6px; min-height: 100%; box-sizing: border-box; }
    .day { align-self: center; background: #fff; color: var(--ink-2); font-size: 12px; padding: 4px 12px; border-radius: 8px; box-shadow: 0 1px 1px rgba(0,0,0,.06); margin: 6px 0; }

    /* empty state — ChatGPT: a calm question in the middle, suggestions above the composer */
    .empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 10px; padding: 24px 16px; }
    .empty h2 { margin: 6px 0 0; font: 700 24px/1.35 var(--display, inherit); }
    .empty p { margin: 0; color: var(--ink-2); font-size: 14.5px; line-height: 1.7; max-width: 320px; }
    .chips { display: flex; gap: 8px; overflow-x: auto; padding: 0 10px 8px; scrollbar-width: none; }
    .chips::-webkit-scrollbar { display: none; }
    .chip { flex: none; max-width: 260px; white-space: nowrap; text-align: start; border: 1px solid var(--line); background: var(--surface); border-radius: 16px; padding: 10px 14px; color: var(--ink); font-size: 14px; line-height: 1.4; }
    .chip small { display: block; color: var(--ink-3); font-size: 12px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chip:active { background: var(--brand-soft); border-color: var(--brand); }

    /* bubbles — mine on the far side in green, the agent's near side in white, each with its tail */
    .msg { display: flex; flex-direction: column; max-width: 84%; position: relative; }
    .msg.me { align-self: flex-end; align-items: flex-end; }
    .msg.ai { align-self: flex-start; align-items: flex-start; max-width: 92%; }
    .msg.cont { margin-top: -2px; }
    .bubble { position: relative; border-radius: 12px; padding: 7px 10px 6px; font-size: 15.5px; line-height: 1.6; word-break: break-word; box-shadow: 0 1px .5px rgba(0,0,0,.13); }
    /* a short message still makes a proper bubble, and its width never changes as the ticks change */
    .me .bubble { background: var(--mine); color: #fff; border-end-end-radius: 3px; min-width: 84px; box-sizing: border-box; }
    .ai .bubble { background: #fff; border-end-start-radius: 3px; min-width: 84px; box-sizing: border-box; }
    .me .bubble::after, .ai .bubble::after { content: ''; position: absolute; bottom: 0; width: 10px; height: 13px; }
    /* the app is right-to-left: mine sits on the left with its tail out to the left, the agent's on the right */
    .me .bubble::after { inset-inline-end: -7px; background: var(--mine); clip-path: polygon(100% 0, 100% 100%, 0 100%); }
    .ai .bubble::after { inset-inline-start: -7px; background: #fff; clip-path: polygon(0 0, 0 100%, 100% 100%); }
    .txt { white-space: pre-wrap; }
    .meta { display: flex; justify-content: flex-end; align-items: center; gap: 3px; color: #8a8a8a; font-size: 11px; margin-top: 2px; line-height: 1; }
    .ticks { color: var(--tick); font-size: 14px; display: inline-flex; justify-content: flex-end; width: 24px; height: 14px; }
    .ticks .icon + .icon { margin-inline-start: -5px; }
    .ticks.wait { color: #8a8a8a; }
    .ticks.grey { color: #8a8a8a; }
    .ticks.bad { color: #ff6b6b; }
    .failed .bubble { opacity: .75; }
    .undo { border: 0; background: none; color: var(--ink-3); font-size: 11.5px; padding: 3px 4px 0; font-family: inherit; }
    .failed .undo { color: var(--danger); font-weight: 600; }
    /* a new message slides up into place, as in WhatsApp and ChatGPT; history arrives still */
    /* in place at its full size from the first frame: it only rises a little and fades in (nothing grows or shrinks) */
    .msg.arrive { animation: msg-in .2s ease-out both; }
    @keyframes msg-in { from { opacity: 0; transform: translateY(8px); } }
    .ticks .icon { transition: color .25s; }
    .files { display: flex; flex-wrap: wrap; gap: 4px; margin: -2px -5px 4px; }
    .thumb { width: 200px; max-width: 62vw; aspect-ratio: 4/3; border-radius: 9px; object-fit: cover; background: var(--surface-2); display: block; }
    .fchip { display: inline-flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 9px; background: rgba(255,255,255,.12); font-size: 13.5px; max-width: 230px; }
    .fchip span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

    /* the agent's reply */
    .steps { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
    .step { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 9px; border-radius: 12px; font-size: 11.5px; background: var(--surface-2); color: var(--ink-2); }
    .step.running { color: var(--ink); background: var(--brand-soft); }
    .step.error { color: var(--danger); background: var(--danger-soft); }
    .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
    .step.running .dot { background: var(--tick); animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .more { border: 0; background: none; color: var(--ink-3); font-size: 11.5px; padding: 2px 4px; }
    .typing { display: inline-flex; gap: 4px; padding: 6px 4px; }
    .typing i { width: 7px; height: 7px; border-radius: 50%; background: #9a9a9a; animation: bounce 1.2s infinite ease-in-out; }
    .typing i:nth-child(2) { animation-delay: .15s; } .typing i:nth-child(3) { animation-delay: .3s; }
    @keyframes bounce { 0%, 60%, 100% { transform: translateY(0); opacity: .5; } 30% { transform: translateY(-4px); opacity: 1; } }
    .md { line-height: 1.75; font-size: 15.5px; word-break: break-word; }
    .md ::ng-deep p { margin: 0 0 6px; } .md ::ng-deep p:last-child { margin-bottom: 0; }
    .md ::ng-deep ul, .md ::ng-deep ol { margin: 2px 0 6px; padding-inline-start: 20px; }
    .md ::ng-deep h3, .md ::ng-deep h4, .md ::ng-deep h5 { margin: 8px 0 4px; font-size: 15.5px; }
    .md ::ng-deep code { background: var(--surface-2); border-radius: 5px; padding: 0 5px; font-size: 13px; }
    .md ::ng-deep pre { background: #0c0c0c; color: #e8e8e8; border-radius: 10px; padding: 10px; overflow: auto; direction: ltr; text-align: left; }
    .md ::ng-deep .md-table { overflow-x: auto; margin: 6px 0; border: 1px solid var(--line-soft); border-radius: 10px; }
    .md ::ng-deep table { border-collapse: collapse; width: 100%; font-size: 13px; }
    .md ::ng-deep th { background: var(--surface-2); text-align: start; font-weight: 600; }
    .md ::ng-deep th, .md ::ng-deep td { padding: 7px 9px; border-bottom: 1px solid var(--line-soft); white-space: nowrap; }
    .md ::ng-deep tr:last-child td { border-bottom: 0; }
    .md ::ng-deep td.n { font-variant-numeric: tabular-nums; direction: ltr; text-align: right; }
    .caret { display: inline-block; width: 7px; height: 15px; vertical-align: -2px; background: var(--tick); border-radius: 2px; animation: pulse .9s steps(2) infinite; margin-inline-start: 2px; }
    .err { display: flex; gap: 8px; align-items: flex-start; color: var(--danger); background: var(--danger-soft); border-radius: 9px; padding: 8px 10px; font-size: 14px; margin-top: 4px; }

    /* a confirmation card: the thing to approve, inside the agent's bubble */
    .card { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); overflow: hidden; margin: 6px 0 2px; min-width: min(280px, 70vw); }
    .card.open { border-color: var(--ink); }
    .card-h { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: var(--surface-2); }
    .card-h b { flex: 1; font-size: 14.5px; }
    .state { font-size: 11.5px; font-weight: 600; border-radius: 7px; padding: 2px 7px; white-space: nowrap; }
    .state.open { color: #8a4b08; background: #fff2dc; } .state.confirmed { color: var(--ok); background: var(--ok-soft); }
    .state.cancelled { color: var(--ink-3); background: #ececec; } .state.failed { color: var(--danger); background: var(--danger-soft); }
    .card-b { padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
    .sum { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; margin: 0; }
    .sum div { display: flex; flex-direction: column; gap: 1px; min-width: 0; } .sum dt { color: var(--ink-3); font-size: 11.5px; } .sum dd { margin: 0; font-weight: 600; font-size: 14px; font-variant-numeric: tabular-nums; word-break: break-word; }
    .tbl { border: 1px solid var(--line-soft); border-radius: 10px; overflow-x: auto; }
    .tbl table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
    .tbl th { background: var(--surface-2); font-weight: 600; text-align: start; } .tbl th, .tbl td { padding: 6px 9px; border-bottom: 1px solid var(--line-soft); white-space: nowrap; }
    .tbl tr:last-child td { border-bottom: 0; } .tbl .n { font-variant-numeric: tabular-nums; direction: ltr; text-align: right; }
    .tbl tfoot td { font-weight: 700; background: var(--surface-2); }
    details summary { color: var(--ink-2); font-size: 13px; font-weight: 600; list-style: none; display: flex; align-items: center; gap: 6px; }
    details summary::-webkit-details-marker { display: none; }
    details[open] summary { margin-bottom: 8px; }
    .note { font-size: 13px; color: #8a4b08; background: #fff6e8; border-radius: 9px; padding: 8px 10px; }
    .acts { display: flex; gap: 8px; } .acts .go { flex: 1; }
    .pass { width: 100%; box-sizing: border-box; }
    .fine { color: var(--ink-3); font-size: 11.5px; text-align: center; }
    .big { height: 44px; border-radius: 22px; font-size: 14.5px; font-weight: 600; display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); padding: 0 16px; }
    .big.go { background: var(--ink); color: #fff; border-color: var(--ink); }
    .big.go > .icon { color: var(--brand); }
    .big:disabled { opacity: .5; }
    .dl { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
    .dlb { display: flex; align-items: center; gap: 10px; border: 0; border-radius: 10px; padding: 8px 10px; background: var(--surface-2); text-align: start; color: var(--ink); width: 100%; }
    .dlb .ic { width: 38px; height: 38px; border-radius: 9px; display: grid; place-items: center; color: #fff; font-size: 17px; flex: none; }
    .dlb .ic { background: var(--ink); color: var(--brand); }
    .dlb span { flex: 1; min-width: 0; }
    /* the spinner is a span too: it keeps its own round size instead of stretching across the button */
    .dlrow { display: flex; gap: 6px; align-items: stretch; }
    .dlrow .dlb { flex: 1; min-width: 0; }
    .dlb .dlgo { flex: none; display: inline-flex; align-items: center; gap: 4px; background: var(--ink); color: var(--brand); border-radius: 8px; padding: 6px 10px; font-size: 12.5px; font-weight: 600; }
    .dlshare { flex: none; width: 44px; border: 0; border-radius: 10px; background: var(--surface-2); color: var(--ink-2); display: grid; place-items: center; font-size: 17px; }
    .dlb .spin { flex: none; width: 20px; height: 20px; min-width: 20px; box-sizing: border-box; }
    .dlb b { display: block; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .dlb small { color: var(--ink-3); font-size: 11.5px; }
    .ask { display: flex; flex-direction: column; gap: 10px; margin-top: 6px; }
    .ask .qt { font-weight: 600; font-size: 14.5px; margin-bottom: 6px; } .ask .qt small { color: var(--ink-3); font-weight: 400; }
    .opts { display: flex; flex-direction: column; gap: 6px; }
    .opt { display: flex; align-items: center; gap: 10px; text-align: start; border: 1px solid var(--line); background: var(--surface); color: var(--ink); border-radius: 12px; padding: 10px 12px; line-height: 1.45; width: 100%; }
    .opt b { font-weight: 600; font-size: 14.5px; display: block; } .opt small { display: block; color: var(--ink-3); font-size: 12px; }
    .opt.on { border-color: var(--ink); background: var(--brand-soft); }
    .opt:disabled { opacity: .55; } .opt.on:disabled { opacity: 1; }
    .box { width: 20px; height: 20px; border-radius: 6px; border: 1.5px solid var(--ink-3); display: grid; place-items: center; color: #fff; font-size: 12px; flex: none; }
    .opt.on .box { background: var(--ink); border-color: var(--ink); }
    .snote { align-self: center; color: var(--ink-2); font-size: 12px; background: #fff; border-radius: 8px; padding: 5px 12px; max-width: 88%; text-align: center; box-shadow: 0 1px 1px rgba(0,0,0,.06); }
    .jump { position: absolute; inset-inline-end: 12px; bottom: calc(80px + var(--sab)); width: 40px; height: 40px; border-radius: 50%; border: 0; background: var(--surface); box-shadow: 0 2px 8px rgba(0,0,0,.18); display: grid; place-items: center; z-index: 3; font-size: 18px; }

    /* composer — WhatsApp: a rounded field with attach and camera inside; one round button: mic, or send once typed */
    .composer { flex: none; padding: 6px 8px calc(8px + var(--sab)); background: var(--wall); }
    .hint { display: flex; align-items: center; gap: 8px; justify-content: center; font-size: 12.5px; padding: 0 0 6px; color: var(--ink-3); }
    .hint.rec { color: var(--danger); font-weight: 600; }
    .hint .dot { width: 8px; height: 8px; }
    .pending { display: flex; gap: 8px; overflow-x: auto; padding: 2px 2px 8px; }
    .pf { position: relative; flex: none; width: 62px; height: 62px; border-radius: 12px; background: var(--surface); display: grid; place-items: center; overflow: hidden; box-shadow: 0 1px 2px rgba(0,0,0,.1); }
    .pf img { width: 100%; height: 100%; object-fit: cover; }
    .pf.bad { outline: 2px solid var(--danger); }
    .pf .x { position: absolute; top: 3px; inset-inline-end: 3px; width: 22px; height: 22px; border-radius: 50%; background: rgba(12,12,12,.75); color: #fff; border: 0; display: grid; place-items: center; font-size: 12px; }
    .pf .name { font-size: 10px; padding: 0 4px; text-align: center; overflow: hidden; max-height: 100%; color: var(--ink-2); }
    .spin { width: 18px; height: 18px; flex: none; box-sizing: border-box; aspect-ratio: 1; border: 2px solid var(--line); border-top-color: var(--ink); border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .row { display: flex; align-items: flex-end; gap: 6px; }
    .field { flex: 1; min-width: 0; display: flex; align-items: flex-end; background: var(--surface); border-radius: 24px; padding: 0 4px; box-shadow: 0 1px 1px rgba(0,0,0,.08); }
    textarea { flex: 1; min-width: 0; border: 0; outline: none; resize: none; background: none; padding: 12px 8px; line-height: 1.45; max-height: 132px; min-height: 48px; box-sizing: border-box; font-size: 16px; color: var(--ink); font-family: inherit; }
    .in { width: 40px; height: 48px; border: 0; background: none; color: #6b6b6b; display: grid; place-items: center; font-size: 21px; flex: none; }
    .in:active { color: var(--ink); }
    .act { width: 48px; height: 48px; border-radius: 50%; border: 0; flex: none; display: grid; place-items: center; font-size: 21px; background: var(--ink); color: var(--brand); box-shadow: 0 1px 2px rgba(0,0,0,.2); transition: transform .12s; }
    .act:active { transform: scale(.94); }
    .act .icon.flip { transform: scaleX(-1); }
    .act.rec { background: var(--danger); color: #fff; animation: ring 1.2s ease-in-out infinite; }
    .act.stop { background: var(--surface); color: var(--ink); box-shadow: inset 0 0 0 1.5px var(--ink); }
    .act:disabled { opacity: .6; }
    @keyframes ring { 50% { box-shadow: 0 0 0 8px rgba(192, 57, 43, .18); } }
    .recbar { align-items: center; min-height: 48px; animation: msg-in .18s ease both; }
    .rdot { width: 10px; height: 10px; border-radius: 50%; background: var(--danger); margin-inline: 6px 8px; animation: pulse 1s ease-in-out infinite; flex: none; }
    .rtime { font-variant-numeric: tabular-nums; font-size: 15px; color: var(--ink); min-width: 40px; }
    .wave { flex: 1; height: 28px; display: flex; align-items: center; gap: 2px; overflow: hidden; padding-inline: 8px 12px; direction: ltr; justify-content: flex-end; }
    .wave i { width: 3px; border-radius: 2px; background: var(--ink); flex: none; transition: height .08s linear; }

    /* history — ChatGPT's drawer: new chat, search, chats by day; the person at the bottom opens settings */
    .shade { position: absolute; inset: 0; background: rgba(12, 12, 12, .42); z-index: 10; opacity: 0; pointer-events: none; transition: opacity .2s; }
    .shade.on { opacity: 1; pointer-events: auto; }
    .drawer { position: absolute; inset-block: 0; inset-inline-start: 0; width: min(84vw, 330px); background: var(--surface); z-index: 11; display: flex; flex-direction: column; transform: translateX(100%); transition: transform .24s cubic-bezier(.2,.8,.2,1); visibility: hidden; }
    .drawer.on { transform: none; box-shadow: 0 0 40px rgba(0,0,0,.2); visibility: visible; }
    .d-top { padding: calc(10px + var(--sat)) 10px 6px; display: flex; align-items: center; gap: 6px; }
    .find { flex: 1; display: flex; align-items: center; gap: 8px; background: var(--surface-2); border-radius: 12px; padding: 0 12px; height: 42px; color: var(--ink-3); }
    .find input { flex: 1; min-width: 0; border: 0; background: none; outline: none; font-size: 15.5px; color: var(--ink); font-family: inherit; }
    .newrow { display: flex; align-items: center; gap: 12px; height: 48px; margin: 4px 8px; padding: 0 10px; border: 0; background: none; border-radius: 12px; font-size: 15.5px; font-weight: 600; color: var(--ink); font-family: inherit; }
    .newrow .ic { width: 32px; height: 32px; border-radius: 10px; background: var(--ink); color: var(--brand); display: grid; place-items: center; font-size: 17px; }
    .newrow:active { background: var(--surface-2); }
    .list { flex: 1; overflow-y: auto; padding: 0 8px 10px; }
    .grp { color: var(--ink-3); font-size: 12.5px; font-weight: 600; padding: 14px 10px 4px; }
    .conv { display: flex; align-items: center; gap: 4px; border-radius: 12px; padding: 0 2px 0 10px; min-height: 46px; color: var(--ink); }
    .conv.on { background: var(--brand-soft); font-weight: 600; box-shadow: inset 3px 0 0 var(--brand); }
    .conv:active { background: var(--surface-2); }
    .conv .t { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 15px; }
    .conv .live { width: 8px; height: 8px; border-radius: 50%; background: var(--brand); flex: none; animation: pulse 1s ease-in-out infinite; }
    .conv .ib { width: 38px; height: 38px; font-size: 16px; color: var(--ink-3); }
    .empty-list { color: var(--ink-3); font-size: 14px; padding: 24px 10px; text-align: center; }
    .me-row { display: flex; align-items: center; gap: 12px; margin: 0; padding: 12px 16px calc(12px + var(--sab)); border: 0; border-top: 1px solid var(--line-soft); background: none; text-align: start; font-family: inherit; color: var(--ink); width: 100%; }
    .me-row:active { background: var(--surface-2); }
    .av { width: 38px; height: 38px; border-radius: 50%; background: var(--ink); color: var(--brand); display: grid; place-items: center; font-weight: 700; font-size: 15px; flex: none; }
    .me-row .nm { flex: 1; min-width: 0; } .me-row b { display: block; font-size: 14.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .me-row small { display: block; color: var(--ink-3); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    /* bottom sheets: attach, a chat's options, the person's settings */
    .sheet { position: absolute; inset-inline: 0; bottom: 0; z-index: 12; background: var(--surface); border-radius: 20px 20px 0 0; padding: 8px 14px calc(16px + var(--sab)); transform: translateY(105%); transition: transform .24s cubic-bezier(.2,.8,.2,1), visibility .24s; visibility: hidden; }
    .sheet.on { transform: none; box-shadow: 0 -10px 40px rgba(0,0,0,.18); visibility: visible; }
    .grab { width: 38px; height: 5px; border-radius: 3px; background: var(--line); margin: 4px auto 12px; }
    .sheet h3 { margin: 0 4px 12px; font-size: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
    .tile { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 14px 6px; border-radius: 16px; border: 0; background: none; color: var(--ink); font-size: 13.5px; font-weight: 600; font-family: inherit; }
    .tile .ic { width: 56px; height: 56px; border-radius: 18px; display: grid; place-items: center; font-size: 23px; background: var(--ink); color: var(--brand); }
    .tile:active { background: var(--surface-2); }
    .sheet-list { display: flex; flex-direction: column; gap: 2px; }
    .link { display: flex; align-items: center; gap: 12px; min-height: 48px; border: 0; background: none; border-radius: 12px; padding: 0 10px; font-size: 15.5px; color: var(--ink); text-align: start; font-family: inherit; width: 100%; }
    .link:active { background: var(--surface-2); }
    .link.bad { color: var(--danger); }
    .lbl { font-size: 12.5px; color: var(--ink-3); padding: 10px 6px 6px; }
    .seg { display: flex; background: var(--surface-2); border-radius: 12px; padding: 3px; gap: 3px; }
    .seg button { flex: 1; border: 0; background: none; padding: 7px 4px; border-radius: 10px; font-size: 13.5px; color: var(--ink-2); font-family: inherit; line-height: 1.3; }
    .seg button small { display: block; font-size: 10.5px; color: var(--ink-3); }
    .seg button.on { background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.12); }
    .ver { text-align: center; color: var(--ink-3); font-size: 12px; padding-top: 10px; }
    .flag { align-self: flex-start; border: 0; background: none; color: var(--ink-3); font-size: 11.5px; font-family: inherit; display: inline-flex; align-items: center; gap: 4px; padding: 4px 6px 0; }
    .flag .icon { font-size: 12px; }
    .rate { align-self: flex-start; display: inline-flex; gap: 6px; padding: 4px 2px 0; }
    .rate button { border: 1px solid var(--line-soft, #e5e5e5); background: none; color: var(--ink-2); font: inherit; font-size: 12px; height: 28px; padding: 0 10px; border-radius: 14px; display: inline-flex; align-items: center; gap: 4px; }
    .rate button.done { border-color: transparent; color: var(--ok, #12805c); }
    .xb { display: inline-flex; align-items: center; gap: 3px; font-size: 10.5px; font-weight: 600; color: var(--accent); margin-inline-start: 6px; }
    .seg { display: flex; gap: 8px; margin: 6px 0 8px; } .seg .link { flex: 1; justify-content: center; }
    .link.picked { background: var(--brand-soft); font-weight: 600; }
    .note-in { width: 100%; box-sizing: border-box; margin-top: 8px; border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; font: 15px var(--font, inherit); resize: none; min-height: 0; }
    @media (prefers-reduced-motion: reduce) { .drawer, .sheet, .shade { transition: none; } .caret, .step.running .dot, .act.rec, .typing i, .msg.in, .rdot, .recbar { animation: none; } }
  `],
  template: `
  <header class="bar">
    <button class="ib" (click)="openDrawer()" aria-label="المحادثات"><icon name="menu" /></button>
    <div class="who">
      <ai-avatar [size]="38" [mood]="globalMood()" />
      <div style="min-width:0">
        <b>{{ name() }}@if (expert()) { <span class="xb"><icon name="graduation-cap" />وضع الخبير</span> }</b>
        @if (busy()) { <small class="live">{{ runningLabel() || 'يكتب…' }}</small> }
        @else { <small>{{ title() || (auth.user()?.tenant_name ?? 'محاسبك الذكي') }}</small> }
      </div>
    </div>
    <button class="ib" (click)="newChat()" aria-label="محادثة جديدة"><icon name="file-pen" /></button>
  </header>

  <div class="scroll" #scroller (scroll)="onScroll()">
    <div class="col">
      @if (!items().length && !loading()) {
        <div class="empty">
          <ai-avatar [size]="64" [mood]="draft() ? 'listen' : 'idle'" />
          <h2>كيف أقدر أساعدك؟</h2>
          <p>اكتب أو تكلّم أو صوّر الفاتورة. أي شيء أسجله أعرضه عليك قبل ما ينحفظ.</p>
        </div>
      }
      @if (loading()) { <div class="day">جارٍ فتح المحادثة…</div> }
      @if (items().length) { <div class="day">{{ title() || 'المحادثة' }}</div> }
      @for (m of items(); track m; let i = $index) {
        @switch (m.role) {
          @case ('user') {
            @let u = asUser(m);
            <div class="msg me" [class.cont]="i > 0 && items()[i - 1].role === 'user'" [class.arrive]="u.fresh" [class.failed]="u.st === 'failed'">
              <div class="bubble" (click)="u.st === 'failed' && retry(u)">
                @if (asUser(m).files.length) {
                  <div class="files">
                    @for (f of asUser(m).files; track f.id) {
                      @if (isImage(f.mime)) { <img class="thumb" [src]="fileUrl(f.id)" [alt]="f.name" /> }
                      @else { <span class="fchip"><icon name="file-text" /><span>{{ f.name }}</span></span> }
                    }
                  </div>
                }
                @if (asUser(m).text) { <div class="txt">{{ asUser(m).text }}</div> }
                <div class="meta">
                  @switch (u.st) {
                    @case ('sending') { <span class="ticks wait" aria-label="يُرسل"><icon name="clock" /></span> }
                    @case ('sent') { <span class="ticks wait" aria-label="أُرسلت"><icon name="check" /></span> }
                    @case ('failed') { <span class="ticks bad" aria-label="لم تُرسل — اضغط لإعادة المحاولة"><icon name="alert" /></span> }
                    @default { <span class="ticks" [class.grey]="!answered(i)" [attr.aria-label]="answered(i) ? 'قُرئت' : 'وصلت'"><icon name="check" /><icon name="check" /></span> }
                  }
                </div>
              </div>
              @if (u.st === 'failed') { <button class="undo" (click)="retry(u)">لم تُرسل — اضغط لإعادة المحاولة</button> }
              <!-- only when the agent is busy with an earlier message, so this one really waits in line -->
              @else if (u.st === 'sent' && u.job && busy()) { <button class="undo" (click)="unqueue(u)">بانتظار {{ name() }} · إلغاء</button> }
            </div>
          }
          @case ('note') { <div class="snote">{{ noteText(m.text) }}</div> }
          @default {
            @let a = asAi(m);
            <div class="msg ai" [class.arrive]="a.fresh">
              <div class="bubble">
                @if (a.plan; as pl) { <ai-plan [plan]="pl" /> }
                @if (a.tools.length) {
                  <div class="steps">
                    @for (t of shownTools(a); track t.id) { <span class="step" [class]="t.state"><span class="dot"></span>{{ t.label }}</span> }
                    @if (a.tools.length > 2 && !a.open) { <button class="more" (click)="a.open = true; touch()">+{{ a.tools.length - 2 }}</button> }
                  </div>
                }
                @if (a.text) { <div class="md" [innerHTML]="render(a.text)"></div> }
                @if (a.streaming && !a.text) { <span class="typing" aria-label="يكتب"><i></i><i></i><i></i></span> }
                @if (a.streaming && a.text) { <span class="caret"></span> }
                @for (c of a.cards; track c.id) {
                  <div class="card" [class.open]="c.state === 'open'">
                    <div class="card-h"><icon name="clipboard-check" /><b>{{ c.title }}</b><span class="state" [class]="c.state">{{ stateLabel(c) }}</span></div>
                    <div class="card-b">
                      @if (c.summary.length) { <dl class="sum">@for (s of c.summary; track s.label) { <div><dt>{{ s.label }}</dt><dd>{{ s.value }}</dd></div> }</dl> }
                      @if (c.lines?.rows?.length) {
                        <div class="tbl"><table><thead><tr>@for (h of c.lines!.head; track h) { <th>{{ h }}</th> }</tr></thead>
                          <tbody>@for (r of c.lines!.rows; track $index) { <tr>@for (v of r; track $index) { <td [class.n]="isNum(v)">{{ v }}</td> }</tr> }</tbody></table></div>
                      }
                      @if (c.journal.length) {
                        <details>
                          <summary><icon name="book-open" />القيد المحاسبي ({{ c.journal.length }} سطور)</summary>
                          <div class="tbl"><table>
                            <thead><tr><th>الحساب</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
                            <tbody>@for (j of c.journal; track $index) { <tr><td>{{ j.name }}@if (j.party) { · {{ j.party }} }</td><td class="n">{{ j.debit ? fm(j.debit) : '' }}</td><td class="n">{{ j.credit ? fm(j.credit) : '' }}</td></tr> }</tbody>
                            <tfoot><tr><td>الإجمالي</td><td class="n">{{ fm(total(c, 'debit')) }}</td><td class="n">{{ fm(total(c, 'credit')) }}</td></tr></tfoot>
                          </table></div>
                        </details>
                      }
                      @if (c.note && c.state === 'open') { <div class="note">{{ c.note }}</div> }
                      @if (c.error) { <div class="err"><icon name="alert" />{{ c.error }}</div> }
                      @switch (c.state) {
                        @case ('open') {
                          @if (c.password) { <input class="inp pass" type="password" placeholder="كلمة مرورك للتأكيد" autocomplete="current-password" (input)="c.pw = $any($event.target).value" /> }
                          <div class="acts">
                            <button class="big go" (click)="confirm(c, c.pw ?? '')"><icon name="check" />تأكيد وحفظ</button>
                            <button class="big" (click)="reject(c)">إلغاء</button>
                          </div>
                          <div class="fine">لن يُحفظ شيء قبل تأكيدك</div>
                        }
                        @case ('busy') { <div class="fine" style="display:flex;gap:8px;justify-content:center;align-items:center"><span class="spin"></span>جارٍ الحفظ…</div> }
                        @case ('confirmed') {
                          @if (c.result?.downloads?.length) {
                            <div class="dl">@for (d of c.result.downloads; track d.url) { <ng-container *ngTemplateOutlet="dlTpl; context: { $implicit: d }" /> }</div>
                          }
                        }
                      }
                    </div>
                  </div>
                }
                @if (a.downloads.length) {
                  <div class="dl">@for (d of a.downloads; track d.url) { <ng-container *ngTemplateOutlet="dlTpl; context: { $implicit: d }" /> }</div>
                }
                @if (a.choices?.length) {
                  @let live = isLast(a) && !busy();
                  <div class="ask">
                    @for (q of a.choices; track $index; let qi = $index) {
                      <div>
                        @if (q.question) { <div class="qt">{{ q.question }}@if (q.multi) { <small> — اختر واحداً أو أكثر</small> }</div> }
                        <div class="opts">
                          @for (o of q.options; track o.label) {
                            <button class="opt" [class.on]="isPicked(a, qi, o.label)" [disabled]="!live" (click)="choose(a, qi, o.label)">
                              @if (q.multi) { <span class="box">@if (isPicked(a, qi, o.label)) { <icon name="check" /> }</span> }
                              <span><b>{{ o.label }}</b>@if (o.description) { <small>{{ o.description }}</small> }</span>
                            </button>
                          }
                        </div>
                      </div>
                    }
                    @if (live && needsSubmit(a)) { <button class="big go" [disabled]="!allAnswered(a)" (click)="answer(a)"><icon name="send" />إرسال الإجابة</button> }
                  </div>
                }
                @if (a.error) { <div class="err"><icon name="alert" />{{ a.error }}</div> }
              </div>
              @if (!a.streaming && (a.text || a.cards.length) && convId()) {
                @if (expert()) {
                  <div class="rate">
                    @if (rated().has(replyNo(a))) { <button class="done" disabled><icon name="check" />حُفظ تقييمك</button> }
                    @else {
                      <button (click)="openTeach(a, 'good')" aria-label="الرد صحيح"><icon name="thumbs-up" />صحيح</button>
                      <button (click)="openTeach(a, 'bad')" aria-label="الرد يحتاج تصحيح"><icon name="thumbs-down" />يحتاج تصحيح</button>
                    }
                  </div>
                } @else {
                  <button class="flag" (click)="openReport(a)" aria-label="الإبلاغ عن هذا الرد"><icon name="flag" />إبلاغ</button>
                }
              }
            </div>
          }
        }
      }
    </div>
  </div>
  @if (!stuck()) { <button class="jump" (click)="scroll(true)" aria-label="إلى آخر المحادثة"><icon name="chevron-down" /></button> }

  @if (!items().length && !loading() && !draft() && !uploads().length && !recording() && !transcribing()) {
    <div class="chips" style="background:var(--wall);padding-top:4px">
      @for (i of ideas(); track i.text) { <button class="chip" (click)="useIdea(i.text)">{{ i.text }}<small>{{ i.hint }}</small></button> }
    </div>
  }
  <div class="composer">
    @if (busy() && !recording() && !transcribing()) { <div class="hint">ما ترسله الآن يقرؤه {{ name() }} في خطوته التالية</div> }
    @if (uploads().length) {
      <div class="pending">
        @for (u of uploads(); track u.key) {
          <span class="pf" [class.bad]="!!u.error">
            @if (u.preview) { <img [src]="u.preview" alt="" /> } @else if (!u.id && !u.error) { <span class="spin"></span> } @else { <span class="name">{{ u.error ?? u.name }}</span> }
            @if (u.preview && !u.id && !u.error) { <span class="spin" style="position:absolute"></span> }
            <button class="x" type="button" (click)="dropUpload(u)" aria-label="إزالة"><icon name="x" /></button>
          </span>
        }
      </div>
    }
    @if (recording() || transcribing()) {
      <!-- recording a voice note: cancel, the time and the level, done -->
      <div class="row">
        <div class="field recbar">
          @if (recording()) {
            <button class="in" type="button" (click)="cancelVoice()" aria-label="إلغاء التسجيل"><icon name="trash" /></button>
            <span class="rdot"></span><span class="rtime">{{ recTime() }}</span>
            <span class="wave" aria-hidden="true">@for (l of levels(); track $index) { <i [style.height.%]="12 + l * 88"></i> }</span>
          } @else {
            <span class="spin" style="margin-inline:12px"></span><span class="rtime" style="color:var(--ink-2)">أحوّل صوتك إلى نص…</span>
          }
        </div>
        <button class="act" [disabled]="transcribing()" (click)="finishVoice()" aria-label="تم"><icon name="check" /></button>
      </div>
    } @else {
    <div class="row">
      <div class="field">
        <button class="in" type="button" (click)="openAttach()" aria-label="إرفاق"><icon name="paperclip" /></button>
        <textarea #box rows="1" placeholder="رسالة" [value]="draft()" (input)="onInput($any($event.target))" (focus)="scroll(true)" aria-label="الرسالة" enterkeyhint="send" (keydown.enter)="onEnter($any($event))"></textarea>
        @if (!hasText()) { <button class="in" type="button" (click)="camera()" aria-label="الكاميرا"><icon name="camera" /></button> }
      </div>
      @if (hasText() || readyFiles().length) {
        <button class="act" [disabled]="!canSend()" (click)="send()" aria-label="إرسال"><icon name="send" class="flip" /></button>
      } @else if (busy()) {
        <button class="act stop" (click)="stop()" aria-label="إيقاف"><icon name="square" /></button>
      } @else if (canTalk) {
        <button class="act" (click)="startVoice()" aria-label="سجّل رسالة صوتية"><icon name="mic" /></button>
      } @else {
        <button class="act" disabled aria-label="إرسال"><icon name="send" class="flip" /></button>
      }
    </div>
    }
  </div>
  <input #picker type="file" multiple hidden [accept]="accept()" (change)="pick($any($event.target))" />

  <div class="shade" [class.on]="drawer() || sheet()" (click)="closeAll()"></div>
  <aside class="drawer" [class.on]="drawer()" [attr.aria-hidden]="!drawer()">
    <div class="d-top">
      <label class="find"><icon name="search" /><input placeholder="بحث" [value]="filter()" (input)="filter.set($any($event.target).value)" /></label>
    </div>
    <button class="newrow" (click)="newChat()"><span class="ic"><icon name="file-pen" /></span>محادثة جديدة</button>
    <div class="list">
      @for (g of groups(); track g.label) {
        <div class="grp">{{ g.label }}</div>
        @for (c of g.items; track c.id) {
          <div class="conv" [class.on]="c.id === convId()" (click)="open(c.id)" role="button" tabindex="0">
            <span class="t">{{ c.title }}</span>
            @if (c.running) { <span class="live"></span> }
            <button class="ib" (click)="convMenu($event, c)" aria-label="خيارات"><icon name="more-horizontal" /></button>
          </div>
        }
      } @empty { <div class="empty-list">{{ filter() ? 'لا توجد نتائج' : 'محادثاتك تظهر هنا' }}</div> }
    </div>
    <button class="me-row" (click)="openMe()">
      <span class="av">{{ initials() }}</span>
      <span class="nm"><b>{{ auth.user()?.full_name }}</b><small>{{ auth.user()?.tenant_name }}</small></span>
      <icon name="settings" />
    </button>
  </aside>

  <div class="sheet" [class.on]="sheet() === 'attach'" role="dialog" aria-label="إرفاق">
    <div class="grab"></div>
    <div class="tiles">
      <button class="tile" (click)="camera()"><span class="ic cam"><icon name="camera" /></span>الكاميرا</button>
      <button class="tile" (click)="photos()"><span class="ic gal"><icon name="image" /></span>الصور</button>
      <button class="tile" (click)="sheet.set(null); picker.click()"><span class="ic doc"><icon name="file-text" /></span>مستند</button>
    </div>
  </div>
  <div class="sheet" [class.on]="sheet() === 'conv'" role="dialog" aria-label="خيارات المحادثة">
    <div class="grab"></div>
    @if (menuConv(); as c) {
      <h3>{{ c.title }}</h3>
      <div class="sheet-list">
        <button class="link" (click)="rename(c)"><icon name="pencil" />إعادة تسمية</button>
        <button class="link bad" (click)="remove(c)"><icon name="trash" />حذف المحادثة</button>
      </div>
    }
  </div>
  <div class="sheet" [class.on]="sheet() === 'me'" role="dialog" aria-label="الإعدادات">
    <div class="grab"></div>
    <h3>{{ auth.user()?.full_name }}</h3>
    <div class="lbl">مستوى التفكير</div>
    <div class="seg" role="radiogroup">
      @for (e of EFFORTS; track e.id) { <button role="radio" [class.on]="effort() === e.id" [attr.aria-checked]="effort() === e.id" (click)="setEffort(e.id)">{{ e.label }}<small>{{ e.hint }}</small></button> }
    </div>
    <div class="sheet-list" style="margin-top:10px">
      @if (auth.companies().length > 1) { <button class="link" (click)="switchCompany()"><icon name="building-2" />تغيير المنشأة</button> }
      <button class="link" (click)="openLink(LINKS.privacy)"><icon name="shield" />سياسة الخصوصية</button>
      <button class="link" (click)="openLink(LINKS.support)"><icon name="help" />الدعم والمساعدة</button>
      <button class="link" (click)="requestDeletion()"><icon name="trash" />طلب حذف الحساب</button>
      <button class="link bad" (click)="logout()"><icon name="log-out" />تسجيل الخروج</button>
    </div>
    @if (version()) { <div class="ver">ترينازا {{ version() }}</div> }
  </div>
  <div class="sheet" [class.on]="sheet() === 'report'" role="dialog" aria-label="الإبلاغ عن رد">
    <div class="grab"></div>
    <h3>الإبلاغ عن هذا الرد</h3>
    <div class="sheet-list">
      @for (r of REPORTS; track r.id) {
        <button class="link" [class.picked]="reportReason() === r.id" (click)="reportReason.set(r.id)"><icon [name]="reportReason() === r.id ? 'circle-check' : 'circle-dashed'" />{{ r.label }}</button>
      }
    </div>
    <textarea class="note-in" rows="2" placeholder="ملاحظة (اختياري)" [value]="reportNote()" (input)="reportNote.set($any($event.target).value)"></textarea>
    <button class="big go" style="width:100%;margin-top:10px" [disabled]="!reportReason() || reporting()" (click)="sendReport()">إرسال البلاغ</button>
  </div>
  <div class="sheet" [class.on]="sheet() === 'teach'" role="dialog" aria-label="تقييم الخبير">
    <div class="grab"></div>
    <h3>تقييم الخبير</h3>
    <div class="seg">
      <button class="link" [class.picked]="teachRating() === 'good'" (click)="teachRating.set('good')"><icon name="thumbs-up" />صحيح</button>
      <button class="link" [class.picked]="teachRating() === 'bad'" (click)="teachRating.set('bad')"><icon name="thumbs-down" />يحتاج تصحيح</button>
    </div>
    <textarea class="note-in" rows="4" [placeholder]="teachRating() === 'bad' ? 'ما الخطأ وما الإجابة أو الطريقة الصحيحة؟ اكتبها قاعدة عامة، واذكر المرجع إن وُجد.' : 'ما الذي أحسن فيه؟ (اختياري)'"
      [value]="teachNote()" (input)="teachNote.set($any($event.target).value)" aria-label="التصحيح"></textarea>
    <button class="big go" style="width:100%;margin-top:10px" [disabled]="teaching() || (teachRating() === 'bad' && teachNote().trim().length < 10)" (click)="sendTeach()"><icon name="send" />حفظ ليتعلمه</button>
    <div class="hint" style="margin-top:6px">يطبّقه {{ name() }} فوراً في كل المنشآت.</div>
  </div>

  <ng-template #dlTpl let-d>
    <div class="dlrow">
      <button class="dlb" (click)="download(d)" [disabled]="opening() === d.url" [attr.aria-label]="'تنزيل ' + d.label">
        <span class="ic" [class]="d.kind"><icon [name]="d.kind === 'pdf' ? 'file-text' : 'table'" /></span>
        <span><b>{{ d.label }}</b><small>{{ d.kind === 'pdf' ? 'PDF' : 'Excel' }} — اضغط للتنزيل</small></span>
        @if (opening() === d.url) { <span class="spin"></span> } @else { <span class="dlgo"><icon name="download" />تنزيل</span> }
      </button>
      <button class="dlshare" (click)="download(d, true)" [disabled]="opening() === d.url" aria-label="مشاركة"><icon name="share" /></button>
    </div>
  </ng-template>
  `,
})
export class MobileChat {
  api = inject(Api); auth = inject(Auth); ui = inject(Ui); session = inject(MobileSession);
  scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  boxEl = viewChild<ElementRef<HTMLTextAreaElement>>('box');

  name = computed(() => this.auth.user()?.ai_name || 'أحمد');
  items = signal<Item[]>([]);
  convs = signal<Conv[]>([]);
  convId = signal<string | null>(null);
  title = signal('');
  draft = signal('');
  busy = signal(false);
  sending = signal(false);
  loading = signal(false);
  drawer = signal(false);
  sheet = signal<'attach' | 'conv' | 'me' | 'report' | 'teach' | null>(null);
  // the expert accountant rates and corrects replies here as on the website (POST /ai/feedback); a correction is a lesson at once
  expert = signal(false);
  rated = signal(new Set<number>());
  teachRating = signal<'good' | 'bad'>('good');
  teachNote = signal('');
  teaching = signal(false);
  private teachItem = -1;
  menuConv = signal<Conv | null>(null);
  filter = signal('');
  uploads = signal<Upload[]>([]);
  credits = signal<{ available: number } | null>(null);
  effort = signal<Effort>('high');
  EFFORTS = EFFORTS;
  accept = signal('');
  queue = signal<Job[]>([]);
  opening = signal<string | null>(null);
  recording = signal(false);
  transcribing = signal(false);
  recTime = signal('0:00');
  levels = signal<number[]>([]);
  readonly canTalk = voice.supported();
  stuck = signal(true);
  maxMb = 10;
  private rec: Recording | null = null;
  private recTimer: ReturnType<typeof setInterval> | null = null;
  private sub: AbortController | null = null;
  private cur: AiItem | null = null;
  private retries = 0;
  private awaiting = new Set<string>();
  private blobs = signal<Record<string, string>>({});
  private fetching = new Set<string>();
  fm = (v: string | number) => money(Number(v));
  render = markdown;

  ideas = computed(() => [
    { icon: 'chart-column', text: 'وش الوضع اليوم؟', hint: 'المبيعات والكاش ومن تأخر في السداد' },
    { icon: 'receipt', text: 'بعت لعميل عام 10 متر كاش', hint: 'أجهّز الفاتورة وأعرضها عليك قبل الحفظ' },
    { icon: 'wallet', text: 'دفعت الكهرباء 450 من الدرج', hint: 'أسجلها مصروف بعد ما توافق' },
    this.auth.isOwner() ? { icon: 'trending-up', text: 'كم ربحت هذا الشهر؟', hint: 'بكلام بسيط ومقارنة بالشهر الماضي' }
      : { icon: 'users', text: 'مين عليه فلوس لنا؟', hint: 'الزبائن المتأخرين في السداد' },
  ]);
  groups = computed(() => {
    const q = this.filter().trim();
    const list = this.convs().filter((c) => !q || c.title.includes(q));
    const day = 86_400_000, now = new Date(); now.setHours(0, 0, 0, 0);
    const b: { label: string; items: Conv[] }[] = [{ label: 'اليوم', items: [] }, { label: 'أمس', items: [] }, { label: 'آخر 7 أيام', items: [] }, { label: 'أقدم', items: [] }];
    for (const c of list) { const t = new Date(c.updated_at).getTime(); b[t >= now.getTime() ? 0 : t >= now.getTime() - day ? 1 : t >= now.getTime() - 7 * day ? 2 : 3].items.push(c); }
    return b.filter((x) => x.items.length);
  });
  readyFiles = computed(() => this.uploads().filter((u) => u.id));
  hasText = computed(() => !!this.draft().trim());
  initials = computed(() => (this.auth.user()?.full_name ?? '؟').trim().charAt(0));
  // WhatsApp's status line: what the agent is doing right now
  runningLabel = computed(() => { const last = this.items()[this.items().length - 1] as AiItem | undefined; return last?.role === 'assistant' ? last.tools.find((t) => t.state === 'running')?.label ?? '' : ''; });
  // a message is "read" (two ticks) once the agent has started answering it
  answered = (i: number) => {
    const next = this.items().slice(i + 1).find((m) => m.role === 'assistant') as AiItem | undefined;
    return !!next && (!next.streaming || !!next.text || next.tools.length > 0 || next.cards.length > 0 || !!next.error);
  };
  openMe() { haptic.tap(); this.drawer.set(false); this.sheet.set('me'); void appVersion().then((v) => this.version.set(v)); }
  version = signal('');
  readonly LINKS = LINKS;
  openLink(url: string) { this.closeAll(); void openLink(url); }

  // ---------------------------------------------------------------- reporting a reply (Google Play AI content, App Store 1.2)
  readonly REPORTS = [
    { id: 'offensive', label: 'محتوى مسيء أو غير لائق' },
    { id: 'wrong', label: 'معلومة أو رقم خاطئ' },
    { id: 'unsafe', label: 'نصيحة ضارة أو غير آمنة' },
    { id: 'other', label: 'سبب آخر' },
  ] as const;
  reportReason = signal<string | null>(null);
  reportNote = signal('');
  reporting = signal(false);
  private reportItem = -1;
  openReport(a: AiItem) {
    haptic.tap(); hideKeyboard();
    this.reportItem = this.items().filter((m) => m.role === 'assistant').indexOf(a);
    this.reportReason.set(null); this.reportNote.set(''); this.sheet.set('report');
  }
  async sendReport() {
    const id = this.convId();
    if (!id || this.reportItem < 0 || !this.reportReason()) return;
    this.reporting.set(true);
    try {
      await this.api.post('/ai/report', { conversation_id: id, item: this.reportItem, reason: this.reportReason(), note: this.reportNote().trim() }, { quiet: true });
      this.sheet.set(null); haptic.ok(); this.ui.toast('شكراً — وصل بلاغك وسيراجعه فريق ترينازا', 'ok');
    } catch (e: any) { this.ui.toast(e?.message ?? 'تعذّر إرسال البلاغ', 'bad'); }
    finally { this.reporting.set(false); }
  }
  replyNo(a: AiItem) { return this.items().filter((m) => m.role === 'assistant').indexOf(a); }
  openTeach(a: AiItem, r: 'good' | 'bad') {
    haptic.tap(); hideKeyboard();
    this.teachItem = this.replyNo(a); this.teachRating.set(r); this.teachNote.set(''); this.sheet.set('teach');
  }
  async sendTeach() {
    const id = this.convId();
    if (!id || this.teachItem < 0) return;
    this.teaching.set(true);
    try {
      await this.api.post('/ai/feedback', { conversation_id: id, item: this.teachItem, rating: this.teachRating(), note: this.teachNote().trim() }, { quiet: true });
      this.rated.update((s) => new Set(s).add(this.teachItem));
      this.sheet.set(null); haptic.ok(); this.ui.toast(`حُفظ — يطبّقه ${this.name()} الآن في كل المنشآت`, 'ok');
    } catch (e: any) { this.ui.toast(e?.message ?? 'تعذّر الحفظ', 'bad'); }
    finally { this.teaching.set(false); }
  }
  // asking for the account to be deleted: the request reaches Trenaza, who delete the account and its access
  async requestDeletion() {
    this.closeAll();
    if (!(await this.ui.confirm('طلب حذف الحساب', 'سنرسل طلب حذف حسابك إلى فريق ترينازا، ويُحذف خلال 30 يوماً ويُبلَّغ مدير منشأتك. ستبقى السجلات المحاسبية للمنشأة كما يفرض النظام.', 'إرسال الطلب', true))) return;
    try { await this.api.post('/auth/delete-request', {}, { quiet: true }); haptic.ok(); this.ui.toast('وصل طلب حذف الحساب — سنتواصل مع منشأتك لإتمامه', 'ok'); }
    catch (e: any) { this.ui.toast(e?.message ?? 'تعذّر إرسال الطلب', 'bad'); }
  }
  canSend = computed(() => !this.sending() && (!!this.draft().trim() || this.readyFiles().length > 0) && !this.uploads().some((u) => !u.id && !u.error));

  constructor() {
    void this.loadStatus();
    void this.loadList();
    // files shared to the app (Android «Share → Trenaza»): at start, and whenever another app shares while it is open
    void this.receiveShared();
    const offShared = onShared(() => void this.receiveShared());
    const poll = setInterval(() => { if (this.convs().some((c) => c.running)) void this.loadList(); }, 5000);
    const offBack = onBack(() => this.back());
    // back from the background: catch up with the chat (it kept working on the server)
    const offResume = onResume(() => { const id = this.convId(); if (id && !this.sub) void this.watch(id); void this.loadList(); });
    inject(DestroyRef).onDestroy(() => { clearInterval(poll); this.sub?.abort(); offBack(); offResume(); offShared(); this.rec?.cancel(); if (this.recTimer) clearInterval(this.recTimer); for (const u of Object.values(this.blobs())) URL.revokeObjectURL(u); });
  }

  // ---------------------------------------------------------------- data
  async loadStatus() {
    const s = await this.api.get('/ai/status', undefined, { quiet: true }).catch(() => null);
    if (!s) return;
    this.credits.set(s.credits);
    this.expert.set(!!s.expert);
    if (s.effort) this.effort.set(s.effort);
    this.maxMb = s.max_file_mb ?? 10;
    this.accept.set((s.accepted ?? []).map((x: string) => '.' + x).join(','));
  }
  async loadList() { this.convs.set(await this.api.get('/ai/conversations', undefined, { quiet: true }).catch(() => this.convs())); }
  open(id: string) {
    this.closeAll();
    // the open chat is opened again only when it is not being watched (its stream dropped or never came)
    if (id === this.convId() && (this.sub || this.items().length)) return;
    this.loading.set(true); this.items.set([]); this.queue.set([]); this.rated.set(new Set()); this.convId.set(id); this.title.set(this.convs().find((c) => c.id === id)?.title ?? '');
    void this.watch(id);
  }
  private async watch(id: string) {
    this.sub?.abort();
    const sub = this.sub = new AbortController();
    try {
      await watchChat(this.api, id, (e) => { if (this.sub === sub) this.onEvent(e); }, sub.signal);
      this.retries = 0;
    } catch (e: any) {
      if (sub.signal.aborted) return;
      if (e instanceof ApiError && e.status === 404) { this.reset(); return; }
      if (this.cur) { this.cur.streaming = false; this.cur = null; }
      if (this.retries++ < 6) { setTimeout(() => { if (this.sub === sub && this.convId() === id) void this.watch(id); }, 1500); return; }
      this.ui.toast('انقطع الاتصال — تحقق من الإنترنت ثم افتح المحادثة من جديد', 'bad');
    } finally {
      if (this.sub === sub && !sub.signal.aborted) { this.loading.set(false); this.sub = null; }
    }
  }
  private reset() { this.sub?.abort(); this.sub = null; this.cur = null; this.rated.set(new Set()); this.busy.set(false); this.queue.set([]); this.items.set([]); this.convId.set(null); this.title.set(''); }
  newChat() { this.reset(); this.closeAll(); this.uploads.set([]); haptic.tap(); }
  // a share from another app starts a new chat with the files attached, ready to send with a word or two
  private async receiveShared() {
    const s = await takeShared();
    if (!s) return;
    this.newChat();
    for (const f of s.files) await this.upload(f);
    if (s.text) this.draft.set(s.text);
    if (s.skipped.length) this.ui.toast(`لم يُرفق: ${s.skipped.join('، ')} — الحد عشرة ملفات بحجم ١٠ ميجابايت`, 'bad');
    else if (s.files.length) this.ui.toast('أُرفقت الملفات — اكتب ما تريد من المحاسب ثم أرسل', 'ok');
    queueMicrotask(() => this.boxEl()?.nativeElement.focus());
  }

  // ---------------------------------------------------------------- sending
  useIdea(text: string) { this.draft.set(text); queueMicrotask(() => { const el = this.boxEl()?.nativeElement; if (el) { el.focus(); this.autosize(el); } }); }
  onInput(el: HTMLTextAreaElement) { this.draft.set(el.value); this.autosize(el); }
  private autosize(el: HTMLTextAreaElement) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 140) + 'px'; }
  // on a phone the keyboard's own key sends; a new line is the "shift" of a hardware keyboard only
  onEnter(e: KeyboardEvent) { if (!e.shiftKey && !e.isComposing) { e.preventDefault(); if (this.canSend()) void this.send(); } }

  // The message shows at once (clock), then ✓ when the server has it, ✓✓ when the agent takes it, green once it answers.
  async send() {
    const text = this.draft().trim() || (this.readyFiles().length ? 'اطّلع على المرفقات' : '');
    if (!text || !this.canSend()) return;
    const files = this.readyFiles();
    this.draft.set(''); this.uploads.set([]);
    const el = this.boxEl()?.nativeElement; if (el) { el.value = ''; this.autosize(el); }
    const item: UserItem = { role: 'user', text, files: files.map((f) => ({ id: f.id!, name: f.name, mime: f.mime })), st: 'sending', fresh: true };
    this.items.update((x) => [...x, item]);
    this.scroll(true); haptic.tap();
    await this.post(item, files);
  }
  private async post(item: UserItem, files: Upload[]) {
    this.sending.set(true);
    try {
      const r = await this.api.post('/ai/chat', { conversation_id: this.convId() ?? undefined, message: item.text, file_ids: files.map((f) => f.id), effort: this.effort(), detach: true }, { quiet: true });
      item.job = r.job.id;
      if (item.st === 'sending') item.st = 'sent';
      this.touch();
      if (r.conversation_id !== this.convId()) this.convId.set(r.conversation_id);
      this.awaiting.add(r.job.id);
      if (!this.sub) void this.watch(r.conversation_id);
      void this.loadList();
    } catch (e: any) {
      item.st = 'failed'; (item as any).uploads = files; this.touch();
      haptic.bad();
      if (e instanceof ApiError && e.status) this.ui.toast(plain(e.message), 'bad');
    } finally { this.sending.set(false); }
  }
  // a message that did not go: tap it to send it again
  retry(u: UserItem) {
    if (u.st !== 'failed' || this.sending()) return;
    u.st = 'sending'; u.fresh = false; this.touch(); haptic.tap();
    void this.post(u, ((u as any).uploads as Upload[]) ?? []);
  }
  // the bubble this job belongs to: matched by its id, or (before the server's answer came back) by its text
  private bubbleOf(job: Job): UserItem | undefined {
    const mine = this.items().filter((m): m is UserItem => m.role === 'user');
    return mine.find((m) => m.job === job.id) ?? mine.find((m) => !m.job && (m.st === 'sending' || m.st === 'sent') && m.text === job.text);
  }
  // the agent took a message: its bubble gets ✓✓ and the reply starts right below it
  private begin(job: Job, live = true) {
    const ai: AiItem = { role: 'assistant', text: '', tools: [], cards: [], downloads: [], streaming: true, fresh: live };
    let u = this.bubbleOf(job);
    if (u) { u.st = 'delivered'; u.job = job.id; }
    else { u = { role: 'user', text: job.text, files: job.files, st: 'delivered', job: job.id, fresh: live }; this.items.update((x) => [...x, u!]); }
    const list = this.items(), at = list.indexOf(u);
    this.items.set([...list.slice(0, at + 1), ai, ...list.slice(at + 1)]);
    this.cur = ai; this.busy.set(true);
  }
  // waiting messages (the agent is busy): each is its own bubble with ✓ and a way to cancel it
  private waiting(queue: Job[]) {
    for (const j of queue) {
      const u = this.bubbleOf(j);
      if (u) { u.job = j.id; if (u.st !== 'delivered') u.st = 'sent'; }
      else this.items.update((x) => [...x, { role: 'user', text: j.text, files: j.files, st: 'sent', job: j.id }]);
    }
  }
  private onEvent(e: ChatEvent) {
    if (e.type === 'sync') {
      // The chat as stored, then the message being answered, then those waiting. What is already on screen stays the
      // same bubble (no rebuild, no flicker): only what is new is added; a message on its way keeps its place and ticks.
      const stored: Item[] = e.items.map((i: any) => (i.role === 'assistant' ? { ...i, tools: i.tools.map((t: any) => ({ ...t, state: t.ok ? 'done' : 'error' })) } : i));
      const local = this.items();
      const same = (a: Item, b: Item) => a.role === b.role && (a.role === 'user' ? (a as UserItem).text === (b as UserItem).text
        : a.role === 'assistant' ? (a as AiItem).text.trim() === (b as AiItem).text.trim() && !(a as AiItem).streaming : (a as any).text === (b as any).text);
      let k = 0;
      while (k < stored.length && k < local.length && same(local[k], stored[k])) k++;
      const live = new Set([e.running?.id, ...e.queue.map((j) => j.id)].filter(Boolean) as string[]);
      // kept in place after what is stored: messages on their way, and replies that ended in an error (the server does
      // not store a failed reply, but the person saw it — it must not vanish and make the chat jump)
      const pending = local.slice(k).filter((m) => (m.role === 'user' && ((m as UserItem).st === 'sending' || (m as UserItem).st === 'failed' || ((m as UserItem).st === 'sent' && !(m as UserItem).job) || (!!(m as UserItem).job && live.has((m as UserItem).job!))))
        || (m.role === 'assistant' && !(m as AiItem).streaming && !!(m as AiItem).error && !stored.slice(k).length));
      this.title.set(e.title ?? '');
      this.items.set([...local.slice(0, k), ...stored.slice(k), ...pending]);
      this.cur = null; this.busy.set(false); this.loading.set(false); this.awaiting.clear();
      if (e.running) this.begin(e.running, false);
      this.waiting(e.queue);
      this.scroll(true); return;
    }
    if (e.type === 'run') { this.awaiting.delete(e.job.id); this.begin(e.job); this.scroll(true); return; }
    if (e.type === 'queue') { for (const j of e.queue) this.awaiting.delete(j.id); this.waiting(e.queue); this.touch(); this.scroll(); return; }
    if (e.type === 'joined') {
      this.awaiting.delete(e.job.id);
      if (this.cur) this.cur.streaming = false;
      this.begin(e.job); this.scroll(true); return;
    }
    if (e.type === 'idle') {
      this.busy.set(false); this.cur = null; this.sub = null; void this.loadList();
      const id = this.convId();
      if (this.awaiting.size && id) void this.watch(id);
      return;
    }
    if (e.type === 'card_state') {
      let fresh = false;
      for (const m of this.items()) if (m.role === 'assistant') for (const c of (m as AiItem).cards) if (c.id === e.card.id && c.state !== e.card.state) { fresh = true; c.state = e.card.state; c.result = e.card.result; c.error = undefined; }
      if (fresh) { haptic.ok(); this.ui.toast(`تم الحفظ${e.card.result?.number ? ' — رقم ' + e.card.result.number : ''}`, 'ok'); }
      void this.loadStatus(); this.touch(); return;
    }
    const ai = this.cur;
    if (!ai) return;
    switch (e.type) {
      case 'text': ai.text += e.delta; break;
      case 'tool': { const t = ai.tools.find((x) => x.id === e.id); if (t) t.state = e.state; else ai.tools.push({ id: e.id, label: e.label, state: e.state }); break; }
      case 'card': ai.cards.push({ ...e.card, state: 'open' }); haptic.tap(); break;
      case 'download': ai.downloads.push(e.download); break;
      case 'choices': ai.choices = e.choices; ai.picked = e.choices.map(() => []); break;
      case 'plan': ai.plan = e.plan; break;
      case 'error': ai.error = plain(e.message); haptic.bad(); break;
      case 'done':
        ai.streaming = false; this.cur = null;
        if (e.credits) { this.credits.set(e.credits as any); this.auth.setCredits(e.credits.available); }
        void this.loadList().then(() => { if (!this.title()) this.title.set(this.convs().find((c) => c.id === this.convId())?.title ?? ''); });
        break;
    }
    this.touch(); this.scroll();
  }
  // Stop: the reply ends where it is; messages still waiting come back to the box so nothing typed is lost
  async stop() {
    const id = this.convId();
    if (!id) return;
    haptic.tap();
    const r = await this.api.post(`/ai/conversations/${id}/stop`, {}, { quiet: true }).catch(() => null);
    const back: Job[] = r?.queue ?? [];
    if (!back.length) return;
    const ids = new Set(back.map((j) => j.id));
    this.items.update((x) => x.filter((m) => !(m.role === 'user' && (m as UserItem).job && ids.has((m as UserItem).job!) && (m as UserItem).st === 'sent')));
    const text = [this.draft().trim(), ...back.map((j) => j.text)].filter(Boolean).join('\n\n');
    this.draft.set(text);
    this.uploads.update((x) => [...x, ...back.flatMap((j) => j.files.map((f) => ({ key: f.id, name: f.name, mime: f.mime, id: f.id })))]);
  }
  // cancel a waiting message (not yet taken by the agent): its bubble goes away
  async unqueue(u: UserItem) {
    const id = this.convId();
    if (!id || !u.job) return;
    haptic.tap();
    this.items.update((x) => x.filter((m) => m !== u));
    await this.api.del(`/ai/conversations/${id}/queue/${u.job}`).catch(() => {});
  }
  setEffort(e: Effort) {
    if (e === this.effort()) return;
    this.effort.set(e); haptic.tap();
    void this.api.patch('/ai/preferences', { effort: e }).catch(() => {});
  }

  // ---------------------------------------------------------------- voice notes → text
  // Tap the mic: it records (time and level shown). ✓ turns it into text in the box to read before sending; the bin
  // throws it away. At most two minutes.
  async startVoice() {
    if (this.recording() || this.transcribing()) return;
    hideKeyboard(); haptic.tap();
    try {
      const bars: number[] = [];
      this.rec = await voice.start((l) => { bars.push(l); if (bars.length > 40) bars.shift(); this.levels.set([...bars]); });
      this.recording.set(true);
      const t0 = Date.now();
      this.recTime.set('0:00');
      this.recTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - t0) / 1000);
        this.recTime.set(`${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
        if (sec >= 120) void this.finishVoice();
      }, 250);
    } catch (e: any) { this.rec = null; haptic.bad(); this.ui.toast(e?.message ?? 'تعذّر تشغيل الميكروفون', 'bad'); }
  }
  private endRec() { if (this.recTimer) clearInterval(this.recTimer); this.recTimer = null; this.recording.set(false); this.levels.set([]); }
  cancelVoice() { this.rec?.cancel(); this.rec = null; this.endRec(); haptic.tap(); }
  async finishVoice() {
    const rec = this.rec;
    if (!rec || this.transcribing()) return;
    this.rec = null; this.endRec(); this.transcribing.set(true); haptic.tap();
    try {
      const a = await rec.stop();
      if (a.seconds < 0.7) { this.ui.toast('اضغط الميكروفون وتكلّم، ثم اضغط ✓', 'info'); return; }
      const r = await this.api.post('/ai/transcribe', { data: a.data, mime: a.mime }, { quiet: true });
      const text = [this.draft().trim(), String(r.text ?? '').trim()].filter(Boolean).join(' ');
      this.draft.set(text); haptic.ok();
      queueMicrotask(() => { const el = this.boxEl()?.nativeElement; if (el) { el.value = text; this.autosize(el); } });
    } catch (e: any) { haptic.bad(); this.ui.toast(e?.message ?? 'تعذّر تحويل الصوت إلى نص', 'bad'); }
    finally { this.transcribing.set(false); }
  }

  // ---------------------------------------------------------------- choices
  isLast(a: AiItem) { return this.items()[this.items().length - 1] === a; }
  needsSubmit(a: AiItem) { return (a.choices?.length ?? 0) > 1 || !!a.choices?.some((q) => q.multi); }
  isPicked(a: AiItem, qi: number, label: string) { return !!a.picked?.[qi]?.includes(label); }
  allAnswered(a: AiItem) { return !!a.choices?.every((_, i) => (a.picked?.[i]?.length ?? 0) > 0); }
  choose(a: AiItem, qi: number, label: string) {
    if (!this.isLast(a) || this.busy()) return;
    haptic.tap();
    a.picked ??= a.choices!.map(() => []);
    const q = a.choices![qi], cur = a.picked[qi];
    a.picked[qi] = q.multi ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label];
    this.touch();
    if (!this.needsSubmit(a)) this.answer(a);
  }
  answer(a: AiItem) {
    if (!a.choices || !this.allAnswered(a)) return;
    this.draft.set(a.choices.length === 1 ? a.picked![0].join('، ') : a.choices.map((q, i) => `${q.question}: ${a.picked![i].join('، ')}`).join('\n'));
    void this.send();
  }

  // ---------------------------------------------------------------- confirmation cards
  async confirm(c: CardView, password: string) {
    if (c.password && !password) { this.ui.toast('أدخل كلمة مرورك لتأكيد هذا الإجراء', 'bad'); return; }
    hideKeyboard();
    c.state = 'busy'; c.error = undefined; this.touch();
    try {
      const r = await this.api.post(`/ai/confirm/${c.id}`, c.password ? { password } : {}, { quiet: true });
      c.state = 'confirmed'; c.result = { ...r.result, downloads: r.downloads };
      const owner = this.items().find((m): m is AiItem => m.role === 'assistant' && (m as AiItem).cards.includes(c));
      if (owner) { owner.happy = true; setTimeout(() => { owner.happy = false; this.touch(); }, 1800); }
      haptic.ok();
      this.ui.toast(`تم الحفظ${r.result?.number ? ' — رقم ' + r.result.number : ''}${r.readback ? ' — ' + (r.readback.split('. ').pop() ?? '') : ''}`, 'ok');
      void this.loadStatus();
      // the task has more steps: the agent carries on by itself instead of waiting for "كمّل"
      if (r.resume && !this.busy() && this.convId()) void this.api.post('/ai/chat', { conversation_id: this.convId(), message: 'تم التأكيد — كمّل الخطوة التالية', file_ids: [], effort: this.effort(), detach: true }, { quiet: true })
        .then((x: any) => { this.awaiting.add(x.job.id); if (!this.sub) void this.watch(x.conversation_id); }).catch(() => {});
    } catch (e: any) {
      haptic.bad();
      const gone = e instanceof ApiError && (e.status === 410 || e.status === 409);
      if (e instanceof ApiError && e.status === 401 && c.password) { c.state = 'open'; c.error = e.message; }
      else { c.state = gone || (e instanceof ApiError && e.status >= 400) ? 'failed' : 'open'; c.error = e?.message ?? 'تعذّر الحفظ'; }
    }
    this.touch();
  }
  async reject(c: CardView) {
    haptic.tap();
    await this.api.post(`/ai/reject/${c.id}`, {}, { quiet: true }).catch(() => {});
    c.state = 'cancelled'; this.touch();
  }
  stateLabel(c: Card) { return { open: 'بانتظار تأكيدك', busy: 'جارٍ الحفظ', confirmed: `تم الحفظ${c.result?.number ? ' — ' + c.result.number : ''}`, cancelled: 'أُلغيت', failed: 'لم تُحفظ' }[c.state ?? 'open']; }
  total(c: Card, side: 'debit' | 'credit') { return c.journal.reduce((s, j) => s + (Number(j[side]) || 0), 0).toFixed(2); }

  // a file the agent made: fetched with the person's token, then opened or shared the phone's way
  async download(d: Download, share = false) {
    if (this.opening()) return;
    this.opening.set(d.url);
    try {
      // the agent's links are full API paths (/api/invoices/…/pdf, /api/export/…); api.url() would add a second /api
      const href = d.url.startsWith('/api/') ? this.api.base + d.url : this.api.url(d.url);
      const res = await fetch(href, { credentials: this.api.credentials, headers: this.api.headers() });
      if (!res.ok) { const j = await res.json().catch(() => null); throw new Error(j?.error ?? 'تعذّر فتح الملف'); }
      const name = `${d.label}.${d.kind === 'csv' ? 'csv' : 'pdf'}`;
      if (share) await openFile(await res.blob(), name);
      else { const where = await downloadFile(await res.blob(), name); haptic.ok(); this.ui.toast(`تم التنزيل — ${where}`, 'ok'); }
    } catch (e: any) { if (!/cancel/i.test(String(e?.message))) this.ui.toast(e?.message ?? 'تعذّر فتح الملف', 'bad'); }
    finally { this.opening.set(null); }
  }

  // ---------------------------------------------------------------- attachments
  openAttach() { hideKeyboard(); haptic.tap(); this.sheet.set('attach'); }
  async camera() {
    this.sheet.set(null);
    try { const p = await takePhoto(); if (p) await this.upload(p); }
    catch (e: any) { if (!/cancel/i.test(String(e?.message))) this.ui.toast('تعذّر فتح الكاميرا — اسمح للتطبيق باستخدامها من الإعدادات', 'bad'); }
  }
  async photos() {
    this.sheet.set(null);
    try { for (const p of await pickPhotos()) await this.upload(p); }
    catch (e: any) { if (!/cancel/i.test(String(e?.message))) this.ui.toast('تعذّر فتح الصور', 'bad'); }
  }
  async pick(input: HTMLInputElement) {
    const files = [...(input.files ?? [])]; input.value = '';
    for (const f of files.slice(0, 10)) {
      if (f.size > this.maxMb * 1024 * 1024) { this.ui.toast(`${f.name}: أكبر من ${this.maxMb} ميجابايت`, 'bad'); continue; }
      await this.upload({ name: f.name, mime: f.type, data: await blobToBase64(f), preview: IMAGE.test(f.type) ? URL.createObjectURL(f) : '' });
    }
  }
  private async upload(p: Picked) {
    if (this.uploads().length >= 10) { this.ui.toast('عشرة مرفقات كحد أقصى في الرسالة', 'bad'); return; }
    const u: Upload = { key: Math.random().toString(36).slice(2), name: p.name, mime: p.mime, preview: p.preview || undefined };
    this.uploads.update((x) => [...x, u]);
    try { const r = await this.api.post('/ai/files', { name: p.name, data: p.data }, { quiet: true }); u.id = r.id; u.mime = r.mime; }
    catch (e: any) { u.error = e?.message ?? 'تعذّر الرفع'; haptic.bad(); }
    this.uploads.update((x) => [...x]);
  }
  dropUpload(u: Upload) { this.uploads.update((x) => x.filter((y) => y !== u)); }

  // images the person sent: fetched once with the token (an <img> cannot carry it) and kept for this session
  fileUrl = (id: string) => {
    const have = this.blobs()[id];
    if (have) return have;
    if (!this.fetching.has(id)) {
      this.fetching.add(id);
      void fetch(this.api.url(`/ai/files/${id}`), { credentials: this.api.credentials, headers: this.api.headers() })
        .then((r) => (r.ok ? r.blob() : null))
        .then((b) => { if (b) this.blobs.update((m) => ({ ...m, [id]: URL.createObjectURL(b) })); })
        .catch(() => {});
    }
    return '';
  };

  // ---------------------------------------------------------------- history, menus, account
  openDrawer() { hideKeyboard(); haptic.tap(); void this.loadList(); this.drawer.set(true); }
  closeAll() { this.drawer.set(false); this.sheet.set(null); }
  convMenu(e: Event, c: Conv) { e.stopPropagation(); haptic.tap(); this.menuConv.set(c); this.sheet.set('conv'); }
  async rename(c: Conv) {
    this.sheet.set(null);
    const t = await this.ui.prompt('إعادة تسمية المحادثة', '', 'العنوان', 'حفظ', { value: c.title, required: true });
    if (!t) return;
    await this.api.patch(`/ai/conversations/${c.id}`, { title: t });
    if (c.id === this.convId()) this.title.set(t);
    await this.loadList();
  }
  async remove(c: Conv) {
    this.sheet.set(null);
    if (!(await this.ui.confirm('حذف المحادثة', `ستُحذف "${c.title}" ومرفقاتها. ما حُفظ في النظام يبقى كما هو.`, 'حذف', true))) return;
    await this.api.del(`/ai/conversations/${c.id}`);
    if (c.id === this.convId()) this.reset();
    await this.loadList();
  }
  async switchCompany() { this.closeAll(); this.reset(); await this.session.switchCompany(); }
  async logout() {
    this.closeAll();
    if (!(await this.ui.confirm('تسجيل الخروج', 'ستحتاج اسم المستخدم وكلمة المرور للدخول مرة أخرى.', 'خروج', true))) return;
    this.reset(); await this.session.logout();
  }
  // Android back: close what is open first, then leave the chat for a new one; at the start the app goes to the background
  private back() {
    if (this.ui.confirmState()) { this.ui.closeConfirm(false); return true; }
    if (this.ui.promptState()) { this.ui.closePrompt(null); return true; }
    if (this.sheet() || this.drawer()) { this.closeAll(); return true; }
    if (this.recording()) { this.cancelVoice(); return true; }
    if (this.convId() || this.items().length) { this.newChat(); return true; }
    return false;
  }

  // ---------------------------------------------------------------- view helpers
  moodOf(a: AiItem): Mood {
    if (a.streaming) return this.runningTool(a) ? 'work' : a.text ? 'talk' : 'think';
    if (a.happy) return 'happy';
    if (a.error) return 'error';
    if (a.cards.some((c) => c.state === 'open' || c.state === 'busy') || (a.choices?.length && this.isLast(a))) return 'wait';
    return this.draft() ? 'listen' : 'idle';
  }
  globalMood = computed<Mood>(() => {
    const last = this.items()[this.items().length - 1];
    if (this.loading()) return 'think';
    return last?.role === 'assistant' ? this.moodOf(last as AiItem) : this.draft() ? 'listen' : 'idle';
  });
  asUser = (m: Item) => m as UserItem;
  asAi = (m: Item) => m as AiItem;
  isImage = (mime: string) => IMAGE.test(mime);
  isNum = (v: string) => /^[-−+]?[\d,.]+$/.test(v ?? '');
  fmtN = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 2 }));
  noteText = (t: string) => t.replace(/^\[ملاحظة من النظام\]\s*/, '');
  shownTools = (a: AiItem) => (a.open || a.tools.length <= 2 ? a.tools : a.tools.slice(-2));
  runningTool = (a: AiItem) => a.tools.some((t) => t.state === 'running');
  touch() { this.items.update((x) => [...x]); }
  onScroll() {
    const el = this.scroller()?.nativeElement;
    if (el) this.stuck.set(el.scrollHeight - el.scrollTop - el.clientHeight < 120);
  }
  scroll(force = false) {
    if (!force && !this.stuck()) return;
    requestAnimationFrame(() => { const el = this.scroller()?.nativeElement; if (el) { el.scrollTop = el.scrollHeight; this.stuck.set(true); } });
  }
  protected readonly native = native;
}
