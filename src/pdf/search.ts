import {
  extractFormFields,
  hasActiveViewerRenders,
  workerClearSearchCache,
  workerResolveSearchRects,
  workerSearchBatch,
} from './renderer';
import { hasSourceDoc } from '../storage';
import type { DocRecord, PageSpec, TextOverlay } from '../types';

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
  /** Set when this match comes from a user-added Text/Date/auto-detected overlay rather than base PDF text */
  overlayId?: string;
  /** Set when this match comes from a filled AcroForm text/select field */
  formFieldName?: string;
}

const MAX_SEARCH_MATCHES = 1000;

export function clearSearchIndexCache(): void {
  workerClearSearchCache();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveOverlayMatchRect(ov: TextOverlay, charStart: number, charEnd: number): SearchRect[] {
  const lines = ov.text.split('\n');
  if (lines.length <= 1) {
    const totalLen = Math.max(1, ov.text.length);
    const f0 = Math.max(0, Math.min(1, charStart / totalLen));
    const f1 = Math.max(f0 + 0.05, Math.min(1, charEnd / totalLen));
    return [{ x: ov.x + ov.w * f0, y: ov.y, w: Math.max(0.012, ov.w * (f1 - f0)), h: ov.h }];
  }
  const lineH = ov.h / lines.length;
  const rects: SearchRect[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1; // +1 for '\n'
    if (lineEnd <= charStart || lineStart >= charEnd) continue;
    const len = Math.max(1, line.length);
    const f0 = Math.max(0, (charStart - lineStart) / len);
    const f1 = Math.min(1, (charEnd - lineStart) / len);
    rects.push({
      x: ov.x + ov.w * f0,
      y: ov.y + lineH * i,
      w: Math.max(0.012, ov.w * Math.max(0.05, f1 - f0)),
      h: Math.max(0.012, lineH),
    });
  }
  return rects.length > 0 ? rects : [{ x: ov.x, y: ov.y, w: ov.w, h: ov.h }];
}

/** Resolve exact highlight rects lazily for just ONE visible page (C++ PDFium rects + user-added text overlays). */
export async function resolvePageMatchRects(
  doc: DocRecord,
  spec: PageSpec,
  matchesOnPage: SearchMatch[]
): Promise<SearchRect[][]> {
  if (matchesOnPage.length === 0) return [];

  const pdfIndices: number[] = [];
  const pdfRanges: Array<{ charStart: number; charEnd: number }> = [];
  const formIndices: Array<{ outIdx: number; fieldName: string }> = [];
  const out: SearchRect[][] = new Array(matchesOnPage.length);

  for (let i = 0; i < matchesOnPage.length; i++) {
    const m = matchesOnPage[i];
    if (m.overlayId) {
      const ov = doc.overlays.find((o): o is TextOverlay => o.id === m.overlayId && o.type === 'text');
      out[i] = ov ? resolveOverlayMatchRect(ov, m.charStart, m.charEnd) : [];
    } else if (m.formFieldName) {
      formIndices.push({ outIdx: i, fieldName: m.formFieldName });
      out[i] = [];
    } else {
      pdfIndices.push(i);
      pdfRanges.push({ charStart: m.charStart, charEnd: m.charEnd });
    }
  }

  if (formIndices.length > 0 && hasSourceDoc(doc, spec.docId)) {
    const fields = await extractFormFields(doc, spec.docId, spec.sourcePageIndex, spec.rotation).catch(() => []);
    for (const fi of formIndices) {
      const f = fields.find((x) => x.name === fi.fieldName);
      if (f) out[fi.outIdx] = [{ x: f.x, y: f.y, w: f.w, h: f.h }];
    }
  }

  if (pdfRanges.length > 0 && hasSourceDoc(doc, spec.docId)) {
    const pdfRects = await workerResolveSearchRects(
      doc,
      spec.docId,
      spec.sourcePageIndex,
      spec.rotation,
      pdfRanges
    ).catch(() => pdfRanges.map(() => [] as SearchRect[]));
    for (let k = 0; k < pdfIndices.length; k++) {
      out[pdfIndices[k]] = pdfRects[k] ?? [];
    }
  } else {
    for (const idx of pdfIndices) out[idx] = [];
  }

  return out;
}

export interface SearchProgress {
  matches: SearchMatch[];
  done: boolean;
  capped: boolean;
}

/**
 * Incremental, cancellable document search powered by PDFium C++ WASM in the background worker,
 * plus user-added Text/Date/auto-detected overlays on each page.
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

  // Pre-index user-added text overlays by pageId in O(overlays)
  const textOverlaysByPage = new Map<string, TextOverlay[]>();
  for (const ov of doc.overlays) {
    if (ov.type !== 'text' || !ov.text.trim()) continue;
    const list = textOverlaysByPage.get(ov.pageId);
    if (list) list.push(ov);
    else textOverlaysByPage.set(ov.pageId, [ov]);
  }
  const phraseRe = /\s/.test(query) ? new RegExp(escapeRegExp(query).replace(/\s+/g, '\\s+'), 'g') : null;

  const findOverlayMatches = (pageId: string, pageIndex: number, startIdxInPage: number, limit: number): SearchMatch[] => {
    const ovs = textOverlaysByPage.get(pageId);
    if (!ovs || limit <= 0) return [];
    const foundList: SearchMatch[] = [];
    let matchIndexInPage = startIdxInPage;
    for (const ov of ovs) {
      const lower = ov.text.toLowerCase();
      if (phraseRe) {
        phraseRe.lastIndex = 0;
        let hit: RegExpExecArray | null;
        while ((hit = phraseRe.exec(lower)) !== null) {
          foundList.push({
            pageId,
            pageIndex,
            matchIndexInPage: matchIndexInPage++,
            charStart: hit.index,
            charEnd: hit.index + hit[0].length,
            overlayId: ov.id,
          });
          if (foundList.length >= limit) return foundList;
          if (hit[0].length === 0) phraseRe.lastIndex++;
        }
      } else {
        let pos = 0;
        while (pos <= lower.length - query.length) {
          const idx = lower.indexOf(query, pos);
          if (idx === -1) break;
          foundList.push({
            pageId,
            pageIndex,
            matchIndexInPage: matchIndexInPage++,
            charStart: idx,
            charEnd: idx + query.length,
            overlayId: ov.id,
          });
          if (foundList.length >= limit) return foundList;
          pos = idx + Math.max(1, query.length);
        }
      }
    }
    return foundList;
  };

  // Pre-index matching filled AcroForm text/select values in O(fields) (0ms cost when none match!)
  const matchingFormFieldNames = new Set<string>();
  for (const [name, val] of Object.entries(doc.formValues)) {
    if (typeof val !== 'string' || !val.trim()) continue;
    const lower = val.toLowerCase();
    if (phraseRe) {
      phraseRe.lastIndex = 0;
      if (phraseRe.test(lower)) matchingFormFieldNames.add(name);
    } else if (lower.includes(query)) {
      matchingFormFieldNames.add(name);
    }
  }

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

    const remaining = MAX_SEARCH_MATCHES - matches.length;
    const res =
      batchPages.length > 0
        ? await workerSearchBatch(doc, batchPages, query, remaining).catch(() => ({
            matches: [] as SearchMatch[],
            annotPageIds: [] as string[],
            allCached: true,
          }))
        : { matches: [] as SearchMatch[], annotPageIds: [] as string[], allCached: true };
    if (signal.aborted) return;

    const annotPagesSet = res.annotPageIds.length > 0 ? new Set(res.annotPageIds) : null;
    const pdfCountByPage = new Map<string, number>();
    for (const m of res.matches) {
      matches.push(m);
      pdfCountByPage.set(m.pageId, (pdfCountByPage.get(m.pageId) ?? 0) + 1);
      if (matches.length >= MAX_SEARCH_MATCHES) {
        capped = true;
        break;
      }
    }

    if (!capped && (textOverlaysByPage.size > 0 || (matchingFormFieldNames.size > 0 && annotPagesSet))) {
      for (const pageIndex of slice) {
        const spec = doc.pages[pageIndex];
        if (!spec) continue;
        let nextIdxInPage = pdfCountByPage.get(spec.id) ?? 0;

        if (textOverlaysByPage.has(spec.id)) {
          const ovMatches = findOverlayMatches(spec.id, pageIndex, nextIdxInPage, MAX_SEARCH_MATCHES - matches.length);
          for (const om of ovMatches) {
            matches.push(om);
            nextIdxInPage++;
            if (matches.length >= MAX_SEARCH_MATCHES) {
              capped = true;
              break;
            }
          }
          if (capped) break;
        }

        if (matchingFormFieldNames.size > 0 && annotPagesSet?.has(spec.id) && hasSourceDoc(doc, spec.docId)) {
          const fields = await extractFormFields(doc, spec.docId, spec.sourcePageIndex, spec.rotation).catch(() => []);
          if (signal.aborted) return;
          for (const f of fields) {
            if (!matchingFormFieldNames.has(f.name)) continue;
            const raw = String(doc.formValues[f.name] ?? '');
            const lower = raw.toLowerCase();
            let pos = 0;
            while (pos <= lower.length - query.length) {
              const idx = lower.indexOf(query, pos);
              if (idx === -1) break;
              matches.push({
                pageId: spec.id,
                pageIndex,
                matchIndexInPage: nextIdxInPage++,
                charStart: idx,
                charEnd: idx + query.length,
                formFieldName: f.name,
              });
              if (matches.length >= MAX_SEARCH_MATCHES) {
                capped = true;
                break;
              }
              pos = idx + Math.max(1, query.length);
            }
            if (capped) break;
          }
          if (capped) break;
        }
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
