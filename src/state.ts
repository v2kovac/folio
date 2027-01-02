import type {
  DocEdits,
  DocRecord,
  DocSummary,
  FormFieldValue,
  OverlayItem,
  PageSpec,
  Rotation,
  SavedSignature,
  SavedViewState,
  ToolId,
} from './types';
import {
  deleteDocument,
  deleteSignature,
  listDocuments,
  listSignatures,
  loadDocument,
  saveDocument,
  saveSignature,
} from './storage';
import { generateLiveThumbnail } from './pdf/exportCache';

export type ChangeKind = 'all' | 'ui' | 'doc' | 'overlays' | 'forms' | 'pages' | 'recent' | 'save';

type Listener = (kind: ChangeKind) => void;

const MAX_UNDO = 50;
const MAX_PERSISTED_UNDO = 30;
const VIEW_STATE_KEY = 'folio-view-state';
const MAX_VIEW_STATES = 100;

function readAllViewStates(): Record<string, SavedViewState> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(VIEW_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedViewState>) : {};
  } catch {
    return {};
  }
}

export function loadDocViewState(docId: string): SavedViewState | null {
  const all = readAllViewStates();
  const s = all[docId];
  if (!s || typeof s.pageIndex !== 'number' || typeof s.zoom !== 'number') return null;
  return s;
}

export function saveDocViewState(docId: string, state: SavedViewState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const all = readAllViewStates();
    all[docId] = state;
    const keys = Object.keys(all);
    if (keys.length > MAX_VIEW_STATES) {
      keys.sort((a, b) => (all[a]?.updatedAt ?? 0) - (all[b]?.updatedAt ?? 0));
      for (const k of keys.slice(0, keys.length - MAX_VIEW_STATES)) {
        delete all[k];
      }
    }
    localStorage.setItem(VIEW_STATE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage quota errors
  }
}

function deleteDocViewState(docId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const all = readAllViewStates();
    if (!(docId in all)) return;
    delete all[docId];
    localStorage.setItem(VIEW_STATE_KEY, JSON.stringify(all));
  } catch {
    // ignore
  }
}

function cloneEdits(doc: DocRecord, includePages: boolean): DocEdits {
  const snap: DocEdits = {
    formValues: { ...doc.formValues },
    overlays: doc.overlays.map((o) =>
      o.type === 'ink' ? { ...o, points: o.points.map((pt) => ({ ...pt })) } : { ...o }
    ),
  };
  if (includePages) {
    snap.pages = doc.pages.map((p) => ({ ...p }));
  }
  return snap;
}

