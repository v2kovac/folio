import './styles.css';
import { loadDocViewState, store, uid } from './state';
import { getTheme, toggleTheme } from './storage';
import {
  clearPdfProxyCache,
  loadPdfBuffer,
  prewarmPdfWorker,
  renderBufferPageToCanvas,
  snapshotCanvasThumbnail,
} from './pdf/renderer';
import { clearSearchIndexCache, searchDocumentIncremental, type SearchMatch } from './pdf/search';
import {
  getCachedExportBytes,
  getOrBuildExportBytes,
  invalidateExportCache,
  scheduleBackgroundExport,
} from './pdf/exportCache';
import { buildCommands } from './commands';
import { iconSvg } from './icons';
import { CommandPalette } from './ui/palette';
import { FindBar } from './ui/findBar';
import { SignatureModal } from './ui/signatureModal';
import { PageSidebar } from './ui/sidebar';
import { DocumentViewer } from './ui/viewer';
import { HomeView } from './ui/home';
import { ExportMenu, type ExportMenuItem } from './ui/exportMenu';
import { CloudPickerModal } from './ui/cloudPickerModal';
import { handleOAuthPopupCallbackIfPresent } from './cloud/oauthPopup';
import {
  getGoogleAccessToken,
  isGoogleDriveConfigured,
  pickFromGoogleDrive,
  preloadGoogleAuth,
  saveToGoogleDrive,
} from './cloud/googleDrive';
import {
  downloadDropboxPdf,
  getDropboxToken,
  isDropboxConfigured,
  listDropboxPdfs,
  saveToDropbox,
} from './cloud/dropbox';
import {
  downloadOneDrivePdf,
  getOneDriveToken,
  isOneDriveConfigured,
  listOneDrivePdfs,
  saveToOneDrive,
} from './cloud/onedrive';
import { fetchPdfFromUrl } from './cloud/urlImport';
import type { CloudSource, DocRecord, PageSpec, ToolId } from './types';

// If this window was opened as an OAuth popup redirect, relay the code back and exit cleanly
handleOAuthPopupCallbackIfPresent();

interface LaunchQueueLike {
  setConsumer(cb: (params: { files?: Array<{ getFile: () => Promise<File> }> }) => void): void;
}

const TOOLS: Array<{ id: ToolId; label: string; key: string; icon: string }> = [
  { id: 'select', label: 'Select', key: 'V', icon: 'pointer' },
  { id: 'text', label: 'Text', key: 'T', icon: 'type' },
  { id: 'signature', label: 'Sign', key: 'S', icon: 'pen-tool' },
  { id: 'check', label: 'Check', key: 'C', icon: 'check' },
  { id: 'date', label: 'Date', key: 'D', icon: 'calendar' },
  { id: 'highlight', label: 'Highlight', key: 'H', icon: 'highlighter' },
  { id: 'whiteout', label: 'Whiteout', key: 'W', icon: 'eraser' },
  { id: 'ink', label: 'Draw', key: 'P', icon: 'pencil' },
];

const appEl = document.getElementById('app')!;
appEl.innerHTML = `
  <header class="topbar">
    <div class="topbar-left">
      <button type="button" class="brand-btn" data-home title="Folio — Recent documents">
        <svg class="brand-logo" viewBox="0 0 100 100" width="24" height="24" aria-hidden="true">
          <path d="M57.25 39.13 L53.23 57.10 Q49.74 72.67 43.95 80.34 Q38.15 88.00 28.20 88.00 Q23.46 88.00 21.27 86.19 Q19.09 84.39 19.09 81.82 Q19.09 79.49 20.79 77.91 Q22.50 76.32 24.74 76.32 Q29.40 76.32 30.12 81.30 Q30.48 83.83 32.33 83.83 Q34.21 83.83 35.76 80.46 Q37.30 77.09 39.51 66.85 L40.76 61.03 Q41.32 58.95 41.56 57.74 L45.61 39.13 L40.39 39.13 L41.76 34.67 L46.53 34.67 Q50.31 20.95 55.34 16.47 Q60.38 12.00 67.36 12.00 Q72.01 12.00 74.96 13.81 Q77.91 15.61 77.91 18.62 Q77.91 20.63 76.49 22.13 Q75.06 23.64 72.86 23.64 Q69.69 23.64 67.40 19.18 Q65.71 15.85 63.99 15.85 Q61.98 15.85 60.90 21.19 L58.25 34.67 L64.23 34.67 L62.87 39.13 Z" fill="currentColor"/>
        </svg>
        <span class="brand-name">Folio</span>
      </button>
      <button type="button" class="icon-btn doc-only" data-sidebar-toggle title="Toggle pages sidebar (⌘B)" hidden>
        ${iconSvg('panel-left', 16)}
      </button>
      <button type="button" class="icon-btn doc-only toolbar-toggle-btn" data-toolbar-toggle title="Toggle bottom toolbar (⌘.)" hidden>
        ${iconSvg('panel-bottom', 16)}
      </button>
      <div class="doc-title-wrap doc-only" hidden>
        <input class="doc-title-input" type="text" aria-label="Document name" spellcheck="false" />
        <span class="save-badge" data-save-badge>Saved</span>
      </div>
    </div>

    <div class="topbar-center">
      <button type="button" class="icon-btn doc-only find-trigger" data-find-trigger title="Find in PDF (⌘F)" aria-label="Find in PDF" hidden>
        ${iconSvg('search', 15)}
      </button>
      <button type="button" class="palette-trigger" data-palette-trigger title="Command palette (⌘K)" aria-label="Command palette">
        ${iconSvg('command', 14)}
        <span>Actions…</span>
        <kbd class="kbd">⌘K</kbd>
      </button>
    </div>

    <div class="topbar-right">
      <div class="zoom-group doc-only" hidden>
        <button type="button" class="icon-btn" data-zoom-out title="Zoom out (⌘-)">${iconSvg('minus', 14)}</button>
        <button type="button" class="zoom-label" data-zoom-fit title="Fit to width (⌘0)">100%</button>
        <button type="button" class="icon-btn" data-zoom-in title="Zoom in (⌘+)">${iconSvg('plus', 14)}</button>
      </div>

      <div class="history-group doc-only" hidden>
        <button type="button" class="icon-btn" data-undo title="Undo (⌘Z)" disabled>${iconSvg('undo', 15)}</button>
        <button type="button" class="icon-btn" data-redo title="Redo (⇧⌘Z)" disabled>${iconSvg('redo', 15)}</button>
      </div>

      <button type="button" class="icon-btn" data-theme-toggle title="Toggle light / dark mode"></button>

      <button type="button" class="btn-primary btn-sm doc-only" data-export aria-haspopup="menu" aria-expanded="false" hidden>
        ${iconSvg('share', 14)}
        <span>Export</span>
        <span class="export-caret">${iconSvg('chevron-down', 12)}</span>
      </button>
    </div>
  </header>

  <main class="workspace">
    <div class="editor-shell" hidden></div>
  </main>

  <div class="mobile-zoom-pill doc-only" hidden>
    <button type="button" class="icon-btn" data-m-zoom-out aria-label="Zoom out">${iconSvg('minus', 14)}</button>
    <button type="button" class="zoom-label" data-m-zoom-fit aria-label="Fit to width">Fit</button>
    <button type="button" class="icon-btn" data-m-zoom-in aria-label="Zoom in">${iconSvg('plus', 14)}</button>
  </div>

  <nav class="tool-dock doc-only" aria-label="Editing tools" hidden></nav>

  <div class="drop-overlay" hidden>
    <div class="drop-overlay-card">
      ${iconSvg('file-plus', 28)}
      <span>Drop PDF to open in Folio</span>
    </div>
  </div>

  <div class="toast" hidden></div>
  <div class="update-toast" role="status" hidden>
    <span>New version ready</span>
    <button type="button" class="update-refresh-btn" data-update-refresh>Refresh</button>
    <button type="button" class="update-dismiss-btn" data-update-dismiss aria-label="Dismiss">${iconSvg('x', 13)}</button>
  </div>

  <input id="file-open-input" type="file" accept="application/pdf,.pdf" hidden />
  <input id="file-merge-input" type="file" accept="application/pdf,.pdf" hidden />
`;

