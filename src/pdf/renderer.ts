import type { DocRecord, FormFieldInfo, PdfLinkInfo, Rotation } from '../types';
import { registerWorkerOpfsWriter } from '../storage';
import type { DetectionResult } from './detector';
import type { RenderCropRect, SearchBatchMatch, SearchBatchPage, SearchRect, TextLayerLine } from './pdfiumWorker';

export type { RenderCropRect };
export type RenderLane = 'high' | 'thumb' | 'low';

interface PrimaryJob {
  type: string;
  payload: Record<string, unknown>;
  transfer?: Transferable[];
  isCancelled?: () => boolean;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface PoolRenderJob {
  doc: DocRecord;
  srcId: string;
  payload: Record<string, unknown>;
  lane: RenderLane;
  lifo: boolean;
  isCancelled: () => boolean;
  resolve: (value: WorkerRenderResult | null) => void;
  reject: (err: unknown) => void;
}

interface LoadedDocInfo {
  numPages: number;
}

interface WorkerSlot {
  index: number;
  worker: Worker;
  busy: boolean;
  ready: boolean;
  loadedDocs: Set<string>;
  pendingReplies: Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>;
}

const MAX_SECONDARY_MEM_BYTES = 16 * 1024 * 1024;
const workerSlots: WorkerSlot[] = [];
let nextMsgId = 1;
const primaryHighQueue: PrimaryJob[] = [];
const primaryLowQueue: PrimaryJob[] = [];
const highRenderQueue: PoolRenderJob[] = [];
const thumbRenderQueue: PoolRenderJob[] = [];
const lowRenderQueue: PoolRenderJob[] = [];

const docCache = new Map<string, Promise<LoadedDocInfo>>();
const allPageSizesCache = new Map<string, Promise<{ widths: Float32Array; heights: Float32Array }>>();
const renderTokens = new WeakMap<HTMLCanvasElement, number>();
let activePriorityRenders = 0;
let poolWarmed = false;

function isSafariWebKit(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS/i.test(ua);
}

function getTargetPoolSize(): number {
  if (typeof window === 'undefined') return 1;
  // Safari / iOS WebKit does not support createSyncAccessHandle({ mode: 'read-only' }), so a 2nd worker
  // hits exclusive OPFS lock contention and copies the entire PDF into RAM + compiles a 2nd 4.65MB WASM.
  // Keep 1 lean, zero-copy OPFS worker on WebKit; scale up to 4 parallel read-only OPFS workers on Chromium!
  if (isSafariWebKit()) return 1;
  if (window.innerWidth <= 768) return 2;
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  return Math.min(4, Math.max(2, Math.floor(cores / 2)));
}

function getWasmUrl(): string {
  if (typeof window === 'undefined') return './pdfium.wasm';
  return new URL('./pdfium.wasm', document.baseURI).href;
}

function createWorkerSlot(index: number): WorkerSlot {
  const worker = new Worker(new URL('./pdfiumWorker.ts', import.meta.url), { type: 'module' });
  const slot: WorkerSlot = {
    index,
    worker,
    busy: false,
    ready: index === 0,
    loadedDocs: new Set<string>(),
    pendingReplies: new Map(),
  };

  worker.onmessage = (event: MessageEvent) => {
    const msg = event.data as { id: number; ok: boolean; result?: unknown; error?: string };
    const entry = slot.pendingReplies.get(msg.id);
    if (entry) {
      slot.pendingReplies.delete(msg.id);
      if (slot.pendingReplies.size === 0) slot.busy = false;
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || 'PDFium worker error'));
      pumpQueues();
    }
  };
  worker.onerror = (err) => {
    const e = new Error(err.message || 'PDFium worker crashed');
    for (const [, p] of slot.pendingReplies) p.reject(e);
    slot.pendingReplies.clear();
    slot.busy = false;
    pumpQueues();
  };

  workerSlots[index] = slot;
  return slot;
}

function getPrimarySlot(): WorkerSlot {
  return workerSlots[0] ?? createWorkerSlot(0);
}

