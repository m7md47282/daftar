import { Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Api, ApiError, openBinary } from '../core/api';
import { Auth } from '../core/auth';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { money } from '../core/fmt';
import { Tabs } from '../shell/tabs';
import { AiAvatar, type Mood } from './avatar';
import { AiPlan } from './plan';
import { AiFeedback } from './feedback';
import { AiMic } from './mic';
import { AiOnboard } from './onboard';
import { markdown } from './markdown';
import { AiQueue } from './queue';
import { watchChat, type Card, type Download, type Job, type Plan, type Question, type Event as ChatEvent } from './stream';

type Tool = { id: string; label: string; state: 'running' | 'done' | 'error' };
type UserItem = { role: 'user'; text: string; files: { id: string; name: string; mime: string }[] };
type CardView = Card & { pw?: string };
type AiItem = { role: 'assistant'; happy?: boolean; text: string; tools: Tool[]; cards: CardView[]; downloads: Download[]; choices?: Question[]; picked?: string[][]; plan?: Plan; streaming?: boolean; error?: string; open?: boolean };
type Item = UserItem | AiItem | { role: 'note'; text: string };
type Conv = { id: string; title: string; updated_at: string; running?: boolean; queued?: number };
type Effort = 'low' | 'medium' | 'high';
// the person's thinking level: the same model, thinking less or more before it answers
const EFFORTS: { id: Effort; label: string; hint: string; icon: string }[] = [
  { id: 'low', label: 'سريع', hint: 'رد فوري للطلبات البسيطة والواضحة', icon: 'zap' },
  { id: 'medium', label: 'متوازن', hint: 'تفكير معتدل لأغلب الأعمال اليومية', icon: 'scale' },
  { id: 'high', label: 'عميق', hint: 'أعلى دقة: يراجع ويتحقق قبل أن يجيب — للاستشارات والعمليات المركّبة', icon: 'sparkles' },
];
type MemoryRow = { id: number; text: string; about: 'user' | 'company'; updated_at: string; by: string | null };
type Upload = { key: string; name: string; mime: string; size: number; id?: string; preview?: string; error?: string };

const IMAGE = /^image\//;
const ICON_OF = (mime: string) => (IMAGE.test(mime) ? 'eye' : mime === 'application/pdf' ? 'file-text' : /sheet|csv/.test(mime) ? 'table' : 'file');
const toBase64 = (f: File) => new Promise<string>((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] ?? '');
  r.onerror = () => bad(r.error);
  r.readAsDataURL(f);
});

