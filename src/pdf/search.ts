import * as pdfjsLib from 'pdfjs-dist';
import { hasActiveViewerRenders, loadPdfProxy } from './renderer';
import type { DocRecord, PageSpec } from '../types';

export interface SearchRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SearchMatch {
  pageId: string;
  pageIndex: number;
  /** 0-based index of this match within its page */
  matchIndexInPage: number;
  charStart: number;
  charEnd: number;
}

interface TextSegment {
  str: string;
  cssFont: string;
  x: number;
  y: number;
  w: number;
  h: number;
  start: number;
  end: number;
}

export const MAX_SEARCH_MATCHES = 1000;

/** Compact per-page text cache (just a single lowercase string per page — tiny RAM even on 4,000-page books). */
const pageTextCache = new Map<string, string>();
const pageTextInFlight = new Map<string, Promise<string>>();

/** Small LRU cache of per-page segment geometry (only populated for pages currently visible with matches). */
const MAX_GEOM_CACHE = 16;
const pageGeomCache = new Map<string, Promise<{ lowerText: string; segments: TextSegment[] }>>();

function textCacheKey(spec: PageSpec): string {
  return `${spec.docId}:${spec.sourcePageIndex}`;
}

function geomCacheKey(spec: PageSpec): string {
  return `${spec.docId}:${spec.sourcePageIndex}:${spec.rotation}`;
}

export function clearSearchIndexCache(): void {
  pageTextCache.clear();
  pageTextInFlight.clear();
  pageGeomCache.clear();
}

/** Fast text-only extraction (no matrix/bounding-box math) for scanning thousands of pages without freezing. */
async function getPageLowerText(doc: DocRecord, spec: PageSpec): Promise<string> {
  const key = textCacheKey(spec);
  const hit = pageTextCache.get(key);
  if (hit !== undefined) return hit;

  const pending = pageTextInFlight.get(key);
  if (pending) return pending;

  const buf = doc.sourceDocs[spec.docId];
  if (!buf) return '';

  const promise = (async (): Promise<string> => {
    const pdf = await loadPdfProxy(spec.docId, buf);
    const page = await pdf.getPage(spec.sourcePageIndex + 1);
    const textContent = await page.getTextContent();

    let out = '';
    let prevX = -Infinity;
    let prevY = -Infinity;
    let prevH = 12;

    for (const rawItem of textContent.items) {
      if (!('str' in rawItem) || !rawItem.str) continue;
      const str = rawItem.str;
      const tr = rawItem.transform;
      const h = Math.max(rawItem.height || Math.abs(tr[3]) || Math.abs(tr[0]) || 11, 6);
      const x = tr[4];
      const y = tr[5];
      const w = Math.max(rawItem.width || h * str.length * 0.5, 2);

      if (out.length > 0 && !out.endsWith(' ') && !str.startsWith(' ')) {
        const sameLine = Math.abs(y - prevY) < Math.max(prevH, h) * 0.65;
        const gap = x - prevX;
        if (!sameLine || gap > Math.min(prevH, h) * 0.22) {
          out += ' ';
        }
      }
      out += str;
      prevX = x + w;
      prevY = y;
      prevH = h;
    }

    const lower = out.toLowerCase();
    pageTextCache.set(key, lower);
    return lower;
  })()
    .catch(() => '')
    .finally(() => {
      pageTextInFlight.delete(key);
    });

  pageTextInFlight.set(key, promise);
  return promise;
}

