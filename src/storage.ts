import type { DocRecord, DocSummary, SavedSignature } from './types';

const DB_NAME = 'folio-db';
const SUMMARY_DB_NAME = 'folio-summaries';
const STORE_DOCS = 'documents';
const STORE_SUMMARIES = 'summaries';
const STORE_SIGS = 'signatures';
const THEME_KEY = 'folio-theme';

let dbPromise: Promise<IDBDatabase> | null = null;
let summaryDbPromise: Promise<IDBDatabase> | null = null;
let summariesSynced = false;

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
    // Omit version so existing v1 or v2 connections open immediately without ever triggering onblocked or VersionError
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
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function openSummaryDb(): Promise<IDBDatabase> {
  if (summaryDbPromise) return summaryDbPromise;
  summaryDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(SUMMARY_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SUMMARIES)) {
        const store = db.createObjectStore(STORE_SUMMARIES, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        summaryDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      summaryDbPromise = null;
      reject(req.error);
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
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readwrite');
  tx.objectStore(STORE_DOCS).put(doc);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await putSummary(toSummary(doc));
}

export async function loadDocument(id: string): Promise<DocRecord | null> {
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const result = await reqToPromise<DocRecord | undefined>(tx.objectStore(STORE_DOCS).get(id));
  return result ?? null;
}

export async function deleteDocument(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_DOCS, 'readwrite');
  tx.objectStore(STORE_DOCS).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await deleteSummary(id);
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

  // Remove stale summaries whose docs were deleted in another tab/version
  const staleIds = existing.filter((s) => !primaryKeys.has(s.id)).map((s) => s.id);
  const missingIds = Array.from(primaryKeys).filter((id) => !byId.has(id));

  if (staleIds.length > 0 || missingIds.length > 0) {
    const missingSummaries: DocSummary[] = [];
    if (missingIds.length > 0) {
      const readTx = db.transaction(STORE_DOCS, 'readonly');
      const store = readTx.objectStore(STORE_DOCS);
      for (const id of missingIds) {
        const doc = await reqToPromise<DocRecord | undefined>(store.get(id));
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

export async function listDocuments(): Promise<DocSummary[]> {
  if (!summariesSynced) {
    try {
      return await syncSummariesFromPrimary();
    } catch {
      // Fallback to direct read if summary DB is unavailable
    }
  }
  try {
    const sdb = await openSummaryDb();
    const tx = sdb.transaction(STORE_SUMMARIES, 'readonly');
    const all = await reqToPromise<DocSummary[]>(tx.objectStore(STORE_SUMMARIES).getAll());
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    const db = await openDb();
    const tx = db.transaction(STORE_DOCS, 'readonly');
    const all = await reqToPromise<DocRecord[]>(tx.objectStore(STORE_DOCS).getAll());
    return all.map(toSummary).sort((a, b) => b.updatedAt - a.updatedAt);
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