function sendToSlot<T>(
  slot: WorkerSlot,
  type: string,
  payload: Record<string, unknown> = {},
  transfer?: Transferable[]
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = nextMsgId++;
    slot.pendingReplies.set(id, { resolve: resolve as (v: unknown) => void, reject });
    slot.busy = true;
    const msgPayload = { ...payload, wasmUrl: getWasmUrl() };
    if (transfer && transfer.length > 0) {
      slot.worker.postMessage({ id, type, payload: msgPayload }, transfer);
    } else {
      slot.worker.postMessage({ id, type, payload: msgPayload });
    }
  });
}

/** Lazily spawn & warm secondary render workers after first document opens (zero impact on cold Page 1 open). */
export function warmRenderPool(): void {
  if (poolWarmed || typeof window === 'undefined') return;
  poolWarmed = true;
  const target = getTargetPoolSize();
  for (let i = 1; i < target; i++) {
    const slot = workerSlots[i] ?? createWorkerSlot(i);
    void sendToSlot<boolean>(slot, 'init', {})
      .then(() => {
        slot.ready = true;
        pumpQueues();
      })
      .catch(() => {
        slot.ready = false;
      });
  }
}

function canSecondaryOpenDoc(doc: DocRecord, srcId: string): boolean {
  if (doc.opfsSources?.includes(srcId)) return true;
  const mem = doc.sourceDocs[srcId];
  return Boolean(mem && mem.byteLength <= MAX_SECONDARY_MEM_BYTES);
}

function takeNextRenderJob(queue: PoolRenderJob[], forSecondary: boolean): PoolRenderJob | null {
  while (queue.length > 0) {
    // LIFO for fast-scroll/zoom viewport renders: always pick the freshest visible request first!
    const peekIdx = queue[queue.length - 1].lifo ? queue.length - 1 : 0;
    const job = queue[peekIdx];
    if (job.isCancelled()) {
      queue.splice(peekIdx, 1);
      job.resolve(null);
      continue;
    }
    if (forSecondary && !canSecondaryOpenDoc(job.doc, job.srcId)) {
      // Find another eligible job in this queue without stalling this secondary core
      const altIdx = queue.findIndex((j) => !j.isCancelled() && canSecondaryOpenDoc(j.doc, j.srcId));
      if (altIdx < 0) return null;
      const [alt] = queue.splice(altIdx, 1);
      return alt;
    }
    queue.splice(peekIdx, 1);
    return job;
  }
  return null;
}

function dispatchRenderToSlot(slot: WorkerSlot, job: PoolRenderJob): void {
  if (job.isCancelled()) {
    job.resolve(null);
    return;
  }

  const runRender = () => {
    if (job.isCancelled()) {
      job.resolve(null);
      pumpQueues();
      return;
    }
    void sendToSlot<WorkerRenderResult>(slot, 'renderPage', job.payload).then(
      (res) => job.resolve(res),
      (err) => job.reject(err)
    );
  };

  if (slot.index === 0 || slot.loadedDocs.has(job.srcId)) {
    runRender();
    return;
  }

  // Secondary worker lazily opens the doc via zero-copy shared OPFS handle (or small buffer slice)
  const isOpfs = Boolean(job.doc.opfsSources?.includes(job.srcId));
  const memBuf = job.doc.sourceDocs[job.srcId];
  let transfer: Transferable[] | undefined;
  const loadPayload: Record<string, unknown> = { docId: job.srcId };
  if (isOpfs) {
    loadPayload.opfsKey = job.srcId;
  } else if (memBuf) {
    const copy = memBuf.slice(0);
    loadPayload.buffer = copy;
    transfer = [copy];
  } else {
    // Re-queue onto Worker 0 if neither OPFS nor buffer is ready yet
    highRenderQueue.push(job);
    pumpQueues();
    return;
  }

  void sendToSlot<LoadedDocInfo>(slot, 'loadDoc', loadPayload, transfer).then(
    () => {
      slot.loadedDocs.add(job.srcId);
      runRender();
    },
    (err) => job.reject(err)
  );
}