// The AI accountant's full page: chat history on one side, the conversation in the middle, the composer below.
// It is a real address (/assistant or /assistant/<chat>), so a refresh comes back to the same chat.
@Component({
  selector: 'ai-assistant',
  imports: [Icon, AiAvatar, AiPlan, AiFeedback, AiQueue, AiMic, AiOnboard],
  host: { '[class.embedded]': 'embedded()', '[class.drag]': 'dragging()' },
  styles: [`
    :host { position: fixed; inset: 0; z-index: 60; display: flex; background: var(--surface); color: var(--ink); }
    :host(.embedded) { position: relative; inset: auto; z-index: auto; height: 100%; border-radius: var(--radius-lg); overflow: hidden; border: 1px solid var(--line-soft); }

    /* history */
    .hist { width: 280px; flex: none; display: flex; flex-direction: column; background: var(--surface-2); border-inline-end: 1px solid var(--line-soft); min-height: 0; }
    .brand { display: flex; align-items: center; gap: 10px; padding: 16px 16px 10px; }
    .brand b { font-size: 16px; display: block; } .brand small { color: var(--ink-3); font-size: 12px; }
    .new { margin: 4px 12px 10px; justify-content: flex-start; height: 40px; border-radius: 10px; }
    .find { margin: 0 12px 8px; position: relative; }
    .find .inp { height: 34px; padding-inline-start: 32px; border-radius: 9px; background: var(--surface); }
    .find icon { position: absolute; inset-inline-start: 10px; top: 9px; color: var(--ink-3); font-size: 14px; }
    .list { flex: 1; overflow: auto; padding: 0 8px 10px; }
    .grp { color: var(--ink-3); font-size: 11.5px; font-weight: 600; padding: 12px 8px 4px; }
    .conv { display: flex; align-items: center; gap: 4px; border-radius: 9px; padding: 0 4px 0 10px; height: 36px; cursor: pointer; color: var(--ink-2); }
    .conv:hover { background: #e9edf4; } .conv.on { background: #e3e8f2; color: var(--ink); font-weight: 600; }
    .conv .t { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 13.5px; }
    .conv .live { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex: none; margin-inline: 4px; animation: pulse 1s ease-in-out infinite; }
    .conv .a { display: none; } .conv:hover .a, .conv.on .a { display: inline-flex; }
    .mini { width: 26px; height: 26px; border: 0; background: none; border-radius: 6px; color: var(--ink-3); display: inline-grid; place-items: center; cursor: pointer; }
    .mini:hover { background: #d9e0ec; color: var(--ink); }
    .empty-list { color: var(--ink-3); font-size: 13px; padding: 14px 10px; }
    .foot { border-top: 1px solid var(--line-soft); padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
    .meter { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; color: var(--ink-2); }
    .meter .row { display: flex; justify-content: space-between; } .meter b { font-variant-numeric: tabular-nums; color: var(--ink); }
    .bar { height: 6px; border-radius: 3px; background: #dde3ed; overflow: hidden; } .bar i { display: block; height: 100%; background: var(--accent); border-radius: 3px; }
    .back { justify-content: flex-start; height: 36px; }

    /* conversation */
    .main { flex: 1; min-width: 0; display: flex; flex-direction: column; position: relative; }
    .top { height: 56px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 16px; border-bottom: 1px solid var(--line-soft); }
    .top .title { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .icon-only { width: 36px; height: 36px; padding: 0; border-radius: 9px; }
    .menu-btn { display: none; }
    .scroll { flex: 1; overflow: auto; scroll-behavior: smooth; }
    .col { max-width: 780px; margin: 0 auto; padding: 24px 20px 12px; display: flex; flex-direction: column; gap: 22px; }

    .hello { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 10px; padding: 7vh 0 10px; }
    .hello h2 { margin: 6px 0 0; font-size: 24px; font-weight: 700; } .hello p { margin: 0; color: var(--ink-2); max-width: 520px; line-height: 1.7; }
    .ideas { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; width: 100%; margin-top: 18px; }
    .idea { text-align: start; border: 1px solid var(--line); background: var(--surface); border-radius: 12px; padding: 12px 14px; cursor: pointer; display: flex; gap: 10px; align-items: flex-start; line-height: 1.5; color: var(--ink); transition: border-color .12s, background .12s, transform .12s; }
    .idea:hover { border-color: #9fcfc2; background: #f3f8f6; transform: translateY(-1px); }
    .idea icon { color: var(--accent); margin-top: 2px; }
    .idea small { display: block; color: var(--ink-3); font-size: 12px; }

    .u { align-self: flex-start; max-width: 80%; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
    .u .bubble { background: #eef6f3; border: 1px solid #e0e5f6; border-radius: 16px; border-start-start-radius: 6px; padding: 10px 14px; line-height: 1.75; white-space: pre-wrap; word-break: break-word; }
    .files { display: flex; flex-wrap: wrap; gap: 6px; }
    .thumb { width: 84px; height: 84px; border-radius: 10px; object-fit: cover; border: 1px solid var(--line-soft); background: var(--surface-2); }
    .fchip { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border-radius: 8px; background: var(--surface-2); border: 1px solid var(--line-soft); font-size: 12.5px; max-width: 240px; }
    .fchip span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

    .a { display: flex; gap: 12px; align-items: flex-start; }
    .a .body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
    .steps { display: flex; flex-wrap: wrap; gap: 6px; }
    .step { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 13px; font-size: 12px; background: var(--surface-2); border: 1px solid var(--line-soft); color: var(--ink-2); }
    .step.running { color: var(--accent); border-color: #c3e0d8; background: var(--accent-soft); }
    .step.error { color: var(--danger); border-color: #f3c9cb; background: var(--danger-soft); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .step.running .dot { animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .more { border: 0; background: none; color: var(--ink-3); font-size: 12px; cursor: pointer; }
    .md { line-height: 1.85; font-size: 14.5px; word-break: break-word; }
    .md ::ng-deep p { margin: 0 0 8px; } .md ::ng-deep p:last-child { margin-bottom: 0; }
    .md ::ng-deep ul, .md ::ng-deep ol { margin: 4px 0 8px; padding-inline-start: 22px; }
    .md ::ng-deep h3, .md ::ng-deep h4, .md ::ng-deep h5 { margin: 10px 0 6px; font-size: 15px; }
    .md ::ng-deep code { background: var(--surface-2); border: 1px solid var(--line-soft); border-radius: 5px; padding: 0 5px; font-size: 13px; }
    .md ::ng-deep pre { background: #0f172a; color: #e2e8f0; border-radius: 10px; padding: 12px; overflow: auto; direction: ltr; text-align: left; }
    .md ::ng-deep pre code { background: none; border: 0; color: inherit; }
    .md ::ng-deep .md-table { overflow-x: auto; margin: 6px 0 10px; border: 1px solid var(--line-soft); border-radius: 10px; }
    .md ::ng-deep table { border-collapse: collapse; width: 100%; font-size: 13px; }
    .md ::ng-deep th { background: var(--grid-head); text-align: start; font-weight: 600; }
    .md ::ng-deep th, .md ::ng-deep td { padding: 7px 10px; border-bottom: 1px solid var(--line-soft); white-space: nowrap; }
    .md ::ng-deep tr:last-child td { border-bottom: 0; }
    .md ::ng-deep td.n { font-variant-numeric: tabular-nums; direction: ltr; text-align: right; }
    .caret { display: inline-block; width: 8px; height: 16px; vertical-align: -3px; background: var(--accent); border-radius: 2px; animation: pulse .9s steps(2) infinite; margin-inline-start: 2px; }
    .thinking { color: var(--ink-3); font-size: 13.5px; display: flex; align-items: center; gap: 8px; }
    .err { display: flex; gap: 8px; align-items: flex-start; color: var(--danger); background: var(--danger-soft); border: 1px solid #f3c9cb; border-radius: 10px; padding: 10px 12px; font-size: 13.5px; }

    .card { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); box-shadow: var(--shadow-sm); overflow: hidden; }
    .card.open { border-color: #b7cdef; box-shadow: 0 0 0 3px var(--accent-soft); }
    .card-h { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--line-soft); background: linear-gradient(180deg, #f7faff, #fff); }
    .card-h b { font-size: 14.5px; } .card-h .sp { flex: 1; }
    .tag, .state { white-space: nowrap; }
    @media (max-width: 520px) { .card-h .tag { display: none; } }
    .tag { font-size: 11.5px; color: var(--accent); background: var(--accent-soft); border-radius: 6px; padding: 2px 8px; }
    .state { font-size: 12px; font-weight: 600; border-radius: 6px; padding: 3px 8px; display: inline-flex; align-items: center; gap: 4px; }
    .state.confirmed { color: var(--ok); background: var(--ok-soft); } .state.cancelled { color: var(--ink-3); background: var(--surface-2); } .state.failed { color: var(--danger); background: var(--danger-soft); }
    .state.open { color: #8a4b08; background: #fff6e8; }
    .card-b { padding: 12px 14px; display: flex; flex-direction: column; gap: 12px; }
    .sum { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 8px 16px; margin: 0; }
    .sum div { display: flex; flex-direction: column; gap: 2px; } .sum dt { color: var(--ink-3); font-size: 12px; } .sum dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; word-break: break-word; }
    .tbl { border: 1px solid var(--line-soft); border-radius: 10px; overflow-x: auto; }
    .tbl table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
    .tbl th { background: var(--grid-head); font-weight: 600; text-align: start; } .tbl th, .tbl td { padding: 6px 10px; border-bottom: 1px solid var(--line-soft); white-space: nowrap; }
    .tbl tr:last-child td { border-bottom: 0; } .tbl .n { font-variant-numeric: tabular-nums; direction: ltr; text-align: right; }
    .tbl tfoot td { font-weight: 700; background: var(--surface-2); }
    .tbl td.acc { white-space: normal; min-width: 130px; }
    details summary { cursor: pointer; color: var(--ink-2); font-size: 13px; font-weight: 600; list-style: none; display: flex; align-items: center; gap: 6px; }
    details summary::-webkit-details-marker { display: none; }
    details[open] summary { margin-bottom: 8px; }
    .note { font-size: 12.5px; color: #8a4b08; background: #fff6e8; border-radius: 8px; padding: 8px 10px; }
    .pass { display: flex; gap: 8px; align-items: center; } .pass .inp { max-width: 240px; }
    .acts { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .acts .hint { color: var(--ink-3); font-size: 12px; margin-inline-start: auto; }
    .btn.go { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn.go:hover:not(:disabled) { background: var(--accent-hover); }
    .btn.go > .icon { color: #d4e1f8; }
    .dl { display: flex; flex-wrap: wrap; gap: 8px; }
    .dlb { display: inline-flex; align-items: center; gap: 10px; border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px 8px 14px; background: var(--surface); cursor: pointer; text-align: start; transition: border-color .12s, background .12s; }
    .dlb:hover { border-color: #9fcfc2; background: #f3f8f6; }
    .dlb .ic { width: 34px; height: 34px; border-radius: 9px; display: grid; place-items: center; color: #fff; font-size: 16px; }
    .dlb .ic.pdf { background: #d9433b; } .dlb .ic.csv { background: #1d7a46; }
    .dlb b { display: block; font-size: 13px; } .dlb small { color: var(--ink-3); font-size: 11.5px; }
    .ask { display: flex; flex-direction: column; gap: 12px; }
    .ask .q { display: flex; flex-direction: column; gap: 8px; }
    .ask .qt { font-weight: 600; font-size: 14px; } .ask .qt small { color: var(--ink-3); font-weight: 400; }
    .opts { display: flex; flex-wrap: wrap; gap: 8px; }
    .opt { display: inline-flex; align-items: center; gap: 8px; text-align: start; border: 1px solid #c3e0d8; background: #fff; color: var(--ink); border-radius: 12px; padding: 8px 14px; cursor: pointer; line-height: 1.45; transition: background .12s, border-color .12s, transform .12s; max-width: 100%; }
    .opt b { font-weight: 600; font-size: 13.5px; display: block; } .opt small { display: block; color: var(--ink-3); font-size: 12px; }
    .opt:hover:not(:disabled) { background: var(--accent-soft); border-color: #6fb3a3; transform: translateY(-1px); }
    .opt.on { background: #d5e9e3; border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
    .opt:disabled { cursor: default; opacity: .55; } .opt.on:disabled { opacity: 1; }
    .opt .box { width: 18px; height: 18px; border-radius: 5px; border: 1.5px solid #6fb3a3; display: grid; place-items: center; color: #fff; font-size: 12px; flex: none; }
    .opt.on .box { background: var(--accent); border-color: var(--accent); }
    .ask .hint { color: var(--ink-3); font-size: 12px; }
    .fix { align-self: flex-start; border: 0; background: none; color: var(--ink-3); font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; padding: 2px 0; opacity: 0; transition: opacity .12s; }
    .a:hover .fix, .fix:focus-visible { opacity: 1; } .fix:hover { color: var(--accent); }
    @media (hover: none) { .fix { opacity: 1; } }
    .xbadge { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--accent); background: var(--accent-soft); border-radius: 6px; padding: 1px 6px; margin-top: 3px; }
    .memo { position: absolute; inset: 0; z-index: 20; display: grid; place-items: center; background: rgba(15, 23, 42, .3); padding: 16px; }
    .panel { width: min(560px, 100%); max-height: 80vh; display: flex; flex-direction: column; background: var(--surface); border-radius: 16px; overflow: hidden; }
    .ph { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--line-soft); } .ph b { flex: 1; }
    .pb { overflow: auto; padding: 8px 16px 16px; } .pb h4 { margin: 14px 0 6px; font-size: 13px; }
    .mi { display: flex; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--line-soft); font-size: 13.5px; } .mi span { flex: 1; }
    .mi small, .pb p { display: block; color: var(--ink-3); font-size: 12px; margin: 4px 0; }
    .snote { align-self: center; color: var(--ink-3); font-size: 12px; background: var(--surface-2); border-radius: 12px; padding: 4px 12px; max-width: 90%; text-align: center; }

    /* composer */
    .composer { flex: none; padding: 8px 20px 14px; }
    .box { max-width: 780px; margin: 0 auto; border: 1px solid var(--line); border-radius: 18px; background: var(--surface); box-shadow: 0 2px 12px rgba(16, 24, 40, .06); padding: 8px; transition: border-color .12s, box-shadow .12s; }
    .box:focus-within { border-color: #9fcfc2; box-shadow: 0 0 0 4px var(--accent-soft), 0 2px 12px rgba(16, 24, 40, .06); }
    .pending { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 4px 8px; }
    .pf { position: relative; display: inline-flex; align-items: center; gap: 6px; height: 40px; padding: 0 30px 0 10px; border-radius: 10px; background: var(--surface-2); border: 1px solid var(--line-soft); font-size: 12.5px; max-width: 230px; }
    .pf img { width: 28px; height: 28px; border-radius: 6px; object-fit: cover; }
    .pf span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .pf.bad { border-color: #f3c9cb; color: var(--danger); background: var(--danger-soft); }
    .pf .x { position: absolute; inset-inline-end: 4px; top: 9px; }
    .pf .spin { width: 14px; height: 14px; border: 2px solid #c3e0d8; border-top-color: var(--accent); border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .row { display: flex; align-items: flex-end; gap: 6px; }
    textarea { flex: 1; border: 0; outline: none; resize: none; background: none; padding: 9px 6px; line-height: 1.6; max-height: 220px; min-height: 40px; font-size: 14.5px; }
    .round { width: 38px; height: 38px; border-radius: 50%; padding: 0; flex: none; }
    .send { background: var(--accent); border: 0; color: #fff; }
    .send:disabled { background: #d4d8e2; opacity: 1; }
    .send > .icon { color: #fff !important; transform: scaleX(-1); }
    .stop { background: var(--ink); border: 0; color: #fff; } .stop > .icon { color: #fff !important; }
    .tools-row { display: flex; align-items: center; gap: 8px; padding: 2px 2px 0; flex-wrap: wrap; }
    .effort { display: inline-flex; background: var(--surface-2); border: 1px solid var(--line-soft); border-radius: 10px; padding: 2px; gap: 2px; }
    .effort button { border: 0; background: none; height: 28px; padding: 0 10px; border-radius: 8px; font-size: 12.5px; color: var(--ink-2); display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
    .effort button:hover, .effort button.on { background: var(--surface); color: var(--accent); }
    .effort button.on { font-weight: 600; box-shadow: 0 1px 3px rgba(16, 24, 40, .12); }
    .effort-hint { color: var(--ink-3); font-size: 11.5px; }
    @media (max-width: 520px) { .effort-hint { display: none; } }
    .fine { max-width: 780px; margin: 6px auto 0; color: var(--ink-3); font-size: 11.5px; text-align: center; }
    .dropzone { position: absolute; inset: 12px; border: 2px dashed #6fb3a3; border-radius: 18px; background: rgba(232, 239, 252, .92); display: none; place-items: center; z-index: 5; color: var(--accent); font-weight: 600; font-size: 16px; pointer-events: none; }
    :host(.drag) .dropzone { display: grid; }
    .dropzone icon { font-size: 30px; display: block; margin: 0 auto 8px; }
    .shade { display: none; }

    @media (max-width: 860px) {
      .hist { position: absolute; inset-block: 0; inset-inline-start: 0; z-index: 10; box-shadow: 0 0 40px rgba(0,0,0,.18); transform: translateX(100%); transition: transform .18s; }
      .hist.show { transform: none; }
      .shade.show { display: block; position: absolute; inset: 0; background: rgba(15, 23, 42, .3); z-index: 9; }
      .menu-btn { display: inline-flex; }
      .ideas { grid-template-columns: 1fr; }
      .col { padding: 16px 16px 8px; } .composer { padding: 6px 12px 10px; }
      .u { max-width: 92%; }
      .tbl .party { display: none; }
      .a { gap: 8px; }
    }
    .party-inline { display: none; color: var(--ink-3); }
    @media (max-width: 860px) { .party-inline { display: inline; } }
    @media (prefers-reduced-motion: reduce) { .hist, .idea, .scroll { transition: none; scroll-behavior: auto; } .caret, .step.running .dot { animation: none; } }
  `],
  template: `
  <aside class="hist" [class.show]="histOn()">
    <div class="brand"><ai-avatar [size]="38" [mood]="globalMood()" /><div><b>{{ name() }}</b><small>المحاسب الذكي</small>@if (expert()) { <div class="xbadge" title="قيّم ردود {{ name() }}؛ تعليماتك وتصحيحاتك تُحفظ فوراً ويطبّقها في كل المنشآت"><icon name="graduation-cap" />وضع الخبير</div> }</div></div>
    <button class="btn new" (click)="newChat()"><icon name="plus" />محادثة جديدة</button>
    <div class="find"><icon name="search" /><input class="inp" placeholder="بحث في المحادثات" [value]="filter()" (input)="filter.set($any($event.target).value)" aria-label="بحث في المحادثات" /></div>
    <div class="list">
      @for (g of groups(); track g.label) {
        <div class="grp">{{ g.label }}</div>
        @for (c of g.items; track c.id) {
          <div class="conv" [class.on]="c.id === convId()" (click)="open(c.id)" role="button" tabindex="0" (keydown.enter)="open(c.id)">
            <span class="t" [title]="c.title">{{ c.title }}</span>
            @if (c.running) { <span class="live" [title]="'يعمل الآن' + (c.queued ? ' — ' + c.queued + ' في الانتظار' : '')"></span> }
            <span class="a">
              <button class="mini" type="button" title="إعادة تسمية" aria-label="إعادة تسمية" (click)="rename($event, c)"><icon name="pencil" /></button>
              <button class="mini" type="button" title="حذف" aria-label="حذف" (click)="remove($event, c)"><icon name="trash" /></button>
            </span>
          </div>
        }
      } @empty { <div class="empty-list">{{ filter() ? 'لا توجد نتائج' : 'محادثاتك تظهر هنا' }}</div> }
    </div>
    <div class="foot">
      @if (credits(); as cr) {
        <div class="meter">
          <div class="row"><span>الرصيد المتاح</span><b>{{ fmt(cr.available) }}</b></div>
          @if (cr.monthly > 0) { <div class="bar"><i [style.width.%]="planPct()"></i></div><small>رصيد الباقة {{ fmt(cr.plan) }} من {{ fmt(cr.monthly) }} شهرياً</small> }
        </div>
      }
      <button class="btn back" (click)="openMemory()"><icon name="brain" />ما يتذكره {{ name() }}</button>
      @if (!embedded()) { <button class="btn back" (click)="close()"><icon name="arrow-right" />العودة إلى النظام</button> }
    </div>
  </aside>
  <div class="shade" [class.show]="histOn()" (click)="histOn.set(false)"></div>

  <section class="main" (dragenter)="onDrag($event, true)" (dragover)="onDrag($event, true)" (dragleave)="onDragLeave($event)" (drop)="onDrop($event)">
    <div class="top">
      <button class="btn icon-only menu-btn" (click)="histOn.set(true)" aria-label="المحادثات"><icon name="menu" /></button>
      <span class="title">{{ title() || name() }}</span>
      @if (convId()) { <button class="btn icon-only" (click)="newChat()" title="محادثة جديدة" aria-label="محادثة جديدة"><icon name="plus" /></button> }
      @if (!embedded()) { <button class="btn icon-only" (click)="close()" title="إغلاق" aria-label="إغلاق"><icon name="x" /></button> }
    </div>

    <div class="scroll" #scroller (scroll)="onScroll()">
      <div class="col">
        @if (!items().length && !loading()) {
          <div class="hello">
            <ai-avatar [size]="72" [mood]="draft() ? 'listen' : 'idle'" />
            <h2>أهلاً، أنا {{ name() }}</h2>
            <p>محاسبك. كلّمني مثل ما تكلم محاسبك: اكتب أو تكلّم، أو أرسل صورة فاتورة. أي شيء أسجله أعرضه عليك قبل ما ينحفظ.</p>
            @if (onboarding() || expert()) { <ai-onboard [name]="name()" [practice]="!onboarding()" (start)="startOnboarding()" (later)="laterOnboarding()" /> }
            <div class="ideas">
              @for (i of ideas(); track i.text) {
                <button class="idea" (click)="useIdea(i.text)"><icon [name]="i.icon" /><span>{{ i.text }}<small>{{ i.hint }}</small></span></button>
              }
            </div>
          </div>
        }
        @if (loading()) { <div class="thinking"><ai-avatar [size]="22" mood="think" />جارٍ فتح المحادثة…</div> }
        @for (m of items(); track $index) {
          @switch (m.role) {
            @case ('user') {
              <div class="u">
                @if (asUser(m).files.length) {
                  <div class="files">
                    @for (f of asUser(m).files; track f.id) {
                      @if (isImage(f.mime)) { <img class="thumb" [src]="fileUrl(f.id)" [alt]="f.name" loading="lazy" /> }
                      @else { <span class="fchip"><icon [name]="iconOf(f.mime)" /><span>{{ f.name }}</span></span> }
                    }
                  </div>
                }
                @if (asUser(m).text) { <div class="bubble">{{ asUser(m).text }}</div> }
              </div>
            }
            @case ('note') { <div class="snote">{{ noteText(m.text) }}</div> }
            @default {
              @let a = asAi(m);
              <div class="a">
                <ai-avatar [size]="32" [mood]="isLast(a) ? moodOf(a) : 'rest'" />
                <div class="body">
                  @if (a.plan; as pl) { <ai-plan [plan]="pl" /> }
                  @if (a.tools.length) {
                    <div class="steps">
                      @for (t of shownTools(a); track t.id) { <span class="step" [class]="t.state"><span class="dot"></span>{{ t.label }}</span> }
                      @if (a.tools.length > 4 && !a.open) { <button class="more" (click)="a.open = true; touch()">+{{ a.tools.length - 4 }} خطوات</button> }
                    </div>
                  }
                  @if (a.text) { <div class="md" [innerHTML]="render(a.text)"></div> }
                  @if (a.streaming && !a.text && !runningTool(a)) { <div class="thinking">يفكّر<span class="caret"></span></div> }
                  @if (a.streaming && a.text) { <span class="caret" style="margin-top:-6px"></span> }
                  @for (c of a.cards; track c.id) {
                    <div class="card" [class.open]="c.state === 'open'">
                      <div class="card-h">
                        <icon name="clipboard-check" /><b>{{ c.title }}</b><span class="tag">{{ c.area }}</span><span class="sp"></span>
                        <span class="state" [class]="c.state">{{ stateLabel(c) }}</span>
                      </div>
                      <div class="card-b">
                        @if (c.summary.length) { <dl class="sum">@for (s of c.summary; track s.label) { <div><dt>{{ s.label }}</dt><dd>{{ s.value }}</dd></div> }</dl> }
                        @if (c.lines?.rows?.length) {
                          <div class="tbl"><table><thead><tr>@for (h of c.lines!.head; track h) { <th>{{ h }}</th> }</tr></thead>
                            <tbody>@for (r of c.lines!.rows; track $index) { <tr>@for (v of r; track $index) { <td [class.n]="isNum(v)">{{ v }}</td> }</tr> }</tbody></table></div>
                        }
                        @if (c.journal.length) {
                          <details>
                            <summary><icon name="book-open" />تفاصيل للمحاسب: القيد ({{ c.journal.length }} سطور)</summary>
                            <div class="tbl"><table>
                              <thead><tr><th>الحساب</th><th class="party">الطرف</th><th class="n">مدين</th><th class="n">دائن</th></tr></thead>
                              <tbody>@for (j of c.journal; track $index) { <tr><td class="acc">{{ j.account }} — {{ j.name }}@if (j.party) { <span class="party-inline"> · {{ j.party }}</span> }</td><td class="party">{{ j.party ?? '' }}</td><td class="n">{{ j.debit ? fm(j.debit) : '' }}</td><td class="n">{{ j.credit ? fm(j.credit) : '' }}</td></tr> }</tbody>
                              <tfoot><tr><td>الإجمالي</td><td class="party"></td><td class="n">{{ fm(total(c, 'debit')) }}</td><td class="n">{{ fm(total(c, 'credit')) }}</td></tr></tfoot>
                            </table></div>
                          </details>
                        }
                        @if (c.note && c.state === 'open') { <div class="note">{{ c.note }}</div> }
                        @if (c.error) { <div class="err"><icon name="alert" />{{ c.error }}</div> }
                        @switch (c.state) {
                          @case ('open') {
                            @if (c.password) { <div class="pass"><input class="inp" type="password" placeholder="كلمة مرورك" autocomplete="current-password" (input)="c.pw = $any($event.target).value" (keydown.enter)="confirm(c, c.pw ?? '')" /></div> }
                            <div class="acts">
                              <button class="btn go" (click)="confirm(c, c.pw ?? '')"><icon name="check" />تأكيد وحفظ</button>
                              <button class="btn" (click)="reject(c)">إلغاء</button>
                              <span class="hint">لن يُحفظ شيء قبل تأكيدك — اضغط تأكيد، أو قل للمساعد: احفظها</span>
                            </div>
                          }
                          @case ('busy') { <div class="thinking"><ai-avatar [size]="20" mood="work" />جارٍ الحفظ…</div> }
                          @case ('confirmed') {
                            @if (c.result?.downloads?.length) {
                              <div class="dl">@for (d of c.result.downloads; track d.url) {
                                <button class="dlb" (click)="download(d)"><span class="ic" [class]="d.kind"><icon [name]="d.kind === 'pdf' ? 'file-text' : 'table'" /></span><span><b>{{ d.label }}</b><small>{{ d.kind === 'pdf' ? 'ملف PDF — اضغط للفتح' : 'ملف Excel (CSV)' }}</small></span><icon name="download" /></button>
                              }</div>
                            }
                          }
                        }
                      </div>
                    </div>
                  }
                  @if (a.downloads.length) {
                    <div class="dl">
                      @for (d of a.downloads; track d.url) {
                        <button class="dlb" (click)="download(d)"><span class="ic" [class]="d.kind"><icon [name]="d.kind === 'pdf' ? 'file-text' : 'table'" /></span><span><b>{{ d.label }}</b><small>{{ d.kind === 'pdf' ? 'ملف PDF — اضغط للفتح' : 'ملف Excel (CSV) — اضغط للتنزيل' }}</small></span><icon name="download" /></button>
                      }
                    </div>
                  }
                  @if (a.choices?.length) {
                    @let live = isLast(a) && !busy();
                    <div class="ask" [class.done]="!live">
                      @for (q of a.choices; track $index; let qi = $index) {
                        <div class="q">
                          @if (q.question) { <div class="qt">{{ q.question }}@if (q.multi) { <small> — يمكن اختيار أكثر من خيار</small> }</div> }
                          <div class="opts">
                            @for (o of q.options; track o.label) {
                              <button class="opt" [class.on]="isPicked(a, qi, o.label)" [disabled]="!live" (click)="choose(a, qi, o.label)" [attr.aria-pressed]="isPicked(a, qi, o.label)">
                                @if (q.multi) { <span class="box">@if (isPicked(a, qi, o.label)) { <icon name="check" /> }</span> }
                                <span><b>{{ o.label }}</b>@if (o.description) { <small>{{ o.description }}</small> }</span>
                              </button>
                            }
                          </div>
                        </div>
                      }
                      @if (live && needsSubmit(a)) {
                        <div class="acts"><button class="btn go" [disabled]="!allAnswered(a)" (click)="answer(a)"><icon name="send" />إرسال الإجابة</button>
                          <span class="hint">أو اكتب إجابتك بنفسك في الأسفل</span></div>
                      } @else if (live) { <span class="hint">اختر خياراً، أو اكتب إجابة أخرى في الأسفل</span> }
                    </div>
                  }
                  @if (a.error) { <div class="err"><icon name="alert" />{{ a.error }}</div> }
                  @if (!a.streaming && a.text && !busy()) {
                    @if (expert() && convId()) { <ai-feedback [conversationId]="convId()!" [item]="replyIndex(a)" [name]="name()" /> }
                    @else { <button class="fix" type="button" (click)="correct()"><icon name="pencil" />صحّح هذا الرد</button> }
                  }
                </div>
              </div>
            }
          }
        }
        @if (queue().length) { <ai-queue [queue]="queue()" [name]="name()" [fileUrl]="fileUrl" (cancel)="unqueue($event)" /> }
      </div>
    </div>

    <div class="composer">
      <div class="box">
        @if (uploads().length) {
          <div class="pending">
            @for (u of uploads(); track u.key) {
              <span class="pf" [class.bad]="!!u.error" [title]="u.error ?? u.name">
                @if (u.preview) { <img [src]="u.preview" alt="" /> } @else if (!u.id && !u.error) { <span class="spin"></span> } @else { <icon [name]="iconOf(u.mime)" /> }
                <span>{{ u.error ?? u.name }}</span>
                <button class="mini x" type="button" (click)="dropUpload(u)" aria-label="إزالة"><icon name="x" /></button>
              </span>
            }
          </div>
        }
        <div class="row">
          <button class="btn round" type="button" (click)="picker.click()" title="إرفاق ملف أو صورة" aria-label="إرفاق ملف"><icon name="paperclip" /></button>
          <input #picker type="file" multiple hidden [accept]="accept()" (change)="pick($any($event.target))" />
          <ai-mic (began)="spoken = draft().trim()" (heard)="onHeard($event)" />
          <textarea #box rows="1" [placeholder]="'اكتب أو تكلّم: وش تبي من ' + name() + '؟'" [value]="draft()" (input)="onInput($any($event.target))" (keydown)="onKeydown($event)" (paste)="onPaste($event)" aria-label="الرسالة"></textarea>
          @if (busy()) { <button class="btn round stop" (click)="stop()" title="إيقاف — تعود الرسائل المنتظرة إلى خانة الكتابة" aria-label="إيقاف"><icon name="x" /></button> }
          <button class="btn round send" [disabled]="!canSend()" (click)="send()" [title]="busy() ? 'إرسال — يضيفها إلى ما يعمل عليه' : 'إرسال'" aria-label="إرسال"><icon name="send" /></button>
        </div>
        <div class="tools-row">
          <div class="effort" role="radiogroup" aria-label="مستوى التفكير">
            @for (e of EFFORTS; track e.id) {
              <button type="button" role="radio" [class.on]="effort() === e.id" [attr.aria-checked]="effort() === e.id" [title]="e.hint" (click)="setEffort(e.id)"><icon [name]="e.icon" />{{ e.label }}</button>
            }
          </div>
          <span class="effort-hint">{{ busy() ? name() + ' يعمل — ما ترسله الآن يقرؤه في خطوته التالية أو بعد رده، ويكمل حتى لو أغلقت الصفحة' : effortHint() }}</span>
        </div>
      </div>
      <div class="fine">{{ name() }} يعمل بصلاحياتك فقط، ولا يحفظ أي عملية قبل تأكيدك. راجع الأرقام قبل التأكيد.</div>
    </div>
    <div class="dropzone"><div><icon name="upload" />أفلت الملفات هنا</div></div>
    @if (memory(); as mm) {
      <div class="memo" (click)="memory.set(null)">
        <div class="panel" role="dialog" aria-modal="true" [attr.aria-label]="'ما يتذكره ' + name()" (click)="$event.stopPropagation()">
          <div class="ph"><icon name="brain" /><b>ما يتذكره {{ name() }}</b><button class="mini" (click)="memory.set(null)" aria-label="إغلاق"><icon name="x" /></button></div>
          <div class="pb">
            <p>يتعلم {{ name() }} من محادثاتك طريقتك في العمل حتى لا يسألك عن الشيء نفسه كل مرة. احذف ما ليس صحيحاً، أو قل له في المحادثة: "انسَ…" أو "تذكّر أن…".</p>
            <h4>عنك</h4>
            @for (m of memOf(mm, 'user'); track m.id) {
              <div class="mi"><span>{{ m.text }}<small>{{ m.updated_at.slice(0, 10) }}</small></span><button class="mini" (click)="forget(m)" title="حذف" aria-label="حذف"><icon name="trash" /></button></div>
            } @empty { <p>لا شيء بعد.</p> }
            <h4>عن طريقة عمل المنشأة <small style="font-weight:400">— يراها كل من يستخدم {{ name() }} في المنشأة</small></h4>
            @for (m of memOf(mm, 'company'); track m.id) {
              <div class="mi"><span>{{ m.text }}<small>{{ m.updated_at.slice(0, 10) }}{{ m.by ? ' · من محادثة ' + m.by : '' }}</small></span>
                @if (memCanEditCompany()) { <button class="mini" (click)="forget(m)" title="حذف" aria-label="حذف"><icon name="trash" /></button> }</div>
            } @empty { <p>لا شيء بعد.</p> }
          </div>
        </div>
      </div>
    }
  </section>

  `,
})
export class AiAssistant {
  api = inject(Api); auth = inject(Auth); ui = inject(Ui); tabs = inject(Tabs);
  embedded = input(false);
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
  histOn = signal(false);
  dragging = signal(false);
  filter = signal('');
  uploads = signal<Upload[]>([]);
  credits = signal<{ available: number; plan: number; extra: number; monthly: number } | null>(null);
  expert = signal(false);
  onboarding = signal(false);
  spoken = ''; // what was in the box when the person started talking
  EFFORTS = EFFORTS;
  effort = signal<Effort>('high');
  effortHint = computed(() => EFFORTS.find((e) => e.id === this.effort())?.hint ?? '');
  memory = signal<MemoryRow[] | null>(null);
  memCanEditCompany = signal(false);
  accept = signal('');
  maxMb = 10;
  queue = signal<Job[]>([]);
  private sub: AbortController | null = null; // watching the open chat; leaving it never stops the chat
  private cur: AiItem | null = null; // the reply being written now
  private retries = 0;
  private awaiting = new Set<string>(); // messages sent that this page has not yet seen start or wait
  private stick = true;
  private dragDepth = 0;
  fm = (v: string | number) => money(Number(v));
  render = markdown;

