import * as pdfjsLib from 'pdfjs-dist';
import { loadPdfProxy } from './renderer';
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
  rects: SearchRect[];
}

interface TextSegment {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  start: number;
  end: number;
}

interface PageTextIndex {
  lowerText: string;
  segments: TextSegment[];
}

const pageTextCache = new Map<string, Promise<PageTextIndex>>();

function cacheKey(spec: PageSpec): string {
  return `${spec.docId}:${spec.sourcePageIndex}:${spec.rotation}`;
}

export function clearSearchIndexCache(): void {
  pageTextCache.clear();
}

function getPageTextIndex(doc: DocRecord, spec: PageSpec): Promise<PageTextIndex> {
  const key = cacheKey(spec);
  const cached = pageTextCache.get(key);
  if (cached) return cached;

  const buf = doc.sourceDocs[spec.docId];
  if (!buf) {
    return Promise.resolve({ lowerText: '', segments: [] });
  }

  const promise = (async (): Promise<PageTextIndex> => {
    const pdf = await loadPdfProxy(spec.docId, buf);
    const page = await pdf.getPage(spec.sourcePageIndex + 1);
    const totalRotation = (page.rotate + spec.rotation) % 360;
    const vp = page.getViewport({ scale: 1, rotation: totalRotation });
    const pageW = Math.max(1, vp.width);
    const pageH = Math.max(1, vp.height);
    const textContent = await page.getTextContent();

    const segments: TextSegment[] = [];
    let fullText = '';
    let prevEndX = -Infinity;
    let prevY = -Infinity;
    let prevH = 12;

    for (const rawItem of textContent.items) {
      if (!('str' in rawItem) || !rawItem.str) continue;
      const str = rawItem.str;
      const m = pdfjsLib.Util.transform(vp.transform, rawItem.transform);
      const fontSize = Math.max(6, Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 11);
      const w = Math.max(rawItem.width || fontSize * str.length * 0.5, 2);
      const h = Math.max(rawItem.height || fontSize, fontSize * 0.95);
      const x = m[4];
      const y = m[5] - h * 0.85;

      // Insert a virtual space between visually separated runs so multi-word phrases match naturally
      if (fullText.length > 0 && !fullText.endsWith(' ') && !str.startsWith(' ')) {
        const sameLine = Math.abs(y - prevY) < Math.max(prevH, h) * 0.65;
        const gap = x - prevEndX;
        if (!sameLine || gap > Math.min(prevH, h) * 0.22) {
          fullText += ' ';
        }
      }

      const start = fullText.length;
      fullText += str;
      const end = fullText.length;

      segments.push({
        str,
        x: Math.max(0, x / pageW),
        y: Math.max(0, y / pageH),
        w: Math.min(1, w / pageW),
        h: Math.min(1, (h * 1.12) / pageH),
        start,
        end,
      });

      prevEndX = x + w;
      prevY = y;
      prevH = h;
    }

    return { lowerText: fullText.toLowerCase(), segments };
  })().catch(() => ({ lowerText: '', segments: [] }));

  pageTextCache.set(key, promise);
  return promise;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextFraction(full: string, start: number, end: number): [number, number] {
  if (start <= 0 && end >= full.length) return [0, 1];
  if (typeof document !== 'undefined') {
    if (!measureCtx) {
      const c = document.createElement('canvas');
      measureCtx = c.getContext('2d');
      if (measureCtx) measureCtx.font = '16px Helvetica, Arial, sans-serif';
    }
    if (measureCtx) {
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
    const [startFrac, endFrac] = measureTextFraction(seg.str, localStart, localEnd);
    const rx = seg.x + seg.w * startFrac;
    const rw = Math.max(0.004, seg.w * (endFrac - startFrac));

    // Merge adjacent rects on the same visual line into one clean highlight box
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

export async function searchDocumentText(doc: DocRecord, rawQuery: string): Promise<SearchMatch[]> {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];

  const indices = await Promise.all(doc.pages.map((spec) => getPageTextIndex(doc, spec)));
  const matches: SearchMatch[] = [];

  for (let pageIndex = 0; pageIndex < doc.pages.length; pageIndex++) {
    const spec = doc.pages[pageIndex];
    const idx = indices[pageIndex];
    if (!idx.lowerText) continue;

    let pos = 0;
    while (pos <= idx.lowerText.length - query.length) {
      const found = idx.lowerText.indexOf(query, pos);
      if (found === -1) break;
      const rects = rectsForRange(idx.segments, found, found + query.length);
      if (rects.length > 0) {
        matches.push({ pageId: spec.id, pageIndex, rects });
      }
      pos = found + Math.max(1, query.length);
    }
  }

  return matches;
}