const workspaceEl = appEl.querySelector<HTMLElement>('.workspace')!;
const editorShellEl = appEl.querySelector<HTMLElement>('.editor-shell')!;
const toolDockEl = appEl.querySelector<HTMLElement>('.tool-dock')!;
const docTitleInput = appEl.querySelector<HTMLInputElement>('.doc-title-input')!;
const saveBadgeEl = appEl.querySelector<HTMLElement>('[data-save-badge]')!;
const zoomLabelEl = appEl.querySelector<HTMLButtonElement>('[data-zoom-fit]')!;
const mobileZoomLabelEl = appEl.querySelector<HTMLButtonElement>('[data-m-zoom-fit]')!;
const undoBtn = appEl.querySelector<HTMLButtonElement>('[data-undo]')!;
const redoBtn = appEl.querySelector<HTMLButtonElement>('[data-redo]')!;
const themeBtn = appEl.querySelector<HTMLButtonElement>('[data-theme-toggle]')!;
const dropOverlayEl = appEl.querySelector<HTMLElement>('.drop-overlay')!;
const toastEl = appEl.querySelector<HTMLElement>('.toast')!;
const updateToastEl = appEl.querySelector<HTMLElement>('.update-toast')!;
const openInput = document.getElementById('file-open-input') as HTMLInputElement;
const mergeInput = document.getElementById('file-merge-input') as HTMLInputElement;

interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

let toastTimer: number | null = null;
function showToast(msg: string, action?: ToastAction): void {
  toastEl.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = msg;
  toastEl.appendChild(span);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      toastEl.classList.remove('is-visible');
      toastEl.hidden = true;
      void action.onClick();
    });
    toastEl.appendChild(btn);
  }
  toastEl.classList.toggle('has-action', Boolean(action));
  toastEl.hidden = false;
  toastEl.classList.add('is-visible');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove('is-visible');
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true;
    }, 180);
  }, action ? 8000 : 2400);
}

const cloudPickerModal = new CloudPickerModal();

interface FileSystemWritableLike {
  write: (data: Blob | Uint8Array) => Promise<void>;
  close: () => Promise<void>;
}
interface FileSystemFileHandleLike {
  name: string;
  getFile: () => Promise<File>;
  createWritable: () => Promise<FileSystemWritableLike>;
}
let activeFileHandle: FileSystemFileHandleLike | null = null;

const signatureModal = new SignatureModal();
const openSignatureStudio = () => {
  signatureModal.open(() => {
    store.setTool('signature');
    showToast('Click anywhere on a page to place your signature');
  });
};

const viewer = new DocumentViewer(openSignatureStudio);
store.setBeforeCloseHook(() => viewer.saveViewStateNow());
const sidebar = new PageSidebar(
  (index) => viewer.scrollToPage(index),
  () => mergeInput.click(),
  () => commandActions.openGoToPage()
);
const sidebarBackdrop = document.createElement('div');
sidebarBackdrop.className = 'sidebar-backdrop';
sidebarBackdrop.hidden = true;
sidebarBackdrop.addEventListener('click', () => {
  if (store.sidebarOpen) store.toggleSidebar();
});
let searchAbort: AbortController | null = null;
let searchRefreshTimer: number | null = null;
let searchMatches: SearchMatch[] = [];
let activeSearchIndex = -1;
let searchCapped = false;
let searchInProgress = false;

async function runDocumentSearch(query: string): Promise<void> {
  searchAbort?.abort();
  searchAbort = null;

  const doc = store.doc;
  const clean = query.trim();
  if (!doc || !clean) {
    searchMatches = [];
    activeSearchIndex = -1;
    searchCapped = false;
    searchInProgress = false;
    findBar.setMatchStatus(0, 0, query);
    viewer.setSearchMatches([], -1, false);
    return;
  }

  const controller = new AbortController();
  searchAbort = controller;
  searchMatches = [];
  activeSearchIndex = -1;
  searchCapped = false;
  searchInProgress = true;
  let jumpedToFirst = false;
  findBar.setMatchStatus(0, 0, clean, { searching: true });

  await searchDocumentIncremental(doc, clean, {
    startPageIndex: store.currentPageIndex,
    signal: controller.signal,
    onProgress: ({ matches, done, capped }) => {
      if (controller.signal.aborted || store.doc !== doc) return;
      searchMatches = matches;
      searchCapped = capped;
      searchInProgress = !done;

      if (matches.length === 0) {
        activeSearchIndex = -1;
        findBar.setMatchStatus(0, 0, clean, { searching: !done, capped });
        if (done) viewer.setSearchMatches([], -1, false);
        return;
      }

      if (!jumpedToFirst) {
        jumpedToFirst = true;
        activeSearchIndex = 0;
        findBar.setMatchStatus(activeSearchIndex, matches.length, clean, { searching: !done, capped });
        viewer.setSearchMatches(matches, activeSearchIndex, true);
      } else {
        if (activeSearchIndex < 0 || activeSearchIndex >= matches.length) activeSearchIndex = 0;
        findBar.setMatchStatus(activeSearchIndex, matches.length, clean, { searching: !done, capped });
        viewer.setSearchMatches(matches, activeSearchIndex, false);
      }
    },
  });
}

function stepDocumentSearch(delta: 1 | -1): void {
  if (searchMatches.length === 0) return;
  activeSearchIndex = (activeSearchIndex + delta + searchMatches.length) % searchMatches.length;
  findBar.setMatchStatus(activeSearchIndex, searchMatches.length, findBar.query, {
    searching: searchInProgress,
    capped: searchCapped,
  });
  viewer.setSearchMatches(searchMatches, activeSearchIndex, true);
}

const findBar = new FindBar({
  onInputActivity: () => {
    viewer.pauseBackgroundWork(500);
    if (searchAbort) {
      searchAbort.abort();
      searchAbort = null;
      searchInProgress = false;
    }
  },
  onQueryChange: (q) => void runDocumentSearch(q),
  onStep: (delta) => stepDocumentSearch(delta),
  onClose: () => {
    searchAbort?.abort();
    searchAbort = null;
    searchMatches = [];
    activeSearchIndex = -1;
    searchCapped = false;
    searchInProgress = false;
    viewer.setSearchMatches([], -1, false);
  },
});

editorShellEl.append(sidebarBackdrop, sidebar.el, viewer.el, findBar.el);

const homeView = new HomeView({
  onOpenPicker: () => void openLocalFilePicker(),
  onTrySample: () => void openSamplePdf(),
  onOpenGoogleDrive: isGoogleDriveConfigured() ? () => void handleOpenFromGoogleDrive() : undefined,
  onOpenDropbox: isDropboxConfigured() ? () => void handleOpenFromDropbox() : undefined,
  onOpenOneDrive: isOneDriveConfigured() ? () => void handleOpenFromOneDrive() : undefined,
  onOpenUrl: () => void handleOpenFromUrl(),
  onOpenRecent: (id) => void openRecent(id),
  onDeleteRecent: (id) => void store.removeRecent(id),
  onOpenPalette: () => palette.open(),
});
if (new URLSearchParams(window.location.search).has('doc')) {
  homeView.el.hidden = true;
}
workspaceEl.appendChild(homeView.el);

// Build floating bottom tool dock
function buildToolDock(): void {
  toolDockEl.innerHTML = '';
  for (const t of TOOLS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dock-btn';
    btn.dataset.toolId = t.id;
    btn.title = `${t.label} (${t.key})`;
    btn.innerHTML = `${iconSvg(t.icon, 16)}<span>${t.label}</span>`;
    btn.addEventListener('click', () => {
      if (t.id === 'signature') {
        if (!store.activeSignatureDataUrl || store.tool === 'signature') {
          openSignatureStudio();
        } else {
          store.setTool('signature');
          showToast('Click on the page to place signature — click Sign again to change');
        }
      } else {
        store.setTool(t.id);
      }
    });
    toolDockEl.appendChild(btn);
  }
}
buildToolDock();

