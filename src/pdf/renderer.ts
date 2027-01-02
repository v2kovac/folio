import type { DocRecord, FormFieldInfo, PdfLinkInfo, Rotation } from '../types';
import { registerWorkerOpfsWriter } from '../storage';
import type { DetectionResult } from './detector';
import type { NormalizedRect, SearchBatchMatch, SearchBatchPage, SearchRect, TextLayerLine } from './pdfiumWorker';

interface WorkerJob {
  type: string;
  payload: Record<string, unknown>;
  transfer?: Transferable[];
  isCancelled?: () => boolean;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface LoadedDocInfo {
  numPages: number;
  pageSizes?: Record<number, { width: number; height: number; baseRotation: number }>;
}

let sharedWorker: Worker | null = null;
let nextMsgId = 1;
const pendingReplies = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
const highQueue: WorkerJob[] = [];
const thumbQueue: WorkerJob[] = [];
const lowQueue: WorkerJob[] = [];
let inFlightCount = 0;

const docCache = new Map<string, Promise<LoadedDocInfo>>();
const allPageSizesCache = new Map<string, Promise<{ widths: Float32Array; heights: Float32Array }>>();
const renderTokens = new WeakMap<HTMLCanvasElement, number>();
let activePriorityRenders = 0;
let searchCacheDirty = false;

function getWasmUrl(): string {
  if (typeof window === 'undefined') return './pdfium.wasm';
  return new URL('./pdfium.wasm', document.baseURI).href;
}

function getWorker(): Worker {
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL('./pdfiumWorker.ts', import.meta.url), { type: 'module' });
    sharedWorker.onmessage = (event: MessageEvent) => {
      const msg = event.data as { id: number; ok: boolean; result?: unknown; error?: string };
      const entry = pendingReplies.get(msg.id);
      if (entry) {
        pendingReplies.delete(msg.id);
        inFlightCount = Math.max(0, inFlightCount - 1);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || 'PDFium worker error'));
        pumpQueue();
      }
    };
    sharedWorker.onerror = (err) => {
      const e = new Error(err.message || 'PDFium worker crashed');
      for (const [, p] of pendingReplies) p.reject(e);
      pendingReplies.clear();
      inFlightCount = 0;
    };
  }
  return sharedWorker;
}

function pumpQueue(): void {
  if (inFlightCount >= 1) return;
  while (highQueue.length > 0 || thumbQueue.length > 0 || lowQueue.length > 0) {
    const job =
      highQueue.length > 0 ? highQueue.shift()! : thumbQueue.length > 0 ? thumbQueue.shift()! : lowQueue.shift()!;
    if (job.isCancelled?.()) {
      job.resolve(null);
      continue;
    }
    const id = nextMsgId++;
    pendingReplies.set(id, { resolve: job.resolve, reject: job.reject });
    inFlightCount++;
    const worker = getWorker();
    const payload = { ...job.payload, wasmUrl: getWasmUrl() };
    if (job.transfer && job.transfer.length > 0) {
      worker.postMessage({ id, type: job.type, payload }, job.transfer);
    } else {
      worker.postMessage({ id, type: job.type, payload });
    }
    return;
  }
}

function callWorker<T>(
  type: string,
  payload: Record<string, unknown> = {},
  options: { priority?: boolean; lane?: 'high' | 'thumb' | 'low'; transfer?: Transferable[]; isCancelled?: () => boolean } = {}
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const job: WorkerJob = {
      type,
      payload,
      transfer: options.transfer,
      isCancelled: options.isCancelled,
      resolve: resolve as (v: unknown) => void,
      reject,
    };
    const lane = options.lane ?? (options.priority ? 'high' : 'low');
    if (lane === 'high') highQueue.push(job);
    else if (lane === 'thumb') thumbQueue.push(job);
    else lowQueue.push(job);
    pumpQueue();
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
    { docId, buffer: copy, eagerPages: [0, 1] },
    { priority: true, transfer: [copy] }
  ).catch((err) => {
    docCache.delete(docId);
    throw err;
  });
  docCache.set(docId, promise);
  return promise;
}