function pumpQueues(): void {
  // 1. Dispatch secondary workers FIRST for viewport renders, sidebar thumbnails, and lookahead (true multi-core!)
  for (let i = 1; i < workerSlots.length; i++) {
    const slot = workerSlots[i];
    if (!slot || slot.busy || !slot.ready) continue;
    const job =
      takeNextRenderJob(highRenderQueue, true) ??
      takeNextRenderJob(thumbRenderQueue, true) ??
      takeNextRenderJob(lowRenderQueue, true);
    if (job) {
      dispatchRenderToSlot(slot, job);
    }
  }

  // 2. Dispatch Primary Worker (Worker 0): control/metadata high priority -> viewport renders -> low control -> thumbs -> lookahead
  const primary = workerSlots[0];
  if (!primary || primary.busy) return;

  while (primaryHighQueue.length > 0) {
    const job = primaryHighQueue.shift()!;
    if (job.isCancelled?.()) {
      job.resolve(null);
      continue;
    }
    void sendToSlot(primary, job.type, job.payload, job.transfer).then(job.resolve, job.reject);
    return;
  }

  const highRender = takeNextRenderJob(highRenderQueue, false);
  if (highRender) {
    dispatchRenderToSlot(primary, highRender);
    return;
  }

  while (primaryLowQueue.length > 0) {
    const job = primaryLowQueue.shift()!;
    if (job.isCancelled?.()) {
      job.resolve(null);
      continue;
    }
    void sendToSlot(primary, job.type, job.payload, job.transfer).then(job.resolve, job.reject);
    return;
  }

  const fallbackRender =
    takeNextRenderJob(thumbRenderQueue, false) ?? takeNextRenderJob(lowRenderQueue, false);
  if (fallbackRender) {
    dispatchRenderToSlot(primary, fallbackRender);
  }
}

function callWorker<T>(
  type: string,
  payload: Record<string, unknown> = {},
  options: { priority?: boolean; transfer?: Transferable[]; isCancelled?: () => boolean } = {}
): Promise<T> {
  getPrimarySlot();
  return new Promise<T>((resolve, reject) => {
    const job: PrimaryJob = {
      type,
      payload,
      transfer: options.transfer,
      isCancelled: options.isCancelled,
      resolve: resolve as (v: unknown) => void,
      reject,
    };
    if (options.priority) primaryHighQueue.push(job);
    else primaryLowQueue.push(job);
    pumpQueues();
  });
}

function callRenderPool(
  doc: DocRecord,
  srcId: string,
  payload: Record<string, unknown>,
  options: { lane: RenderLane; lifo?: boolean; isCancelled: () => boolean }
): Promise<WorkerRenderResult | null> {
  getPrimarySlot();
  // Never spawn secondary workers mid-cold-open — warmRenderPool() runs from main.ts AFTER Page 1 paints!
  return new Promise<WorkerRenderResult | null>((resolve, reject) => {
    const job: PoolRenderJob = {
      doc,
      srcId,
      payload,
      lane: options.lane,
      lifo: Boolean(options.lifo),
      isCancelled: options.isCancelled,
      resolve,
      reject,
    };
    if (options.lane === 'high') highRenderQueue.push(job);
    else if (options.lane === 'thumb') thumbRenderQueue.push(job);
    else lowRenderQueue.push(job);
    pumpQueues();
  });
}

// Register worker OPFS writer fallback for Safari/iOS WebKit where main-thread createWritable may be unavailable
registerWorkerOpfsWriter((srcId, buffer) => {
  const copy = buffer.slice(0);
  return callWorker<boolean>('writeOpfs', { srcId, buffer: copy }, { priority: false, transfer: [copy] });
});

let workerWarmed = false;
export function prewarmPdfWorker(): void {
  if (workerWarmed || typeof window === 'undefined') return;
  workerWarmed = true;
  // Boot & compile PDFium WASM immediately on the first frame so the first PDF opens with zero cold-start delay
  requestAnimationFrame(() => {
    void callWorker<boolean>('init', {}, { priority: true }).catch(() => {});
  });
}