function syncThemeIcon(): void {
  const dark = getTheme() === 'dark';
  themeBtn.innerHTML = iconSvg(dark ? 'sun' : 'moon', 16);
  themeBtn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
}
syncThemeIcon();

async function openPdfBuffer(
  name: string,
  buffer: ArrayBuffer,
  opts?: { cloudSource?: CloudSource; fileHandle?: FileSystemFileHandleLike | null },
): Promise<void> {
  try {
    activeFileHandle = opts?.fileHandle ?? null;
    const srcId = uid('src');
    const pdf = await loadPdfBuffer(srcId, buffer);
    const pages: PageSpec[] = Array.from({ length: pdf.numPages }, (_, i) => ({
      id: uid('pg'),
      docId: srcId,
      sourcePageIndex: i,
      rotation: 0,
    }));
    const now = Date.now();
    const record: DocRecord = {
      id: uid('doc'),
      name: name.replace(/\.pdf$/i, '') || 'Untitled',
      createdAt: now,
      updatedAt: now,
      thumbnailDataUrl: '',
      sourceDocs: { [srcId]: buffer },
      sourcePageCounts: { [srcId]: pdf.numPages },
      cloudSource: opts?.cloudSource,
      pages,
      formValues: {},
      overlays: [],
    };
    await store.openDocumentRecord(record, true);
    showToast(`Opened ${record.name} (${pages.length} ${pages.length === 1 ? 'page' : 'pages'})`);
  } catch (err) {
    console.error(err);
    showToast('Could not open that PDF file');
  }
}

async function openLocalFilePicker(): Promise<void> {
  const win = window as unknown as {
    showOpenFilePicker?: (opts: unknown) => Promise<FileSystemFileHandleLike[]>;
  };
  if (typeof win.showOpenFilePicker === 'function') {
    try {
      const [handle] = await win.showOpenFilePicker({
        types: [{ description: 'PDF Documents', accept: { 'application/pdf': ['.pdf'] } }],
        multiple: false,
      });
      if (!handle) return;
      const file = await handle.getFile();
      const slowToast = window.setTimeout(() => showToast(`Opening ${file.name}…`), 160);
      try {
        await openPdfBuffer(file.name, await file.arrayBuffer(), { fileHandle: handle });
      } finally {
        window.clearTimeout(slowToast);
      }
      return;
    } catch (err) {
      if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') return;
      // Fall back to standard <input type="file">
    }
  }
  openInput.click();
}

