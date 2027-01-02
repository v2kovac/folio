import type { DocRecord } from '../types';
import { resolveSourceBuffer } from '../storage';
import { isUntouchedSingleSourceDoc, type ExportJobDoc } from './exportUtils';
import {
  generateThumbnail,
  loadPdfDocument,
  renderBufferPageToCanvas,
  snapshotCanvasThumbnail,
} from './renderer';

interface CachedExport {
  docId: string;
  revision: number;
  flatten: boolean;
  bytes: Uint8Array;
}

interface InFlightExport {
  docId: string;
  revision: number;
  flatten: boolean;
  worker: Worker | null;
  cancelled: boolean;
  promise: Promise<Uint8Array>;
}

const MAX_BG_EXPORT_BYTES_MOBILE = 4 * 1024 * 1024;
const MAX_BG_EXPORT_BYTES_DESKTOP = 15 * 1024 * 1024;
const MAX_BG_EXPORT_PAGES_MOBILE = 40;
const MAX_BG_EXPORT_PAGES_DESKTOP = 150;
const BG_DEBOUNCE_MS = 1600;

let revision = 0;
let cached: CachedExport | null = null;
let inFlight: InFlightExport | null = null;
let bgTimer: number | null = null;

function cancelInFlight(): void {
  if (bgTimer !== null) {
    window.clearTimeout(bgTimer);
    bgTimer = null;
  }
  if (inFlight) {
    inFlight.cancelled = true;
    try {
      inFlight.worker?.terminate();
    } catch {
      // ignore
    }
    inFlight = null;
  }
}

/**
 * Call whenever the active document changes, edits happen, or the document closes.
 * Immediately interrupts any stale background export worker so edits never compete with old work.
 */
export function invalidateExportCache(): void {
  revision++;
  cached = null;
  cancelInFlight();
}

/**
 * Synchronous 0ms cache lookup so iOS `navigator.share()` can fire inside the exact tap gesture!
 */
export function getCachedExportBytes(docId: string, flatten: boolean): Uint8Array | null {
  if (cached && cached.docId === docId && cached.revision === revision && cached.flatten === flatten) {
    return cached.bytes;
  }
  return null;
}

function toJobDoc(doc: DocRecord): ExportJobDoc {
  return {
    pages: doc.pages,
    formValues: doc.formValues,
    overlays: doc.overlays,
    sourcePageCounts: doc.sourcePageCounts,
  };
}

async function resolveAllBuffers(doc: DocRecord): Promise<{ buffers: Record<string, ArrayBuffer>; totalBytes: number }> {
  const sourceIds = new Set(doc.pages.map((p) => p.docId));
  const buffers: Record<string, ArrayBuffer> = {};
  let totalBytes = 0;
  for (const id of sourceIds) {
    const buf = await resolveSourceBuffer(doc, id);
    if (buf) {
      buffers[id] = buf;
      totalBytes += buf.byteLength;
    }
  }
  return { buffers, totalBytes };
}

async function fallbackMainThreadExport(
  jobDoc: ExportJobDoc,
  buffers: Record<string, ArrayBuffer>,
  flatten: boolean,
): Promise<Uint8Array> {
  const { exportDocumentFromBuffers } = await import('./exporter');
  return exportDocumentFromBuffers(jobDoc, buffers, { flatten });
}