export function hasActiveViewerRenders(): boolean {
  return activePriorityRenders > 0;
}

export function cancelPageRender(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  renderTokens.set(canvas, (renderTokens.get(canvas) ?? 0) + 1);
}

export function loadPdfBuffer(docId: string, buffer: ArrayBuffer): Promise<LoadedDocInfo> {
  const existing = docCache.get(docId);
  if (existing) return existing;
  // Slice so the caller's ArrayBuffer stays intact for OPFS persistence & export
  const copy = buffer.slice(0);
  const promise = callWorker<LoadedDocInfo>(
    'loadDoc',
    { docId, buffer: copy },
    { priority: true, transfer: [copy] }
  ).catch((err) => {
    docCache.delete(docId);
    throw err;
  });
  docCache.set(docId, promise);
  return promise;
}

export function loadPdfDocument(doc: DocRecord, srcId: string): Promise<LoadedDocInfo> {
  const existing = docCache.get(srcId);
  if (existing) return existing;

  const isOpfs = Boolean(doc.opfsSources?.includes(srcId));
  const memBuf = doc.sourceDocs[srcId];
  if (!isOpfs && !memBuf) {
    return Promise.reject(new Error(`Missing source PDF (${srcId})`));
  }

  let transfer: Transferable[] | undefined;
  const payload: Record<string, unknown> = { docId: srcId };
  if (isOpfs) {
    // Zero-copy OPFS byte-range open inside worker via FPDF_LoadCustomDocument!
    payload.opfsKey = srcId;
  } else if (memBuf) {
    const copy = memBuf.slice(0);
    payload.buffer = copy;
    transfer = [copy];
  }

  const promise = callWorker<LoadedDocInfo>('loadDoc', payload, { priority: true, transfer }).catch((err) => {
    docCache.delete(srcId);
    throw err;
  });
  docCache.set(srcId, promise);
  return promise;
}

export function clearPdfProxyCache(docId?: string): void {
  if (docId) {
    docCache.delete(docId);
    allPageSizesCache.delete(docId);
    if (workerSlots[0]) {
      // High priority so closeDoc always executes in FIFO order BEFORE any subsequent loadDoc
      void callWorker('closeDoc', { docId }, { priority: true }).catch(() => {});
    }
    for (let i = 1; i < workerSlots.length; i++) {
      const slot = workerSlots[i];
      if (slot && slot.loadedDocs.has(docId)) {
        slot.loadedDocs.delete(docId);
        void sendToSlot(slot, 'closeDoc', { docId }).catch(() => {});
      }
    }
  } else {
    docCache.clear();
    allPageSizesCache.clear();
    if (workerSlots[0]) {
      // High priority so closeDoc({}) never jumps behind a newly queued loadDoc and wipes it!
      void callWorker('closeDoc', {}, { priority: true }).catch(() => {});
    }
    for (let i = 1; i < workerSlots.length; i++) {
      const slot = workerSlots[i];
      if (slot && slot.loadedDocs.size > 0) {
        slot.loadedDocs.clear();
        void sendToSlot(slot, 'closeDoc', {}).catch(() => {});
      }
    }
  }
}

export function getAllPageSizes(
  doc: DocRecord,
  srcId: string,
  priority = false
): Promise<{ widths: Float32Array; heights: Float32Array }> {
  const existing = allPageSizesCache.get(srcId);
  if (existing) return existing;
  const promise = loadPdfDocument(doc, srcId)
    .then(() => callWorker<{ widths: Float32Array; heights: Float32Array }>('getAllPageSizes', { docId: srcId }, { priority }))
    .catch((err) => {
      allPageSizesCache.delete(srcId);
      throw err;
    });
  allPageSizesCache.set(srcId, promise);
  return promise;
}

