import {
  hasActiveViewerRenders,
  workerClearSearchCache,
  workerResolveSearchRects,
  workerSearchBatch,
} from './renderer';
import { hasSourceDoc } from '../storage';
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

export const MAX_SEARCH_MATCHES = 1000;

export function clearSearchIndexCache(): void {
  workerClearSearchCache();
}

/** Resolve exact C++ PDFium glyph bounding boxes lazily for just ONE visible page. */
export async function resolvePageMatchRects(
  doc: DocRecord,
  spec: PageSpec,
  matchesOnPage: SearchMatch[]
): Promise<SearchRect[][]> {
  if (matchesOnPage.length === 0 || !hasSourceDoc(doc, spec.docId)) return [];
  return workerResolveSearchRects(
    doc,
    spec.docId,
    spec.sourcePageIndex,
    spec.rotation,
    matchesOnPage.map((m) => ({ charStart: m.charStart, charEnd: m.charEnd }))
  ).catch(() => matchesOnPage.map(() => []));
}

export interface SearchProgress {
  matches: SearchMatch[];
  done: boolean;
  capped: boolean;
}

/**
 * Incremental, cancellable document search powered by PDFium C++ WASM in the background worker.
 * Scans pages in small batches starting from startPageIndex (wrapping around) with 0 main-thread text parsing.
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

  // PDFium scans ~1ms/page off-thread; keep batches small enough so priority renders can cut in immediately
  const BATCH_SIZE = totalPages > 60 ? 6 : 8;
  for (let offset = 0; offset < order.length; offset += BATCH_SIZE) {
    if (signal.aborted) return;

    // Always let visible page canvas renders take priority over background search scanning
    if (hasActiveViewerRenders()) {
      await new Promise<void>((r) => setTimeout(r, 20));
      if (signal.aborted) return;
    }

    const slice = order.slice(offset, offset + BATCH_SIZE);
    const batchPages = slice
      .map((pageIndex) => {
        const spec = doc.pages[pageIndex];
        if (!spec || !hasSourceDoc(doc, spec.docId)) return null;
        return {
          docId: spec.docId,
          sourcePageIndex: spec.sourcePageIndex,
          pageId: spec.id,
          pageIndex,
        };
      })
      .filter((p): p is NonNullable<typeof p> => p !== null);

    if (batchPages.length === 0) continue;

    const remaining = MAX_SEARCH_MATCHES - matches.length;
    const res = await workerSearchBatch(doc, batchPages, query, remaining).catch(() => ({
      matches: [] as SearchMatch[],
      allCached: true,
    }));
    if (signal.aborted) return;

    for (const m of res.matches) {
      matches.push(m);
      if (matches.length >= MAX_SEARCH_MATCHES) {
        capped = true;
        break;
      }
    }

    const now = performance.now();
    const gotFirstMatches = lastEmitCount === 0 && matches.length > 0;
    if (gotFirstMatches || capped || (matches.length !== lastEmitCount && now - lastEmitAt >= 120)) {
      lastEmitAt = now;
      lastEmitCount = matches.length;
      onProgress({ matches: matches.slice(), done: capped, capped });
    }
    if (capped) return;

    // Yield briefly between batches so typing & scrolling never queue up behind search messages
    if (offset + BATCH_SIZE < order.length) {
      await new Promise<void>((r) => setTimeout(r, res.allCached ? 0 : 4));
    }
  }

  if (signal.aborted) return;
  onProgress({ matches, done: true, capped });
}