function runWorkerExport(
  jobDoc: ExportJobDoc,
  buffers: Record<string, ArrayBuffer>,
  flatten: boolean,
  onWorker: (w: Worker) => void,
): Promise<Uint8Array> {
  if (typeof Worker === 'undefined') {
    return fallbackMainThreadExport(jobDoc, buffers, flatten);
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./exportWorker.ts', import.meta.url), { type: 'module' });
    } catch {
      fallbackMainThreadExport(jobDoc, buffers, flatten).then(resolve, reject);
      return;
    }
    onWorker(worker);

    // Clone buffers for transfer so original in-memory sourceDocs buffers stay intact for viewer/saves
    const clonedBuffers: Record<string, ArrayBuffer> = {};
    const transferables: ArrayBuffer[] = [];
    for (const [id, buf] of Object.entries(buffers)) {
      const copy = buf.slice(0);
      clonedBuffers[id] = copy;
      transferables.push(copy);
    }

    worker.onmessage = (ev: MessageEvent<{ ok: boolean; buffer?: ArrayBuffer; error?: string }>) => {
      worker.terminate();
      if (ev.data.ok && ev.data.buffer) {
        resolve(new Uint8Array(ev.data.buffer));
      } else {
        reject(new Error(ev.data.error || 'PDF export worker failed'));
      }
    };
    worker.onerror = (err) => {
      worker.terminate();
      reject(new Error(err.message || 'PDF export worker error'));
    };
    worker.postMessage({ doc: jobDoc, sourceBuffers: clonedBuffers, flatten }, transferables);
  });
}

function startExportJob(doc: DocRecord, flatten: boolean, isBackground: boolean): Promise<Uint8Array> {
  const docId = doc.id;
  const rev = revision;

  if (cached && cached.docId === docId && cached.revision === rev && cached.flatten === flatten) {
    return Promise.resolve(cached.bytes);
  }
  if (inFlight && !inFlight.cancelled && inFlight.docId === docId && inFlight.revision === rev && inFlight.flatten === flatten) {
    return inFlight.promise;
  }

  // If a foreground export is requested while a different background job is running, cancel the stale background job
  if (!isBackground && inFlight) {
    cancelInFlight();
  }

  const job: InFlightExport = {
    docId,
    revision: rev,
    flatten,
    worker: null,
    cancelled: false,
    promise: Promise.resolve(new Uint8Array(0)),
  };

  job.promise = (async () => {
    const jobDoc = toJobDoc(doc);

    // Backfill sourcePageCounts from already-loaded PDFium proxy for older saved docs (pre-v92)
    // so untouched existing PDFs also hit the <1ms zero-copy fast path without invoking pdf-lib!
    const firstDocId = jobDoc.pages[0]?.docId;
    if (
      !flatten &&
      firstDocId &&
      jobDoc.overlays.length === 0 &&
      Object.keys(jobDoc.formValues).length === 0 &&
      jobDoc.sourcePageCounts?.[firstDocId] === undefined
    ) {
      try {
        const info = await loadPdfDocument(doc, firstDocId);
        if (info?.numPages) {
          jobDoc.sourcePageCounts = { ...(jobDoc.sourcePageCounts ?? {}), [firstDocId]: info.numPages };
          doc.sourcePageCounts = { ...(doc.sourcePageCounts ?? {}), [firstDocId]: info.numPages };
        }
      } catch {
        // Fall through to normal export
      }
    }

    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 960;
    const maxBgBytes = isMobile ? MAX_BG_EXPORT_BYTES_MOBILE : MAX_BG_EXPORT_BYTES_DESKTOP;
    const maxBgPages = isMobile ? MAX_BG_EXPORT_PAGES_MOBILE : MAX_BG_EXPORT_PAGES_DESKTOP;
    if (isBackground && doc.pages.length > maxBgPages) {
      if (inFlight === job) inFlight = null;
      throw new Error('EXPORT_TOO_LARGE_FOR_BG');
    }

    // Zero-copy fast path for untouched single-source PDFs (0ms pdf-lib overhead!)
    const untouchedId = isUntouchedSingleSourceDoc(jobDoc, flatten);
    if (untouchedId) {
      const wasInMemory = Boolean(doc.sourceDocs[untouchedId]);
      const raw = await resolveSourceBuffer(doc, untouchedId);
      if (raw && isBackground && raw.byteLength > maxBgBytes) {
        if (inFlight === job) inFlight = null;
        throw new Error('EXPORT_TOO_LARGE_FOR_BG');
      }
      if (raw && !job.cancelled && revision === rev) {
        // OPFS reads already allocate a fresh ArrayBuffer; avoid a second 25MB copy on untouched OPFS PDFs
        const bytes = new Uint8Array(wasInMemory ? raw.slice(0) : raw);
        cached = { docId, revision: rev, flatten, bytes };
        if (inFlight === job) inFlight = null;
        return bytes;
      }
    }

    const { buffers, totalBytes } = await resolveAllBuffers(doc);
    if (job.cancelled || revision !== rev) {
      throw new Error('EXPORT_CANCELLED');
    }
    if (isBackground && totalBytes > maxBgBytes) {
      if (inFlight === job) inFlight = null;
      throw new Error('EXPORT_TOO_LARGE_FOR_BG');
    }

    const bytes = await runWorkerExport(jobDoc, buffers, flatten, (w) => {
      if (job.cancelled) {
        w.terminate();
      } else {
        job.worker = w;
      }
    });

    if (!job.cancelled && revision === rev) {
      cached = { docId, revision: rev, flatten, bytes };
    }
    if (inFlight === job) inFlight = null;
    return bytes;
  })();

  // Prevent unhandled rejection noise for cancelled background jobs
  job.promise.catch(() => {});
  inFlight = job;
  return job.promise;
}