async function handleOpenFromGoogleDrive(): Promise<void> {
  try {
    const picked = await pickFromGoogleDrive();
    if (!picked) return;
    await openPdfBuffer(picked.name, picked.buffer, {
      cloudSource: {
        provider: 'google-drive',
        id: picked.fileId,
        name: picked.name,
        webUrl: picked.webUrl,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Google Drive import failed';
    if (msg === 'POPUP_BLOCKED') {
      showToast('Google sign-in ready', {
        label: 'Continue',
        onClick: () => handleOpenFromGoogleDrive(),
      });
    } else if (!/cancel|closed/i.test(msg)) {
      showToast(msg);
    }
  }
}

async function handleOpenFromDropbox(): Promise<void> {
  try {
    // Authenticate synchronously inside click gesture before opening modal
    await getDropboxToken();
    const entriesMap = new Map<string, { name: string; path: string }>();
    const chosenPath = await cloudPickerModal.pickFromList('Open from Dropbox', async (query) => {
      const entries = await listDropboxPdfs(query);
      entriesMap.clear();
      return entries.map((e) => {
        entriesMap.set(e.path, { name: e.name, path: e.path });
        return { id: e.path, name: e.name, subtitle: e.path };
      });
    });
    if (!chosenPath) return;
    const entry = entriesMap.get(chosenPath);
    showToast(`Downloading ${entry?.name ?? 'PDF'} from Dropbox…`);
    const buf = await downloadDropboxPdf(chosenPath);
    await openPdfBuffer(entry?.name ?? 'document.pdf', buf, {
      cloudSource: { provider: 'dropbox', id: chosenPath, name: entry?.name ?? 'document.pdf' },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Dropbox import failed';
    if (!/cancel/i.test(msg)) showToast(msg);
  }
}

async function handleOpenFromOneDrive(): Promise<void> {
  try {
    // Authenticate synchronously inside click gesture before opening modal
    await getOneDriveToken();
    const entriesMap = new Map<string, { name: string; webUrl?: string }>();
    const chosenId = await cloudPickerModal.pickFromList('Open from OneDrive', async (query) => {
      const entries = await listOneDrivePdfs(query);
      entriesMap.clear();
      return entries.map((e) => {
        entriesMap.set(e.id, { name: e.name, webUrl: e.webUrl });
        return {
          id: e.id,
          name: e.name,
          subtitle: e.modified ? `Updated ${new Date(e.modified).toLocaleDateString()}` : undefined,
        };
      });
    });
    if (!chosenId) return;
    const entry = entriesMap.get(chosenId);
    showToast(`Downloading ${entry?.name ?? 'PDF'} from OneDrive…`);
    const buf = await downloadOneDrivePdf(chosenId);
    await openPdfBuffer(entry?.name ?? 'document.pdf', buf, {
      cloudSource: {
        provider: 'onedrive',
        id: chosenId,
        name: entry?.name ?? 'document.pdf',
        webUrl: entry?.webUrl,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OneDrive import failed';
    if (!/cancel/i.test(msg)) showToast(msg);
  }
}

async function handleOpenFromUrl(): Promise<void> {
  const rawUrl = await cloudPickerModal.promptUrl();
  if (!rawUrl) return;
  try {
    showToast('Fetching PDF…');
    const fetched = await fetchPdfFromUrl(rawUrl);
    await openPdfBuffer(fetched.name, fetched.buffer);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Could not load PDF from that URL');
  }
}

async function openPdfFile(file: File): Promise<void> {
  const slowToast = window.setTimeout(() => showToast(`Opening ${file.name}…`), 160);
  try {
    const buf = await file.arrayBuffer();
    await openPdfBuffer(file.name, buf);
  } finally {
    window.clearTimeout(slowToast);
  }
}

async function mergePdfFile(file: File): Promise<void> {
  if (!store.doc) {
    await openPdfFile(file);
    return;
  }
  const slowToast = window.setTimeout(() => showToast(`Merging ${file.name}…`), 160);
  try {
    const buf = await file.arrayBuffer();
    const srcId = uid('src');
    const pdf = await loadPdfBuffer(srcId, buf);
    store.appendSourceDocument(srcId, buf, pdf.numPages);
    showToast(`Merged ${pdf.numPages} ${pdf.numPages === 1 ? 'page' : 'pages'} from ${file.name}`);
  } catch (err) {
    console.error(err);
    showToast('Could not merge that PDF file');
  } finally {
    window.clearTimeout(slowToast);
  }
}

async function openSamplePdf(): Promise<void> {
  const { createSamplePdf } = await import('./pdf/sample');
  const buf = await createSamplePdf();
  await openPdfBuffer('Sample Sign-Off Form.pdf', buf);
}

async function openRecent(id: string): Promise<void> {
  const ok = await store.openRecentById(id);
  if (!ok) {
    syncShell();
    showToast('Document not found');
  }
}

function canNativeSharePdf(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  if (typeof navigator.canShare !== 'function') return true;
  try {
    return navigator.canShare({
      files: [new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'document.pdf', { type: 'application/pdf' })],
    });
  } catch {
    return false;
  }
}

function isTouchUi(): boolean {
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
  );
}

function isIosStandalonePwa(): boolean {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return standalone && /iPhone|iPad|iPod/i.test(navigator.userAgent);
}

function hasFileSystemSave(): boolean {
  return typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function buildExportPdf(flatten: boolean): Promise<{ bytes: Uint8Array; blob: Blob; filename: string; doc: DocRecord }> {
  const doc = store.doc;
  if (!doc) throw new Error('No document open');
  const suffix = flatten ? '-flattened' : '';
  const filename = `${doc.name || 'document'}${suffix}.pdf`;
  const bytes = await getOrBuildExportBytes(doc, flatten);
  const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
  return { bytes, blob, filename, doc };
}

async function handleExport(flatten: boolean): Promise<void> {
  if (isIosStandalonePwa() && canNativeSharePdf()) {
    await handleSharePdf(flatten);
    return;
  }
  const doc = store.doc;
  if (!doc) return;
  try {
    if (!getCachedExportBytes(doc.id, flatten)) {
      showToast(flatten ? 'Exporting flattened PDF…' : 'Exporting PDF…');
    }
    const { blob, filename } = await buildExportPdf(flatten);
    triggerBlobDownload(blob, filename);
    showToast(`Downloaded ${filename}`);
  } catch (err) {
    console.error(err);
    showToast('Export failed — see console for details');
  }
}

async function handleSharePdf(flatten = false): Promise<void> {
  const doc = store.doc;
  if (!doc) return;
  if (!canNativeSharePdf()) {
    await handleExport(flatten);
    return;
  }
  const suffix = flatten ? '-flattened' : '';
  const filename = `${doc.name || 'document'}${suffix}.pdf`;

  // Fast 0ms path: if background export cache is warm (or untouched), call navigator.share()
  // SYNCHRONOUSLY inside the user tap so iOS opens the Share Sheet immediately in 1 step!
  const cachedBytes = getCachedExportBytes(doc.id, flatten);
  if (cachedBytes) {
    const file = new File([cachedBytes as BlobPart], filename, { type: 'application/pdf' });
    try {
      await navigator.share({ files: [file], title: doc.name });
      return;
    } catch (shareErr) {
      if (shareErr && typeof shareErr === 'object' && 'name' in shareErr && shareErr.name === 'AbortError') {
        return;
      }
      console.error(shareErr);
      showToast('Share failed');
      return;
    }
  }

  try {
    showToast('Preparing PDF to share…');
    const { bytes } = await buildExportPdf(flatten);
    const file = new File([bytes as BlobPart], filename, { type: 'application/pdf' });
    try {
      await navigator.share({ files: [file], title: doc.name });
    } catch (shareErr) {
      if (shareErr && typeof shareErr === 'object' && 'name' in shareErr && shareErr.name === 'AbortError') {
        return;
      }
      // Fallback only if a massive freshly-edited PDF outlasted iOS's tap gesture window
      showToast(`${filename} ready`, {
        label: 'Tap to Share',
        onClick: async () => {
          try {
            await navigator.share({ files: [file], title: doc.name });
          } catch (retryErr) {
            if (!(retryErr && typeof retryErr === 'object' && 'name' in retryErr && retryErr.name === 'AbortError')) {
              triggerBlobDownload(new Blob([bytes as BlobPart], { type: 'application/pdf' }), filename);
              showToast(`Downloaded ${filename}`);
            }
          }
        },
      });
    }
  } catch (err) {
    console.error(err);
    showToast('Share failed');
  }
}

async function handleSaveBackToFile(): Promise<void> {
  const doc = store.doc;
  if (!doc || !activeFileHandle) return;
  try {
    showToast(`Saving to ${activeFileHandle.name}…`);
    const { bytes } = await buildExportPdf(false);
    const writable = await activeFileHandle.createWritable();
    await writable.write(bytes);
    await writable.close();
    showToast(`Saved ${activeFileHandle.name}`);
  } catch (err) {
    console.error(err);
    showToast('Could not write back to file — use Download or Save As');
  }
}

async function handleSaveAsPdf(): Promise<void> {
  const doc = store.doc;
  if (!doc) return;
  const win = window as unknown as {
    showSaveFilePicker?: (opts: unknown) => Promise<FileSystemFileHandleLike>;
  };
  if (typeof win.showSaveFilePicker !== 'function') {
    await handleExport(false);
    return;
  }
  try {
    const suggestedName = `${doc.name || 'document'}.pdf`;
    const handle = await win.showSaveFilePicker({
      suggestedName,
      types: [{ description: 'PDF Document', accept: { 'application/pdf': ['.pdf'] } }],
    });
    showToast(`Saving ${handle.name}…`);
    const { bytes } = await buildExportPdf(false);
    const writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
    activeFileHandle = handle;
    showToast(`Saved ${handle.name}`);
  } catch (err) {
    if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') return;
    console.error(err);
    showToast('Save As failed');
  }
}

async function handleSaveToGoogleDrive(openInGmailAfter = false): Promise<void> {
  const doc = store.doc;
  if (!doc) return;
  try {
    // Acquire OAuth token FIRST (synchronously inside click gesture before async PDF export)
    // so Safari/iOS and Chrome never block the Google sign-in popup.
    const token = await getGoogleAccessToken();
    showToast('Saving privately to Google Drive…');
    const { bytes, filename } = await buildExportPdf(false);
    const existingFileId = doc.cloudSource?.provider === 'google-drive' ? doc.cloudSource.id : undefined;
    const saved = await saveToGoogleDrive({ filename, bytes, existingFileId, token });
    doc.cloudSource = {
      provider: 'google-drive',
      id: saved.fileId,
      name: saved.name,
      webUrl: saved.webUrl,
    };
    store.touchAndSave();
    if (openInGmailAfter) {
      const subject = encodeURIComponent(doc.name || 'PDF Document');
      const body = encodeURIComponent(
        saved.webUrl ? `Here is ${saved.name}:\n${saved.webUrl}` : `Attached: ${saved.name}`,
      );
      const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&su=${subject}&body=${body}`;
      const opened = window.open(gmailUrl, '_blank', 'noopener,noreferrer');
      if (opened) {
        showToast('Saved privately to Drive — Gmail will prompt to share');
      } else {
        // Safari/iOS blocks window.open after async upload; offer a 1-tap synchronous button
        showToast('Saved privately to Drive', {
          label: 'Open Gmail',
          onClick: () => openExternalUrl(gmailUrl),
        });
      }
    } else if (saved.webUrl) {
      showToast(`Saved ${saved.name} privately to Drive`, {
        label: 'Open',
        onClick: () => openExternalUrl(saved.webUrl!),
      });
    } else {
      showToast(`Saved ${saved.name} privately to Drive`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Google Drive save failed';
    if (msg === 'POPUP_BLOCKED') {
      showToast('Google sign-in ready', {
        label: 'Continue',
        onClick: () => handleSaveToGoogleDrive(openInGmailAfter),
      });
    } else if (!/cancel|closed/i.test(msg)) {
      showToast(msg);
    }
  }
}

async function handleSaveToDropbox(): Promise<void> {
  const doc = store.doc;
  if (!doc) return;
  try {
    // Authenticate FIRST inside click gesture so Safari/iOS never blocks the OAuth popup
    const token = await getDropboxToken();
    showToast('Saving privately to Dropbox…');
    const { bytes, filename } = await buildExportPdf(false);
    const existingPath = doc.cloudSource?.provider === 'dropbox' ? doc.cloudSource.id : undefined;
    const saved = await saveToDropbox({ filename, bytes, existingPath, token });
    doc.cloudSource = { provider: 'dropbox', id: saved.path, name: saved.name };
    store.touchAndSave();
    showToast(`Saved ${saved.name} to Dropbox`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Dropbox save failed';
    if (!/cancel/i.test(msg)) showToast(msg);
  }
}

async function handleSaveToOneDrive(): Promise<void> {
  const doc = store.doc;
  if (!doc) return;
  try {
    // Authenticate FIRST inside click gesture so Safari/iOS never blocks the OAuth popup
    const token = await getOneDriveToken();
    showToast('Saving privately to OneDrive…');
    const { bytes, filename } = await buildExportPdf(false);
    const existingItemId = doc.cloudSource?.provider === 'onedrive' ? doc.cloudSource.id : undefined;
    const saved = await saveToOneDrive({ filename, bytes, existingItemId, token });
    doc.cloudSource = {
      provider: 'onedrive',
      id: saved.itemId,
      name: saved.name,
      webUrl: saved.webUrl,
    };
    store.touchAndSave();
    if (saved.webUrl) {
      showToast(`Saved ${saved.name} to OneDrive`, {
        label: 'Open',
        onClick: () => openExternalUrl(saved.webUrl!),
      });
    } else {
      showToast(`Saved ${saved.name} to OneDrive`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OneDrive save failed';
    if (!/cancel/i.test(msg)) showToast(msg);
  }
}

async function handleCopyPageImage(): Promise<void> {
  const doc = store.doc;
  if (!doc) return;
  const page = doc.pages[store.currentPageIndex];
  if (!page) return;
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    showToast('Clipboard image copy is not supported in this browser');
    return;
  }
  try {
    const pngPromise = (async () => {
      const bytes = await getOrBuildExportBytes(doc, true);
      const buf = new Uint8Array(bytes).buffer;
      const canvas = await renderBufferPageToCanvas(buf, store.currentPageIndex, 2, true);
      return await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png')
      );
    })();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
    showToast(`Copied page ${store.currentPageIndex + 1} to clipboard`);
  } catch (err) {
    console.error(err);
    showToast('Could not copy page image');
  }
}

async function createPdfFromImageBlob(blob: Blob): Promise<void> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    canvas.getContext('2d')!.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png')
    );
    const { PDFDocument } = await import('pdf-lib');
    const pdfDoc = await PDFDocument.create();
    const embedded = await pdfDoc.embedPng(await pngBlob.arrayBuffer());
    const maxW = 612;
    const scale = Math.min(1, maxW / embedded.width);
    const page = pdfDoc.addPage([embedded.width * scale, embedded.height * scale]);
    page.drawImage(embedded, { x: 0, y: 0, width: embedded.width * scale, height: embedded.height * scale });
    const bytes = await pdfDoc.save();
    await openPdfBuffer('Pasted Image.pdf', new Uint8Array(bytes).buffer);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function tryOpenPdfUrl(urlStr: string): Promise<boolean> {
  if (!/^https?:\/\/\S+$/i.test(urlStr)) return false;
  try {
    const res = await fetch(urlStr);
    if (!res.ok) return false;
    const buf = await res.arrayBuffer();
    const head = new Uint8Array(buf.slice(0, 5));
    const isPdf = String.fromCharCode(...head) === '%PDF-';
    if (!isPdf) return false;
    const pathName = new URL(urlStr).pathname.split('/').pop() || 'Document.pdf';
    await openPdfBuffer(decodeURIComponent(pathName), buf);
    return true;
  } catch {
    return false;
  }
}

async function placeImageBlobOnCurrentPage(blob: Blob): Promise<void> {
  const doc = store.doc;
  if (!doc) {
    await createPdfFromImageBlob(blob);
    return;
  }
  const page = doc.pages[store.currentPageIndex];
  if (!page) return;

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const maxDim = 1200;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/png');

    const w = 0.34;
    const aspect = canvas.height / Math.max(1, canvas.width);
    const h = Math.min(0.45, Math.max(0.05, w * aspect * 0.77));
    store.addOverlay(
      {
        id: uid('ov'),
        pageId: page.id,
        type: 'signature',
        x: Math.max(0.05, (1 - w) / 2),
        y: Math.max(0.08, (1 - h) / 2),
        w,
        h,
        dataUrl,
      },
      true
    );
    store.setTool('select');
    showToast('Pasted image onto page');
  } finally {
    URL.revokeObjectURL(url);
  }
}

function placeTextOnCurrentPage(rawText: string): void {
  const text = rawText.trim();
  if (!text) return;
  const doc = store.doc;
  if (!doc) {
    showToast('Open a PDF first to paste text onto it');
    return;
  }
  const page = doc.pages[store.currentPageIndex];
  if (!page) return;

  const lines = text.split('\n');
  const maxLen = Math.max(...lines.map((l) => l.length));
  const w = Math.min(0.7, Math.max(0.18, maxLen * 0.012 + 0.04));
  const h = Math.min(0.4, Math.max(0.036, lines.length * 0.026 + 0.012));

  store.addOverlay(
    {
      id: uid('ov'),
      pageId: page.id,
      type: 'text',
      x: Math.max(0.06, (1 - w) / 2),
      y: 0.25,
      w,
      h,
      text,
      fontSize: 13,
      color: '#111827',
      fontWeight: 'normal',
    },
    true
  );
  store.setTool('select');
  showToast('Pasted text onto page');
}

async function handlePasteFromClipboard(): Promise<void> {
  try {
    if (navigator.clipboard?.read) {
      const items = await navigator.clipboard.read();
      // Priority 1: PDF file
      for (const item of items) {
        const pdfType = item.types.find((t) => t === 'application/pdf' || t === 'web application/pdf');
        if (pdfType) {
          const blob = await item.getType(pdfType);
          await openPdfBuffer('Pasted Document.pdf', await blob.arrayBuffer());
          return;
        }
      }
      // Priority 2: Image
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          const blob = await item.getType(imgType);
          await placeImageBlobOnCurrentPage(blob);
          return;
        }
      }
      // Priority 3: Plain text (on Home screen, try opening a copied PDF URL; inside a doc, paste text)
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          const blob = await item.getType('text/plain');
          const text = (await blob.text()).trim();
          if (text) {
            if (!store.doc) {
              if (await tryOpenPdfUrl(text)) return;
              showToast('Browsers block pasting PDF files from clipboard — use Open PDF');
              return;
            }
            placeTextOnCurrentPage(text);
            return;
          }
        }
      }
      showToast(
        store.doc
          ? 'Clipboard is empty or unsupported'
          : 'Browsers block pasting PDF files from clipboard — use Open PDF'
      );
      return;
    }

    if (navigator.clipboard?.readText) {
      const text = (await navigator.clipboard.readText()).trim();
      if (!store.doc) {
        if (text && (await tryOpenPdfUrl(text))) return;
        showToast('Browsers block pasting PDF files from clipboard — use Open PDF');
      } else if (text) {
        placeTextOnCurrentPage(text);
      } else {
        showToast('Clipboard is empty');
      }
      return;
    }

    showToast('Clipboard read is not supported in this browser — use Open PDF');
  } catch (err) {
    console.error(err);
    showToast('Clipboard permission denied or unsupported');
  }
}

function openExternalUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

const commandActions = {
  openFilePicker: () => void openLocalFilePicker(),
  openFromGoogleDrive: handleOpenFromGoogleDrive,
  openFromDropbox: handleOpenFromDropbox,
  openFromOneDrive: handleOpenFromOneDrive,
  openFromUrl: handleOpenFromUrl,
  hasGoogleDrive: isGoogleDriveConfigured,
  hasDropbox: isDropboxConfigured,
  hasOneDrive: isOneDriveConfigured,
  hasFileSystemSave,
  openRecent: (id: string) => void openRecent(id),
  mergeFilePicker: () => mergeInput.click(),
  pasteFromClipboard: handlePasteFromClipboard,
  openSamplePdf,
  exportPdf: handleExport,
  saveAsPdf: handleSaveAsPdf,
  saveToGoogleDrive: () => handleSaveToGoogleDrive(false),
  saveToDriveAndEmail: () => handleSaveToGoogleDrive(true),
  saveToDropbox: handleSaveToDropbox,
  saveToOneDrive: handleSaveToOneDrive,
  sharePdf: () => handleSharePdf(false),
  copyPageImage: handleCopyPageImage,
  openSignatureModal: openSignatureStudio,
  openFind: () => {
    if (store.doc) findBar.open();
  },
  fitWidth: () => store.setZoom(viewer.getFitWidthScale()),
  toggleTheme: () => {
    toggleTheme();
    syncThemeIcon();
  },
  promptRename: () => {
    docTitleInput.focus({ preventScroll: true });
    docTitleInput.select();
  },
  openGoToPage: () => {
    if (findBar.isOpen) findBar.close();
    viewer.openGoToPage();
  },
  jumpToPage: (index: number) => viewer.scrollToPage(index),
  likeDev: () => {
    showToast('Thanks for the ★! Opening GitHub…');
    openExternalUrl('https://github.com/v2kovac/folio');
  },
  reportIssue: () => {
    const body = encodeURIComponent(
      `### What happened?\n\n\n### Environment\n- Viewport: ${window.innerWidth}x${window.innerHeight}\n- User Agent: ${navigator.userAgent}\n`
    );
    openExternalUrl(`https://github.com/v2kovac/folio/issues/new?body=${body}`);
  },
};

const palette = new CommandPalette(() => buildCommands(commandActions), {
  canSearchInDoc: () => Boolean(store.doc),
  onSearchInDoc: (query) => {
    if (store.doc) findBar.open(query);
  },
  getPageCount: () => store.doc?.pages.length ?? 0,
  onJumpToPage: (index) => viewer.scrollToPage(index),
});

// Wire header controls
appEl.querySelector('[data-home]')!.addEventListener('click', () => {
  if (store.doc) void store.closeDocument();
});
appEl.querySelector('[data-sidebar-toggle]')!.addEventListener('click', () => store.toggleSidebar());
appEl.querySelector('[data-toolbar-toggle]')!.addEventListener('click', () => store.toggleToolbar());
appEl.querySelector('[data-find-trigger]')!.addEventListener('click', () => {
  if (!store.doc) return;
  if (findBar.isOpen) findBar.close();
  else findBar.open();
});
appEl.querySelector('[data-palette-trigger]')!.addEventListener('click', () => palette.open());
appEl.querySelector('[data-zoom-out]')!.addEventListener('click', () => store.setZoom(store.zoom - 0.15));
appEl.querySelector('[data-zoom-in]')!.addEventListener('click', () => store.setZoom(store.zoom + 0.15));
zoomLabelEl.addEventListener('click', () => commandActions.fitWidth());
appEl.querySelector('[data-m-zoom-out]')!.addEventListener('click', () => store.setZoom(store.zoom - 0.15));
appEl.querySelector('[data-m-zoom-in]')!.addEventListener('click', () => store.setZoom(store.zoom + 0.15));
mobileZoomLabelEl.addEventListener('click', () => commandActions.fitWidth());
undoBtn.addEventListener('click', () => store.undo());
redoBtn.addEventListener('click', () => store.redo());
const exportBtn = appEl.querySelector<HTMLButtonElement>('[data-export]')!;
const exportMenu = new ExportMenu(exportBtn, (): ExportMenuItem[] => {
  const doc = store.doc;
  if (!doc) return [];
  // Warm the off-thread export immediately if not already cached
  scheduleBackgroundExport(doc, 0);
  const items: ExportMenuItem[] = [];
  const nativeShare = canNativeSharePdf();
  const touch = isTouchUi();
  const iosPwa = isIosStandalonePwa();

  if (nativeShare && touch) {
    items.push({
      id: 'share',
      label: iosPwa ? 'Share / Save PDF…' : 'Share / Copy PDF…',
      sublabel: 'Copy PDF, Save to Files, Mail, Gmail, AirDrop',
      icon: 'share',
      section: 'Save & Share',
      primary: true,
      run: () => handleSharePdf(false),
    });
  }

  if (activeFileHandle) {
    items.push({
      id: 'save-back-file',
      label: `Save to ${activeFileHandle.name}`,
      sublabel: 'Overwrite original file on disk / synced folder',
      icon: 'save',
      section: 'Save & Share',
      primary: !touch,
      run: () => handleSaveBackToFile(),
    });
  }

  if (iosPwa && nativeShare) {
    // In iPhone Home-Screen PWAs, Apple strips Safari's Download Manager so <a download> opens
    // a full-screen Quick Look dead-end. Route flattened export through the native Share Sheet instead.
    items.push({
      id: 'share-flat',
      label: 'Share / Save Flattened PDF…',
      sublabel: 'Locked form fields & annotations',
      icon: 'share',
      section: 'Save & Share',
      run: () => handleSharePdf(true),
    });
  } else {
    items.push({
      id: 'download',
      label: 'Download PDF',
      sublabel: 'Editable form fields & annotations',
      icon: 'download',
      section: 'Save & Share',
      primary: !touch && !activeFileHandle,
      run: () => handleExport(false),
    });
    items.push({
      id: 'download-flat',
      label: 'Download Flattened PDF',
      sublabel: 'Locked form fields & annotations',
      icon: 'download',
      section: 'Save & Share',
      run: () => handleExport(true),
    });
  }

  if (hasFileSystemSave()) {
    items.push({
      id: 'save-as',
      label: 'Save As…',
      sublabel: 'Pick local, iCloud, Drive, or Dropbox folder',
      icon: 'save',
      section: 'Save & Share',
      run: () => handleSaveAsPdf(),
    });
  }

  if (nativeShare && !touch) {
    items.push({
      id: 'share-desktop',
      label: 'Share PDF…',
      sublabel: 'AirDrop, Mail, Messages',
      icon: 'share',
      section: 'Save & Share',
      run: () => handleSharePdf(false),
    });
  }

  items.push({
    id: 'copy-image',
    label: 'Copy Page as Image',
    sublabel: 'Copies current page PNG to clipboard',
    icon: 'copy',
    section: 'Save & Share',
    run: () => handleCopyPageImage(),
  });

  if (isGoogleDriveConfigured()) {
    preloadGoogleAuth();
    const isSameDrive = doc.cloudSource?.provider === 'google-drive';
    items.push({
      id: 'save-gdrive',
      label: isSameDrive ? 'Save Back to Google Drive' : 'Save to Google Drive',
      sublabel: isSameDrive ? `Update private file ${doc.cloudSource!.name}` : 'Upload privately to your Drive',
      icon: 'cloud',
      section: 'Cloud',
      run: () => handleSaveToGoogleDrive(false),
    });
    items.push({
      id: 'save-gdrive-gmail',
      label: 'Save to Drive & Email in Gmail',
      sublabel: 'Private Drive file — Gmail prompts to share',
      icon: 'mail',
      section: 'Cloud',
      run: () => handleSaveToGoogleDrive(true),
    });
  }

  if (isDropboxConfigured()) {
    const isSame = doc.cloudSource?.provider === 'dropbox';
    items.push({
      id: 'save-dropbox',
      label: isSame ? 'Save Back to Dropbox' : 'Save to Dropbox',
      sublabel: isSame ? `Update ${doc.cloudSource!.name}` : 'Upload edited PDF to Dropbox',
      icon: 'cloud',
      section: 'Cloud',
      run: () => handleSaveToDropbox(),
    });
  }

  if (isOneDriveConfigured()) {
    const isSame = doc.cloudSource?.provider === 'onedrive';
    items.push({
      id: 'save-onedrive',
      label: isSame ? 'Save Back to OneDrive' : 'Save to OneDrive',
      sublabel: isSame ? `Update ${doc.cloudSource!.name}` : 'Upload edited PDF to OneDrive',
      icon: 'cloud',
      section: 'Cloud',
      run: () => handleSaveToOneDrive(),
    });
  }

  return items;
});

themeBtn.addEventListener('click', () => commandActions.toggleTheme());
exportBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  exportMenu.toggle();
});

docTitleInput.addEventListener('change', () => {
  store.renameDocument(docTitleInput.value);
});
docTitleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') docTitleInput.blur();
});

openInput.addEventListener('change', async () => {
  const file = openInput.files?.[0];
  openInput.value = '';
  if (file) await openPdfFile(file);
});

mergeInput.addEventListener('change', async () => {
  const file = mergeInput.files?.[0];
  mergeInput.value = '';
  if (file) await mergePdfFile(file);
});

// Global drag-and-drop anywhere in the window
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  dropOverlayEl.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlayEl.hidden = true;
});
window.addEventListener('drop', async (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlayEl.hidden = true;
  const pdfFile = Array.from(e.dataTransfer.files).find(
    (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
  );
  if (pdfFile) {
    await openPdfFile(pdfFile);
  } else {
    showToast('Please drop a .pdf file');
  }
});

// Global Ctrl/Cmd+V paste support (PDF files, images, or text when not typing)
window.addEventListener('paste', async (e) => {
  const target = e.target as HTMLElement | null;
  const isTyping =
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable);
  if (isTyping) return;

  const cd = e.clipboardData;
  if (!cd) return;

  const files = Array.from(cd.files || []);
  const pdfFile = files.find((f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
  if (pdfFile) {
    e.preventDefault();
    await openPdfFile(pdfFile);
    return;
  }

  const imgFile = files.find((f) => f.type.startsWith('image/'));
  if (imgFile) {
    e.preventDefault();
    await placeImageBlobOnCurrentPage(imgFile);
    return;
  }

  const text = cd.getData('text/plain');
  if (text && text.trim() && store.doc) {
    e.preventDefault();
    placeTextOnCurrentPage(text);
  }
});

// Global keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const meta = e.metaKey || e.ctrlKey;
  const target = e.target as HTMLElement | null;
  const isTyping =
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable);

  if (meta && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!signatureModal.isOpen) palette.toggle();
    return;
  }

  if (palette.isOpen || signatureModal.isOpen) return;

  if (meta && e.key.toLowerCase() === 'f') {
    if (store.doc) {
      e.preventDefault();
      findBar.open();
      return;
    }
    if (homeView.focusSearch()) {
      e.preventDefault();
      return;
    }
  }

  if (meta && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    openInput.click();
    return;
  }

  if (!store.doc) return;

  if (meta && e.key.toLowerCase() === 's') {
    e.preventDefault();
    void handleExport(e.shiftKey);
    return;
  }

  if (meta && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    store.toggleSidebar();
    return;
  }

  if (meta && e.key === '.') {
    e.preventDefault();
    store.toggleToolbar();
    return;
  }

  if (meta && e.key.toLowerCase() === 'z' && !isTyping) {
    e.preventDefault();
    if (e.shiftKey) store.redo();
    else store.undo();
    return;
  }

  if (meta && e.key.toLowerCase() === 'd' && store.selectedOverlayId && !isTyping) {
    e.preventDefault();
    store.duplicateSelectedOverlay();
    return;
  }

  if (meta && (e.key === '=' || e.key === '+')) {
    e.preventDefault();
    store.setZoom(store.zoom + 0.15);
    return;
  }
  if (meta && e.key === '-') {
    e.preventDefault();
    store.setZoom(store.zoom - 0.15);
    return;
  }
  if (meta && e.key === '0') {
    e.preventDefault();
    commandActions.fitWidth();
    return;
  }

  if (isTyping || meta || e.altKey) return;

  if (e.key === 'Escape') {
    if (findBar.isOpen) {
      findBar.close();
    } else if (store.tool !== 'select') {
      store.setTool('select');
    } else {
      store.selectOverlay(null);
    }
    return;
  }

  if ((e.key === 'Backspace' || e.key === 'Delete') && store.selectedOverlayId) {
    e.preventDefault();
    store.deleteOverlay(store.selectedOverlayId);
    return;
  }

  const key = e.key.toLowerCase();
  if (key === 'v') store.setTool('select');
  else if (key === 't') store.setTool('text');
  else if (key === 's') {
    if (!store.activeSignatureDataUrl) openSignatureStudio();
    else store.setTool('signature');
  } else if (key === 'c') store.setTool('check');
  else if (key === 'd') store.setTool('date');
  else if (key === 'h') store.setTool('highlight');
  else if (key === 'w') store.setTool('whiteout');
  else if (key === 'p') store.setTool('ink');
  else if (key === 'g') commandActions.openGoToPage();
  else if (key === 'r') store.rotatePage(store.currentPageIndex, 90);
});