export function loadPdfDocument(doc: DocRecord, srcId: string, eagerPages?: number[]): Promise<LoadedDocInfo> {
  const existing = docCache.get(srcId);
  if (existing) {
    if (!eagerPages?.length) return existing;
    return existing.then((info) => {
      if (info.pageSizes && eagerPages.every((p) => p in info.pageSizes!)) {
        return info;
      }
      return callWorker<LoadedDocInfo>('loadDoc', { docId: srcId, eagerPages }, { priority: true });
    });
  }

  const isOpfs = Boolean(doc.opfsSources?.includes(srcId));
  const memBuf = doc.sourceDocs[srcId];
  if (!isOpfs && !memBuf) {
    return Promise.reject(new Error(`Missing source PDF (${srcId})`));
  }

  let transfer: Transferable[] | undefined;
  const payload: Record<string, unknown> = { docId: srcId };
  if (eagerPages?.length) payload.eagerPages = eagerPages;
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
    if (sharedWorker) {
      // High priority so closeDoc always executes in FIFO order BEFORE any subsequent loadDoc
      void callWorker('closeDoc', { docId }, { priority: true }).catch(() => {});
    }
  } else {
    docCache.clear();
    allPageSizesCache.clear();
    searchCacheDirty = false;
    if (sharedWorker) {
      // High priority so closeDoc({}) never jumps behind a newly queued loadDoc and wipes it!
      void callWorker('closeDoc', {}, { priority: true }).catch(() => {});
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
  cropNorm?: NormalizedRect;
}

function paintResultToCanvas(
  canvas: HTMLCanvasElement,
  res: WorkerRenderResult,
  onAttach?: () => void,
  useBitmapRenderer = false
): boolean {
  canvas.width = res.targetW;
  canvas.height = res.targetH;
  onAttach?.();
  if (useBitmapRenderer && res.bitmap) {
    const bctx = canvas.getContext('bitmaprenderer');
    if (bctx) {
      bctx.transferFromImageBitmap(res.bitmap);
      return true;
    }
  }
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
    lane?: 'high' | 'thumb' | 'low';
    dpr?: number;
    maxPixels?: number;
    onAttach?: () => void;
    renderAnnotations?: boolean;
    crop?: NormalizedRect;
    useBitmapRenderer?: boolean;
    fastThumb?: boolean;
  } = {}
): Promise<{ width: number; height: number; baseWidth: number; baseHeight: number; completed: boolean; cropNorm?: NormalizedRect }> {
  const token = (renderTokens.get(canvas) ?? 0) + 1;
  renderTokens.set(canvas, token);
  const isCancelled = () => renderTokens.get(canvas) !== token;

  const lane = options.lane ?? (options.priority ? 'high' : 'low');
  const isPriority = lane === 'high';
  if (isPriority) activePriorityRenders++;
  try {
    await loadPdfDocument(doc, srcId);
    if (isCancelled()) return { width: 0, height: 0, baseWidth: 0, baseHeight: 0, completed: false };

    const dpr = options.dpr ?? Math.min(window.devicePixelRatio || 1, 2);
    // Cap per-page megapixels so high zoom on iOS WebKit stays safely under GPU canvas memory limits.
    const maxPixels = options.maxPixels ?? (window.innerWidth <= 768 ? 2_500_000 : 6_000_000);

    const res = await callWorker<WorkerRenderResult | null>(
      'renderPage',
      {
        docId: srcId,
        pageIndex,
        extraRotation,
        cssScale,
        dpr,
        maxPixels,
        renderAnnotations: Boolean(options.renderAnnotations),
        crop: options.crop,
        fastThumb: Boolean(options.fastThumb),
      },
      { lane, isCancelled }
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

    const painted = paintResultToCanvas(canvas, res, options.onAttach, Boolean(options.useBitmapRenderer));
    if (!painted || isCancelled()) {
      return { width: res.width, height: res.height, baseWidth: res.baseWidth, baseHeight: res.baseHeight, completed: false };
    }
    return {
      width: res.width,
      height: res.height,
      baseWidth: res.baseWidth,
      baseHeight: res.baseHeight,
      completed: true,
      cropNorm: res.cropNorm,
    };
  } finally {
    if (isPriority) activePriorityRenders = Math.max(0, activePriorityRenders - 1);
  }
}

export interface ThumbBatchRequest {
  srcId: string;
  pageIndex: number;
  extraRotation: Rotation;
}

export interface ThumbBatchResultItem {
  bitmap?: ImageBitmap;
  rgbaBuffer?: ArrayBuffer;
  targetW: number;
  targetH: number;
}

/** Render a batch of sidebar thumbnails in 1 single worker RPC with fast 0x7010 flags (~3ms/page, 0 staircase pop-in!). */
export async function renderThumbBatch(
  doc: DocRecord,
  items: ThumbBatchRequest[],
  options: { lane?: 'thumb' | 'low'; maxPixels?: number; isCancelled?: () => boolean } = {}
): Promise<Array<ThumbBatchResultItem | null>> {
  if (items.length === 0) return [];
  const uniqueSrcIds = Array.from(new Set(items.map((x) => x.srcId)));
  await Promise.all(uniqueSrcIds.map((id) => loadPdfDocument(doc, id)));
  if (options.isCancelled?.()) return [];
  const lane = options.lane ?? 'thumb';
  const maxPixels = options.maxPixels ?? 24_000;
  const res = await callWorker<Array<ThumbBatchResultItem | null> | null>(
    'renderThumbBatch',
    {
      items: items.map((x) => ({ docId: x.srcId, pageIndex: x.pageIndex, extraRotation: x.extraRotation })),
      maxPixels,
    },
    { lane, isCancelled: options.isCancelled }
  );
  if (!res || options.isCancelled?.()) {
    if (res) {
      for (const item of res) item?.bitmap?.close();
    }
    return [];
  }
  return res;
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
  searchCacheDirty = true;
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
  if (!sharedWorker || !searchCacheDirty) return;
  searchCacheDirty = false;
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