export function uid(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

class AppStore {
  doc: DocRecord | null = null;
  recentDocs: DocSummary[] = [];
  signatures: SavedSignature[] = [];

  tool: ToolId = 'select';
  activeSignatureDataUrl: string | null = null;
  selectedOverlayId: string | null = null;
  currentPageIndex = 0;
  zoom = 1;
  sidebarOpen = typeof window !== 'undefined' ? window.innerWidth >= 900 : true;
  toolbarOpen = (() => {
    try {
      return typeof localStorage === 'undefined' || localStorage.getItem('folio-toolbar') !== '0';
    } catch {
      return true;
    }
  })();
  detectFields = true;
  saveStatus: 'saved' | 'saving' | 'error' | 'idle' = 'idle';
  lastStorageError: string | null = null;

  private undoStack: DocEdits[] = [];
  private redoStack: DocEdits[] = [];
  private listeners = new Set<Listener>();
  private beforeCloseHook: (() => void) | null = null;
  private saveTimer: number | null = null;
  private inFlightSave: Promise<void> | null = null;
  private thumbDirty = false;
  private firstPageFormFields: Set<string> | null = null;
  private pendingInitialSave = false;

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(kind: ChangeKind = 'all'): void {
    for (const fn of this.listeners) fn(kind);
  }

  async init(): Promise<void> {
    try {
      const [docs, sigs] = await Promise.all([listDocuments(), listSignatures()]);
      this.recentDocs = docs;
      this.signatures = sigs;
      if (sigs.length > 0) {
        this.activeSignatureDataUrl = sigs[0].dataUrl;
      }
      this.lastStorageError = null;
      this.emit('recent');
    } catch (err) {
      console.error('Failed to load local storage:', err);
      this.lastStorageError = err instanceof Error ? err.message : 'Could not open local storage';
      this.emit('save');
    }
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  setTool(tool: ToolId): void {
    if (this.tool === tool) return;
    this.tool = tool;
    if (tool !== 'select') {
      this.selectedOverlayId = null;
    }
    this.emit('ui');
  }

  selectOverlay(id: string | null): void {
    if (this.selectedOverlayId === id) return;
    this.selectedOverlayId = id;
    this.emit('overlays');
  }

  getSelectedOverlay(): OverlayItem | null {
    if (!this.doc || !this.selectedOverlayId) return null;
    return this.doc.overlays.find((o) => o.id === this.selectedOverlayId) ?? null;
  }

  setZoom(zoom: number): void {
    const clamped = Math.max(0.25, Math.min(3, Math.round(zoom * 1000) / 1000));
    if (clamped === this.zoom) return;
    this.zoom = clamped;
    this.emit('ui');
  }

  setCurrentPage(index: number): void {
    if (!this.doc) return;
    const clamped = Math.max(0, Math.min(this.doc.pages.length - 1, index));
    if (clamped === this.currentPageIndex) return;
    this.currentPageIndex = clamped;
    this.emit('ui');
  }

  toggleSidebar(): void {
    this.sidebarOpen = !this.sidebarOpen;
    this.emit('ui');
  }

  toggleToolbar(): void {
    this.toolbarOpen = !this.toolbarOpen;
    try {
      localStorage.setItem('folio-toolbar', this.toolbarOpen ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    this.emit('ui');
  }

  toggleDetectFields(): void {
    this.detectFields = !this.detectFields;
    this.emit('ui');
  }

  setOverlayById(item: OverlayItem | null, id: string): void {
    if (!this.doc) return;
    const idx = this.doc.overlays.findIndex((o) => o.id === id);
    if (!item) {
      if (idx === -1) return;
      this.doc.overlays.splice(idx, 1);
    } else if (idx === -1) {
      this.doc.overlays.push(item);
    } else {
      this.doc.overlays[idx] = item;
    }
    this.doc.updatedAt = Date.now();
    if (!item || item.pageId === this.doc.pages[0]?.id) {
      this.thumbDirty = true;
    }
    this.scheduleSave();
    this.emit('ui');
  }

  setBeforeCloseHook(fn: () => void): void {
    this.beforeCloseHook = fn;
  }

  async openDocumentRecord(doc: DocRecord, saveImmediately = true): Promise<void> {
    if (this.doc) this.beforeCloseHook?.();
    try {
      await this.flushSave();
    } catch (err) {
      console.error('Flush before open failed:', err);
    }
    this.doc = doc;
    this.undoStack = Array.isArray(doc.undoStack) ? doc.undoStack.slice(-MAX_UNDO) : [];
    this.redoStack = Array.isArray(doc.redoStack) ? doc.redoStack.slice(-MAX_UNDO) : [];
    this.selectedOverlayId = null;
    const savedView = loadDocViewState(doc.id);
    this.currentPageIndex =
      savedView && doc.pages.length > 0
        ? Math.max(0, Math.min(doc.pages.length - 1, savedView.pageIndex))
        : 0;
    this.tool = 'select';
    this.thumbDirty = !doc.thumbnailDataUrl;
    this.firstPageFormFields = null;
    this.pendingInitialSave = saveImmediately;
    this.saveStatus = saveImmediately ? 'saving' : 'saved';
    this.emit('doc');
  }

  get needsInitialSave(): boolean {
    return this.pendingInitialSave;
  }

  flushInitialSave(precomputedThumb?: string): void {
    if (!this.pendingInitialSave || !this.doc) return;
    this.pendingInitialSave = false;
    if (precomputedThumb && !this.doc.thumbnailDataUrl) {
      this.doc.thumbnailDataUrl = precomputedThumb;
      this.thumbDirty = false;
    }
    void this.persistNow(false);
  }

  async openRecentById(id: string): Promise<boolean> {
    const loaded = await loadDocument(id);
    if (!loaded) return false;
    await this.openDocumentRecord(loaded, false);
    return true;
  }

  async closeDocument(): Promise<void> {
    if (this.doc) this.beforeCloseHook?.();
    await this.flushSave(true);
    this.doc = null;
    this.undoStack = [];
    this.redoStack = [];
    this.selectedOverlayId = null;
    this.currentPageIndex = 0;
    this.thumbDirty = false;
    this.firstPageFormFields = null;
    this.saveStatus = 'idle';
    await this.refreshRecent();
    this.emit('doc');
  }

  async removeRecent(id: string): Promise<void> {
    await deleteDocument(id);
    deleteDocViewState(id);
    if (this.doc?.id === id) {
      this.doc = null;
      this.emit('doc');
    }
    await this.refreshRecent();
  }

  async refreshRecent(): Promise<void> {
    this.recentDocs = await listDocuments();
    this.emit('recent');
  }

  renameDocument(name: string): void {
    if (!this.doc) return;
    const clean = name.trim();
    if (!clean) return;
    this.doc.name = clean;
    this.doc.updatedAt = Date.now();
    this.scheduleSave();
    this.emit('ui');
  }

  touchAndSave(): void {
    if (!this.doc) return;
    this.doc.updatedAt = Date.now();
    this.scheduleSave();
    this.emit('ui');
  }

  private pushUndoSnapshot(mutatesPages = false): void {
    if (!this.doc) return;
    this.undoStack.push(cloneEdits(this.doc, mutatesPages));
    if (this.undoStack.length > MAX_UNDO) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo(): void {
    if (!this.doc || this.undoStack.length === 0) return;
    const prev = this.undoStack.pop()!;
    const hasPages = Array.isArray(prev.pages);
    this.redoStack.push(cloneEdits(this.doc, hasPages));
    const pagesChanged = hasPages && !pagesEqual(this.doc.pages, prev.pages!);
    const formsChanged = !shallowEqual(this.doc.formValues, prev.formValues);
    if (hasPages) this.doc.pages = prev.pages!;
    this.doc.formValues = prev.formValues;
    this.doc.overlays = prev.overlays;
    this.doc.updatedAt = Date.now();
    if (this.selectedOverlayId && !this.doc.overlays.some((o) => o.id === this.selectedOverlayId)) {
      this.selectedOverlayId = null;
    }
    this.currentPageIndex = Math.min(this.currentPageIndex, Math.max(0, this.doc.pages.length - 1));
    this.thumbDirty = true;
    this.scheduleSave();
    if (pagesChanged) this.emit('pages');
    else if (formsChanged) this.emit('forms');
    this.emit('overlays');
    this.emit('ui');
  }

  redo(): void {
    if (!this.doc || this.redoStack.length === 0) return;
    const next = this.redoStack.pop()!;
    const hasPages = Array.isArray(next.pages);
    this.undoStack.push(cloneEdits(this.doc, hasPages));
    const pagesChanged = hasPages && !pagesEqual(this.doc.pages, next.pages!);
    const formsChanged = !shallowEqual(this.doc.formValues, next.formValues);
    if (hasPages) this.doc.pages = next.pages!;
    this.doc.formValues = next.formValues;
    this.doc.overlays = next.overlays;
    this.doc.updatedAt = Date.now();
    this.currentPageIndex = Math.min(this.currentPageIndex, Math.max(0, this.doc.pages.length - 1));
    this.thumbDirty = true;
    this.scheduleSave();
    if (pagesChanged) this.emit('pages');
    else if (formsChanged) this.emit('forms');
    this.emit('overlays');
    this.emit('ui');
  }

  addOverlay(item: OverlayItem, select = true): void {
    if (!this.doc) return;
    this.pushUndoSnapshot();
    this.doc.overlays.push(item);
    this.doc.updatedAt = Date.now();
    if (select) {
      this.selectedOverlayId = item.id;
    }
    if (item.pageId === this.doc.pages[0]?.id) this.thumbDirty = true;
    this.scheduleSave();
    this.emit('overlays');
    this.emit('ui');
  }

  updateOverlay(id: string, patch: Partial<OverlayItem>, recordUndo = false): void {
    if (!this.doc) return;
    const idx = this.doc.overlays.findIndex((o) => o.id === id);
    if (idx === -1) return;
    if (recordUndo) this.pushUndoSnapshot();
    this.doc.overlays[idx] = { ...this.doc.overlays[idx], ...patch } as OverlayItem;
    this.doc.updatedAt = Date.now();
    if (this.doc.overlays[idx].pageId === this.doc.pages[0]?.id) this.thumbDirty = true;
    this.scheduleSave();
    this.emit('overlays');
  }

  snapshotForDrag(): void {
    this.pushUndoSnapshot();
  }

  deleteOverlay(id: string): void {
    if (!this.doc) return;
    const target = this.doc.overlays.find((o) => o.id === id);
    if (!target) return;
    this.pushUndoSnapshot();
    this.doc.overlays = this.doc.overlays.filter((o) => o.id !== id);
    if (this.selectedOverlayId === id) this.selectedOverlayId = null;
    this.doc.updatedAt = Date.now();
    if (target.pageId === this.doc.pages[0]?.id) this.thumbDirty = true;
    this.scheduleSave();
    this.emit('overlays');
    this.emit('ui');
  }

  duplicateSelectedOverlay(): void {
    const sel = this.getSelectedOverlay();
    if (!sel || !this.doc) return;
    const copy: OverlayItem =
      sel.type === 'ink'
        ? {
            ...sel,
            id: uid('ov'),
            x: Math.min(0.95 - sel.w, sel.x + 0.02),
            y: Math.min(0.95 - sel.h, sel.y + 0.02),
            points: sel.points.map((pt) => ({ ...pt })),
          }
        : {
            ...sel,
            id: uid('ov'),
            x: Math.min(0.95 - sel.w, sel.x + 0.02),
            y: Math.min(0.95 - sel.h, sel.y + 0.02),
          };
    this.addOverlay(copy, true);
  }

  clearPageOverlays(pageId: string): void {
    if (!this.doc) return;
    const hadAny = this.doc.overlays.some((o) => o.pageId === pageId);
    if (!hadAny) return;
    this.pushUndoSnapshot();
    this.doc.overlays = this.doc.overlays.filter((o) => o.pageId !== pageId);
    if (this.selectedOverlayId && !this.doc.overlays.some((o) => o.id === this.selectedOverlayId)) {
      this.selectedOverlayId = null;
    }
    this.doc.updatedAt = Date.now();
    if (pageId === this.doc.pages[0]?.id) this.thumbDirty = true;
    this.scheduleSave();
    this.emit('overlays');
    this.emit('ui');
  }

  registerFirstPageFormFields(fieldNames: Iterable<string>): void {
    this.firstPageFormFields = new Set(fieldNames);
  }

  setFormValue(fieldName: string, value: FormFieldValue): void {
    if (!this.doc) return;
    if (this.doc.formValues[fieldName] === value) return;
    this.pushUndoSnapshot();
    this.doc.formValues[fieldName] = value;
    this.doc.updatedAt = Date.now();
    if (!this.firstPageFormFields || this.firstPageFormFields.has(fieldName)) {
      this.thumbDirty = true;
    }
    this.scheduleSave();
    this.emit('ui');
  }

  rotatePage(pageIndex: number, delta: 90 | -90): void {
    if (!this.doc) return;
    const page = this.doc.pages[pageIndex];
    if (!page) return;
    this.pushUndoSnapshot(true);
    const nextRot = (((page.rotation + delta) % 360) + 360) % 360 as Rotation;
    this.doc.pages[pageIndex] = { ...page, rotation: nextRot };

    // Transform overlays on this page so they stay pinned to the rotated spots without squishing upright text/signatures
    for (const ov of this.doc.overlays) {
      if (ov.pageId !== page.id) continue;
      if (ov.type === 'text' || ov.type === 'signature' || ov.type === 'check') {
        const cx = ov.x + ov.w / 2;
        const cy = ov.y + ov.h / 2;
        const ncx = delta === 90 ? 1 - cy : cy;
        const ncy = delta === 90 ? cx : 1 - cx;
        ov.x = Math.max(0, Math.min(1 - ov.w, ncx - ov.w / 2));
        ov.y = Math.max(0, Math.min(1 - ov.h, ncy - ov.h / 2));
      } else if (delta === 90) {
        const nx = 1 - (ov.y + ov.h);
        const ny = ov.x;
        const nw = ov.h;
        const nh = ov.w;
        ov.x = nx;
        ov.y = ny;
        ov.w = nw;
        ov.h = nh;
        if (ov.type === 'ink') {
          ov.points = ov.points.map((pt) => ({ x: 1 - pt.y, y: pt.x }));
        }
      } else {
        const nx = ov.y;
        const ny = 1 - (ov.x + ov.w);
        const nw = ov.h;
        const nh = ov.w;
        ov.x = nx;
        ov.y = ny;
        ov.w = nw;
        ov.h = nh;
        if (ov.type === 'ink') {
          ov.points = ov.points.map((pt) => ({ x: pt.y, y: 1 - pt.x }));
        }
      }
    }

    this.doc.updatedAt = Date.now();
    if (pageIndex === 0) this.thumbDirty = true;
    this.scheduleSave();
    this.emit('pages');
    this.emit('ui');
  }

  deletePage(pageIndex: number): void {
    if (!this.doc || this.doc.pages.length <= 1) return;
    const page = this.doc.pages[pageIndex];
    if (!page) return;
    this.pushUndoSnapshot(true);
    this.doc.pages.splice(pageIndex, 1);
    this.doc.overlays = this.doc.overlays.filter((o) => o.pageId !== page.id);
    if (this.currentPageIndex >= this.doc.pages.length) {
      this.currentPageIndex = this.doc.pages.length - 1;
    }
    this.doc.updatedAt = Date.now();
    if (pageIndex === 0) {
      this.thumbDirty = true;
      this.firstPageFormFields = null;
    }
    this.scheduleSave();
    this.emit('pages');
    this.emit('ui');
  }

  duplicatePage(pageIndex: number): void {
    if (!this.doc) return;
    const page = this.doc.pages[pageIndex];
    if (!page) return;
    this.pushUndoSnapshot(true);
    const newPage: PageSpec = {
      id: uid('pg'),
      docId: page.docId,
      sourcePageIndex: page.sourcePageIndex,
      rotation: page.rotation,
    };
    this.doc.pages.splice(pageIndex + 1, 0, newPage);
    this.currentPageIndex = pageIndex + 1;
    this.doc.updatedAt = Date.now();
    this.scheduleSave();
    this.emit('pages');
    this.emit('ui');
  }

  reorderPage(fromIndex: number, toIndex: number): void {
    if (!this.doc) return;
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    if (fromIndex >= this.doc.pages.length || toIndex >= this.doc.pages.length) return;
    this.pushUndoSnapshot(true);
    const [moved] = this.doc.pages.splice(fromIndex, 1);
    this.doc.pages.splice(toIndex, 0, moved);
    this.currentPageIndex = toIndex;
    this.doc.updatedAt = Date.now();
    if (fromIndex === 0 || toIndex === 0) {
      this.thumbDirty = true;
      this.firstPageFormFields = null;
    }
    this.scheduleSave();
    this.emit('pages');
    this.emit('ui');
  }

  appendSourceDocument(docId: string, bytes: ArrayBuffer, pageCount: number): void {
    if (!this.doc) return;
    this.pushUndoSnapshot(true);
    this.doc.sourceDocs[docId] = bytes;
    for (let i = 0; i < pageCount; i++) {
      this.doc.pages.push({
        id: uid('pg'),
        docId,
        sourcePageIndex: i,
        rotation: 0,
      });
    }
    this.doc.updatedAt = Date.now();
    this.scheduleSave();
    this.emit('pages');
    this.emit('ui');
  }

  async addSavedSignature(name: string, dataUrl: string): Promise<SavedSignature> {
    const sig: SavedSignature = {
      id: uid('sig'),
      name: name.trim() || 'Signature',
      dataUrl,
      createdAt: Date.now(),
    };
    await saveSignature(sig);
    this.signatures = [sig, ...this.signatures];
    this.activeSignatureDataUrl = sig.dataUrl;
    this.emit('ui');
    return sig;
  }

  async removeSavedSignature(id: string): Promise<void> {
    await deleteSignature(id);
    this.signatures = this.signatures.filter((s) => s.id !== id);
    if (this.signatures.length > 0) {
      this.activeSignatureDataUrl = this.signatures[0].dataUrl;
    } else {
      this.activeSignatureDataUrl = null;
    }
    this.emit('ui');
  }

  private scheduleSave(): void {
    if (!this.doc) return;
    this.saveStatus = 'saving';
    this.emit('save');
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.persistNow(false);
    }, 400);
  }

  async flushSave(includeThumbnail = false): Promise<void> {
    if (this.pendingInitialSave && this.doc) {
      this.pendingInitialSave = false;
      if (this.saveTimer !== null) {
        window.clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      await this.persistNow(true);
      return;
    }
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.persistNow(includeThumbnail);
    } else if (this.inFlightSave) {
      await this.inFlightSave;
      if (includeThumbnail && this.thumbDirty && this.doc) {
        await this.persistNow(true);
      }
    } else if (includeThumbnail && this.thumbDirty && this.doc) {
      await this.persistNow(true);
    }
  }

  private persistNow(refreshThumb = false): Promise<void> {
    if (!this.doc) return Promise.resolve();
    const targetDoc = this.doc;
    const isLargeDoc = targetDoc.pages.length > 15;
    // For small docs keep live thumbnail always fresh; for big docs avoid heavy pdf-lib export on every save/reload
    const shouldThumb = this.thumbDirty && (!isLargeDoc || !targetDoc.thumbnailDataUrl || (refreshThumb && targetDoc.pages.length <= 80));
    if (shouldThumb) this.thumbDirty = false;
    const prev = this.inFlightSave ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        try {
          if (shouldThumb) {
            const thumb = await generateLiveThumbnail(targetDoc).catch(() => targetDoc.thumbnailDataUrl);
            if (thumb) targetDoc.thumbnailDataUrl = thumb;
          }
          if (this.doc === targetDoc) {
            targetDoc.undoStack = this.undoStack.slice(-MAX_PERSISTED_UNDO);
            targetDoc.redoStack = this.redoStack.slice(-MAX_PERSISTED_UNDO);
          }
          await saveDocument(targetDoc);
          this.saveStatus = 'saved';
          this.lastStorageError = null;
          this.recentDocs = await listDocuments();
          this.emit('save');
          this.emit('recent');
        } catch (err) {
          console.error('Failed to save document:', err);
          this.saveStatus = 'error';
          this.lastStorageError = err instanceof Error ? err.message : 'Failed to save locally';
          this.emit('save');
        } finally {
          if (this.inFlightSave === run) {
            this.inFlightSave = null;
          }
        }
      });
    this.inFlightSave = run;
    return run;
  }
}

export const store = new AppStore();

function pagesEqual(a: PageSpec[], b: PageSpec[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id ||
      a[i].docId !== b[i].docId ||
      a[i].sourcePageIndex !== b[i].sourcePageIndex ||
      a[i].rotation !== b[i].rotation
    ) {
      return false;
    }
  }
  return true;
}

function shallowEqual(a: Record<string, FormFieldValue>, b: Record<string, FormFieldValue>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}
