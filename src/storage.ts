import type { DocRecord, DocSummary, SavedSignature } from './types';

const DB_NAME = 'folio-db';
const SUMMARY_DB_NAME = 'folio-summaries';
const OPFS_DIR_NAME = 'folio-pdfs';
const STORE_DOCS = 'documents';
const STORE_SUMMARIES = 'summaries';
const STORE_SIGS = 'signatures';
const THEME_KEY = 'folio-theme';

let dbPromise: Promise<IDBDatabase> | null = null;
let summaryDbPromise: Promise<IDBDatabase> | null = null;
let summariesSynced = false;
const opfsWrittenKeys = new Set<string>();
let workerOpfsWriter: ((srcId: string, buffer: ArrayBuffer) => Promise<boolean>) | null = null;

export function registerWorkerOpfsWriter(fn: (srcId: string, buffer: ArrayBuffer) => Promise<boolean>): void {
  workerOpfsWriter = fn;
}

async function getOpfsDir(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
  } catch {
    return null;
  }
}

async function writeOpfsSource(srcId: string, buffer: ArrayBuffer): Promise<boolean> {
  if (opfsWrittenKeys.has(srcId)) return true;
  const dir = await getOpfsDir();
  if (!dir) return false;
  try {
    const fh = await dir.getFileHandle(`${srcId}.pdf`, { create: true });
    if (typeof fh.createWritable === 'function') {
      const writable = await fh.createWritable();
      await writable.write(new Uint8Array(buffer));
      await writable.close();
      opfsWrittenKeys.add(srcId);
      return true;
    }
  } catch {
    // Fall through to worker SyncAccessHandle writer (Safari 15.2+ / iOS WebKit)
  }
  if (workerOpfsWriter) {
    const ok = await workerOpfsWriter(srcId, buffer).catch(() => false);
    if (ok) {
      opfsWrittenKeys.add(srcId);
      return true;
    }
  }
  return false;
}

async function readOpfsSource(srcId: string): Promise<ArrayBuffer | null> {
  const dir = await getOpfsDir();
  if (!dir) return null;
  try {
    const fh = await dir.getFileHandle(`${srcId}.pdf`);
    const file = await fh.getFile();
    return await file.arrayBuffer();
  } catch {
    return null;
  }
}

async function deleteOpfsSource(srcId: string): Promise<void> {
  opfsWrittenKeys.delete(srcId);
  const dir = await getOpfsDir();
  if (!dir) return;
  try {
    await dir.removeEntry(`${srcId}.pdf`);
  } catch {
    // ignore missing
  }
}

export function hasSourceDoc(doc: DocRecord, srcId: string): boolean {
  return Boolean(doc.sourceDocs[srcId] || doc.opfsSources?.includes(srcId));
}

export async function resolveSourceBuffer(doc: DocRecord, srcId: string): Promise<ArrayBuffer | null> {
  const mem = doc.sourceDocs[srcId];
  if (mem) return mem;
  if (doc.opfsSources?.includes(srcId)) {
    return await readOpfsSource(srcId);
  }
  return null;
}

class StorageBlockedError extends Error {
  constructor() {
    super('Another Folio tab is blocking browser storage. Close other Folio tabs and refresh.');
    this.name = 'StorageBlockedError';
  }
}

function toSummary(doc: DocRecord): DocSummary {
  return {
    id: doc.id,
    name: doc.name,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    pageCount: doc.pages.length,
    editCount: doc.overlays.length + Object.keys(doc.formValues).length,
    thumbnailDataUrl: doc.thumbnailDataUrl,
  };
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        dbPromise = null;
        reject(new StorageBlockedError());
      }
    }, 5000);

    // Omit version so existing v1 or v2 connections open immediately without forcing an upgrade
    const req = indexedDB.open(DB_NAME);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DOCS)) {
        const store = db.createObjectStore(STORE_DOCS, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SIGS)) {
        const store = db.createObjectStore(STORE_SIGS, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onblocked = () => {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        dbPromise = null;
        reject(new StorageBlockedError());
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        resolve(db);
      } else {
        db.close();
      }
    };
    req.onerror = () => {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        dbPromise = null;
        reject(req.error);
      }
    };
  });
  return dbPromise;
}

