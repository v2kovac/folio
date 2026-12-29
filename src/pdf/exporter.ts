import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFRadioGroup,
  PDFTextField,
  StandardFonts,
  degrees,
  rgb,
  type PDFPage,
} from 'pdf-lib';
import type { DocRecord, OverlayItem } from '../types';
import { resolveSourceBuffer } from '../storage';
import { isUntouchedSingleSourceDoc, type ExportJobDoc } from './exportUtils';

export { isUntouchedSingleSourceDoc, type ExportJobDoc };

function hexToRgb(hex: string) {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0');
  const num = parseInt(full, 16);
  const r = ((num >> 16) & 255) / 255;
  const g = ((num >> 8) & 255) / 255;
  const b = (num & 255) / 255;
  return rgb(r, g, b);
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface PageBox {
  cx: number;
  cy: number;
  cw: number;
  ch: number;
  rot: number;
  visW: number;
  visH: number;
}

function getPageBox(page: PDFPage): PageBox {
  const box = page.getCropBox();
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  return {
    cx: box.x,
    cy: box.y,
    cw: box.width,
    ch: box.height,
    rot,
    visW: swapped ? box.height : box.width,
    visH: swapped ? box.width : box.height,
  };
}

function visualToPdf(vx: number, vy: number, box: PageBox): { x: number; y: number } {
  switch (box.rot) {
    case 90:
      return { x: box.cx + vy * box.cw, y: box.cy + vx * box.ch };
    case 180:
      return { x: box.cx + (1 - vx) * box.cw, y: box.cy + vy * box.ch };
    case 270:
      return { x: box.cx + (1 - vy) * box.cw, y: box.cy + (1 - vx) * box.ch };
    default:
      return { x: box.cx + vx * box.cw, y: box.cy + (1 - vy) * box.ch };
  }
}

function clampOversizedFieldFont(field: PDFTextField | PDFDropdown): void {
  const da = field.acroField.getDefaultAppearance() ?? '';
  const match = da.match(/(\d+(?:\.\d+)?)\s+Tf\b/);
  const currentSize = match ? parseFloat(match[1]) : 0;
  const widgets = field.acroField.getWidgets();
  const rect = widgets[0]?.getRectangle();
  const maxHeight = rect ? rect.height : 26;
  const isMulti = field instanceof PDFTextField && field.isMultiline();
  const target = isMulti ? 10.5 : Math.min(11, Math.max(8, Math.round(maxHeight * 0.45 * 2) / 2));

  // Fix auto-sized (0 Tf) fields AND pdf-lib default oversized fonts (e.g. 20 Tf inside a 26pt box)
  if (!match || currentSize === 0 || (!isMulti && currentSize > maxHeight * 0.55 && currentSize > target)) {
    try {
      field.setFontSize(target);
    } catch {
      // ignore if widget has no appearance dict
    }
  }
}

async function applyFormValuesToPdf(
  pdfDoc: PDFDocument,
  formValues: Record<string, string | boolean>,
  flatten: boolean,
): Promise<void> {
  const keys = Object.keys(formValues);
  if (keys.length === 0 && !flatten) return;

  let form;
  try {
    form = pdfDoc.getForm();
  } catch {
    return;
  }

  for (const fieldName of keys) {
    const val = formValues[fieldName];
    try {
      const field = form.getFieldMaybe(fieldName);
      if (!field) continue;
      if (field instanceof PDFTextField && typeof val === 'string') {
        clampOversizedFieldFont(field);
        field.setText(val);
      } else if (field instanceof PDFCheckBox && typeof val === 'boolean') {
        if (val) field.check();
        else field.uncheck();
      } else if (field instanceof PDFDropdown && typeof val === 'string') {
        if (val) {
          clampOversizedFieldFont(field);
          field.select(val);
        }
      } else if (field instanceof PDFRadioGroup && typeof val === 'string') {
        if (val) field.select(val);
      } else if (field instanceof PDFOptionList && typeof val === 'string') {
        if (val) field.select(val);
      }
    } catch {
      // Ignore fields that don't belong to this source doc or fail gracefully
    }
  }

  if (flatten) {
    // Also normalize untouched default text/dropdown fields so flattened previews & exports match the editor 1:1
    for (const field of form.getFields()) {
      if (field instanceof PDFTextField || field instanceof PDFDropdown) {
        clampOversizedFieldFont(field);
      }
    }
    try {
      form.flatten();
    } catch {
      // Some PDFs have unusual appearances; keep unflattened if flatten throws
    }
  }
}

/**
 * Pure worker-safe PDF serializer (zero DOM / storage dependencies).
 */
export async function exportDocumentFromBuffers(
  doc: ExportJobDoc,
  sourceBuffers: Record<string, ArrayBuffer>,
  options: { flatten?: boolean } = {},
): Promise<Uint8Array> {
  const flatten = Boolean(options.flatten);

  // Zero-copy instant fast path: untouched single-source PDF needs zero pdf-lib parsing!
  const untouchedId = isUntouchedSingleSourceDoc(doc, flatten);
  if (untouchedId && sourceBuffers[untouchedId]) {
    return new Uint8Array(sourceBuffers[untouchedId]);
  }

  const singleSourceIds = new Set(doc.pages.map((p) => p.docId));
  const isSingleSource = singleSourceIds.size === 1;

  // Load each referenced source document and apply form values
  const loadedSources = new Map<string, PDFDocument>();
  for (const docId of singleSourceIds) {
    const raw = sourceBuffers[docId];
    if (!raw) continue;
    const loaded = await PDFDocument.load(raw.slice(0), { ignoreEncryption: true });
    await applyFormValuesToPdf(loaded, doc.formValues, flatten);
    loadedSources.set(docId, loaded);
  }

  let outDoc: PDFDocument;
  const outPages: Array<{ page: PDFPage; pageId: string }> = [];

  // Fast path: if single source and pages weren't reordered/duplicated, mutate in place to preserve AcroForms cleanly
  const firstDocId = doc.pages[0]?.docId;
  const firstSource = firstDocId ? loadedSources.get(firstDocId) : undefined;
  const canModifyInPlace =
    isSingleSource &&
    firstSource &&
    !flatten &&
    doc.pages.length === firstSource.getPageCount() &&
    doc.pages.every((p, idx) => p.sourcePageIndex === idx);

  if (canModifyInPlace && firstSource) {
    outDoc = firstSource;
    const pdfPages = outDoc.getPages();
    doc.pages.forEach((spec, idx) => {
      const page = pdfPages[idx];
      if (spec.rotation !== 0) {
        const cur = page.getRotation().angle;
        page.setRotation(degrees((cur + spec.rotation) % 360));
      }
      outPages.push({ page, pageId: spec.id });
    });
  } else {
    outDoc = await PDFDocument.create();
    // Flatten source forms once per source doc before copying pages so filled values stay visible
    if (!flatten && Object.keys(doc.formValues).length > 0) {
      for (const src of loadedSources.values()) {
        try {
          src.getForm().flatten();
        } catch {
          // ignore
        }
      }
    }
    for (const spec of doc.pages) {
      const src = loadedSources.get(spec.docId);
      if (!src) continue;
      const [copied] = await outDoc.copyPages(src, [spec.sourcePageIndex]);
      if (spec.rotation !== 0) {
        const cur = copied.getRotation().angle;
        copied.setRotation(degrees((cur + spec.rotation) % 360));
      }
      outDoc.addPage(copied);
      outPages.push({ page: copied, pageId: spec.id });
    }
  }

  const hasTextOverlays = doc.overlays.some((o) => o.type === 'text');
  const fontRegular = hasTextOverlays ? await outDoc.embedFont(StandardFonts.Helvetica) : null;
  const fontBold = hasTextOverlays ? await outDoc.embedFont(StandardFonts.HelveticaBold) : null;
  const imageCache = new Map<string, Awaited<ReturnType<PDFDocument['embedPng']>>>();

  async function embedDataUrl(dataUrl: string) {
    const cached = imageCache.get(dataUrl);
    if (cached) return cached;
    const bytes = dataUrlToBytes(dataUrl);
    const img = dataUrl.startsWith('data:image/jpeg')
      ? await outDoc.embedJpg(bytes)
      : await outDoc.embedPng(bytes);
    imageCache.set(dataUrl, img);
    return img;
  }

  // Stamp overlays onto each page
  for (const { page, pageId } of outPages) {
    const pageOverlays = doc.overlays.filter((o) => o.pageId === pageId);
    if (pageOverlays.length === 0) continue;

    const box = getPageBox(page);
    const rotDeg = degrees(box.rot);

    for (const ov of pageOverlays) {
      await stampOverlay(page, ov, box, rotDeg, fontRegular, fontBold, embedDataUrl);
    }
  }

  return outDoc.save();
}

export async function exportDocument(doc: DocRecord, options: { flatten?: boolean } = {}): Promise<Uint8Array> {
  const sourceIds = new Set(doc.pages.map((p) => p.docId));
  const buffers: Record<string, ArrayBuffer> = {};
  for (const id of sourceIds) {
    const buf = await resolveSourceBuffer(doc, id);
    if (buf) buffers[id] = buf;
  }
  return exportDocumentFromBuffers(doc, buffers, options);
}

async function stampOverlay(
  page: PDFPage,
  ov: OverlayItem,
  box: PageBox,
  rotDeg: ReturnType<typeof degrees>,
  fontRegular: Awaited<ReturnType<PDFDocument['embedFont']>> | null,
  fontBold: Awaited<ReturnType<PDFDocument['embedFont']>> | null,
  embedDataUrl: (url: string) => Promise<Awaited<ReturnType<PDFDocument['embedPng']>>>,
): Promise<void> {
  const widthPt = ov.w * box.visW;
  const heightPt = ov.h * box.visH;

  if (ov.type === 'whiteout') {
    const anchor = visualToPdf(ov.x, ov.y + ov.h, box);
    page.drawRectangle({
      x: anchor.x,
      y: anchor.y,
      width: widthPt,
      height: heightPt,
      color: hexToRgb(ov.color || '#ffffff'),
      rotate: rotDeg,
    });
    return;
  }

  if (ov.type === 'highlight') {
    const anchor = visualToPdf(ov.x, ov.y + ov.h, box);
    page.drawRectangle({
      x: anchor.x,
      y: anchor.y,
      width: widthPt,
      height: heightPt,
      color: hexToRgb(ov.color || '#fde047'),
      opacity: ov.opacity ?? 0.35,
      rotate: rotDeg,
    });
    return;
  }

  if (ov.type === 'signature') {
    const img = await embedDataUrl(ov.dataUrl);
    const anchor = visualToPdf(ov.x, ov.y + ov.h, box);
    page.drawImage(img, {
      x: anchor.x,
      y: anchor.y,
      width: widthPt,
      height: heightPt,
      rotate: rotDeg,
    });
    return;
  }

  if (ov.type === 'text' && fontRegular && fontBold) {
    const font = ov.fontWeight === 'bold' ? fontBold : fontRegular;
    const size = Math.max(6, ov.fontSize * (box.visH / 792));
    const lineHeight = size * 1.28;
    const lines = ov.text.split('\n');
    const color = hexToRgb(ov.color || '#111827');

    lines.forEach((line, idx) => {
      if (!line) return;
      // Baseline starts roughly 1 line down from visual top of overlay box
      const vy = ov.y + (size * 0.92 + idx * lineHeight) / box.visH;
      const vx = ov.x + 2 / box.visW;
      const pos = visualToPdf(vx, vy, box);
      page.drawText(line, {
        x: pos.x,
        y: pos.y,
        size,
        font,
        color,
        rotate: rotDeg,
      });
    });
    return;
  }

  if (ov.type === 'check') {
    const color = hexToRgb(ov.color || '#111827');
    const thickness = Math.max(1.6, Math.min(widthPt, heightPt) * 0.14);
    if (ov.symbol === 'check') {
      const p1 = visualToPdf(ov.x + ov.w * 0.15, ov.y + ov.h * 0.55, box);
      const p2 = visualToPdf(ov.x + ov.w * 0.42, ov.y + ov.h * 0.82, box);
      const p3 = visualToPdf(ov.x + ov.w * 0.88, ov.y + ov.h * 0.2, box);
      page.drawLine({ start: p1, end: p2, thickness, color });
      page.drawLine({ start: p2, end: p3, thickness, color });
    } else if (ov.symbol === 'cross') {
      const a1 = visualToPdf(ov.x + ov.w * 0.18, ov.y + ov.h * 0.18, box);
      const a2 = visualToPdf(ov.x + ov.w * 0.82, ov.y + ov.h * 0.82, box);
      const b1 = visualToPdf(ov.x + ov.w * 0.82, ov.y + ov.h * 0.18, box);
      const b2 = visualToPdf(ov.x + ov.w * 0.18, ov.y + ov.h * 0.82, box);
      page.drawLine({ start: a1, end: a2, thickness, color });
      page.drawLine({ start: b1, end: b2, thickness, color });
    } else {
      const center = visualToPdf(ov.x + ov.w * 0.5, ov.y + ov.h * 0.5, box);
      page.drawCircle({
        x: center.x,
        y: center.y,
        size: Math.min(widthPt, heightPt) * 0.32,
        color,
      });
    }
    return;
  }

  if (ov.type === 'ink' && ov.points.length >= 2) {
    const color = hexToRgb(ov.color || '#111827');
    const thickness = Math.max(1, ov.strokeWidth * (box.visH / 792));
    for (let i = 1; i < ov.points.length; i++) {
      const prev = ov.points[i - 1];
      const curr = ov.points[i];
      const start = visualToPdf(ov.x + prev.x * ov.w, ov.y + prev.y * ov.h, box);
      const end = visualToPdf(ov.x + curr.x * ov.w, ov.y + curr.y * ov.h, box);
      page.drawLine({ start, end, thickness, color });
    }
  }
}