export async function getPageSize(
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation
): Promise<{ width: number; height: number; baseRotation: number }> {
  await loadPdfDocument(doc, srcId);
  return callWorker<{ width: number; height: number; baseRotation: number }>(
    'getPageSize',
    { docId: srcId, pageIndex, extraRotation },
    { priority: true }
  );
}

interface WorkerRenderResult {
  bitmap?: ImageBitmap;
  rgbaBuffer?: ArrayBuffer;
  targetW: number;
  targetH: number;
  width: number;
  height: number;
  baseWidth: number;
  baseHeight: number;
  cropX?: number;
  cropY?: number;
  cropW?: number;
  cropH?: number;
}

function paintResultToCanvas(canvas: HTMLCanvasElement, res: WorkerRenderResult, onAttach?: () => void): boolean {
  canvas.width = res.targetW;
  canvas.height = res.targetH;
  onAttach?.();
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    res.bitmap?.close();
    return false;
  }
  if (res.bitmap) {
    ctx.drawImage(res.bitmap, 0, 0);
    res.bitmap.close();
    return true;
  }
  if (res.rgbaBuffer) {
    const imgData = new ImageData(new Uint8ClampedArray(res.rgbaBuffer), res.targetW, res.targetH);
    ctx.putImageData(imgData, 0, 0);
    return true;
  }
  return false;
}

export async function renderPageToCanvas(
  canvas: HTMLCanvasElement,
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation,
  cssScale: number,
  options: {
    priority?: boolean;
    lane?: RenderLane;
    lifo?: boolean;
    dpr?: number;
    maxPixels?: number;
    crop?: RenderCropRect;
    onAttach?: () => void;
    renderAnnotations?: boolean;
  } = {}
): Promise<{
  width: number;
  height: number;
  baseWidth: number;
  baseHeight: number;
  cropX?: number;
  cropY?: number;
  cropW?: number;
  cropH?: number;
  completed: boolean;
}> {
  const token = (renderTokens.get(canvas) ?? 0) + 1;
  renderTokens.set(canvas, token);
  const isCancelled = () => renderTokens.get(canvas) !== token;

  const lane: RenderLane = options.lane ?? (options.priority ? 'high' : 'low');
  const isPriority = lane === 'high';
  if (isPriority) activePriorityRenders++;
  try {
    await loadPdfDocument(doc, srcId);
    if (isCancelled()) return { width: 0, height: 0, baseWidth: 0, baseHeight: 0, completed: false };

    const dpr = options.dpr ?? Math.min(window.devicePixelRatio || 1, 2);
    // Cap per-page megapixels so high zoom on iOS WebKit stays safely under GPU canvas memory limits.
    const maxPixels = options.maxPixels ?? (window.innerWidth <= 768 ? 2_500_000 : 6_000_000);

    const res = await callRenderPool(
      doc,
      srcId,
      {
        docId: srcId,
        pageIndex,
        extraRotation,
        cssScale,
        dpr,
        maxPixels,
        renderAnnotations: Boolean(options.renderAnnotations),
        crop: options.crop,
      },
      { lane, lifo: options.lifo, isCancelled }
    );

    if (!res || isCancelled()) {
      res?.bitmap?.close();
      return {
        width: 0,
        height: 0,
        baseWidth: res?.baseWidth ?? 0,
        baseHeight: res?.baseHeight ?? 0,
        completed: false,
      };
    }

    const painted = paintResultToCanvas(canvas, res, options.onAttach);
    if (!painted || isCancelled()) {
      return { width: res.width, height: res.height, baseWidth: res.baseWidth, baseHeight: res.baseHeight, completed: false };
    }
    return {
      width: res.width,
      height: res.height,
      baseWidth: res.baseWidth,
      baseHeight: res.baseHeight,
      cropX: res.cropX,
      cropY: res.cropY,
      cropW: res.cropW,
      cropH: res.cropH,
      completed: true,
    };
  } finally {
    if (isPriority) activePriorityRenders = Math.max(0, activePriorityRenders - 1);
  }
}