/**
 * Quietly pre-builds the default editable export off the main thread after idle/save so
 * tapping Share/Export later is 0ms instant (even for 2,000-page books on iOS!).
 */
export function scheduleBackgroundExport(doc: DocRecord | null, delayMs = BG_DEBOUNCE_MS): void {
  if (bgTimer !== null) {
    window.clearTimeout(bgTimer);
    bgTimer = null;
  }
  if (!doc) return;
  const docId = doc.id;
  const rev = revision;
  if (cached && cached.docId === docId && cached.revision === rev && !cached.flatten) return;

  bgTimer = window.setTimeout(() => {
    bgTimer = null;
    if (revision !== rev) return;
    const kickOff = () => {
      if (revision !== rev) return;
      void startExportJob(doc, false, true).catch(() => {});
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
      .requestIdleCallback;
    if (typeof ric === 'function') {
      ric(kickOff, { timeout: 2000 });
    } else {
      kickOff();
    }
  }, delayMs);
}

/**
 * Returns the cached export immediately, joins an in-flight background worker, or builds off-thread now.
 */
export async function getOrBuildExportBytes(doc: DocRecord, flatten: boolean): Promise<Uint8Array> {
  const hit = getCachedExportBytes(doc.id, flatten);
  if (hit) return hit;
  return await startExportJob(doc, flatten, false);
}

/**
 * Ephemeral off-thread export for single-page operations (e.g. live Page 1 thumbnail flattening)
 * without touching the main document export cache or blocking the UI thread with pdf-lib.
 */
async function exportOffThreadOneShot(doc: DocRecord, flatten: boolean): Promise<Uint8Array> {
  const jobDoc = toJobDoc(doc);
  const { buffers } = await resolveAllBuffers(doc);
  return await runWorkerExport(jobDoc, buffers, flatten, () => {});
}

export async function generateLiveThumbnail(doc: DocRecord): Promise<string> {
  const firstPage = doc.pages[0];
  if (!firstPage) return '';

  const hasFirstPageEdits =
    firstPage.rotation !== 0 ||
    Object.keys(doc.formValues).length > 0 ||
    doc.overlays.some((o) => o.pageId === firstPage.id);

  if (!hasFirstPageEdits) {
    return generateThumbnail(doc, firstPage.docId, firstPage.sourcePageIndex, firstPage.rotation);
  }

  // Flatten just Page 1 off the main thread via exportWorker so pdf-lib never stalls UI
  const singlePageDoc: DocRecord = { ...doc, pages: [firstPage] };
  const bytes = await exportOffThreadOneShot(singlePageDoc, true);
  const buf = new Uint8Array(bytes).buffer;
  const canvas = await renderBufferPageToCanvas(buf, 0, 0.7, true);
  if (canvas.width < 10) return '';
  return snapshotCanvasThumbnail(canvas);
}
