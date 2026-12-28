import {
  ArrowLeft,
  Bug,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Command,
  Copy,
  Download,
  Eraser,
  FilePlus,
  FileText,
  FolderOpen,
  Heart,
  Highlighter,
  Maximize2,
  Minus,
  Moon,
  MousePointer2,
  PanelBottom,
  PanelLeft,
  PenTool,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Search,
  Sparkles,
  Star,
  Sun,
  Trash2,
  Type,
  Undo2,
  Upload,
  X,
  type IconNode,
} from 'lucide';

const ICONS: Record<string, IconNode> = {
  'arrow-left': ArrowLeft,
  bug: Bug,
  calendar: Calendar,
  check: Check,
  'chevron-down': ChevronDown,
  'chevron-up': ChevronUp,
  'clipboard-paste': ClipboardPaste,
  command: Command,
  copy: Copy,
  download: Download,
  eraser: Eraser,
  'file-plus': FilePlus,
  'file-text': FileText,
  'folder-open': FolderOpen,
  heart: Heart,
  highlighter: Highlighter,
  maximize: Maximize2,
  minus: Minus,
  moon: Moon,
  pointer: MousePointer2,
  'panel-bottom': PanelBottom,
  'panel-left': PanelLeft,
  'pen-tool': PenTool,
  pencil: Pencil,
  plus: Plus,
  redo: Redo2,
  'rotate-ccw': RotateCcw,
  'rotate-cw': RotateCw,
  search: Search,
  sparkles: Sparkles,
  star: Star,
  sun: Sun,
  trash: Trash2,
  type: Type,
  undo: Undo2,
  upload: Upload,
  x: X,
};

export function iconSvg(name: string, size = 16, strokeWidth = 1.85): string {
  const node = ICONS[name] ?? FileText;
  const children = node
    .map(([tag, attrs]) => {
      const attrStr = Object.entries(attrs)
        .map(([k, v]) => `${k}="${String(v)}"`)
        .join(' ');
      return `<${tag} ${attrStr} />`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${children}</svg>`;
}