  ideas = computed(() => {
    const owner = this.auth.isOwner();
    return [
      { icon: 'chart-column', text: 'وش الوضع اليوم؟', hint: 'المبيعات والكاش ومن تأخر في السداد' },
      { icon: 'file-text', text: 'بعت لعميل عام 10 متر كاش', hint: 'أجهّز الفاتورة وأعرضها عليك قبل الحفظ' },
      { icon: 'wallet', text: 'دفعت الكهرباء 450 من الدرج', hint: 'أسجلها مصروف بعد ما توافق' },
      owner ? { icon: 'trending-up', text: 'كم ربحت هذا الشهر؟', hint: 'بكلام بسيط ومقارنة بالشهر الماضي' }
        : { icon: 'users', text: 'مين عليه فلوس لنا؟', hint: 'الزبائن المتأخرين في السداد' },
    ];
  });
  groups = computed(() => {
    const q = this.filter().trim();
    const list = this.convs().filter((c) => !q || c.title.includes(q));
    const day = 86_400_000, now = new Date(); now.setHours(0, 0, 0, 0);
    const buckets: { label: string; items: Conv[] }[] = [{ label: 'اليوم', items: [] }, { label: 'أمس', items: [] }, { label: 'آخر 7 أيام', items: [] }, { label: 'أقدم', items: [] }];
    for (const c of list) {
      const t = new Date(c.updated_at).getTime();
      buckets[t >= now.getTime() ? 0 : t >= now.getTime() - day ? 1 : t >= now.getTime() - 7 * day ? 2 : 3].items.push(c);
    }
    return buckets.filter((b) => b.items.length);
  });
  planPct = computed(() => { const c = this.credits(); return c && c.monthly ? Math.max(0, Math.min(100, (c.plan / c.monthly) * 100)) : 0; });
  canSend = computed(() => !this.sending() && (!!this.draft().trim() || this.readyFiles().length > 0) && !this.uploads().some((u) => !u.id && !u.error));
  readyFiles = computed(() => this.uploads().filter((u) => u.id));

