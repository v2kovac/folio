import type { DocRecord, DocSummary, SavedSignature } from './types';

const DB_NAME = 'folio-db';
const DB_VERSION = 2;
const STORE_DOCS = 'documents';
const STORE_SUMMARIES = 'summaries';
const STORE_SIGS = 'signatures';
const THEME_KEY = 'folio-theme';

let dbPromise: Promise<IDBDatabase> | null = null;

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
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      const tx = req.transaction!;
      if (!db.objectStoreNames.contains(STORE_DOCS)) {
        const store = db.createObjectStore(STORE_DOCS, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SUMMARIES)) {
        const sumStore = db.createObjectStore(STORE_SUMMARIES, { keyPath: 'id' });
        sumStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        // Backfill lightweight summaries from any existing v1 documents seamlessly
        if (ev.oldVersion > 0 && db.objectStoreNames.contains(STORE_DOCS)) {
          const docsStore = tx.objectStore(STORE_DOCS);
          const cursorReq = docsStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            sumStore.put(toSummary(cursor.value as DocRecord));
            cursor.continue();
          };
        }
      }
      if (!db.objectStoreNames.contains(STORE_SIGS)) {
        const store = db.createObjectStore(STORE_SIGS, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveDocument(doc: DocRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_DOCS, STORE_SUMMARIES], 'readwrite');
  tx.objectStore(STORE_DOCS).put(doc);
  tx.objectStore(STORE_SUMMARIES).put(toSummary(doc));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadDocument(id: string): Promise<DocRecord | null> {
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const result = await reqToPromise<DocRecord | undefined>(tx.objectStore(STORE_DOCS).get(id));
  return result ?? null;
}

export async function deleteDocument(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_DOCS, STORE_SUMMARIES], 'readwrite');
  tx.objectStore(STORE_DOCS).delete(id);
  tx.objectStore(STORE_SUMMARIES).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listDocuments(): Promise<DocSummary[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_SUMMARIES, 'readonly');
  const all = await reqToPromise<DocSummary[]>(tx.objectStore(STORE_SUMMARIES).getAll());
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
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

export function setTheme(theme: 'light' | 'dark'): void {
  document.documentElement.dataset.theme = theme;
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
