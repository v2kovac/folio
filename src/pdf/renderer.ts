import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';
import type { DocRecord, FormFieldInfo, Rotation } from '../types';
import { detectFillableFields, type DetectionResult } from './detector';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

let sharedWorker: pdfjsLib.PDFWorker | null = null;
function getSharedWorker(): pdfjsLib.PDFWorker {
  if (!sharedWorker || sharedWorker.destroyed) {
    sharedWorker = new pdfjsLib.PDFWorker();
  }
  return sharedWorker;
}

let workerWarmed = false;
export function prewarmPdfWorker(): void {
  if (workerWarmed || typeof window === 'undefined') return;
  workerWarmed = true;
  // Boot one reusable PDF.js Web Worker on the very first frame after paint (zero 80-250ms Safari idle delay)
  requestAnimationFrame(() => {
    try {
      void getSharedWorker().promise.catch(() => {});
    } catch {
      // ignore
    }
  });
}

const docCache = new Map<string, Promise<PDFDocumentProxy>>();
const activeRenders = new WeakMap<HTMLCanvasElement, RenderTask>();
const renderTokens = new WeakMap<HTMLCanvasElement, number>();
let activePriorityRenders = 0;

export function hasActiveViewerRenders(): boolean {
  return activePriorityRenders > 0;
}

export function cancelPageRender(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  renderTokens.set(canvas, (renderTokens.get(canvas) ?? 0) + 1);
  const prevTask = activeRenders.get(canvas);
  if (prevTask) {
    activeRenders.delete(canvas);
    try {
      prevTask.cancel();
    } catch {
      // ignore cancellation error
    }
  }
}

function pdfjsAssetUrl(subdir: string): string {
  if (typeof window === 'undefined') return `./pdfjs/${subdir}/`;
  return new URL(`./pdfjs/${subdir}/`, document.baseURI).href;
}

function pdfDocumentParams(data: Uint8Array) {
  return {
    data,
    worker: getSharedWorker(),
    cMapUrl: pdfjsAssetUrl('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: pdfjsAssetUrl('standard_fonts'),
    wasmUrl: pdfjsAssetUrl('wasm'),
    iccUrl: pdfjsAssetUrl('iccs'),
  };
}

export function loadPdfProxy(docId: string, buffer: ArrayBuffer): Promise<PDFDocumentProxy> {
  const existing = docCache.get(docId);
  if (existing) return existing;

  // Always copy the buffer because pdf.js transfers/detaches ArrayBuffers to its worker
  const copy = new Uint8Array(buffer.slice(0));
  const promise = pdfjsLib.getDocument(pdfDocumentParams(copy)).promise;
  docCache.set(docId, promise);
  return promise;
}

export function clearPdfProxyCache(docId?: string): void {
  if (docId) {
    const p = docCache.get(docId);
    docCache.delete(docId);
    p?.then((d) => d.destroy()).catch(() => {});
  } else {
    for (const p of docCache.values()) {
      p.then((d) => d.destroy()).catch(() => {});
    }
    docCache.clear();
  }
}

export async function getPageSize(
  docId: string,
  buffer: ArrayBuffer,
  pageIndex: number,
  extraRotation: Rotation
): Promise<{ width: number; height: number; baseRotation: number }> {
  const pdf = await loadPdfProxy(docId, buffer);
  const page = await pdf.getPage(pageIndex + 1);
  const totalRotation = (page.rotate + extraRotation) % 360;
  const vp = page.getViewport({ scale: 1, rotation: totalRotation });
  return { width: vp.width, height: vp.height, baseRotation: page.rotate };
}

export async function renderPageToCanvas(
  canvas: HTMLCanvasElement,
  docId: string,
  buffer: ArrayBuffer,
  pageIndex: number,
  extraRotation: Rotation,
  cssScale: number,
  options: { priority?: boolean; onAttach?: () => void } = {}
): Promise<{ width: number; height: number; baseWidth: number; baseHeight: number; completed: boolean }> {
  const token = (renderTokens.get(canvas) ?? 0) + 1;
  renderTokens.set(canvas, token);

  const prevTask = activeRenders.get(canvas);
  if (prevTask) {
    try {
      prevTask.cancel();
    } catch {
      // ignore cancellation error
    }
  }

  const isPriority = Boolean(options.priority);
  if (isPriority) activePriorityRenders++;
  try {
    const pdf = await loadPdfProxy(docId, buffer);
    if (renderTokens.get(canvas) !== token) return { width: 0, height: 0, baseWidth: 0, baseHeight: 0, completed: false };
    const page = await pdf.getPage(pageIndex + 1);
    if (renderTokens.get(canvas) !== token) return { width: 0, height: 0, baseWidth: 0, baseHeight: 0, completed: false };

    const totalRotation = (page.rotate + extraRotation) % 360;
    const baseVp = page.getViewport({ scale: 1, rotation: totalRotation });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssViewport = page.getViewport({ scale: cssScale, rotation: totalRotation });
    // Cap per-page backing-store megapixels so high zoom on iOS WebKit never hits GPU canvas memory limits
    const maxPixels = window.innerWidth <= 768 ? 4_000_000 : 8_000_000;
    const rawW = cssViewport.width * dpr;
    const rawH = cssViewport.height * dpr;
    const pixelScale = rawW * rawH > maxPixels ? Math.sqrt(maxPixels / (rawW * rawH)) : 1;
    const renderViewport = page.getViewport({ scale: cssScale * dpr * pixelScale, rotation: totalRotation });

    const targetW = Math.max(1, Math.floor(renderViewport.width));
    const targetH = Math.max(1, Math.floor(renderViewport.height));

    // Size and attach canvas BEFORE rendering so WebKit's GPU process renders directly into the live layer
    // (no extra bufferCanvas copy, no detached-canvas texture upload stall on iOS Safari)
    canvas.width = targetW;
    canvas.height = targetH;
    options.onAttach?.();

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      return { width: cssViewport.width, height: cssViewport.height, baseWidth: baseVp.width, baseHeight: baseVp.height, completed: false };
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);

    const task = page.render({
      canvas,
      canvasContext: ctx,
      viewport: renderViewport,
      annotationMode: pdfjsLib.AnnotationMode.DISABLE,
    });
    activeRenders.set(canvas, task);

    try {
      await task.promise;
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'name' in err && err.name === 'RenderingCancelledException') {
        return { width: 0, height: 0, baseWidth: baseVp.width, baseHeight: baseVp.height, completed: false };
      }
      throw err;
    } finally {
      if (activeRenders.get(canvas) === task) activeRenders.delete(canvas);
    }

    if (renderTokens.get(canvas) !== token) {
      return { width: 0, height: 0, baseWidth: baseVp.width, baseHeight: baseVp.height, completed: false };
    }

    return { width: cssViewport.width, height: cssViewport.height, baseWidth: baseVp.width, baseHeight: baseVp.height, completed: true };
  } finally {
    if (isPriority) activePriorityRenders = Math.max(0, activePriorityRenders - 1);
  }
}