  constructor() {
    void this.loadStatus();
    void this.loadList();
    // the address names the chat: follow it (back/forward, a refresh, a click in the history)
    effect(() => {
      const target = this.embedded() ? null : this.tabs.assistant();
      untracked(() => {
        if (target === null || target === undefined) return;
        if (target === '') { if (this.convId()) this.reset(); return; }
        if (target !== this.convId()) void this.load(target);
      });
    });
    // the embedded page has no address of its own: it opens where the person left off
    queueMicrotask(() => { if (this.embedded() && this.tabs.lastChat()) void this.load(this.tabs.lastChat()); });
    effect(() => { const id = this.convId(); if (id) untracked(() => this.tabs.setLastChat(id)); });
    // chats working in the background show in the list until they finish
    const poll = setInterval(() => { if (this.convs().some((c) => c.running)) void this.loadList(); }, 4000);
    inject(DestroyRef).onDestroy(() => { clearInterval(poll); this.sub?.abort(); });
  }

  // ---------------------------------------------------------------- data
  async loadStatus() {
    const s = await this.api.get('/ai/status', undefined, { quiet: true }).catch(() => null);
    if (!s) return;
    this.credits.set(s.credits);
    this.expert.set(!!s.expert);
    this.onboarding.set(!!s.onboarding);
    if (s.effort) this.effort.set(s.effort);
    this.maxMb = s.max_file_mb ?? 10;
    this.accept.set((s.accepted ?? []).map((x: string) => '.' + x).join(','));
  }
  async loadList() { this.convs.set(await this.api.get('/ai/conversations', undefined, { quiet: true }).catch(() => [])); }
  load(id: string) {
    this.loading.set(true); this.items.set([]); this.queue.set([]); this.convId.set(id); this.histOn.set(false);
    void this.watch(id);
  }
  // Watch the chat: it arrives as stored, then the reply being written (from its start), then the queue in turn.
  private async watch(id: string) {
    this.sub?.abort();
    const sub = this.sub = new AbortController();
    try {
      await watchChat(this.api, id, (e) => { if (this.sub === sub) this.onEvent(e); }, sub.signal);
      this.retries = 0;
    } catch (e: any) {
      if (sub.signal.aborted) return;
      if (e instanceof ApiError && e.status === 404) { this.tabs.setLastChat(null); this.reset(); this.go(''); return; }
      // the connection dropped, not the chat: it is still working on the server, so watch it again
      if (this.cur) { this.cur.streaming = false; this.cur = null; }
      if (this.retries++ < 5) { setTimeout(() => { if (this.sub === sub && this.convId() === id) void this.watch(id); }, 1500); return; }
      this.ui.toast('انقطع الاتصال بالمساعد — أعد فتح المحادثة', 'bad');
    } finally {
      if (this.sub === sub && !sub.signal.aborted) { this.loading.set(false); }
    }
  }
  private unwatch() { this.sub?.abort(); this.sub = null; this.cur = null; this.busy.set(false); this.queue.set([]); this.retries = 0; }
  private reset() { this.unwatch(); this.items.set([]); this.convId.set(null); this.title.set(''); this.uploads.set([]); }
  private go(id: string) { if (!this.embedded()) void this.tabs.go(id ? `/assistant/${id}` : '/assistant'); }

