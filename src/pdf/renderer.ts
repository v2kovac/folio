import type { DocRecord, FormFieldInfo, Rotation } from '../types';
import { registerWorkerOpfsWriter } from '../storage';
import type { DetectionResult } from './detector';
import type { SearchBatchMatch, SearchBatchPage, SearchRect, TextLayerLine } from './pdfiumWorker';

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
}

let sharedWorker: Worker | null = null;
let nextMsgId = 1;
const pendingReplies = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
const highQueue: WorkerJob[] = [];
const lowQueue: WorkerJob[] = [];
let inFlightCount = 0;

const docCache = new Map<string, Promise<LoadedDocInfo>>();
const renderTokens = new WeakMap<HTMLCanvasElement, number>();
let activePriorityRenders = 0;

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
  while (highQueue.length > 0 || lowQueue.length > 0) {
    const job = highQueue.length > 0 ? highQueue.shift()! : lowQueue.shift()!;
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
  options: { priority?: boolean; transfer?: Transferable[]; isCancelled?: () => boolean } = {}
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
    if (options.priority) highQueue.push(job);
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
    if (sharedWorker) {
      void callWorker('closeDoc', { docId }, { priority: false }).catch(() => {});
    }
  } else {
    docCache.clear();
    if (sharedWorker) {
      void callWorker('closeDoc', {}, { priority: false }).catch(() => {});
    }
  }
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
  options: { priority?: boolean; onAttach?: () => void; renderAnnotations?: boolean } = {}
): Promise<{ width: number; height: number; baseWidth: number; baseHeight: number; completed: boolean }> {
  const token = (renderTokens.get(canvas) ?? 0) + 1;
  renderTokens.set(canvas, token);
  const isCancelled = () => renderTokens.get(canvas) !== token;

  const isPriority = Boolean(options.priority);
  if (isPriority) activePriorityRenders++;
  try {
    await loadPdfDocument(doc, srcId);
    if (isCancelled()) return { width: 0, height: 0, baseWidth: 0, baseHeight: 0, completed: false };

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Cap per-page backing-store megapixels so high zoom on iOS WebKit never hits GPU canvas memory limits
    const maxPixels = window.innerWidth <= 768 ? 4_000_000 : 8_000_000;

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
      },
      { priority: isPriority, isCancelled }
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
    return { width: res.width, height: res.height, baseWidth: res.baseWidth, baseHeight: res.baseHeight, completed: true };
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

    for (const line of res.lines) {
      const lineEl = document.createElement('div');
      lineEl.className = 'pdf-text-line';
      lineEl.style.left = `${line.x.toFixed(2)}px`;
      lineEl.style.top = `${line.y.toFixed(2)}px`;
      lineEl.style.width = `${line.w.toFixed(2)}px`;
      lineEl.style.height = `${line.h.toFixed(2)}px`;
      if (line.angle !== 0) {
        lineEl.style.transform = `rotate(${line.angle}deg)`;
      }

      for (let wi = 0; wi < line.words.length; wi++) {
        const w = line.words[wi];
        const nextWord = line.words[wi + 1];
        const el = document.createElement('span');
        const fontFamily = w.isMono
          ? 'ui-monospace, Menlo, Consolas, monospace'
          : w.isSerif
            ? 'Georgia, "Times New Roman", serif'
            : 'system-ui, -apple-system, Helvetica, Arial, sans-serif';
        const fontWeight = w.isBold ? '700' : '400';
        const fontPx = Math.max(4, w.fontSize);

        // Trailing space inside the word span (adjusted via word-spacing) cuts text-layer DOM nodes in HALF
        // while keeping exact per-word C++ width, zero inter-word slits, and clean double-click word boundaries.
        el.textContent = nextWord ? `${w.str} ` : w.str;
        el.style.left = `${w.x.toFixed(2)}px`;
        el.style.top = `${w.y.toFixed(2)}px`;
        el.style.fontSize = `${fontPx.toFixed(2)}px`;
        el.style.lineHeight = `${Math.max(fontPx * 0.9, w.h).toFixed(2)}px`;
        el.style.fontFamily = fontFamily;
        if (w.isBold) el.style.fontWeight = fontWeight;

        let sx = 1;
        if (ctx && w.w > 1.5) {
          const cssFont = `${fontWeight} ${fontPx.toFixed(2)}px ${fontFamily}`;
          if (cssFont !== lastFont) {
            ctx.font = cssFont;
            lastFont = cssFont;
          }
          const measured = ctx.measureText(w.str).width;
          if (measured > 0.8) {
            sx = Math.max(0.45, Math.min(2.2, w.w / measured));
          }
          if (nextWord) {
            const gapW = Math.max(0.5, nextWord.x - (w.x + w.w));
            const spMeasured = ctx.measureText(' ').width;
            const extraWs = gapW / sx - spMeasured;
            if (Math.abs(extraWs) > 0.2) {
              el.style.wordSpacing = `${Math.max(-spMeasured * 0.8, Math.min(fontPx * 3, extraWs)).toFixed(2)}px`;
            }
          }
        }
        if (Math.abs(sx - 1) > 0.005) {
          el.style.transform = `scaleX(${sx.toFixed(4)})`;
        }
        lineEl.appendChild(el);
      }

      const br = document.createElement('br');
      br.className = 'pdf-text-br';
      br.style.left = `${line.w.toFixed(2)}px`;
      br.style.top = '0px';
      lineEl.appendChild(br);

      frag.appendChild(lineEl);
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
): Promise<{ matches: SearchBatchMatch[]; allCached: boolean }> {
  // Ensure every referenced source document in this batch is loaded in the worker
  const seenDocs = new Set<string>();
  for (const p of pages) {
    if (!seenDocs.has(p.docId)) {
      seenDocs.add(p.docId);
      await loadPdfDocument(doc, p.docId);
    }
  }
  return callWorker<{ matches: SearchBatchMatch[]; allCached: boolean }>(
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
  if (!sharedWorker) return;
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

  // Export just the current first page (flattened) so the thumbnail matches real output 1:1
  const singlePageDoc: DocRecord = { ...doc, pages: [firstPage] };
  const { exportDocument } = await import('./exporter');
  const bytes = await exportDocument(singlePageDoc, { flatten: true });
  const buf = new Uint8Array(bytes).buffer;
  const canvas = await renderBufferPageToCanvas(buf, 0, 0.7, true);
  if (canvas.width < 10) return '';
  return snapshotCanvasThumbnail(canvas);
}
