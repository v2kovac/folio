import type { CommandItem } from './types';
import { store } from './state';

export interface CommandActions {
  openFilePicker: () => void;
  mergeFilePicker: () => void;
  pasteFromClipboard: () => Promise<void>;
  openSamplePdf: () => Promise<void>;
  exportPdf: (flatten: boolean) => Promise<void>;
  sharePdf: () => Promise<void>;
  copyPageImage: () => Promise<void>;
  openSignatureModal: () => void;
  fitWidth: () => void;
  toggleTheme: () => void;
  promptRename: () => void;
  jumpToPage: (index: number) => void;
  likeDev: () => void;
  reportIssue: () => void;
}

export function buildCommands(actions: CommandActions): CommandItem[] {
  const hasDoc = () => Boolean(store.doc);
  const canDeletePage = () => Boolean(store.doc && store.doc.pages.length > 1);
  const hasSelection = () => Boolean(store.selectedOverlayId);

  return [
    // File
    {
      id: 'file.open',
      title: 'Open PDF…',
      subtitle: 'Load a PDF from your device',
      category: 'File',
      keywords: ['load', 'browse', 'import', 'document'],
      shortcut: '⌘O',
      icon: 'folder-open',
      run: () => actions.openFilePicker(),
    },
    {
      id: 'file.sample',
      title: 'Open Sample Interactive Form',
      subtitle: 'Try form filling, signing, and annotations',
      category: 'File',
      keywords: ['demo', 'test', 'example'],
      icon: 'sparkles',
      run: () => actions.openSamplePdf(),
    },
    {
      id: 'file.export',
      title: 'Export PDF',
      subtitle: 'Download (and copy when supported) with editable form fields',
      category: 'File',
      keywords: ['save', 'download', 'copy', 'clipboard', 'finish'],
      shortcut: '⌘S',
      icon: 'download',
      when: hasDoc,
      run: () => actions.exportPdf(false),
    },
    {
      id: 'file.export-flat',
      title: 'Export Flattened PDF',
      subtitle: 'Download (and copy when supported) with locked form fields',
      category: 'File',
      keywords: ['save', 'download', 'copy', 'clipboard', 'flatten', 'lock', 'readonly'],
      icon: 'download',
      when: hasDoc,
      run: () => actions.exportPdf(true),
    },
    {
      id: 'file.share',
      title: 'Share / Copy PDF File…',
      subtitle: 'Open system share sheet (AirDrop, Messages, Copy PDF)',
      category: 'File',
      keywords: ['share', 'airdrop', 'copy', 'clipboard', 'send'],
      icon: 'upload',
      when: () => hasDoc() && typeof navigator !== 'undefined' && typeof navigator.share === 'function',
      run: () => actions.sharePdf(),
    },
    {
      id: 'file.copy-image',
      title: 'Copy Current Page as Image',
      subtitle: 'Copy rendered page PNG directly to clipboard',
      category: 'File',
      keywords: ['copy', 'clipboard', 'png', 'screenshot', 'image'],
      icon: 'copy',
      when: hasDoc,
      run: () => actions.copyPageImage(),
    },
    {
      id: 'file.merge',
      title: 'Merge Another PDF…',
      subtitle: 'Append pages from another PDF file',
      category: 'File',
      keywords: ['append', 'combine', 'join', 'add pages'],
      icon: 'file-plus',
      when: hasDoc,
      run: () => actions.mergeFilePicker(),
    },
    {
      id: 'file.rename',
      title: 'Rename Document',
      category: 'File',
      keywords: ['title', 'filename'],
      icon: 'pencil',
      when: hasDoc,
      run: () => actions.promptRename(),
    },
    {
      id: 'file.home',
      title: 'Back to Recent Documents',
      category: 'File',
      keywords: ['close', 'home', 'recent', 'list'],
      icon: 'arrow-left',
      when: hasDoc,
      run: () => store.closeDocument(),
    },

    // Tools
    {
      id: 'tool.select',
      title: 'Select / Fill Forms',
      category: 'Tools',
      keywords: ['pointer', 'cursor', 'move', 'fill', 'form'],
      shortcut: 'V',
      icon: 'pointer',
      when: hasDoc,
      run: () => store.setTool('select'),
    },
    {
      id: 'tool.text',
      title: 'Add Text',
      subtitle: 'Click anywhere on a page to type',
      category: 'Tools',
      keywords: ['type', 'label', 'note', 'annotate'],
      shortcut: 'T',
      icon: 'type',
      when: hasDoc,
      run: () => store.setTool('text'),
    },
    {
      id: 'tool.sign',
      title: 'Sign Document',
      subtitle: 'Place or create a signature',
      category: 'Tools',
      keywords: ['signature', 'autograph', 'initials'],
      shortcut: 'S',
      icon: 'pen-tool',
      when: hasDoc,
      run: () => {
        if (!store.activeSignatureDataUrl) {
          actions.openSignatureModal();
        } else {
          store.setTool('signature');
        }
      },
    },
    {
      id: 'tool.manage-sign',
      title: 'Create or Switch Signature…',
      subtitle: 'Draw, type, or upload a signature',
      category: 'Tools',
      keywords: ['signature', 'new signature', 'draw', 'pad'],
      icon: 'pen-tool',
      when: hasDoc,
      run: () => actions.openSignatureModal(),
    },
    {
      id: 'tool.check',
      title: 'Place Checkmark',
      category: 'Tools',
      keywords: ['tick', 'checkbox', 'x', 'stamp'],
      shortcut: 'C',
      icon: 'check',
      when: hasDoc,
      run: () => store.setTool('check'),
    },
    {
      id: 'tool.date',
      title: 'Stamp Today’s Date',
      category: 'Tools',
      keywords: ['today', 'calendar', 'timestamp'],
      shortcut: 'D',
      icon: 'calendar',
      when: hasDoc,
      run: () => store.setTool('date'),
    },
    {
      id: 'tool.highlight',
      title: 'Highlight',
      subtitle: 'Drag to highlight a region',
      category: 'Tools',
      keywords: ['marker', 'yellow', 'annotate'],
      shortcut: 'H',
      icon: 'highlighter',
      when: hasDoc,
      run: () => store.setTool('highlight'),
    },
    {
      id: 'tool.whiteout',
      title: 'Whiteout / Cover',
      subtitle: 'Drag to cover existing text',
      category: 'Tools',
      keywords: ['redact', 'erase', 'cover', 'hide'],
      shortcut: 'W',
      icon: 'eraser',
      when: hasDoc,
      run: () => store.setTool('whiteout'),
    },
    {
      id: 'tool.ink',
      title: 'Freehand Draw',
      category: 'Tools',
      keywords: ['pen', 'sketch', 'draw', 'markup'],
      shortcut: 'P',
      icon: 'pencil',
      when: hasDoc,
      run: () => store.setTool('ink'),
    },

    // Edit
    {
      id: 'edit.paste',
      title: 'Paste Image or Text onto Page',
      subtitle: 'Paste a screenshot, image, or text from your clipboard',
      category: 'Edit',
      keywords: ['paste', 'clipboard', 'image', 'screenshot', 'text'],
      shortcut: '⌘V',
      icon: 'clipboard-paste',
      when: hasDoc,
      run: () => actions.pasteFromClipboard(),
    },
    {
      id: 'edit.undo',
      title: 'Undo',
      category: 'Edit',
      keywords: ['revert', 'back'],
      shortcut: '⌘Z',
      icon: 'undo',
      when: () => hasDoc() && store.canUndo,
      run: () => store.undo(),
    },
    {
      id: 'edit.redo',
      title: 'Redo',
      category: 'Edit',
      keywords: ['forward'],
      shortcut: '⇧⌘Z',
      icon: 'redo',
      when: () => hasDoc() && store.canRedo,
      run: () => store.redo(),
    },
    {
      id: 'edit.duplicate',
      title: 'Duplicate Selected Item',
      category: 'Edit',
      keywords: ['copy', 'clone'],
      shortcut: '⌘D',
      icon: 'copy',
      when: hasSelection,
      run: () => store.duplicateSelectedOverlay(),
    },
    {
      id: 'edit.delete',
      title: 'Delete Selected Item',
      category: 'Edit',
      keywords: ['remove', 'erase'],
      shortcut: '⌫',
      icon: 'trash',
      when: hasSelection,
      run: () => {
        if (store.selectedOverlayId) store.deleteOverlay(store.selectedOverlayId);
      },
    },
    {
      id: 'edit.clear-page',
      title: 'Clear Edits on Current Page',
      category: 'Edit',
      keywords: ['reset', 'remove all'],
      icon: 'trash',
      when: hasDoc,
      run: () => {
        const p = store.doc?.pages[store.currentPageIndex];
        if (p) store.clearPageOverlays(p.id);
      },
    },

    // Pages
    {
      id: 'page.rotate-cw',
      title: 'Rotate Page Clockwise',
      category: 'Pages',
      keywords: ['turn', '90', 'orientation'],
      shortcut: 'R',
      icon: 'rotate-cw',
      when: hasDoc,
      run: () => store.rotatePage(store.currentPageIndex, 90),
    },
    {
      id: 'page.rotate-ccw',
      title: 'Rotate Page Counter-Clockwise',
      category: 'Pages',
      keywords: ['turn', 'left', '-90'],
      icon: 'rotate-ccw',
      when: hasDoc,
      run: () => store.rotatePage(store.currentPageIndex, -90),
    },
    {
      id: 'page.duplicate',
      title: 'Duplicate Current Page',
      category: 'Pages',
      keywords: ['copy page', 'clone'],
      icon: 'copy',
      when: hasDoc,
      run: () => store.duplicatePage(store.currentPageIndex),
    },
    {
      id: 'page.delete',
      title: 'Delete Current Page',
      category: 'Pages',
      keywords: ['remove page'],
      icon: 'trash',
      when: canDeletePage,
      run: () => store.deletePage(store.currentPageIndex),
    },
    {
      id: 'page.prev',
      title: 'Previous Page',
      category: 'Pages',
      keywords: ['up', 'back'],
      icon: 'arrow-left',
      when: () => Boolean(store.doc && store.currentPageIndex > 0),
      run: () => actions.jumpToPage(store.currentPageIndex - 1),
    },
    {
      id: 'page.next',
      title: 'Next Page',
      category: 'Pages',
      keywords: ['down', 'forward'],
      icon: 'file-text',
      when: () => Boolean(store.doc && store.currentPageIndex < store.doc.pages.length - 1),
      run: () => actions.jumpToPage(store.currentPageIndex + 1),
    },

    // View
    {
      id: 'view.zoom-in',
      title: 'Zoom In',
      category: 'View',
      keywords: ['bigger', 'scale', 'magnify'],
      shortcut: '⌘+',
      icon: 'plus',
      when: hasDoc,
      run: () => store.setZoom(store.zoom + 0.15),
    },
    {
      id: 'view.zoom-out',
      title: 'Zoom Out',
      category: 'View',
      keywords: ['smaller', 'scale'],
      shortcut: '⌘-',
      icon: 'minus',
      when: hasDoc,
      run: () => store.setZoom(store.zoom - 0.15),
    },
    {
      id: 'view.fit',
      title: 'Fit Page to Width',
      category: 'View',
      keywords: ['reset zoom', 'auto'],
      shortcut: '⌘0',
      icon: 'maximize',
      when: hasDoc,
      run: () => actions.fitWidth(),
    },
    {
      id: 'view.actual',
      title: 'Actual Size (100%)',
      category: 'View',
      keywords: ['100', 'reset zoom'],
      icon: 'maximize',
      when: hasDoc,
      run: () => store.setZoom(1),
    },
    {
      id: 'view.sidebar',
      title: 'Toggle Page Sidebar',
      category: 'View',
      keywords: ['thumbnails', 'rail', 'pages'],
      shortcut: '⌘B',
      icon: 'panel-left',
      when: hasDoc,
      run: () => store.toggleSidebar(),
    },
    {
      id: 'view.toolbar',
      title: 'Toggle Bottom Toolbar',
      subtitle: 'Hide or show the floating editing tools dock',
      category: 'View',
      keywords: ['toolbar', 'dock', 'tools', 'hide', 'show', 'bottom', 'bar', 'zen', 'read', 'reading'],
      shortcut: '⌘.',
      icon: 'panel-bottom',
      when: hasDoc,
      run: () => store.toggleToolbar(),
    },
    {
      id: 'view.detect-fields',
      title: 'Toggle Auto-Detected Text Fields',
      subtitle: 'Show or hide clickable blanks detected on flat PDFs',
      category: 'View',
      keywords: ['smart', 'fill', 'form', 'auto', 'detect', 'blanks'],
      icon: 'sparkles',
      when: hasDoc,
      run: () => store.toggleDetectFields(),
    },
    {
      id: 'view.theme',
      title: 'Toggle Light / Dark Mode',
      category: 'View',
      keywords: ['appearance', 'theme', 'night', 'dark', 'light'],
      icon: 'moon',
      run: () => actions.toggleTheme(),
    },

    // About
    {
      id: 'about.like',
      title: 'Drop a Star for the Dev',
      subtitle: 'Star Folio on GitHub — free & open source',
      category: 'About',
      keywords: ['like', 'love', 'star', 'heart', 'dev', 'github', 'repo', 'thanks', 'support'],
      icon: 'star',
      run: () => actions.likeDev(),
    },
    {
      id: 'about.issue',
      title: 'Report an Issue',
      subtitle: 'Open a bug report or feature request on GitHub',
      category: 'About',
      keywords: ['bug', 'issue', 'report', 'feedback', 'problem', 'broken', 'feature', 'github'],
      icon: 'bug',
      run: () => actions.reportIssue(),
    },
  ];
}