// React to store changes cleanly
let lastZoom = store.zoom;
let awaitingFirstPaint = false;
function syncShell(): void {
  const hasDoc = Boolean(store.doc);
  appEl.classList.toggle('has-doc', hasDoc);
  appEl.querySelectorAll<HTMLElement>('.doc-only').forEach((el) => {
    el.hidden = !hasDoc;
  });
  editorShellEl.hidden = !hasDoc;
  if (hasDoc && awaitingFirstPaint) {
    // Keep Home covering (or stack hidden) until Page 1 finishes painting so there is zero blank-white flash on cold open
    viewer.el.classList.add('is-opening');
  } else {
    viewer.el.classList.remove('is-opening');
    homeView.el.classList.remove('is-covering');
    homeView.el.hidden = hasDoc;
  }
  toolDockEl.hidden = !(hasDoc && store.toolbarOpen);
  appEl.classList.toggle('is-toolbar-hidden', !store.toolbarOpen);
  appEl.querySelector('[data-toolbar-toggle]')?.setAttribute('aria-pressed', String(store.toolbarOpen));
  appEl.querySelector('[data-sidebar-toggle]')?.setAttribute('aria-pressed', String(store.sidebarOpen));

  if (store.doc) {
    if (document.activeElement !== docTitleInput) {
      docTitleInput.value = store.doc.name;
    }
    document.title = `${store.doc.name} — Folio`;
  } else {
    document.title = 'Folio — Fast Local PDF Editor';
  }

  const zoomText = `${Math.round(store.zoom * 100)}%`;
  zoomLabelEl.textContent = zoomText;
  mobileZoomLabelEl.textContent = zoomText;
  undoBtn.disabled = !store.canUndo;
  redoBtn.disabled = !store.canRedo;
  syncSaveBadge();

  toolDockEl.querySelectorAll<HTMLButtonElement>('.dock-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.toolId === store.tool);
  });

  viewer.syncCursorClass();
  sidebar.syncActive();
  sidebarBackdrop.hidden = !(store.doc && store.sidebarOpen && window.innerWidth <= 768);
}

