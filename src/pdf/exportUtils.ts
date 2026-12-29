import type { FormFieldValue, OverlayItem, PageSpec } from '../types';

export interface ExportJobDoc {
  pages: PageSpec[];
  formValues: Record<string, FormFieldValue>;
  overlays: OverlayItem[];
  sourcePageCounts?: Record<string, number>;
}

/**
 * True when the document has zero edits (no overlays, no filled forms, no rotations,
 * no page reorder/merge/delete) and can be exported in <1ms without re-parsing in pdf-lib.
 */
export function isUntouchedSingleSourceDoc(doc: ExportJobDoc, flatten: boolean): string | null {
  if (flatten) return null;
  if (doc.overlays.length > 0 || Object.keys(doc.formValues).length > 0) return null;
  const firstDocId = doc.pages[0]?.docId;
  if (!firstDocId) return null;
  if (doc.sourcePageCounts?.[firstDocId] !== doc.pages.length) return null;
  for (let i = 0; i < doc.pages.length; i++) {
    const p = doc.pages[i];
    if (p.docId !== firstDocId || p.sourcePageIndex !== i || p.rotation !== 0) {
      return null;
    }
  }
  return firstDocId;
}