  // Opening another chat, or a new one, leaves this one working in the background.
  newChat() { this.reset(); this.tabs.setLastChat(null); this.go(''); this.histOn.set(false); queueMicrotask(() => this.boxEl()?.nativeElement.focus()); }
  open(id: string) { if (this.embedded()) this.load(id); else this.go(id); }
  close() { const last = this.tabs.active(); this.tabs.go(last ? last.url : '/'); }

  async rename(e: MouseEvent, c: Conv) {
    e.stopPropagation();
    const t = await this.ui.prompt('إعادة تسمية المحادثة', '', 'العنوان', 'حفظ', { value: c.title, required: true });
    if (!t) return;
    await this.api.patch(`/ai/conversations/${c.id}`, { title: t });
    if (c.id === this.convId()) this.title.set(t);
    await this.loadList();
  }
  async remove(e: MouseEvent, c: Conv) {
    e.stopPropagation();
    if (!(await this.ui.confirm('حذف المحادثة', `ستُحذف "${c.title}" وملفاتها المرفقة. ما حُفظ في النظام يبقى كما هو.`, 'حذف', true))) return;
    await this.api.del(`/ai/conversations/${c.id}`);
    if (c.id === this.convId()) this.newChat();
    await this.loadList();
  }

  // ---------------------------------------------------------------- sending
  // getting to know a new company: the owner starts it (or leaves it for later); an expert rehearses it
  startOnboarding() { this.draft.set('يلا نبدأ، تعرّف على شغلي'); void this.send(); }
  async laterOnboarding() { await this.api.post('/ai/onboarding', { done: true }, { quiet: true }).catch(() => null); this.onboarding.set(false); }
  // speech arrives as the person talks: it is added after whatever they had typed before
  onHeard(text: string) {
    this.draft.set([this.spoken, text].filter(Boolean).join(' '));
    const el = this.boxEl()?.nativeElement; if (el) this.autosize(el);
  }
  useIdea(text: string) { this.draft.set(text); queueMicrotask(() => { const el = this.boxEl()?.nativeElement; if (el) { el.focus(); this.autosize(el); } }); }
  onInput(el: HTMLTextAreaElement) { this.draft.set(el.value); this.autosize(el); }
  private autosize(el: HTMLTextAreaElement) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 220) + 'px'; }
  onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (this.canSend()) void this.send(); }
  }

  // A message joins the chat's queue on the server: it runs now, or after the reply being written.
  async send() {
    const text = this.draft().trim() || (this.readyFiles().length ? 'اطّلع على المرفقات' : '');
    if (!text || !this.canSend()) return;
    const files = this.readyFiles(), draft = this.draft();
    this.draft.set(''); this.uploads.set([]);
    const el = this.boxEl()?.nativeElement; if (el) { el.value = ''; this.autosize(el); }
    this.sending.set(true); this.stick = true;
    try {
      const r = await this.api.post('/ai/chat', { conversation_id: this.convId() ?? undefined, message: text, file_ids: files.map((f) => f.id), effort: this.effort(), detach: true }, { quiet: true });
      if (r.conversation_id !== this.convId()) { this.convId.set(r.conversation_id); this.go(r.conversation_id); }
      this.awaiting.add(r.job.id);
      if (!this.sub) void this.watch(r.conversation_id);
      void this.loadList();
    } catch (e: any) {
      // nothing was sent: the message goes back where it was typed
      this.draft.set(draft); this.uploads.set(files);
      if (el) { el.value = draft; this.autosize(el); }
      this.ui.toast(e instanceof ApiError ? e.message : 'تعذّر الاتصال بالمساعد — حاول مرة أخرى', 'bad');
    } finally { this.sending.set(false); }
  }
  private begin(job: Job) {
    const ai: AiItem = { role: 'assistant', text: '', tools: [], cards: [], downloads: [], streaming: true };
    this.items.update((x) => [...x, { role: 'user', text: job.text, files: job.files }, ai]);
    this.cur = ai; this.busy.set(true);
  }
  private onEvent(e: ChatEvent) {
    if (e.type === 'sync') {
      this.title.set(e.title ?? '');
      this.items.set(e.items.map((i: any) => (i.role === 'assistant' ? { ...i, tools: i.tools.map((t: any) => ({ ...t, state: t.ok ? 'done' : 'error' })) } : i)));
      this.queue.set(e.queue); this.cur = null; this.busy.set(false); this.loading.set(false); this.awaiting.clear();
      if (e.running) this.begin(e.running);
      this.scroll(true); return;
    }
    if (e.type === 'run') { this.awaiting.delete(e.job.id); this.begin(e.job); this.scroll(true); return; }
    if (e.type === 'queue') { for (const j of e.queue) this.awaiting.delete(j.id); this.queue.set(e.queue); this.scroll(); return; }
    // a message sent meanwhile joined the running reply: it shows where it was read, and the reply goes on below it
    if (e.type === 'joined') {
      this.awaiting.delete(e.job.id);
      this.queue.update((q) => q.filter((j) => j.id !== e.job.id));
      if (this.cur) this.cur.streaming = false;
      this.begin(e.job); this.scroll(true); return;
    }
    if (e.type === 'idle') {
      this.busy.set(false); this.cur = null; this.sub = null; void this.loadList();
      // a message sent just as the chat finished started a new run this page is not watching yet
      const id = this.convId();
      if (this.awaiting.size && id) void this.watch(id);
      return;
    }
    // the agent saved a card at the person's word (it may sit on an earlier reply): mark it as their click would
    if (e.type === 'card_state') {
      let fresh = false;
      for (const m of this.items()) if (m.role === 'assistant') for (const c of (m as AiItem).cards) if (c.id === e.card.id && c.state !== e.card.state) { fresh = true; c.state = e.card.state; c.result = e.card.result; c.error = undefined; }
      if (fresh) this.ui.toast(`تم الحفظ${e.card.result?.number ? ' — رقم ' + e.card.result.number : ''}`, 'ok');
      void this.loadStatus();
      this.touch(); return;
    }
    const ai = this.cur;
    if (!ai) return;
    switch (e.type) {
      case 'start': break;
      case 'text': ai.text += e.delta; break;
      case 'tool': {
        const t = ai.tools.find((x) => x.id === e.id);
        if (t) t.state = e.state; else ai.tools.push({ id: e.id, label: e.label, state: e.state });
        break;
      }
      case 'card': ai.cards.push({ ...e.card, state: 'open' }); break;
      case 'download': ai.downloads.push(e.download); break;
      case 'choices': ai.choices = e.choices; ai.picked = e.choices.map(() => []); break;
      case 'plan': ai.plan = e.plan; break;
      case 'error': ai.error = e.message; break;
      case 'done':
        ai.streaming = false; this.cur = null;
        if (e.credits) { this.credits.set(e.credits as any); this.auth.setCredits(e.credits.available); }
        void this.loadList().then(() => { if (!this.title()) this.title.set(this.convs().find((c) => c.id === this.convId())?.title ?? ''); });
        break;
    }
    this.touch(); this.scroll();
  }
  // Stop the reply where it is; the messages still waiting come back to the composer so nothing typed is lost.
  async stop() {
    const id = this.convId();
    if (!id) return;
    const r = await this.api.post(`/ai/conversations/${id}/stop`, {}, { quiet: true }).catch(() => null);
    const back: Job[] = r?.queue ?? [];
    if (!back.length) return;
    const text = [this.draft().trim(), ...back.map((j) => j.text)].filter(Boolean).join('\n\n');
    this.draft.set(text);
    this.uploads.update((x) => [...x, ...back.flatMap((j) => j.files.map((f) => ({ key: f.id, name: f.name, mime: f.mime, size: 0, id: f.id })))]);
    queueMicrotask(() => { const el = this.boxEl()?.nativeElement; if (el) { el.value = text; this.autosize(el); el.focus(); } });
  }
  async unqueue(job: Job) {
    const id = this.convId();
    if (!id) return;
    await this.api.del(`/ai/conversations/${id}/queue/${job.id}`).catch(() => {});
    this.queue.update((q) => q.filter((j) => j.id !== job.id));
  }

  setEffort(e: Effort) {
    if (e === this.effort()) return;
    this.effort.set(e);
    void this.api.patch('/ai/preferences', { effort: e }).catch(() => {});
  }

  // ---------------------------------------------------------------- memory and corrections
  async openMemory() {
    const r = await this.api.get('/ai/memories');
    this.memCanEditCompany.set(!!r.can_edit_company); this.expert.set(!!r.expert);
    this.memory.set(r.items); this.histOn.set(false);
  }
  // which of the assistant's replies this is, as the server counts them for feedback
  replyIndex = (a: AiItem) => this.items().filter((m) => m.role === 'assistant').indexOf(a);
  memOf = (rows: MemoryRow[], about: 'user' | 'company') => rows.filter((m) => m.about === about);
  async forget(m: MemoryRow) {
    await this.api.del(`/ai/memories/${m.id}`);
    this.memory.update((x) => x && x.filter((y) => y.id !== m.id));
  }
  // a correction is an ordinary message: the agent keeps it as the person's own way (experts rate replies instead)
  correct() {
    this.draft.set('تصحيح: ');
    queueMicrotask(() => { const el = this.boxEl()?.nativeElement; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); this.autosize(el); } });
  }

  // ---------------------------------------------------------------- the face's mood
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

  // ---------------------------------------------------------------- choices (questions shown as buttons)
  isLast(a: AiItem) { return this.items()[this.items().length - 1] === a; }
  // one single-choice question answers on click; several questions, or several picks, wait for the send button
  needsSubmit(a: AiItem) { return (a.choices?.length ?? 0) > 1 || !!a.choices?.some((q) => q.multi); }
  isPicked(a: AiItem, qi: number, label: string) { return !!a.picked?.[qi]?.includes(label); }
  allAnswered(a: AiItem) { return !!a.choices?.every((_, i) => (a.picked?.[i]?.length ?? 0) > 0); }
  choose(a: AiItem, qi: number, label: string) {
    if (!this.isLast(a) || this.busy()) return;
    a.picked ??= a.choices!.map(() => []);
    const q = a.choices![qi];
    const cur = a.picked[qi];
    a.picked[qi] = q.multi ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label];
    this.touch();
    if (!this.needsSubmit(a)) this.answer(a);
  }
  answer(a: AiItem) {
    if (!a.choices || !this.allAnswered(a)) return;
    const text = a.choices.length === 1 ? a.picked![0].join('، ')
      : a.choices.map((q, i) => `${q.question}: ${a.picked![i].join('، ')}`).join('\n');
    this.draft.set(text);
    void this.send();
  }

  // ---------------------------------------------------------------- confirmation cards
  async confirm(c: CardView, password: string) {
    if (c.password && !password) { this.ui.toast('أدخل كلمة مرورك لتأكيد هذا الإجراء', 'bad'); return; }
    c.state = 'busy'; c.error = undefined; this.touch();
    try {
      const r = await this.api.post(`/ai/confirm/${c.id}`, c.password ? { password } : {}, { quiet: true });
      c.state = 'confirmed'; c.result = { ...r.result, downloads: r.downloads };
      const owner = this.items().find((m): m is AiItem => m.role === 'assistant' && (m as AiItem).cards.includes(c));
      if (owner) { owner.happy = true; setTimeout(() => { owner.happy = false; this.touch(); }, 1800); }
      this.ui.toast(`تم الحفظ${r.result?.number ? ' — رقم ' + r.result.number : ''}${r.readback ? ' — ' + (r.readback.split('. ').pop() ?? '') : ''}`, 'ok');
      void this.loadStatus();
      // the task has more steps: the agent carries on by itself instead of waiting for "كمّل"
      if (r.resume && !this.busy()) void this.resume();
    } catch (e: any) {
      const gone = e instanceof ApiError && (e.status === 410 || e.status === 409);
      if (e instanceof ApiError && e.status === 401 && c.password) { c.state = 'open'; c.error = e.message; }
      else { c.state = gone || (e instanceof ApiError && e.status >= 400) ? 'failed' : 'open'; c.error = e?.message ?? 'تعذّر الحفظ'; }
    }
    this.touch();
  }
  private async resume() {
    const id = this.convId();
    if (!id) return;
    try {
      const r = await this.api.post('/ai/chat', { conversation_id: id, message: 'تم التأكيد — كمّل الخطوة التالية', file_ids: [], effort: this.effort(), detach: true }, { quiet: true });
      this.awaiting.add(r.job.id);
      if (!this.sub) void this.watch(r.conversation_id);
    } catch { /* the person can still type "كمّل" */ }
  }
  async reject(c: CardView) {
    await this.api.post(`/ai/reject/${c.id}`, {}, { quiet: true }).catch(() => {});
    c.state = 'cancelled'; this.touch();
  }
  stateLabel(c: Card) {
    return { open: 'بانتظار تأكيدك', busy: 'جارٍ الحفظ', confirmed: `تم الحفظ${c.result?.number ? ' — رقم ' + c.result.number : ''}`, cancelled: 'أُلغيت', failed: 'لم تُحفظ' }[c.state ?? 'open'];
  }
  total(c: Card, side: 'debit' | 'credit') {
    return c.journal.reduce((s, j) => s + (Number(j[side]) || 0), 0).toFixed(2);
  }
  async download(d: Download) {
    try { await openBinary(this.api, d.url, d.kind === 'csv' ? `${d.label}.csv` : undefined); }
    catch (e: any) { this.ui.toast(e?.message ?? 'تعذّر فتح الملف', 'bad'); }
  }

  // ---------------------------------------------------------------- files
  pick(input: HTMLInputElement) { if (input.files) void this.addFiles([...input.files]); input.value = ''; }
  onPaste(e: ClipboardEvent) {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length) { e.preventDefault(); void this.addFiles(files); }
  }
  onDrag(e: DragEvent, on: boolean) {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    if (e.type === 'dragenter') this.dragDepth++;
    this.dragging.set(on);
  }
  onDragLeave(e: DragEvent) { if (--this.dragDepth <= 0) { this.dragDepth = 0; this.dragging.set(false); } }
  onDrop(e: DragEvent) {
    e.preventDefault(); this.dragDepth = 0; this.dragging.set(false);
    if (e.dataTransfer?.files?.length) void this.addFiles([...e.dataTransfer.files]);
  }
  async addFiles(files: File[]) {
    const allowed = this.accept().split(',').filter(Boolean);
    for (const f of files.slice(0, 10 - this.uploads().length)) {
      const key = Math.random().toString(36).slice(2);
      const ext = '.' + (f.name.split('.').pop() ?? '').toLowerCase();
      const u: Upload = { key, name: f.name, mime: f.type, size: f.size, preview: IMAGE.test(f.type) ? URL.createObjectURL(f) : undefined };
      if (allowed.length && !allowed.includes(ext)) u.error = 'نوع غير مدعوم';
      else if (f.size > this.maxMb * 1024 * 1024) u.error = `أكبر من ${this.maxMb} ميجابايت`;
      this.uploads.update((x) => [...x, u]);
      if (u.error) continue;
      try {
        const r = await this.api.post('/ai/files', { name: f.name, data: await toBase64(f) }, { quiet: true });
        u.id = r.id; u.mime = r.mime;
      } catch (e: any) { u.error = e?.message ?? 'تعذّر الرفع'; }
      this.uploads.update((x) => [...x]);
    }
  }
  dropUpload(u: Upload) { if (u.preview) URL.revokeObjectURL(u.preview); this.uploads.update((x) => x.filter((y) => y !== u)); }

  // ---------------------------------------------------------------- view helpers
  asUser = (m: Item) => m as UserItem;
  asAi = (m: Item) => m as AiItem;
  isImage = (mime: string) => IMAGE.test(mime);
  iconOf = ICON_OF;
  isNum = (v: string) => /^[-−+]?[\d,.]+$/.test(v ?? '');
  fmt = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 2 }));
  noteText = (t: string) => t.replace(/^\[ملاحظة من النظام\]\s*/, '');
  fileUrl = (id: string) => `/api/ai/files/${id}?company=${this.api.companyId}`;
  shownTools = (a: AiItem) => (a.open || a.tools.length <= 4 ? a.tools : a.tools.slice(-4));
  runningTool = (a: AiItem) => a.tools.some((t) => t.state === 'running');
  touch() { this.items.update((x) => [...x]); }
  onScroll() {
    const el = this.scroller()?.nativeElement;
    if (el) this.stick = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }
  private scroll(force = false) {
    if (!force && !this.stick) return;
    requestAnimationFrame(() => { const el = this.scroller()?.nativeElement; if (el) el.scrollTop = el.scrollHeight; });
  }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent) {
    if (this.embedded() || this.ui.confirmState()) return;
    if (e.key === 'Escape' && this.memory()) { this.memory.set(null); e.preventDefault(); return; }
    if (e.key === 'Escape') { if (this.histOn()) this.histOn.set(false); else this.close(); e.preventDefault(); }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); this.newChat(); }
  }
}