function syncSaveBadge(): void {
  saveBadgeEl.textContent =
    store.saveStatus === 'saving' ? 'Saving…' : store.saveStatus === 'error' ? 'Save failed' : 'Saved';
  saveBadgeEl.classList.toggle('is-saving', store.saveStatus === 'saving');
  saveBadgeEl.title = store.lastStorageError ?? '';
}

let lastDetect = store.detectFields;
let reloadingForUpdate = false;

async function applyAppUpdate(): Promise<void> {
  if (reloadingForUpdate) return;
  reloadingForUpdate = true;
  try {
    await store.flushSave(true);
  } catch {
    // reload anyway so user gets the fresh client
  }
  window.location.reload();
}

updateToastEl.querySelector('[data-update-refresh]')!.addEventListener('click', () => {
  void applyAppUpdate();
});
updateToastEl.querySelector('[data-update-dismiss]')!.addEventListener('click', () => {
  updateToastEl.hidden = true;
});

let syncingFromPopstate = false;

function getDocIdFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get('doc');
}

function syncUrlWithDoc(docId: string | null, replace = false): void {
  if (syncingFromPopstate) return;
  if (getDocIdFromUrl() === docId) return;
  const nextUrl = new URL(window.location.href);
  if (docId) nextUrl.searchParams.set('doc', docId);
  else nextUrl.searchParams.delete('doc');
  if (replace) history.replaceState({ docId }, '', nextUrl);
  else history.pushState({ docId }, '', nextUrl);
}