export async function renderBufferPageToCanvas(
  buffer: ArrayBuffer,
  pageIndex: number,
  cssScale: number,
  renderAnnotations = true
): Promise<HTMLCanvasElement> {
  const tmpId = `tmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await loadPdfBuffer(tmpId, buffer);
  try {
    const res = await callWorker<WorkerRenderResult>(
      'renderPage',
      {
        docId: tmpId,
        pageIndex,
        extraRotation: 0,
        cssScale,
        dpr: 1,
        maxPixels: 8_000_000,
        renderAnnotations,
      },
      { priority: false }
    );
    const canvas = document.createElement('canvas');
    paintResultToCanvas(canvas, res);
    return canvas;
  } finally {
    clearPdfProxyCache(tmpId);
  }
}

let measureCtx: CanvasRenderingContext2D | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d');
  }
  return measureCtx;
}

export function renderTextLayer(
  container: HTMLElement,
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation
): { promise: Promise<void>; cancel: () => void } {
  let cancelled = false;

  const promise = (async () => {
    await loadPdfDocument(doc, srcId);
    if (cancelled) return;
    const res = await callWorker<{ pageW: number; pageH: number; lines: TextLayerLine[] } | null>(
      'extractTextLayer',
      { docId: srcId, pageIndex, extraRotation },
      { priority: false, isCancelled: () => cancelled }
    );
    if (cancelled || !res) return;

    const ctx = getMeasureCtx();
    const frag = document.createDocumentFragment();
    let lastFont = '';

    // Flat 1-<span>-per-line layout (~45 spans/page instead of 1,100):
    // - Native iOS Safari long-press selects a single word cleanly (never blocks/whole-line)
    // - WebKit zoom layout drops from 26ms -> 2ms (13x faster!)
    // - Exact PDFium avgGapW word-spacing + scaleX keeps justified serif lines tightly aligned
    for (let li = 0; li < res.lines.length; li++) {
      const line = res.lines[li];
      const el = document.createElement('span');
      const fontFamily = line.isMono
        ? 'ui-monospace, Menlo, Consolas, monospace'
        : line.isSerif
          ? 'Georgia, "Times New Roman", serif'
          : 'system-ui, -apple-system, Helvetica, Arial, sans-serif';
      const fontWeight = line.isBold ? '700' : '400';
      const fontPx = Math.max(4, line.fontSize);

      el.textContent = line.str;
      el.style.left = `${line.x.toFixed(2)}px`;
      el.style.top = `${line.y.toFixed(2)}px`;
      el.style.fontSize = `${fontPx.toFixed(2)}px`;
      el.style.lineHeight = `${Math.max(fontPx * 0.9, line.h).toFixed(2)}px`;
      el.style.fontFamily = fontFamily;
      if (line.isBold) el.style.fontWeight = fontWeight;

      let sx = 1;
      if (ctx && line.w > 2) {
        const cssFont = `${fontWeight} ${fontPx.toFixed(2)}px ${fontFamily}`;
        if (cssFont !== lastFont) {
          ctx.font = cssFont;
          lastFont = cssFont;
        }
        const spMeasured = ctx.measureText(' ').width;
        let wordSpacing = 0;
        let spaceCount = 0;
        if (line.avgGapW > 0 && spMeasured > 0.2) {
          for (let k = 0; k < line.str.length; k++) {
            if (line.str.charCodeAt(k) === 32) spaceCount++;
          }
          if (spaceCount > 0) {
            const rawDiff = line.avgGapW - spMeasured;
            if (Math.abs(rawDiff) > 0.25) {
              wordSpacing = Math.max(-spMeasured * 0.65, Math.min(fontPx * 1.8, rawDiff));
              el.style.wordSpacing = `${wordSpacing.toFixed(2)}px`;
            }
          }
        }
        const measured = ctx.measureText(line.str).width + wordSpacing * spaceCount;
        if (measured > 1) {
          sx = Math.max(0.45, Math.min(2.2, line.w / measured));
        }
      }
      if (line.angle !== 0) {
        el.style.transform = `rotate(${line.angle}deg) scaleX(${sx.toFixed(4)})`;
      } else if (Math.abs(sx - 1) > 0.005) {
        el.style.transform = `scaleX(${sx.toFixed(4)})`;
      }
      frag.appendChild(el);

      if (li + 1 < res.lines.length) {
        const br = document.createElement('br');
        br.className = 'pdf-text-br';
        br.style.left = `${(line.angle === 0 ? line.x + line.w : line.x).toFixed(2)}px`;
        br.style.top = `${line.y.toFixed(2)}px`;
        frag.appendChild(br);
      }
    }

    if (cancelled) return;
    container.replaceChildren(frag);
  })().catch((err: unknown) => {
    if (cancelled) return;
    throw err;
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
    },
  };
}

export async function extractFormFields(
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation
): Promise<FormFieldInfo[]> {
  await loadPdfDocument(doc, srcId);
  return callWorker<FormFieldInfo[]>(
    'extractFormFields',
    { docId: srcId, pageIndex, extraRotation },
    { priority: false }
  );
}

export async function extractLinks(
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation
): Promise<PdfLinkInfo[]> {
  await loadPdfDocument(doc, srcId);
  return callWorker<PdfLinkInfo[]>(
    'extractLinks',
    { docId: srcId, pageIndex, extraRotation },
    { priority: false }
  );
}

export async function extractDetectedFields(
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation,
  acroFields: FormFieldInfo[]
): Promise<DetectionResult> {
  await loadPdfDocument(doc, srcId);
  return callWorker<DetectionResult>(
    'extractDetectedFields',
    { docId: srcId, pageIndex, extraRotation, acroFields },
    { priority: false }
  );
}

export async function workerSearchBatch(
  doc: DocRecord,
  pages: SearchBatchPage[],
  query: string,
  maxMatches: number
): Promise<{ matches: SearchBatchMatch[]; annotPageIds: string[]; allCached: boolean }> {
  // Ensure every referenced source document in this batch is loaded in the worker
  const seenDocs = new Set<string>();
  for (const p of pages) {
    if (!seenDocs.has(p.docId)) {
      seenDocs.add(p.docId);
      await loadPdfDocument(doc, p.docId);
    }
  }
  return callWorker<{ matches: SearchBatchMatch[]; annotPageIds: string[]; allCached: boolean }>(
    'searchBatch',
    { pages, query, maxMatches },
    { priority: false }
  );
}

export async function workerResolveSearchRects(
  doc: DocRecord,
  srcId: string,
  pageIndex: number,
  extraRotation: Rotation,
  ranges: Array<{ charStart: number; charEnd: number }>
): Promise<SearchRect[][]> {
  await loadPdfDocument(doc, srcId);
  return callWorker<SearchRect[][]>(
    'resolveSearchRects',
    { docId: srcId, pageIndex, extraRotation, ranges },
    { priority: true }
  );
}

export function workerClearSearchCache(): void {
  if (!workerSlots[0]) return;
  void callWorker('clearSearchCache', {}, { priority: false }).catch(() => {});
}

export function snapshotCanvasThumbnail(source: HTMLCanvasElement): string {
  if (source.width < 10 || source.height < 10) return '';
  const targetW = 420;
  const targetH = Math.max(1, Math.round((source.height / source.width) * targetW));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return '';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(source, 0, 0, targetW, targetH);
  return canvas.toDataURL('image/jpeg', 0.82);
}

export async function generateThumbnail(
  doc: DocRecord,
  srcId: string,
  pageIndex = 0,
  extraRotation: Rotation = 0
): Promise<string> {
  const size = await getPageSize(doc, srcId, pageIndex, extraRotation);
  const scale = 420 / Math.max(1, size.width);
  const canvas = document.createElement('canvas');
  const res = await renderPageToCanvas(canvas, doc, srcId, pageIndex, extraRotation, scale, {
    priority: false,
    renderAnnotations: true,
  });
  if (!res.completed || canvas.width < 10) return '';
  return canvas.toDataURL('image/jpeg', 0.82);
}
