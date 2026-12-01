import { Component, ElementRef, HostListener, OnDestroy, OnInit, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { NgComponentOutlet } from '@angular/common';
import { Auth } from '../core/auth';
import { Api } from '../core/api';
import { Lookups } from '../core/lookups';
import { Ui } from '../core/ui';
import { Icon } from '../core/icon';
import { shipmentsUrl } from '../core/urls';
import { money, today, hijri } from '../core/fmt';
import { Tabs } from './tabs';
import { NAV, type NavLink, type NavSection } from './menus';
import { resolve } from './routes';
import { AiAssistant } from '../ai/assistant';
import { AiAvatar } from '../ai/avatar';

type Quick = { label: string; icon: string; url: string };
type PageHit = { label: string; section: string; icon?: string; url: string; badge?: string; action?: string };

const norm = (s: string) => s.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[\u064B-\u0652]/g, '');

@Component({
  selector: 'app-shell',
  imports: [NgComponentOutlet, AiAssistant, AiAvatar, Icon],
  styles: [`
    :host { --side: #fafafa; --side-ink: #2b2b2b; --side-muted: #8a8a8a; --side-line: #e6e6e6; --side-hover: #f0f0f0; --side-sub: #f3f3f3; --side-gold: var(--ink); --side-active: var(--accent-soft); --side-bar: var(--brand);
      display: flex; height: 100vh; height: 100dvh; background: var(--bg); }
    .side { width: 296px; flex: 0 0 296px; background: var(--side); border-inline-end: 1px solid var(--side-line); color: var(--side-ink); display: flex; flex-direction: column; min-height: 0; }
    .brand { padding: 18px 18px 10px; display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 20px; color: var(--ink); }
    .logo { width: 32px; height: 32px; flex: none; }
    .brand .wm { display: block; height: 17px; width: auto; margin: 2px 0 4px; }
    .brand div { min-width: 0; }
    .brand small { display: block; font-size: 11px; font-weight: 500; color: var(--side-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .create-wrap { position: relative; padding: 8px 14px 12px; }
    .create { width: 100%; height: 40px; border: 0; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 700; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; transition: transform .12s, box-shadow .12s; }
    .create:hover { background: var(--accent-hover); box-shadow: 0 6px 16px rgba(0,0,0,.18); transform: translateY(-1px); }
    .create:focus-visible, .side a:focus-visible, .side button:focus-visible { outline: 2px solid var(--side-bar); outline-offset: 2px; }
    .create-menu { position: absolute; z-index: 5; inset-inline: 14px; top: 54px; background: var(--panel); color: var(--ink); border-radius: 12px; box-shadow: var(--shadow); border: 1px solid var(--line-soft); padding: 6px; display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
    .create-menu a { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 12px 6px; border-radius: 8px; color: var(--ink); text-decoration: none; font-size: 12.5px; font-weight: 500; text-align: center; }
    .create-menu a icon { color: var(--ink); font-size: 18px; }
    .create-menu a:hover { background: var(--accent-soft); }
    .find { position: relative; padding: 0 14px 10px; }
    .find-box { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 10px; border-radius: 8px; background: #fff; border: 1px solid var(--side-line); color: var(--side-ink); }
    .find-box:focus-within { border-color: var(--side-bar); box-shadow: 0 0 0 3px var(--accent-soft); }
    .find-box icon { color: var(--side-muted); font-size: 15px; flex: none; }
    .find-box input { flex: 1; min-width: 0; border: 0; background: transparent; color: inherit; outline: none; font: inherit; }
    .find-box input::placeholder { color: var(--side-muted); }
    .find-box kbd { font: 600 10px var(--num); color: var(--side-muted); border: 1px solid var(--side-line); border-radius: 4px; padding: 1px 4px; flex: none; }
    .find-menu { position: absolute; z-index: 6; inset-inline: 14px; top: 42px; background: var(--panel); color: var(--ink); border-radius: 12px; box-shadow: var(--shadow); border: 1px solid var(--line-soft); padding: 6px; max-height: 360px; overflow: auto; }
    .find-menu .gh { color: var(--ink-3); font-size: 11px; font-weight: 600; padding: 6px 10px 2px; }
    .find-menu button { width: 100%; border: 0; background: transparent; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px; cursor: pointer; text-align: right; color: inherit; font: inherit; }
    .find-menu button icon { color: var(--accent); font-size: 16px; flex: none; }
    .find-menu button.on, .find-menu button:hover { background: var(--accent-soft); }
    .find-menu .meta { margin-inline-start: auto; color: var(--ink-3); font-size: 11px; white-space: normal; text-align: left; max-width: 48%; }
    .find-menu .empty { padding: 10px; color: var(--ink-3); font-size: 13px; }
    .menu { flex: 1; overflow: auto; padding: 4px 10px 16px; scrollbar-width: thin; scrollbar-color: #d9d1c1 transparent; }
    .top, .leaf { width: 100%; border: 0; background: transparent; color: var(--side-ink); min-height: 44px; border-radius: 10px; display: flex; align-items: center; gap: 12px; padding: 8px 12px; cursor: pointer; text-align: right; text-decoration: none; font-weight: 500; font-size: 16px; position: relative; }
    .top:hover, .leaf:hover { background: var(--side-hover); }
    .leaf.on { background: var(--side-active); color: var(--accent); font-weight: 600; }
    .leaf.on::before { content: ''; position: absolute; inset-inline-start: -10px; top: 10px; bottom: 10px; width: 3px; border-radius: 3px; background: var(--side-gold); }
    .top.holding { color: var(--ink); font-weight: 600; }
    .top icon, .leaf icon { font-size: 20px; color: var(--side-muted); flex: none; }
    .leaf.on icon, .top.holding icon:first-child { color: var(--side-gold); }
    .lbl { flex: 1; line-height: 1.35; }
    .chev { font-size: 16px; margin-inline-start: auto; transition: transform .18s; color: var(--side-muted); }
    .chev.on { transform: rotate(180deg); color: var(--side-gold); }
    .group { padding: 4px; margin: 2px 0 6px; border-radius: 8px; background: var(--side-sub); border: 1px solid var(--side-line); }
    .group .gh { color: var(--ink-3); font-size: 12px; font-weight: 600; padding: 8px 10px 4px; }
    .item { color: var(--side-ink); min-height: 44px; border-radius: 8px; display: flex; gap: 4px; align-items: center; position: relative; }
    .item .jump { flex: 1; min-width: 0; color: inherit; text-decoration: none; display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; border-radius: 8px; font-size: 15px; line-height: 1.35; }
    .item .jump icon { font-size: 18px; color: var(--side-muted); margin-top: 2px; flex: none; }
    .item .name { min-width: 0; }
    .item:hover { background: var(--side-hover); color: var(--ink); }
    .item.on { background: var(--side-active); color: var(--accent); font-weight: 600; }
    .item.on:hover { background: #d5e9e3; }
    .item.on::before { content: ''; position: absolute; inset-inline-start: 0; top: 8px; bottom: 8px; width: 3px; border-radius: 3px; background: var(--side-gold); }
    .item.on .jump icon { color: var(--side-gold); }
    .item small { flex: none; font-size: 10.5px; color: var(--side-muted); border: 1px solid var(--side-line); padding: 0 6px; border-radius: 99px; }
    .add { width: 28px; height: 28px; margin-inline-end: 6px; flex: none; border: 0; border-radius: 8px; background: transparent; color: var(--side-ink); display: grid; place-items: center; cursor: pointer; }
    .add:hover { background: var(--accent-soft); color: var(--accent); }
    .top:focus-visible, .leaf:focus-visible, .item .jump:focus-visible, .add:focus-visible { outline: 2px solid var(--side-gold); outline-offset: 2px; }
    .side-foot { padding: 12px 14px; border-top: 1px solid var(--side-line); display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--side-muted); }
    .side-foot icon { color: var(--ok); }

    .main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .titlebar { display: flex; align-items: center; gap: 12px; height: 56px; padding: 0 16px; background: var(--panel); border-bottom: 1px solid var(--line-soft); font-size: 13px; }
    .icon-btn { width: 36px; height: 36px; border-radius: 10px; border: 1px solid var(--line-soft); background: var(--panel); color: var(--ink-2); display: inline-grid; place-items: center; cursor: pointer; font-size: 17px; transition: background .12s, color .12s, border-color .12s; }
    .icon-btn:hover { background: var(--surface-2); color: var(--ink); border-color: var(--line); }
    .icon-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .icon-btn:disabled { opacity: .35; cursor: default; }
    .icon-btn:disabled:hover { background: var(--panel); color: var(--ink-2); border-color: var(--line-soft); }
    .hist { display: flex; gap: 4px; }
    .icon-btn.danger:hover { color: var(--danger); background: var(--danger-soft); border-color: transparent; }
    .nav-toggle { display: none; }
    .co { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; min-width: 0; }
    .co icon { color: var(--accent); font-size: 18px; }
    .co span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .titlebar .sp { flex: 1; }
    .who { color: var(--ink-2); display: flex; gap: 12px; align-items: center; }
    .date { display: flex; align-items: center; gap: 6px; color: var(--ink-3); font-size: 12px; }
    .user { display: flex; align-items: center; gap: 10px; padding-inline-start: 12px; border-inline-start: 1px solid var(--line-soft); }
    .avatar { width: 34px; height: 34px; border-radius: 50%; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; font-weight: 700; font-size: 14px; }
    .user .name { color: var(--ink); font-weight: 600; font-size: 13px; line-height: 1.2; }
    .user .role { color: var(--ink-3); font-size: 11.5px; }
    .demo { display: inline-flex; align-items: center; gap: 6px; background: #fdf1df; color: #87480a; padding: 3px 10px; border-radius: 99px; font-size: 12px; font-weight: 500; }
    .demo.support { background: var(--danger-soft); color: var(--danger); }

    .tabs { display: flex; gap: 4px; padding: 8px 12px 0; background: var(--bg); overflow-x: auto; border-bottom: 1px solid var(--line-soft); min-height: 44px; scrollbar-width: thin; }
    .tab { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 8px 0 14px; border: 1px solid transparent; border-bottom: 0; border-radius: 10px 10px 0 0; color: var(--ink-2); cursor: pointer; white-space: nowrap; font-size: 13px; text-decoration: none; transition: background .12s; }
    .tab:hover { background: rgba(255,255,255,.6); color: var(--ink); }
    .tab icon { font-size: 15px; color: var(--ink-3); }
    .tab.on { background: var(--panel); color: var(--ink); font-weight: 600; border-color: var(--line-soft); position: relative; top: 1px; }
    .tab.on icon { color: var(--accent); }
    .tab .tx { width: 22px; height: 22px; border-radius: 6px; border: 0; background: transparent; color: var(--ink-3); display: grid; place-items: center; cursor: pointer; font-size: 13px; }
    .tab .tx:hover { background: var(--danger-soft); color: var(--danger); }
    .tab-home { padding: 0 14px; }

    .workspace { flex: 1; overflow: auto; padding: 14px; position: relative; }
    .pane { display: none; min-height: 100%; } .pane.on { display: block; }
    .statusbar { height: 30px; display: flex; align-items: center; gap: 14px; padding: 0 14px; background: var(--panel); border-top: 1px solid var(--line-soft); color: var(--ink-3); font-size: 12px; }
    .statusbar kbd { font: 600 11px var(--num); padding: 1px 5px; border-radius: 4px; background: var(--surface-2); border: 1px solid var(--line); color: var(--ink-2); margin-inline-end: 4px; }
    .statusbar .sp { flex: 1; }
    .statusbar .safe { display: flex; align-items: center; gap: 6px; }
    .statusbar .safe icon { color: var(--ok); }

    .home { display: flex; flex-direction: column; gap: 20px; padding: 4px 4px 32px; }
    .hello { display: flex; align-items: flex-end; gap: 28px; flex-wrap: wrap; }
    .home h1 { margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -.02em; line-height: 1.25; }
    .home .sub { color: var(--ink-2); margin: 4px 0 0; font-size: 14px; line-height: 1.5; }
    .branch-field { display: flex; flex-direction: column; gap: 6px; min-width: 220px; }
    .branch-field span { font-size: 12px; font-weight: 600; color: var(--ink-2); }
    .branch-field .inp { height: 38px; }
    .metric-board { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; align-items: stretch; }
    .metric-group { display: flex; flex-direction: column; gap: 10px; min-width: 0; background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius-lg); padding: 14px; box-shadow: var(--shadow-sm); }
    .metric-group h2 { margin: 0; font-size: 13px; font-weight: 600; color: var(--ink); }
    .metric-group .stats { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; flex: 1; }
    .stat { background: var(--surface-2); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .stat header { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
    .si { width: 32px; height: 32px; border-radius: 8px; display: grid; place-items: center; font-size: 16px; flex: none; }
    .stat .l { color: var(--ink-2); font-size: 13px; font-weight: 500; line-height: 1.35; }
    .stat .v { margin: 0; font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -.02em; line-height: 1.15; direction: ltr; text-align: right; color: var(--ink); white-space: nowrap; }
    .metric-group.today .stat .v { font-size: 26px; }
    .stat .s { margin: 4px 0 0; color: var(--ink-2); font-size: 12px; font-weight: 500; }
    .t-blue { background: var(--tone-info-bg); color: var(--tone-info-fg); }
    .t-green { background: var(--tone-ok-bg); color: var(--tone-ok-fg); }
    .t-amber { background: var(--tone-warn-bg); color: var(--tone-warn-fg); }
    .t-violet { background: var(--tone-violet-bg); color: var(--tone-violet-fg); }
    .t-teal { background: var(--tone-teal-bg); color: var(--tone-teal-fg); }
    .t-rose { background: var(--tone-rose-bg); color: var(--tone-rose-fg); }
    .skel-h { height: 12px; width: 72px; border-radius: 6px; background: var(--surface-2); }
    .skeleton header .l { height: 12px; width: 64%; border-radius: 6px; background: var(--surface-2); }
    .skeleton .si { background: var(--surface-2); color: transparent; }
    .skeleton .v { height: 22px; width: 78%; border-radius: 6px; background: linear-gradient(90deg, var(--surface-2), var(--line-soft), var(--surface-2)); background-size: 200% 100%; animation: shimmer 1.2s infinite; }
    @keyframes shimmer { to { background-position: -200% 0; } }
    .lanes { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .lane { background: var(--panel); border: 1px solid var(--line-soft); border-radius: var(--radius-lg); padding: 16px; display: flex; flex-direction: column; gap: 14px; box-shadow: var(--shadow-sm); }
    .lane header { display: flex; align-items: flex-start; gap: 10px; }
    .lane header .si { width: 36px; height: 36px; border-radius: 10px; font-size: 18px; }
    .lane h2 { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.3; }
    .lane p { margin: 2px 0 0; color: var(--ink-2); font-size: 13px; line-height: 1.5; }
    .lane .quick { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .lane .quick a { min-height: 48px; border: 1px solid var(--line); background: var(--panel); border-radius: 10px; padding: 0 14px; display: flex; flex-direction: row; align-items: center; justify-content: center; gap: 8px; color: var(--ink); text-decoration: none; font-size: 14px; font-weight: 600; white-space: nowrap; transition: border-color .12s, background .12s; }
    .lane .quick a icon { color: var(--accent); font-size: 18px; }
    .lane .quick a:hover { border-color: var(--accent); background: var(--accent-soft); }
    .lane .quick a:active { background: var(--accent-soft); }
    .lane .quick a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .lane .quick a.lead { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .lane .quick a.lead icon { color: var(--accent-ink); }
    .lane .quick a.lead:hover, .lane .quick a.lead:active { background: var(--accent-hover); border-color: var(--accent-hover); }
    .home-note { align-items: flex-start; }
    .home-note p { margin: 0; line-height: 1.6; }
    .ai-fab { position: fixed; left: 20px; bottom: 46px; z-index: 30; height: 48px; padding: 0 18px 0 9px; border-radius: 24px; border: 1px solid var(--accent-soft); background: #fff; color: var(--accent); font-weight: 700; box-shadow: 0 10px 28px rgba(36, 83, 166, .22); cursor: pointer; display: flex; align-items: center; gap: 9px; transition: transform .12s, box-shadow .12s; }
    .ask { display: inline-flex; align-items: center; gap: 8px; height: 34px; padding: 0 12px 0 6px; border-radius: 17px; border: 1px solid #c3e0d8; background: var(--accent-soft); color: var(--accent); font-weight: 600; cursor: pointer; transition: background .12s, border-color .12s; }
    .ask:hover { background: #d5e9e3; border-color: #9fcfc2; }
    .ai-fab:hover { transform: translateY(-2px); box-shadow: 0 14px 32px rgba(36, 83, 166, .3); }
    .ai-fab { touch-action: none; user-select: none; -webkit-user-select: none; }
    .ai-fab.placed { right: auto; bottom: auto; }
    .ai-fab.dragging { cursor: grabbing; transition: none; transform: scale(1.04); box-shadow: 0 18px 40px rgba(36, 83, 166, .35); }
    .ai-home { height: 100%; display: flex; flex-direction: column; }
    .scrim { display: none; }
    @media (max-width: 1280px) { .metric-board { grid-template-columns: 1fr; } .metric-group.today .stat .v { font-size: 22px; } }
    @media (max-width: 1100px) { .date, .user .txt { display: none; } }
    @media (max-width: 860px) {
      .nav-toggle { display: inline-grid; }
      .side { position: fixed; inset-block: 0; inset-inline-start: 0; z-index: 40; transform: translateX(110%); transition: transform .2s ease; }
      .side.on { transform: none; }
      .scrim { display: block; position: fixed; inset: 0; background: rgba(15, 23, 33, .45); z-index: 35; }
      .lanes { grid-template-columns: 1fr; }
      .home h1 { font-size: 22px; }
      .titlebar { gap: 8px; padding: 0 10px; }
      .titlebar .demo, .ask .lbl-txt, .user { display: none; }
      .statusbar { display: none; }
      .workspace { padding: 8px; }
      .ai-fab { bottom: 16px; }
    }
    @media (max-width: 560px) { .lane .quick { grid-template-columns: 1fr; } }
    @media (max-width: 420px) { .metric-group .stats { grid-template-columns: 1fr; } }
    @media (prefers-reduced-motion: reduce) { .side, .create, .lane .quick a, .ai-fab, .chev { transition: none; } .skeleton .v { animation: none; } }
  `],
  template: `
  @if (sideOn()) { <div class="scrim" (click)="sideOn.set(false)"></div> }
  <aside class="side no-print" [class.on]="sideOn()">
    <div class="brand"><img class="logo" src="brand/icon.svg" alt="" /><div><img class="wm" src="brand/wordmark.svg" alt="ترينازا" /><small>{{ auth.user()?.tenant_name || 'المحاسب الذكي' }}</small></div></div>
    <div class="create-wrap">
      <button class="create" type="button" (click)="quickOpen.set(!quickOpen())" [attr.aria-expanded]="quickOpen()"><icon name="plus" [stroke]="2.5" />الإنشاء السريع</button>
      @if (quickOpen()) {
        <div class="create-menu">
          @for (q of quickCreate; track q.label) {
            <a [href]="q.url" (click)="follow($event, q.url)"><icon [name]="q.icon" />{{ q.label }}</a>
          }
        </div>
      }
    </div>
    <div class="find" #findRoot>
      <label class="find-box">
        <icon name="search" />
        <input #findBox [value]="q()" (input)="onFind($any($event.target).value)" (focus)="finder.set(true)" (keydown)="finderKey($event)" placeholder="بحث في الصفحات" aria-label="بحث في الصفحات" autocomplete="off" />
        @if (!q()) { <kbd>{{ shortcut }}</kbd> }
      </label>
      @if (finder() && q().trim() && !shown().length) {
        <div class="find-menu"><div class="empty">لا توجد صفحة بهذا الاسم</div></div>
      } @else if (finder() && shown().length) {
        <div class="find-menu" role="listbox">
          @if (!q().trim()) { <div class="gh">آخر الصفحات</div> }
          @for (hit of shown(); track hit.url + hit.label; let i = $index) {
            <button type="button" role="option" [class.on]="i === hi()" [attr.aria-selected]="i === hi()" (mouseenter)="hi.set(i)" (click)="openHit(hit)">
              <icon [name]="hit.icon || 'file-text'" /><span>{{ hit.label }}</span>
              @if (hit.section) { <span class="meta">{{ hit.section }}</span> }
              @if (hit.badge) { <span class="meta">{{ hit.badge }}</span> }
            </button>
          }
        </div>
      }
    </div>
    <nav class="menu" #menuScroll aria-label="القائمة الرئيسية" (scroll)="onMenuScroll()">
      @for (s of sections(); track s.id) {
        @if (!s.groups.length) {
          <button type="button" class="leaf" [class.on]="sectionOn(s)" (click)="toggle(s)">
            <icon [name]="s.icon" /><span class="lbl">{{ s.label }}</span>
          </button>
        } @else {
          <div class="sec">
            <button type="button" class="top" [class.holding]="currentSection() === s.id" [class.open]="isOpen(s.id)" (click)="toggle(s)" [attr.aria-expanded]="isOpen(s.id)">
              <icon [name]="s.icon" /><span class="lbl">{{ s.label }}</span><icon class="chev" [class.on]="isOpen(s.id)" name="chevron-down" />
            </button>
            @if (isOpen(s.id)) {
              @for (g of s.groups; track g.label) {
                @if (visible(g.items).length) {
                  <div class="group">
                    @if (g.label) { <div class="gh">{{ g.label }}</div> }
                    @for (it of visible(g.items); track it.ref || it.label) {
                      <div class="item" [class.on]="isCurrent(it)">
                        <a class="jump" [attr.href]="it.screen ? '/' + it.screen.key : null" [attr.aria-current]="isCurrent(it) ? 'page' : null" (click)="pick($event, it)">
                          @if (it.icon) { <icon [name]="it.icon" /> }
                          <span class="name">{{ it.label }}</span>
                        </a>
                        @if (it.badge) { <small>{{ it.badge }}</small> }
                        @if (it.quick) { <button type="button" class="add" [attr.aria-label]="'إضافة ' + it.label" (click)="add($event, it)"><icon name="plus" [size]="15" /></button> }
                      </div>
                    }
                  </div>
                }
              }
            }
          </div>
        }
      }
    </nav>
    <div class="side-foot"><icon name="shield" />بياناتك معزولة ومحمية</div>
  </aside>

  <div class="main">
  <div class="titlebar">
    <button class="icon-btn nav-toggle" type="button" (click)="sideOn.set(true)" aria-label="القائمة"><icon name="menu" /></button>
    <span class="hist">
      <button class="icon-btn" type="button" (click)="tabs.back()" [disabled]="!tabs.canBack()" title="الصفحة السابقة" aria-label="الصفحة السابقة"><icon name="chevron-right" /></button>
      <button class="icon-btn" type="button" (click)="tabs.forward()" [disabled]="!tabs.canForward()" title="الصفحة التالية" aria-label="الصفحة التالية"><icon name="chevron-left" /></button>
    </span>
    <span class="co"><icon name="building" /><span>{{ auth.user()?.tenant_name }}</span></span>
    @if (auth.companies().length > 1 || auth.user()?.is_platform_admin) { <button class="icon-btn" (click)="switchCompany()" title="تبديل الشركة — لكل نافذة شركتها" aria-label="تبديل الشركة"><icon name="repeat" /></button> }
    @if (auth.user()?.is_demo) { <span class="demo"><icon name="sparkles" />نسخة تجريبية — تُحذف خلال 24 ساعة</span> }
    @if (auth.user()?.support_mode) { <span class="demo support"><icon name="shield" />وضع الدعم الفني — كل إجراء يُسجل باسمك</span> }
    <span class="sp"></span>
    @if (auth.user()?.ai_available) {
      <button class="ask" type="button" (click)="tabs.openAssistant()" [title]="'اسأل ' + auth.user()!.ai_name + ' — المحاسب الذكي'">
        <ai-avatar [size]="26" /><span class="lbl-txt">اسأل {{ auth.user()!.ai_name }}</span>
      </button>
    }
    <span class="who">
      <span class="date num"><icon name="calendar-range" />{{ today }} م · {{ hijriToday }} هـ</span>
      <span class="user">
        <span class="avatar">{{ initial() }}</span>
        <span class="txt"><div class="name">{{ auth.user()?.full_name }}</div><div class="role">{{ roleLabel() }}</div></span>
      </span>
      <button class="icon-btn danger" (click)="logout()" title="خروج" aria-label="خروج"><icon name="log-out" /></button>
    </span>
  </div>

  @if (auth.user()?.chart_state === 'pending_template') {
    <div class="banner warn" style="border-radius:0"><icon name="list-tree" />دليل الحسابات لم يُؤسس بعد — لا يمكن ترحيل قيود قبل ذلك.
      @if (auth.isOwner()) { <a href="/setup/onboarding" (click)="follow($event, '/setup/onboarding')">تهيئة الشركة (تجهيز سريع)</a> · <a href="/accounting/chart-setup" (click)="follow($event, '/accounting/chart-setup')">تأسيس الدليل يدويًا</a> }
      @else { بانتظار أن يؤسسه مدير المنشأة. }</div>
  }

  <div class="tabs no-print" role="tablist">
    <a class="tab tab-home" href="/" role="tab" [class.on]="tabs.activeId() === null" [attr.aria-selected]="tabs.activeId() === null" (click)="follow($event, '/')">
      <icon [name]="auth.aiMode() ? 'sparkles' : 'house'" />{{ auth.aiMode() ? 'المحاسب الذكي' : 'الرئيسية' }}
    </a>
    @for (t of tabs.tabs(); track t.id) {
      <a class="tab" role="tab" [href]="t.url" [class.on]="t.id === tabs.activeId()" [attr.aria-selected]="t.id === tabs.activeId()" (click)="follow($event, t.url)" (auxclick)="$event.button === 1 && closeTab($event, t.id)">
        <icon [name]="t.icon || 'file-text'" />{{ t.title }}<button class="tx" type="button" (click)="closeTab($event, t.id)" title="إغلاق (Esc)" aria-label="إغلاق"><icon name="x" /></button>
      </a>
    }
  </div>

  <div class="workspace">
    @if (tabs.activeId() === null && auth.aiMode()) {
      <div class="ai-home"><ai-assistant [embedded]="true" /></div>
    } @else if (tabs.activeId() === null) {
      <div class="home">
        <div class="hello">
          <div>
            <h1>أهلاً {{ auth.user()?.full_name }}</h1>
            <p class="sub">{{ auth.isOwner() ? (branch() ? 'ملخص الفرع المختار' : 'ملخص جميع الفروع') : 'ملخص ' + (auth.user()?.branch_name ?? '') }}</p>
          </div>
          @if (auth.isOwner() && lk.branches().length > 1) {
            <label class="branch-field">
              <span>الفرع</span>
              <select class="inp" aria-label="الفرع" (change)="branch.set(+$any($event.target).value || null)">
                <option value="">جميع الفروع</option>
                @for (b of lk.branches(); track b.id) { <option [value]="b.id" [selected]="b.id === branch()">{{ b.name }}</option> }
              </select>
            </label>
          }
        </div>
        @if (dashError()) {
          <div class="banner warn">تعذر تحديث الملخص. لم يُستبدل آخر رصيد صحيح بصفر.
            <button class="btn sm" (click)="loadDash()"><icon name="refresh" />إعادة المحاولة</button>
          </div>
        }
        @if (dash(); as d) {
          <div class="metric-board">
            <section class="metric-group today" aria-labelledby="home-today">
              <h2 id="home-today">اليوم</h2>
              <div class="stats">
                <article class="stat">
                  <header><span class="l">المبيعات</span><span class="si t-blue"><icon name="receipt" /></span></header>
                  <p class="v">{{ m(d.today.sales) }}</p>
                  <p class="s">{{ d.today.invoices }} فاتورة</p>
                </article>
                @if (auth.isOwner()) {
                  <article class="stat">
                    <header><span class="l">مجمل الربح</span><span class="si t-green"><icon name="trending-up" /></span></header>
                    <p class="v">{{ m(d.today.gross_margin) }}</p>
                  </article>
                }
              </div>
            </section>
            <section class="metric-group" aria-labelledby="home-month">
              <h2 id="home-month">هذا الشهر</h2>
              <div class="stats">
                <article class="stat">
                  <header><span class="l">المبيعات</span><span class="si t-violet"><icon name="chart-column" /></span></header>
                  <p class="v">{{ m(d.month.sales) }}</p>
                  <p class="s">{{ d.month.invoices }} فاتورة</p>
                </article>
                @if (auth.isOwner()) {
                  <article class="stat">
                    <header><span class="l">مجمل الربح</span><span class="si t-teal"><icon name="chart-line" /></span></header>
                    <p class="v">{{ m(d.month.gross_margin) }}</p>
                  </article>
                }
              </div>
            </section>
            <section class="metric-group" aria-labelledby="home-balances">
              <h2 id="home-balances">الأرصدة</h2>
              <div class="stats">
                <article class="stat">
                  <header><span class="l">النقدية بالصناديق</span><span class="si t-amber"><icon name="wallet" /></span></header>
                  <p class="v">{{ m(d.cash) }}</p>
                </article>
                <article class="stat">
                  <header><span class="l">مستحق من العملاء</span><span class="si t-rose"><icon name="users" /></span></header>
                  <p class="v">{{ m(d.receivables) }}</p>
                </article>
              </div>
            </section>
          </div>
        } @else if (!dashError()) {
          <div class="metric-board" aria-busy="true" aria-live="polite">
            @for (g of [1, 2, 3]; track g) {
              <section class="metric-group">
                <div class="skel-h"></div>
                <div class="stats">
                  @for (i of [1, 2]; track i) {
                    <div class="stat skeleton"><header><span class="l"></span><span class="si"></span></header><p class="v"></p></div>
                  }
                </div>
              </section>
            }
          </div>
        }
        <div class="lanes">
          @for (lane of lanes; track lane.title) {
            <section class="lane">
              <header>
                <span class="si" [class]="lane.tone"><icon [name]="lane.icon" /></span>
                <div><h2>{{ lane.title }}</h2><p>{{ lane.hint }}</p></div>
              </header>
              <div class="quick">
                @for (q of lane.items; track q.label; let first = $first) {
                  <a [class.lead]="first" [href]="q.url" (click)="follow($event, q.url)"><icon [name]="q.icon" />{{ q.label }}</a>
                }
              </div>
            </section>
          }
        </div>
        @if (auth.user()?.is_demo) {
          <div class="banner info home-note"><icon name="sparkles" /><p>هذه نسخة تجريبية خاصة بك فقط ببيانات وهمية لتاجر أقمشة بثلاثة فروع. جرّب إنشاء فاتورة، أو أضف لها شحنة، أو اسأل المحاسب الذكي. كل ما تفعله يُحذف تلقائياً.</p></div>
        }
      </div>
    }
    @for (t of tabs.tabs(); track t.id) {
      <div class="pane" [class.on]="t.id === tabs.activeId()"><ng-container *ngComponentOutlet="t.component; inputs: t.inputs" /></div>
    }
  </div>

  <div class="statusbar no-print">
    <span><kbd>F2</kbd>إضافة</span><span><kbd>F3</kbd>حفظ</span><span><kbd>F5</kbd>بحث</span><span><kbd>F7</kbd>طباعة</span>
    <span><kbd>F9</kbd>باركود</span><span><kbd>F11</kbd>إدراج صنف</span><span><kbd>Esc</kbd>إغلاق</span>
    <span class="sp"></span>
    <span class="safe"><icon name="shield" />بيانات منشأتك معزولة عن أي منشأة أخرى، وكل دخول إليها مسجّل</span>
  </div>

  @if (auth.user()?.ai_available && !auth.aiMode() && tabs.assistant() === null) {
    <button class="ai-fab" type="button" title="اسحب لتحريك الزر" [class.placed]="!!fabPos()" [class.dragging]="fabDragging()" [style.left.px]="fabPos()?.x" [style.top.px]="fabPos()?.y" (pointerdown)="fabDown($event)" (pointermove)="fabMove($event)" (pointerup)="fabUp($event)" (pointercancel)="fabUp($event)" (click)="fabClick()" [attr.aria-label]="'اسأل ' + auth.user()!.ai_name"><ai-avatar [size]="32" /><span>{{ auth.user()!.ai_name }}</span></button>
  }
  @if (tabs.assistant() !== null && auth.user()?.ai_available) { <ai-assistant /> }
  </div>
  `,
})
export class Shell implements OnInit, OnDestroy {
  auth = inject(Auth); api = inject(Api); lk = inject(Lookups); ui = inject(Ui); tabs = inject(Tabs);
  m = money; today = today(); hijriToday = hijri(today());
  openSections = signal<string[]>(this.loadOpen());
  sideOn = signal(false);
  quickOpen = signal(false);
  q = signal('');
  finder = signal(false);
  hi = signal(0);
  shortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl+K';
  private findBox = viewChild<ElementRef<HTMLInputElement>>('findBox');
  private findRoot = viewChild<ElementRef<HTMLElement>>('findRoot');
  private menuScroll = viewChild<ElementRef<HTMLElement>>('menuScroll');
  dash = signal<any>(null); dashError = signal(false); branch = signal<number | null>(null);
  private dashGen = 0;
  sections = computed(() => NAV.filter((m) => (!m.owner || (this.auth.isOwner() && (m.action !== 'ai' || this.auth.user()?.ai_available)))
    && (!m.groups.length || m.groups.some((g) => this.visible(g.items).length))));
  private catalog = computed(() => {
    const out: PageHit[] = [];
    for (const s of this.sections()) {
      if (!s.groups.length && s.action) out.push({ label: s.label, section: '', icon: s.icon, url: s.action === 'home' ? '/' : '', action: s.action });
      for (const g of s.groups) for (const it of this.visible(g.items)) {
        out.push({ label: it.label, section: g.label ? `${s.label} / ${g.label}` : s.label, icon: it.icon, url: it.screen ? '/' + it.screen.key : '', badge: it.badge, action: it.action });
      }
    }
    return out;
  });
  private results = computed(() => {
    const q = norm(this.q().trim());
    if (!q) return [];
    return this.catalog().filter((p) => norm(`${p.label} ${p.section}`).includes(q)).slice(0, 12);
  });
  recent = computed(() => {
    const cur = this.tabs.active()?.url ?? '/';
    const seen = new Set<string>();
    const out: PageHit[] = [];
    for (const v of [...this.tabs.visits()].reverse()) {
      if (v.url === cur || seen.has(v.url)) continue;
      seen.add(v.url);
      out.push({ label: v.title, section: '', icon: v.icon, url: v.url });
      if (out.length === 8) break;
    }
    return out;
  });
  shown = computed(() => this.q().trim() ? this.results() : this.recent());
  private activePath = computed(() => this.tabs.active()?.url.slice(1).split('?')[0] ?? null);
  // The section that holds the screen on show (or the document opened from it), so the menu can open on it and mark it.
  currentSection = computed(() => {
    const path = this.activePath();
    if (!path) return null;
    return NAV.find((s) => s.groups.some((g) => g.items.some((it) => it.screen && (path === it.screen.key || path.startsWith(it.screen.key + '/')))))?.id ?? null;
  });
  initial = computed(() => (this.auth.user()?.full_name ?? '؟').trim().charAt(0));
  roleLabel = computed(() => {
    const u = this.auth.user();
    return u?.support_mode ? 'إدارة المنصة' : this.auth.isOwner() ? 'مدير الشركة' : 'موظف' + (u?.branch_name ? ' — ' + u.branch_name : '');
  });
  quickCreate: Quick[] = [
    { label: 'فاتورة مبيعات', icon: 'file-text', url: '/sales/invoice' },
    { label: 'أمر شراء', icon: 'clipboard-check', url: '/purchases/orders/new' },
    { label: 'فاتورة مشتريات', icon: 'shopping-bag', url: '/purchases/invoices/new' },
    { label: 'شحنة مبيعات', icon: 'truck', url: shipmentsUrl('sale', 'new') },
    { label: 'شحنة مشتريات', icon: 'truck', url: '/purchases/shipments/new' },
    { label: 'سند قبض', icon: 'hand-coins', url: '/sales/receipt' },
    { label: 'سند صرف', icon: 'wallet', url: '/purchases/payment' },
  ];
  lanes = [
    { title: 'المبيعات', icon: 'trending-up', tone: 'si t-blue', hint: 'بيع للعميل، قبض، وشحنة صادرة بلا أثر محاسبي.', items: [
      { label: 'فاتورة مبيعات', icon: 'file-text', url: '/sales/invoice' },
      { label: 'مرتجع مبيعات', icon: 'undo', url: '/sales/return' },
      { label: 'سند قبض', icon: 'hand-coins', url: '/sales/receipt' },
      { label: 'شحنات المبيعات', icon: 'truck', url: '/sales/shipments' },
    ]},
    { title: 'المشتريات', icon: 'shopping-bag', tone: 'si t-amber', hint: 'أمر شراء، شحنة، فاتورة مورد، وسداد على فاتورته.', items: [
      { label: 'أمر شراء', icon: 'clipboard-check', url: '/purchases/orders/new' },
      { label: 'فاتورة مشتريات', icon: 'file-text', url: '/purchases/invoices/new' },
      { label: 'سداد مورد', icon: 'wallet', url: '/purchases/vouchers' },
      { label: 'الشحنات', icon: 'truck', url: '/purchases/shipments' },
    ]},
  ];