let lastExportDocKey: string | null = null;
function syncBackgroundExport(force = false): void {
  const doc = store.doc;
  const nextKey = doc ? `${doc.id}:${doc.updatedAt}` : null;
  if (!force && nextKey === lastExportDocKey) return;
  lastExportDocKey = nextKey;
  invalidateExportCache();
  if (doc) scheduleBackgroundExport(doc);
}

store.subscribe((kind) => {
  if (kind === 'doc') {
    syncBackgroundExport(true);
    syncUrlWithDoc(store.doc?.id ?? null);
    findBar.close(true);
    clearSearchIndexCache();
    const savedView = store.doc ? loadDocViewState(store.doc.id) : null;
    if (!store.doc) {
      awaitingFirstPaint = false;
      clearPdfProxyCache();
    } else {
      // Hold Home cleanly until the real crisp PDFium page(s) finish painting (~30-60ms, zero blurry preview shift!)
      awaitingFirstPaint = true;
      if (!homeView.el.hidden) {
        homeView.el.classList.add('is-covering');
      }
    }
    syncShell();
    sidebar.render(true);
    const finishFirstPaint = () => {
      if (!awaitingFirstPaint) return;
      awaitingFirstPaint = false;
      viewer.el.classList.remove('is-opening');
      homeView.el.classList.remove('is-covering');
      homeView.el.hidden = Boolean(store.doc);
    };
    const snapshotInitialSave = () => {
      if (!store.doc) return;
      const firstCanvas = viewer.getFirstPageCanvas();
      store.flushInitialSave(firstCanvas ? snapshotCanvasThumbnail(firstCanvas) : undefined);
    };
    void viewer
      .rebuildPages({
        fitInitialZoom: true,
        savedView,
        onZoomReady: () => {
          lastZoom = store.zoom;
        },
        onFirstPaint: () => {
          finishFirstPaint();
          // Defer thumbnail JPEG encode & IndexedDB save by one frame so freshly painted pages commit to screen first
          requestAnimationFrame(() => snapshotInitialSave());
        },
      })
      .then(() => {
        finishFirstPaint();
        if (store.doc) {
          lastZoom = store.zoom;
          syncShell();
          sidebar.startThumbnails();
          snapshotInitialSave();
        }
      });
    homeView.render();
  } else if (kind === 'pages') {
    syncBackgroundExport();
    syncShell();
    sidebar.render(true);
    void viewer.rebuildPages({ preservePage: true }).then(() => {
      if (store.doc) {
        sidebar.startThumbnails();
        if (findBar.isOpen && findBar.query.trim()) {
          void runDocumentSearch(findBar.query);
        }
      }
    });
  } else if (kind === 'forms') {
    syncBackgroundExport();
    viewer.syncFormValues();
    syncShell();
    if (findBar.isOpen && findBar.query.trim()) {
      if (searchRefreshTimer !== null) window.clearTimeout(searchRefreshTimer);
      searchRefreshTimer = window.setTimeout(() => {
        searchRefreshTimer = null;
        if (store.doc && findBar.isOpen && findBar.query.trim()) void runDocumentSearch(findBar.query);
      }, 250);
    }
  } else if (kind === 'overlays') {
    syncBackgroundExport();
    viewer.renderAllOverlays();
    syncShell();
    if (findBar.isOpen && findBar.query.trim()) {
      if (searchRefreshTimer !== null) window.clearTimeout(searchRefreshTimer);
      searchRefreshTimer = window.setTimeout(() => {
        searchRefreshTimer = null;
        if (store.doc && findBar.isOpen && findBar.query.trim()) void runDocumentSearch(findBar.query);
      }, 250);
    }
  } else if (kind === 'recent') {
    homeView.render();
  } else if (kind === 'save') {
    syncSaveBadge();
    if (store.lastStorageError) {
      showToast(store.lastStorageError);
    }
  } else {
    if (store.zoom !== lastZoom) {
      lastZoom = store.zoom;
      viewer.syncZoom();
    }
    if (store.detectFields !== lastDetect) {
      lastDetect = store.detectFields;
      viewer.renderAllOverlays();
    }
    syncShell();
  }
});