export function renderTextLayer(
  container: HTMLElement,
  docId: string,
  buffer: ArrayBuffer,
  pageIndex: number,
  extraRotation: Rotation
): { promise: Promise<void>; cancel: () => void } {
  let cancelled = false;
  let activeLayer: pdfjsLib.TextLayer | null = null;

  const promise = (async () => {
    const pdf = await loadPdfProxy(docId, buffer);
    if (cancelled) return;
    const page = await pdf.getPage(pageIndex + 1);
    if (cancelled) return;

    const totalRotation = (page.rotate + extraRotation) % 360;
    const viewport = page.getViewport({ scale: 1, rotation: totalRotation });
    const textContent = await page.getTextContent();
    if (cancelled) return;

    // Enrich TextLayer styles with the PDF's actual loaded FontFace (e.g. embedded book serif fonts)
    // so character-level selection highlights align pixel-for-pixel instead of drifting on generic system serif
    if (textContent.styles) {
      for (const [fontName, style] of Object.entries(textContent.styles)) {
        if (!style) continue;
        let sysLoaded = '';
        if (page.commonObjs.has(fontName)) {
          try {
            const fo = page.commonObjs.get(fontName) as { systemFontInfo?: { loadedName?: string } } | null;
            if (fo?.systemFontInfo?.loadedName) sysLoaded = fo.systemFontInfo.loadedName;
          } catch {
            // ignore
          }
        }
        const parts: string[] = [];
        if (sysLoaded) parts.push(`"${sysLoaded}"`);
        if (fontName) parts.push(`"${fontName}"`);
        parts.push(style.fontFamily || 'sans-serif');
        style.fontFamily = parts.join(', ');
      }
    }

    container.innerHTML = '';
    container.style.setProperty('--total-scale-factor', '1');

    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container,
      viewport,
    });
    activeLayer = textLayer;
    await textLayer.render();
  })().catch((err: unknown) => {
    if (cancelled) return;
    if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortException') return;
    throw err;
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      try {
        activeLayer?.cancel();
      } catch {
        // ignore cancellation error
      }
      activeLayer = null;
    },
  };
}

