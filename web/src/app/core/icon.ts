import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, input } from '@angular/core';
import {
  Archive, ArrowLeftRight, ArrowRight, BookOpen, Check, Link, Building, Building2, Calculator, CalendarRange, ChartColumn, ChartLine, ChartPie, ChevronDown, ChevronUp, ChevronFirst,
  ChevronLast, ChevronLeft, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleAlert, CircleHelp, ClipboardCheck, Coins, Copy, Download, Eye, FileChartColumn, FilePen, FilePlus,
  File, FileText, Folder, FolderOpen, HandCoins, History, House, KeyRound, Keyboard, Landmark, LayoutDashboard, Library, List, ListTree, Lock, LogOut, Menu, NotebookPen,
  Package, PackageSearch, Pencil, Percent, Plus, Printer, Receipt, RefreshCw, Repeat, RotateCcw, Save, Scale, ScanBarcode, ScrollText, Search,
  Send, Settings, Share2, ShieldCheck, ShoppingBag, ShoppingCart, Sparkles, Store, Table, Trash2, TrendingUp, Truck, Undo2, UserCog, Users, Wallet,
  WandSparkles, Warehouse, X, Zap, Paperclip, Upload, ArrowLeft, GraduationCap, Pause, Play, Brain, ThumbsUp, ThumbsDown, MessageCircle, ListChecks, Mic, Square, Ellipsis, CircleCheck, CircleDashed, Clock, CircleX, Ban, FileSpreadsheet, FileDown, Camera, Image, User, EyeOff, Flag, type IconNode,
} from 'lucide';

// Only the icons listed here end up in the bundle; add one here before using its name.
const ICONS: Record<string, IconNode> = {
  archive: Archive, 'arrow-left-right': ArrowLeftRight, 'arrow-right': ArrowRight, check: Check, link: Link, 'book-open': BookOpen, building: Building, 'building-2': Building2, calculator: Calculator,
  'calendar-range': CalendarRange, 'chart-column': ChartColumn, 'chart-line': ChartLine, 'chart-pie': ChartPie, 'chevron-down': ChevronDown, 'chevron-up': ChevronUp,
  'chevron-first': ChevronFirst, 'chevron-last': ChevronLast, 'chevron-left': ChevronLeft, 'chevron-right': ChevronRight, help: CircleHelp,
  'chevrons-down-up': ChevronsDownUp, 'chevrons-up-down': ChevronsUpDown, alert: CircleAlert, file: File, folder: Folder, 'folder-open': FolderOpen,
  list: List, 'rotate-ccw': RotateCcw, paperclip: Paperclip, upload: Upload, 'arrow-left': ArrowLeft,
  'graduation-cap': GraduationCap, pause: Pause, play: Play, brain: Brain, 'thumbs-up': ThumbsUp, 'thumbs-down': ThumbsDown, 'message-circle': MessageCircle, 'list-checks': ListChecks, mic: Mic, square: Square,
  'clipboard-check': ClipboardCheck, coins: Coins, copy: Copy, download: Download, eye: Eye, 'file-chart': FileChartColumn,
  'file-pen': FilePen, 'file-plus': FilePlus, 'file-text': FileText, 'hand-coins': HandCoins, history: History, house: House,
  'key-round': KeyRound, keyboard: Keyboard, landmark: Landmark, dashboard: LayoutDashboard, library: Library, 'list-tree': ListTree,
  lock: Lock, 'log-out': LogOut, menu: Menu, 'notebook-pen': NotebookPen, package: Package, 'package-search': PackageSearch, pencil: Pencil,
  percent: Percent, plus: Plus, printer: Printer, receipt: Receipt, refresh: RefreshCw, repeat: Repeat, save: Save, scale: Scale,
  barcode: ScanBarcode, scroll: ScrollText, search: Search, send: Send, settings: Settings, share: Share2, shield: ShieldCheck,
  'shopping-bag': ShoppingBag, 'shopping-cart': ShoppingCart, sparkles: Sparkles, store: Store, table: Table, trash: Trash2, 'trending-up': TrendingUp, truck: Truck,
  undo: Undo2, 'user-cog': UserCog, users: Users, wallet: Wallet, wand: WandSparkles, warehouse: Warehouse, x: X, zap: Zap,
  'more-horizontal': Ellipsis, 'circle-check': CircleCheck, 'circle-dashed': CircleDashed, clock: Clock, 'circle-x': CircleX, ban: Ban,
  'file-spreadsheet': FileSpreadsheet, 'file-down': FileDown, camera: Camera, image: Image, user: User, 'eye-off': EyeOff, flag: Flag,
};

const esc = (v: unknown) => String(v).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);

// <icon name="save" /> — a Lucide icon drawn in currentColor, sized by the surrounding font (1.15em) unless [size] is given.
@Component({
  selector: 'icon',
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true', class: 'icon' },
  styles: [':host { display: inline-flex; width: 1.15em; height: 1.15em; flex: none; } :host ::ng-deep svg { width: 100%; height: 100%; }'],
})
export class Icon {
  name = input.required<string>();
  size = input<number | null>(null);
  stroke = input(2);
  private el = inject(ElementRef<HTMLElement>);

  constructor() {
    effect(() => {
      const host = this.el.nativeElement as HTMLElement;
      const node = ICONS[this.name()];
      const s = this.size();
      host.style.width = host.style.height = s ? `${s}px` : '';
      // The markup comes only from the bundled Lucide set above, never from data.
      host.innerHTML = node
        ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${this.stroke()}" stroke-linecap="round" stroke-linejoin="round">${node.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}/>`).join('')}</svg>`
        : '';
    });
  }
}