function openSummaryDb(): Promise<IDBDatabase> {
  if (summaryDbPromise) return summaryDbPromise;
  summaryDbPromise = new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        summaryDbPromise = null;
        reject(new StorageBlockedError());
      }
    }, 5000);

    const req = indexedDB.open(SUMMARY_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SUMMARIES)) {
        const store = db.createObjectStore(STORE_SUMMARIES, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onblocked = () => {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        summaryDbPromise = null;
        reject(new StorageBlockedError());
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        summaryDbPromise = null;
      };
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        resolve(db);
      } else {
        db.close();
      }
    };
    req.onerror = () => {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        summaryDbPromise = null;
        reject(req.error);
      }
    };
  });
  return summaryDbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putSummary(summary: DocSummary): Promise<void> {
  try {
    const sdb = await openSummaryDb();
    const tx = sdb.transaction(STORE_SUMMARIES, 'readwrite');
    tx.objectStore(STORE_SUMMARIES).put(summary);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Summary cache is best-effort; primary data lives in folio-db
  }
}

async function deleteSummary(id: string): Promise<void> {
  try {
    const sdb = await openSummaryDb();
    const tx = sdb.transaction(STORE_SUMMARIES, 'readwrite');
    tx.objectStore(STORE_SUMMARIES).delete(id);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

export async function saveDocument(doc: DocRecord): Promise<void> {
  // Offload immutable PDF binary blobs to OPFS so IndexedDB only stores lightweight metadata + edits (<5 KB instead of 40 MB)
  const opfsSet = new Set<string>(doc.opfsSources ?? []);
  const inlineSourceDocs: Record<string, ArrayBuffer> = {};
  const referencedIds = new Set(doc.pages.map((p) => p.docId));

  for (const [srcId, buf] of Object.entries(doc.sourceDocs)) {
    if (!referencedIds.has(srcId)) continue;
    const saved = await writeOpfsSource(srcId, buf);
    if (saved) {
      opfsSet.add(srcId);
      // Update doc.opfsSources BEFORE removing in-memory buffer so hasSourceDoc() never sees a transient false
      doc.opfsSources = Array.from(opfsSet).filter((id) => referencedIds.has(id));
      delete doc.sourceDocs[srcId];
    } else {
      inlineSourceDocs[srcId] = buf;
    }
  }
  // Keep opfsSources trimmed to referenced source IDs
  const opfsSources = Array.from(opfsSet).filter((id) => referencedIds.has(id));
  if (opfsSources.length > 0) {
    doc.opfsSources = opfsSources;
  }

  const recordToStore: DocRecord = {
    ...doc,
    sourceDocs: inlineSourceDocs,
    opfsSources: opfsSources.length > 0 ? opfsSources : undefined,
  };

  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readwrite');
  tx.objectStore(STORE_DOCS).put(recordToStore);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await putSummary(toSummary(doc));
}

let prefetchedDoc: { id: string; promise: Promise<DocRecord | null> } | null = null;

export function prefetchDocument(id: string): void {
  if (prefetchedDoc?.id === id) return;
  const promise = loadDocumentRaw(id).catch(() => null);
  prefetchedDoc = { id, promise };
}

async function loadDocumentRaw(id: string): Promise<DocRecord | null> {
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const result = await reqToPromise<DocRecord | undefined>(tx.objectStore(STORE_DOCS).get(id));
  return result ?? null;
}

export async function loadDocument(id: string): Promise<DocRecord | null> {
  if (prefetchedDoc?.id === id) {
    const p = prefetchedDoc.promise;
    prefetchedDoc = null;
    const hit = await p;
    if (hit) return hit;
  }
  return loadDocumentRaw(id);
}

export async function deleteDocument(id: string): Promise<void> {
  const existing = await loadDocumentRaw(id).catch(() => null);
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readwrite');
  tx.objectStore(STORE_DOCS).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await deleteSummary(id);
  if (existing?.opfsSources?.length) {
    for (const srcId of existing.opfsSources) {
      void deleteOpfsSource(srcId);
    }
  }
}

async function syncSummariesFromPrimary(): Promise<DocSummary[]> {
  const [db, sdb] = await Promise.all([openDb(), openSummaryDb()]);
  const keyTx = db.transaction(STORE_DOCS, 'readonly');
  const primaryKeys = new Set(
    (await reqToPromise<IDBValidKey[]>(keyTx.objectStore(STORE_DOCS).getAllKeys())).map(String)
  );

  const sumTx = sdb.transaction(STORE_SUMMARIES, 'readonly');
  const existing = await reqToPromise<DocSummary[]>(sumTx.objectStore(STORE_SUMMARIES).getAll());
  const byId = new Map(existing.map((s) => [s.id, s]));

  const staleIds = existing.filter((s) => !primaryKeys.has(s.id)).map((s) => s.id);
  const missingIds = Array.from(primaryKeys).filter((id) => !byId.has(id));

  if (staleIds.length > 0 || missingIds.length > 0) {
    const missingSummaries: DocSummary[] = [];
    if (missingIds.length > 0) {
      // Queue ALL gets synchronously within one transaction so the transaction never auto-commits mid-loop
      const readTx = db.transaction(STORE_DOCS, 'readonly');
      const store = readTx.objectStore(STORE_DOCS);
      const docs = await Promise.all(
        missingIds.map((id) => reqToPromise<DocRecord | undefined>(store.get(id)))
      );
      for (const doc of docs) {
        if (doc) missingSummaries.push(toSummary(doc));
      }
    }

    const writeTx = sdb.transaction(STORE_SUMMARIES, 'readwrite');
    const sumStore = writeTx.objectStore(STORE_SUMMARIES);
    for (const id of staleIds) {
      sumStore.delete(id);
      byId.delete(id);
    }
    for (const s of missingSummaries) {
      sumStore.put(s);
      byId.set(s.id, s);
    }
    await new Promise<void>((resolve, reject) => {
      writeTx.oncomplete = () => resolve();
      writeTx.onerror = () => reject(writeTx.error);
    });
  }

  summariesSynced = true;
  return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

async function listDocumentsFromPrimary(): Promise<DocSummary[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const all = await reqToPromise<DocRecord[]>(tx.objectStore(STORE_DOCS).getAll());
  return all.map(toSummary).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function listDocuments(): Promise<DocSummary[]> {
  if (!summariesSynced) {
    try {
      return await syncSummariesFromPrimary();
    } catch {
      return await listDocumentsFromPrimary();
    }
  }
  try {
    const sdb = await openSummaryDb();
    const tx = sdb.transaction(STORE_SUMMARIES, 'readonly');
    const all = await reqToPromise<DocSummary[]>(tx.objectStore(STORE_SUMMARIES).getAll());
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return await listDocumentsFromPrimary();
  }
}

export async function listSignatures(): Promise<SavedSignature[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_SIGS, 'readonly');
  const all = await reqToPromise<SavedSignature[]>(tx.objectStore(STORE_SIGS).getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveSignature(sig: SavedSignature): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_SIGS, 'readwrite');
  tx.objectStore(STORE_SIGS).put(sig);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteSignature(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_SIGS, 'readwrite');
  tx.objectStore(STORE_SIGS).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function getTheme(): 'light' | 'dark' {
  const attr = document.documentElement.dataset.theme;
  return attr === 'dark' ? 'dark' : 'light';
}

function triggerIosChromeResample(topColor: string, bottomColor: string): void {
  if (!document.body) return;
  // iOS 26+ Safari & Home-Screen standalone PWAs ignore live <meta name="theme-color">
  // mutations and only re-run WebKit's PageColorSampler when a position:fixed element is
  // added/removed at the top and bottom viewport edges.
  for (const [edge, bg] of [
    ['top', topColor],
    ['bottom', bottomColor],
  ] as const) {
    const probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      `position:fixed;${edge}:0;left:0;right:0;height:16px;` +
      `z-index:2147483647;pointer-events:none;background:${bg};`;
    document.body.appendChild(probe);
    requestAnimationFrame(() => requestAnimationFrame(() => probe.remove()));
  }
}

function applyThemeDom(theme: 'light' | 'dark'): void {
  const surfaceColor = theme === 'dark' ? '#16161a' : '#ffffff';
  const canvasColor = theme === 'dark' ? '#0e0e11' : '#f3f4f6';
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  document.documentElement.style.backgroundColor = surfaceColor;
  if (document.body) {
    document.body.style.backgroundColor = surfaceColor;
  }
  document.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = surfaceColor;
  document.head.appendChild(meta);
  triggerIosChromeResample(surfaceColor, canvasColor);
}

function setTheme(theme: 'light' | 'dark'): void {
  applyThemeDom(theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore storage errors in private browsing
  }
}

export function toggleTheme(): 'light' | 'dark' {
  const next = getTheme() === 'dark' ? 'light' : 'dark';
  setTheme(next);
  return next;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (standalone) {
    requestAnimationFrame(() => {
      const theme = getTheme();
      triggerIosChromeResample(
        theme === 'dark' ? '#16161a' : '#ffffff',
        theme === 'dark' ? '#0e0e11' : '#f3f4f6',
      );
    });
  }
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', (ev) => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') return;
    } catch {
      // ignore
    }
    applyThemeDom(ev.matches ? 'dark' : 'light');
  });
}