export async function extractFormFields(
  docId: string,
  buffer: ArrayBuffer,
  pageIndex: number,
  extraRotation: Rotation
): Promise<FormFieldInfo[]> {
  const pdf = await loadPdfProxy(docId, buffer);
  const page = await pdf.getPage(pageIndex + 1);
  const totalRotation = (page.rotate + extraRotation) % 360;
  const vp = page.getViewport({ scale: 1, rotation: totalRotation });
  const annotations = await page.getAnnotations({ intent: 'display' });

  const fields: FormFieldInfo[] = [];

  for (const ann of annotations as Array<Record<string, unknown>>) {
    if (ann.subtype !== 'Widget') continue;
    const fieldType = ann.fieldType as string | undefined;
    if (fieldType !== 'Tx' && fieldType !== 'Btn' && fieldType !== 'Ch') continue;
    if (ann.pushButton) continue;

    const rect = ann.rect as number[] | undefined;
    if (!rect || rect.length !== 4) continue;

    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(rect);
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);

    if (width < 4 || height < 4) continue;

    const name = String(ann.fieldName || ann.id || '');
    if (!name) continue;

    const checkBox = Boolean(ann.checkBox);
    const radioButton = Boolean(ann.radioButton);
    const exportValue = ann.exportValue ? String(ann.exportValue) : 'Yes';
    const rawVal = ann.fieldValue;

    let defaultValue: string | boolean = '';
    if (checkBox) {
      defaultValue = Boolean(rawVal && rawVal !== 'Off' && rawVal !== 'false');
    } else if (radioButton) {
      defaultValue = typeof rawVal === 'string' ? rawVal : '';
    } else if (Array.isArray(rawVal)) {
      defaultValue = rawVal[0] ? String(rawVal[0]) : '';
    } else if (typeof rawVal === 'string') {
      defaultValue = rawVal;
    }

    const options = Array.isArray(ann.options)
      ? (ann.options as Array<{ exportValue?: string; displayValue?: string }>).map((o) => ({
          exportValue: String(o.exportValue ?? o.displayValue ?? ''),
          displayValue: String(o.displayValue ?? o.exportValue ?? ''),
        }))
      : undefined;

    fields.push({
      id: String(ann.id || `${name}_${fields.length}`),
      name,
      fieldType,
      checkBox,
      radioButton,
      exportValue,
      multiLine: Boolean(ann.multiLine),
      options,
      defaultValue,
      x: left / vp.width,
      y: top / vp.height,
      w: width / vp.width,
      h: height / vp.height,
    });
  }

  return fields;
}

export async function extractDetectedFields(
  docId: string,
  buffer: ArrayBuffer,
  pageIndex: number,
  extraRotation: Rotation,
  acroFields: FormFieldInfo[]
): Promise<DetectionResult> {
  const pdf = await loadPdfProxy(docId, buffer);
  const page = await pdf.getPage(pageIndex + 1);
  return detectFillableFields(page, extraRotation, acroFields);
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
  docId: string,
  buffer: ArrayBuffer,
  pageIndex = 0,
  extraRotation: Rotation = 0
): Promise<string> {
  const pdf = await loadPdfProxy(docId, buffer);
  const page = await pdf.getPage(pageIndex + 1);
  const totalRotation = (page.rotate + extraRotation) % 360;
  const baseVp = page.getViewport({ scale: 1, rotation: totalRotation });
  const targetWidth = 420;
  const scale = targetWidth / baseVp.width;
  const vp = page.getViewport({ scale, rotation: totalRotation });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return '';

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({
    canvas,
    canvasContext: ctx,
    viewport: vp,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  }).promise;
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
    const buf = doc.sourceDocs[firstPage.docId];
    if (!buf) return '';
    return generateThumbnail(firstPage.docId, buf, firstPage.sourcePageIndex, firstPage.rotation);
  }

  // Export just the current first page (flattened) so the thumbnail matches real output 1:1
  const singlePageDoc: DocRecord = { ...doc, pages: [firstPage] };
  const { exportDocument } = await import('./exporter');
  const bytes = await exportDocument(singlePageDoc, { flatten: true });
  const pdf = await pdfjsLib.getDocument(pdfDocumentParams(new Uint8Array(bytes))).promise;
  try {
    const page = await pdf.getPage(1);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = 420 / baseVp.width;
    const vp = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return '';

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
    return canvas.toDataURL('image/jpeg', 0.82);
  } finally {
    await pdf.destroy().catch(() => {});
  }
}