  constructor() {
    effect(() => {
      if (this.tabs.activeId() !== null || this.auth.aiMode()) return;
      const branch = this.branch();
      void this.loadDash(branch);
    });
    // Follow the screen on show: its menu section opens by itself.
    effect(() => {
      const s = this.currentSection();
      if (!s || this.openSections().includes(s)) return;
      const next = [...this.openSections(), s];
      this.openSections.set(next);
      localStorage.setItem('daftar-nav-open', JSON.stringify(next));
    });
    // the assistant's address without access (switched off, or not allowed for this person) goes home
    effect(() => {
      if (this.tabs.assistant() === null || !this.auth.user() || this.auth.user()!.ai_available) return;
      untracked(() => { this.ui.toast('المساعد الذكي غير متاح لك في هذه المنشأة', 'bad'); this.tabs.home(); });
    });
    this.tabs.attach((url) => {
      const r = resolve(url);
      if (!r) return null;
      if (r.link?.dev && !this.auth.user()?.is_platform_admin) { this.ui.toast('هذه الشاشة غير متاحة', 'bad'); return null; }
      if (r.link && !this.allowed(r.link)) { this.ui.toast('لا تملك صلاحية فتح هذه الشاشة', 'bad'); return null; }
      return { ...r.screen, icon: r.link?.icon };
    });
  }
  async ngOnInit() {
    await this.lk.load();
    queueMicrotask(() => {
      const nav = this.menuScroll()?.nativeElement;
      const saved = Number(localStorage.getItem('daftar-nav-scroll') ?? 0);
      if (nav && saved) nav.scrollTop = saved;
    });
  }
  private loadOpen(): string[] {
    try {
      const v = JSON.parse(localStorage.getItem('daftar-nav-open') ?? '[]');
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    } catch { return []; }
  }
  onMenuScroll() {
    const top = this.menuScroll()?.nativeElement.scrollTop ?? 0;
    localStorage.setItem('daftar-nav-scroll', String(top));
  }
  ngOnDestroy() { this.tabs.detach(); }
  async loadDash(branch = this.branch()) {
    const gen = ++this.dashGen;
    const companyId = this.api.companyId;
    try {
      const d = await this.api.get('/reports/dashboard', branch ? { branch_id: branch } : {}, { quiet: true });
      if (gen !== this.dashGen || this.api.companyId !== companyId || this.branch() !== branch) return;
      this.dash.set(d); this.dashError.set(false);
    } catch {
      if (gen !== this.dashGen || this.api.companyId !== companyId || this.branch() !== branch) return;
      this.dashError.set(true);
    }
  }
  private allowed(it: NavLink) { return (!it.dev || !!this.auth.user()?.is_platform_admin) && (!it.owner || this.auth.isOwner()) && (!it.grant || this.auth.can(it.grant)); }
  visible(items: NavLink[]) { return items.filter((it) => this.allowed(it)); }
  sectionOn(s: NavSection) {
    if (s.action === 'home') return this.tabs.activeId() === null && !this.auth.aiMode();
    if (s.action === 'ai') return this.auth.aiMode() && this.tabs.activeId() === null;
    return false;
  }
  isCurrent(it: NavLink) {
    const path = this.activePath();
    return !!it.screen && !!path && (path === it.screen.key || path.startsWith(it.screen.key + '/'));
  }
  isOpen(id: string) { return this.openSections().includes(id); }
  toggle(s: NavSection) {
    this.quickOpen.set(false);
    const nav = this.menuScroll()?.nativeElement;
    const top = nav?.scrollTop ?? 0;
    if (!s.groups.length && s.action) { this.closeDrawer(); this.run(s.action); return; }
    const cur = this.openSections();
    const next = cur.includes(s.id) ? cur.filter((id) => id !== s.id) : [...cur, s.id];
    this.openSections.set(next);
    localStorage.setItem('daftar-nav-open', JSON.stringify(next));
    queueMicrotask(() => { if (nav) nav.scrollTop = top; });
  }
  // Links are real addresses (Ctrl/⌘-click or the middle button opens a new browser tab); a plain click stays in this window.
  follow(e: MouseEvent, url: string) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || (e.button ?? 0) !== 0) return;
    e.preventDefault();
    this.quickOpen.set(false); this.closeDrawer();
    this.tabs.go(url);
  }
  pick(e: MouseEvent, it: NavLink) {
    if (it.screen) { this.follow(e, '/' + it.screen.key); return; }
    e.preventDefault();
    this.quickOpen.set(false); this.closeDrawer();
    if (it.action) this.run(it.action);
  }
  add(e: MouseEvent, it: NavLink) {
    e.preventDefault();
    e.stopPropagation();
    if (!it.screen) return;
    this.quickOpen.set(false); this.closeDrawer();
    this.tabs.go('/' + it.screen.key);
  }
  private closeDrawer() {
    if (!this.sideOn()) return;
    this.sideOn.set(false);
    queueMicrotask(() => document.querySelector<HTMLElement>('.nav-toggle')?.focus());
  }
  closeTab(e: Event, id: number) { e.preventDefault(); e.stopPropagation(); void this.tabs.close(id); }
  onFind(v: string) { this.q.set(v); this.hi.set(0); this.finder.set(true); }
  finderKey(e: KeyboardEvent) {
    const list = this.shown();
    if (e.key === 'ArrowDown') { e.preventDefault(); this.hi.update((i) => Math.min(list.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); this.hi.update((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter' && list[this.hi()]) { e.preventDefault(); this.openHit(list[this.hi()]); }
  }
  openHit(hit: PageHit) {
    this.q.set(''); this.finder.set(false); this.quickOpen.set(false); this.closeDrawer(); this.hi.set(0);
    if (hit.url) { this.tabs.go(hit.url); return; }
    if (hit.action) this.run(hit.action);
  }
  async run(action: string) {
    if (action === 'ai') { if (this.auth.aiMode()) this.tabs.home(); else this.tabs.openAssistant(); }
    if (action === 'home') { this.tabs.home(); void this.loadDash(); }
  }
  async setMode(mode: 'system' | 'ai') {
    if ((mode === 'ai') === this.auth.aiMode()) return;
    await this.auth.setMode(mode);
    this.tabs.home();
  }
  async switchCompany() {
    if (!(await this.ui.confirm('تبديل الشركة', 'ستُغلق الشاشات المفتوحة في هذه النافذة. النوافذ الأخرى لا تتأثر.', 'متابعة'))) return;
    this.tabs.closeAll(); await this.auth.leaveCompany();
  }
  async logout() {
    if (!(await this.ui.confirm('تسجيل الخروج', 'هل تريد الخروج من النظام؟', 'خروج'))) return;
    this.tabs.closeAll(); await this.auth.logout();
  }

  // The AI button can be dragged anywhere so it never sits on top of a page's own buttons; the spot is remembered per browser.
  fabPos = signal<{ x: number; y: number } | null>(this.loadFabPos());
  fabDragging = signal(false);
  private fabDrag: { sx: number; sy: number; ox: number; oy: number; moved: boolean } | null = null;
  private fabJustDragged = false;
  private loadFabPos(): { x: number; y: number } | null {
    try { const p = JSON.parse(localStorage.getItem('daftar.aiFab') ?? 'null'); return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null; } catch { return null; }
  }
  private clampFab(x: number, y: number, el: HTMLElement) {
    const w = el.offsetWidth, h = el.offsetHeight, pad = 8;
    return { x: Math.round(Math.min(Math.max(pad, x), window.innerWidth - w - pad)), y: Math.round(Math.min(Math.max(pad, y), window.innerHeight - h - pad)) };
  }
  fabDown(e: PointerEvent) {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement, r = el.getBoundingClientRect();
    this.fabDrag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false };
    el.setPointerCapture(e.pointerId);
  }
  fabMove(e: PointerEvent) {
    const d = this.fabDrag; if (!d) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true; this.fabDragging.set(true);
    this.fabPos.set(this.clampFab(d.ox + dx, d.oy + dy, e.currentTarget as HTMLElement));
  }
  fabUp(e: PointerEvent) {
    const d = this.fabDrag; this.fabDrag = null; this.fabDragging.set(false);
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    if (!d?.moved) return;
    this.fabJustDragged = true;
    try { localStorage.setItem('daftar.aiFab', JSON.stringify(this.fabPos())); } catch { /* position just won't be remembered */ }
  }
  fabClick() {
    if (this.fabJustDragged) { this.fabJustDragged = false; return; }
    this.tabs.openAssistant();
  }
  @HostListener('window:resize')
  keepFabOnScreen() {
    const p = this.fabPos(), el = document.querySelector<HTMLElement>('.ai-fab');
    if (p && el) this.fabPos.set(this.clampFab(p.x, p.y, el));
  }

  @HostListener('document:mousedown', ['$event'])
  closeFinder(e: MouseEvent) {
    if (!this.finder()) return;
    const root = this.findRoot()?.nativeElement;
    if (root && !root.contains(e.target as Node)) { this.finder.set(false); this.q.set(''); }
  }

  @HostListener('window:keydown', ['$event'])
  onKey(e: KeyboardEvent) {
    if (this.ui.confirmState()) return;
    if (this.tabs.assistant() !== null) return; // the assistant's page handles its own keys
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.finder.set(true); this.sideOn.set(true); this.quickOpen.set(false);
      queueMicrotask(() => this.findBox()?.nativeElement.focus());
      return;
    }
    if (e.altKey && e.key === 'ArrowRight') { this.tabs.back(); e.preventDefault(); return; }
    if (e.altKey && e.key === 'ArrowLeft') { this.tabs.forward(); e.preventDefault(); return; }
    if (e.key === 'Escape' && this.finder()) { this.finder.set(false); this.q.set(''); e.preventDefault(); return; }
    if (e.key === 'Escape' && (this.quickOpen() || this.sideOn())) { this.quickOpen.set(false); this.closeDrawer(); e.preventDefault(); return; }
    if (e.key === 'Escape' && document.querySelector('.overlay')) return;
    if (/^F\d+$/.test(e.key) || e.key === 'Escape') {
      if (this.tabs.handleKey(e)) e.preventDefault();
      else if (/^F\d+$/.test(e.key)) e.preventDefault();
    }
  }
}