/** Full per-page geometry index — ONLY called lazily for visible pages that actually contain search matches. */
function getPageGeomIndex(
  doc: DocRecord,
  spec: PageSpec
): Promise<{ lowerText: string; segments: TextSegment[] }> {
  const key = geomCacheKey(spec);
  const cached = pageGeomCache.get(key);
  if (cached) {
    // Refresh LRU order
    pageGeomCache.delete(key);
    pageGeomCache.set(key, cached);
    return cached;
  }

  const buf = doc.sourceDocs[spec.docId];
  if (!buf) {
    return Promise.resolve({ lowerText: '', segments: [] });
  }

  const promise = (async () => {
    const pdf = await loadPdfProxy(spec.docId, buf);
    const page = await pdf.getPage(spec.sourcePageIndex + 1);
    const totalRotation = (page.rotate + spec.rotation) % 360;
    const vp = page.getViewport({ scale: 1, rotation: totalRotation });
    const pageW = Math.max(1, vp.width);
    const pageH = Math.max(1, vp.height);
    const textContent = await page.getTextContent();

    const segments: TextSegment[] = [];
    let fullText = '';
    let prevX = -Infinity;
    let prevY = -Infinity;
    let prevH = 12;

    for (const rawItem of textContent.items) {
      if (!('str' in rawItem) || !rawItem.str) continue;
      const str = rawItem.str;
      const tr = rawItem.transform;
      const rawH = Math.max(rawItem.height || Math.abs(tr[3]) || Math.abs(tr[0]) || 11, 6);
      const rawX = tr[4];
      const rawY = tr[5];
      const rawW = Math.max(rawItem.width || rawH * str.length * 0.5, 2);

      // Must match getPageLowerText's exact spacing heuristic so char offsets align 1:1
      if (fullText.length > 0 && !fullText.endsWith(' ') && !str.startsWith(' ')) {
        const sameLine = Math.abs(rawY - prevY) < Math.max(prevH, rawH) * 0.65;
        const gap = rawX - prevX;
        if (!sameLine || gap > Math.min(prevH, rawH) * 0.22) {
          fullText += ' ';
        }
      }

      const m = pdfjsLib.Util.transform(vp.transform, tr);
      const fontSize = Math.max(6, Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 11);
      const w = Math.max(rawItem.width || fontSize * str.length * 0.5, 2);
      const h = Math.max(rawItem.height || fontSize, fontSize * 0.95);
      const x = m[4];
      const y = m[5] - h * 0.85;

      const start = fullText.length;
      fullText += str;
      const end = fullText.length;

      // Build CSS font matching the PDF's actual loaded FontFace + serif/sans-serif/monospace family
      const fontName = 'fontName' in rawItem ? String(rawItem.fontName || '') : '';
      const style = fontName ? textContent.styles?.[fontName] : undefined;
      let sysLoaded = '';
      if (fontName && page.commonObjs.has(fontName)) {
        try {
          const fo = page.commonObjs.get(fontName) as { systemFontInfo?: { loadedName?: string } } | null;
          if (fo?.systemFontInfo?.loadedName) sysLoaded = fo.systemFontInfo.loadedName;
        } catch {
          // ignore
        }
      }
      const fontParts: string[] = [];
      if (sysLoaded) fontParts.push(`"${sysLoaded}"`);
      if (fontName) fontParts.push(`"${fontName}"`);
      fontParts.push(style?.fontFamily || 'sans-serif');

      segments.push({
        str,
        cssFont: `16px ${fontParts.join(', ')}`,
        x: Math.max(0, x / pageW),
        y: Math.max(0, y / pageH),
        w: Math.min(1, w / pageW),
        h: Math.min(1, (h * 1.12) / pageH),
        start,
        end,
      });

      prevX = rawX + rawW;
      prevY = rawY;
      prevH = rawH;
    }

    const lowerText = fullText.toLowerCase();
    pageTextCache.set(textCacheKey(spec), lowerText);
    return { lowerText, segments };
  })().catch(() => ({ lowerText: '', segments: [] }));

  pageGeomCache.set(key, promise);
  if (pageGeomCache.size > MAX_GEOM_CACHE) {
    const oldest = pageGeomCache.keys().next().value;
    if (oldest) pageGeomCache.delete(oldest);
  }
  return promise;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextFraction(full: string, start: number, end: number, cssFont: string): [number, number] {
  if (start <= 0 && end >= full.length) return [0, 1];
  if (typeof document !== 'undefined') {
    if (!measureCtx) {
      const c = document.createElement('canvas');
      measureCtx = c.getContext('2d');
    }
    if (measureCtx) {
      measureCtx.font = cssFont;
      const total = measureCtx.measureText(full).width;
      if (total > 0) {
        const x0 = start > 0 ? measureCtx.measureText(full.slice(0, start)).width / total : 0;
        const x1 = end < full.length ? measureCtx.measureText(full.slice(0, end)).width / total : 1;
        return [Math.max(0, Math.min(1, x0)), Math.max(0, Math.min(1, x1))];
      }
    }
  }
  const len = Math.max(1, full.length);
  return [start / len, end / len];
}

function rectsForRange(segments: TextSegment[], matchStart: number, matchEnd: number): SearchRect[] {
  const rects: SearchRect[] = [];
  for (const seg of segments) {
    if (seg.end <= matchStart) continue;
    if (seg.start >= matchEnd) break;
    const segLen = Math.max(1, seg.end - seg.start);
    const localStart = Math.max(0, matchStart - seg.start);
    const localEnd = Math.min(segLen, matchEnd - seg.start);
    const [startFrac, endFrac] = measureTextFraction(seg.str, localStart, localEnd, seg.cssFont);
    const rx = seg.x + seg.w * startFrac;
    const rw = Math.max(0.004, seg.w * (endFrac - startFrac));

    const prev = rects[rects.length - 1];
    if (
      prev &&
      Math.abs(prev.y - seg.y) < Math.max(prev.h, seg.h) * 0.45 &&
      rx <= prev.x + prev.w + 0.015
    ) {
      const right = Math.max(prev.x + prev.w, rx + rw);
      prev.x = Math.min(prev.x, rx);
      prev.w = right - prev.x;
      prev.y = Math.min(prev.y, seg.y);
      prev.h = Math.max(prev.h, seg.h);
    } else {
      rects.push({ x: rx, y: seg.y, w: rw, h: seg.h });
    }
  }
  return rects;
}

/** Resolve exact highlight rects lazily for just ONE page (only called for visible pages / active jump target). */
export async function resolvePageMatchRects(
  doc: DocRecord,
  spec: PageSpec,
  matchesOnPage: SearchMatch[]
): Promise<SearchRect[][]> {
  if (matchesOnPage.length === 0) return [];
  const geom = await getPageGeomIndex(doc, spec);
  return matchesOnPage.map((m) => rectsForRange(geom.segments, m.charStart, m.charEnd));
}

export interface SearchProgress {
  matches: SearchMatch[];
  done: boolean;
  capped: boolean;
}

/**
 * Incremental, cancellable document search.
 * Scans pages in small chunks starting from startPageIndex (wrapping around), yielding to the main thread
 * between chunks so even 4,000+ page books stay 100% responsive and jump to the first match in <50ms.
 */
export async function searchDocumentIncremental(
  doc: DocRecord,
  rawQuery: string,
  options: {
    startPageIndex: number;
    signal: AbortSignal;
    onProgress: (progress: SearchProgress) => void;
  }
): Promise<void> {
  const query = rawQuery.trim().toLowerCase();
  const { startPageIndex, signal, onProgress } = options;
  if (!query || doc.pages.length === 0) {
    onProgress({ matches: [], done: true, capped: false });
    return;
  }

  const totalPages = doc.pages.length;
  const start = Math.max(0, Math.min(totalPages - 1, startPageIndex));

  // Scan order: current page forward to end, then wrap 0..start-1 so the nearest match appears instantly
  const order: number[] = [];
  for (let i = start; i < totalPages; i++) order.push(i);
  for (let i = 0; i < start; i++) order.push(i);

  const matches: SearchMatch[] = [];
  let capped = false;
  let lastEmitAt = 0;
  let lastEmitCount = 0;

  const BATCH_SIZE = totalPages > 60 ? 2 : 4;
  let sliceStart = performance.now();
  for (let offset = 0; offset < order.length; offset += BATCH_SIZE) {
    if (signal.aborted) return;

    // Always let visible page canvas renders take priority over background search scanning
    if (hasActiveViewerRenders()) {
      await new Promise<void>((r) => setTimeout(r, 24));
      if (signal.aborted) return;
      sliceStart = performance.now();
    }

    const slice = order.slice(offset, offset + BATCH_SIZE);
    const texts = await Promise.all(slice.map((pageIdx) => getPageLowerText(doc, doc.pages[pageIdx])));
    if (signal.aborted) return;

    for (let k = 0; k < slice.length; k++) {
      const pageIndex = slice[k];
      const spec = doc.pages[pageIndex];
      const lowerText = texts[k];
      if (!lowerText) continue;

      let pos = 0;
      let matchIndexInPage = 0;
      while (pos <= lowerText.length - query.length) {
        const found = lowerText.indexOf(query, pos);
        if (found === -1) break;
        matches.push({
          pageId: spec.id,
          pageIndex,
          matchIndexInPage: matchIndexInPage++,
          charStart: found,
          charEnd: found + query.length,
        });
        if (matches.length >= MAX_SEARCH_MATCHES) {
          capped = true;
          break;
        }
        pos = found + Math.max(1, query.length);
      }
      if (capped) break;
    }

    const now = performance.now();
    const gotFirstMatches = lastEmitCount === 0 && matches.length > 0;
    if (gotFirstMatches || capped || (matches.length !== lastEmitCount && now - lastEmitAt >= 120)) {
      lastEmitAt = now;
      lastEmitCount = matches.length;
      onProgress({ matches: matches.slice(), done: capped, capped });
    }
    if (capped) return;

    // Strict 8ms frame budget across BOTH cached and uncached pages so mobile typing & 120fps scrolling NEVER stall
    const nextIdx = order[offset + BATCH_SIZE];
    if (nextIdx !== undefined) {
      const nextUncached = !pageTextCache.has(textCacheKey(doc.pages[nextIdx]));
      if (nextUncached || performance.now() - sliceStart >= 8) {
        await new Promise<void>((r) => setTimeout(r, nextUncached && totalPages > 60 ? 6 : 0));
        sliceStart = performance.now();
      }
    }
  }

  if (signal.aborted) return;
  onProgress({ matches, done: true, capped });
}