let resizeTimer: number | null = null;
let lastWinWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWinWidth) return;
  lastWinWidth = window.innerWidth;
  if (resizeTimer !== null) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    if (store.doc) {
      const fit = viewer.getFitWidthScale();
      store.setZoom(Math.min(1.25, fit));
    } else {
      syncShell();
    }
  }, 140);
});

// PWA File Handling API ("Open With -> Folio" on Chrome/Edge)
const winWithQueue = window as unknown as { launchQueue?: LaunchQueueLike };
if (winWithQueue.launchQueue) {
  winWithQueue.launchQueue.setConsumer(async (launchParams) => {
    const handle = launchParams.files?.[0];
    if (!handle) return;
    const file = await handle.getFile();
    await openPdfFile(file);
  });
}

// Register service worker for offline PWA support & seamless updates across long-lived open tabs
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  const currentEntrySrc =
    document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute('src') ?? '';

  const isRunningLatestBuild = async (): Promise<boolean> => {
    if (!currentEntrySrc) return false;
    try {
      const res = await fetch('./index.html', { cache: 'no-store' });
      if (!res.ok) return false;
      const html = await res.text();
      const match = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/i);
      return Boolean(match && match[1] === currentEntrySrc);
    } catch {
      return false;
    }
  };

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloadingForUpdate) return;
    void isRunningLatestBuild().then((alreadyLatest) => {
      if (alreadyLatest || reloadingForUpdate) return;
      if (store.doc) void store.flushSave(false);
      updateToastEl.hidden = false;
    });
  });

  let swReg: ServiceWorkerRegistration | null = null;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        swReg = reg;
      })
      .catch(() => {});
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void swReg?.update().catch(() => {});
    } else {
      viewer.saveViewStateNow();
    }
  });
} else {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') viewer.saveViewStateNow();
  });
}
window.addEventListener('pagehide', () => viewer.saveViewStateNow());

// Prevent browser page-level pinch-zoom (top bar / dock) on both iOS and desktop trackpads when a doc is open
document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
document.addEventListener('gesturechange', (e) => e.preventDefault(), { passive: false });
window.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey || !store.doc) return;
    if (viewer.el.contains(e.target as Node)) return; // viewer handles zoom around cursor directly
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * 0.01);
    store.setZoom(store.zoom * factor);
  },
  { passive: false }
);

// Browser Back / Forward navigation between Home (/) and open documents (/?doc=<id>)
window.addEventListener('popstate', () => {
  const targetId = getDocIdFromUrl();
  if (targetId === (store.doc?.id ?? null)) return;
  syncingFromPopstate = true;
  void (async () => {
    try {
      if (targetId) {
        const ok = await store.openRecentById(targetId);
        if (!ok) {
          syncingFromPopstate = false;
          syncUrlWithDoc(null, true);
        }
      } else if (store.doc) {
        await store.closeDocument();
      }
    } finally {
      syncingFromPopstate = false;
    }
  })();
});

// Clean up any stale outer window scroll once the iOS virtual keyboard finishes dismissing
// (never fight visualViewport while an input/contentEditable is focused, which causes an iOS tug-of-war loop).
document.addEventListener('focusout', () => {
  requestAnimationFrame(() => {
    const active = document.activeElement as HTMLElement | null;
    const stillTyping =
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' ||
        active.isContentEditable);
    if (!stillTyping && (window.scrollX !== 0 || window.scrollY !== 0)) {
      window.scrollTo(0, 0);
    }
  });
});

// Boot (prewarm PDF worker + load requested ?doc=<id> or Android Web Share Target ?shared=1)
void (async () => {
  prewarmPdfWorker();
  const params = new URLSearchParams(window.location.search);
  const initialDocId = params.get('doc');
  const isSharedTarget = params.get('shared') === '1';
  const initPromise = store.init();
  if (isSharedTarget && 'caches' in window) {
    try {
      const cache = await caches.open('folio-share-target');
      const res = await cache.match('/__shared-pdf');
      if (res) {
        const rawName = res.headers.get('X-Folio-Filename');
        const filename = rawName ? decodeURIComponent(rawName) : 'shared.pdf';
        const buf = await res.arrayBuffer();
        await cache.delete('/__shared-pdf');
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('shared');
        history.replaceState(null, '', cleanUrl);
        await initPromise;
        await openPdfBuffer(filename, buf);
        syncShell();
        homeView.render();
        return;
      }
    } catch {
      // fall through to normal boot
    }
  }
  if (initialDocId) {
    const ok = await store.openRecentById(initialDocId);
    if (!ok) syncUrlWithDoc(null, true);
  }
  await initPromise;
  syncShell();
  homeView.render();
})();
