import type { DetectedField, FormFieldInfo } from '../types';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextRun extends Box {
  str: string;
  fontSize: number;
}

export interface HSegment {
  x1: number;
  x2: number;
  y: number;
}

export interface DetectionInput {
  pageW: number;
  pageH: number;
  runs: TextRun[];
  segments: HSegment[];
  rects: Box[];
  imageBoxes: Box[];
  acroFields: FormFieldInfo[];
}

export interface DetectionResult {
  fields: DetectedField[];
  isFormLike: boolean;
}

function overlapArea(a: Box, b: Box): number {
  const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ox * oy;
}

function textCoverage(box: Box, runs: TextRun[], ignoreUnderscores = false): number {
  const area = Math.max(1, box.w * box.h);
  let covered = 0;
  for (const r of runs) {
    if (ignoreUnderscores && /^[_\.\-─\s]+$/.test(r.str)) continue;
    covered += overlapArea(box, r);
  }
  return covered / area;
}

function textHorizontalCoverage(
  x1: number,
  x2: number,
  yTop: number,
  yBot: number,
  runs: TextRun[],
  excludeRun?: TextRun
): number {
  const span = Math.max(1, x2 - x1);
  let covered = 0;
  for (const r of runs) {
    if (r === excludeRun) continue;
    if (/^[_\.\-─\s]+$/.test(r.str)) continue;
    const ry1 = r.y;
    const ry2 = r.y + r.h;
    if (ry2 < yTop || ry1 > yBot) continue;
    const ox = Math.max(0, Math.min(x2, r.x + r.w) - Math.max(x1, r.x));
    covered += ox;
  }
  return covered / span;
}

function overlapsAny(candidate: Box, existing: Box[], threshold = 0.28): boolean {
  const cArea = Math.max(1, candidate.w * candidate.h);
  for (const e of existing) {
    const ov = overlapArea(candidate, e);
    if (ov <= 0) continue;
    const minArea = Math.min(cArea, Math.max(1, e.w * e.h));
    if (ov / minArea >= threshold) return true;
  }
  return false;
}

function mergeHorizontalSegments(segments: HSegment[]): HSegment[] {
  const sorted = [...segments].sort((a, b) => a.y - b.y || a.x1 - b.x1);
  const merged: HSegment[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.y - s.y) <= 2.2 && s.x1 <= last.x2 + 4) {
      last.x2 = Math.max(last.x2, s.x2);
    } else {
      merged.push({ ...s });
    }
  }
  return merged;
}

export function detectFillableFields(input: DetectionInput): DetectionResult {
  const { pageW, pageH, runs, segments, rects, imageBoxes, acroFields } = input;
  if (pageW <= 0 || pageH <= 0) {
    return { fields: [], isFormLike: acroFields.length >= 2 };
  }

  const occupied: Box[] = acroFields.map((f) => ({
    x: f.x * pageW,
    y: f.y * pageH,
    w: f.w * pageW,
    h: f.h * pageH,
  }));

  const results: Array<{
    kind: DetectedField['kind'];
    box: Box;
    fontSize: number;
    placeholder?: string;
  }> = [];

  let strongFormSignals = 0;

  const tryAdd = (kind: DetectedField['kind'], box: Box, fontSize: number, placeholder?: string, strong = false) => {
    // Skip extreme header/footer margin zones (logos, page numbers, copyright rules)
    if (box.y < pageH * 0.04 || box.y + box.h > pageH * 0.96) return;
    // Clamp inside page bounds
    const x = Math.max(4, Math.min(pageW - 10, box.x));
    const y = Math.max(4, Math.min(pageH - 10, box.y));
    const w = Math.min(pageW - x - 4, box.w);
    const h = Math.min(pageH - y - 4, box.h);
    if (w < 9 || h < 9) return;
    const clamped: Box = { x, y, w, h };
    if (overlapsAny(clamped, occupied, 0.25)) return;
    if (overlapsAny(clamped, imageBoxes, 0.25)) return;
    occupied.push(clamped);
    results.push({ kind, box: clamped, fontSize, placeholder });
    if (strong) strongFormSignals++;
  };

  // Pass 1: Drawn rectangles (checkboxes, single-line text boxes, multi-line/signature boxes)
  // Process smaller boxes first so inner cells win over outer container frames
  const sortedRects = [...rects].sort((a, b) => a.w * a.h - b.w * b.h);
  for (const r of sortedRects) {
    if (r.w > pageW * 0.9 || r.h > pageH * 0.45) continue;
    const cov = textCoverage(r, runs, true);

    // Small empty square -> checkbox
    if (r.w >= 9 && r.w <= 22 && r.h >= 9 && r.h <= 22) {
      const ratio = r.w / r.h;
      if (ratio >= 0.72 && ratio <= 1.38 && cov < 0.15) {
        tryAdd('checkbox', r, 12, undefined, true);
      }
      continue;
    }

    // Single-line text box
    if (r.w >= 46 && r.h >= 15 && r.h <= 38) {
      if (cov < 0.18) {
        tryAdd('text', { x: r.x + 2, y: r.y + 1, w: r.w - 4, h: r.h - 2 }, Math.min(13, Math.max(10, r.h * 0.52)));
      }
      continue;
    }

    // Multi-line or signature/date box (allow tiny placeholder hint text inside)
    if (r.w >= 65 && r.h > 38 && r.h <= 150 && cov < 0.14) {
      const insideText = runs
        .filter((t) => overlapArea(r, t) > t.w * t.h * 0.4)
        .map((t) => t.str)
        .join(' ')
        .toLowerCase();
      const isSigHint = insideText.includes('sign');
      tryAdd(
        isSigHint ? 'text' : 'textarea',
        { x: r.x + 4, y: r.y + 4, w: r.w - 8, h: Math.max(24, r.h - 22) },
        12
      );
    }
  }

  // Pass 2: Underscore / dotted blanks in text runs (e.g. "Name: _______________")
  const blankRegex = /_{3,}|\.{5,}|─{3,}/g;
  for (const run of runs) {
    blankRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = blankRegex.exec(run.str)) !== null) {
      const startFrac = match.index / Math.max(1, run.str.length);
      const lenFrac = match[0].length / Math.max(1, run.str.length);
      const bx = run.x + startFrac * run.w;
      const bw = lenFrac * run.w;
      if (bw < 28) continue;
      const bh = Math.max(16, run.fontSize * 1.45);
      const by = run.y + run.h - bh - 1;
      // Skip if non-underscore text is already stamped over this blank
      if (textHorizontalCoverage(bx, bx + bw, by, by + bh, runs, run) >= 0.18) continue;
      tryAdd('text', { x: bx, y: by, w: bw, h: bh }, Math.min(14, Math.max(10, run.fontSize)), undefined, true);
    }
  }

  // Pass 3: Drawn horizontal fill lines
  const mergedSegs = mergeHorizontalSegments(segments);
  for (const seg of mergedSegs) {
    const w = seg.x2 - seg.x1;
    if (w < 46) continue;
    // Skip top/bottom margin divider lines and full-page section rules
    if (seg.y < pageH * 0.06 || seg.y > pageH * 0.95) continue;
    if (w > pageW * 0.78) continue;

    // Skip tightly-stacked parallel horizontal line clusters (e.g., musical staves, ruled graphics)
    let closeParallel = 0;
    for (const other of mergedSegs) {
      if (other === seg) continue;
      if (Math.abs(other.y - seg.y) > 15) continue;
      const overlapX = Math.min(other.x2, seg.x2) - Math.max(other.x1, seg.x1);
      if (overlapX > Math.min(w, other.x2 - other.x1) * 0.6) {
        closeParallel++;
        if (closeParallel >= 2) break;
      }
    }
    if (closeParallel >= 2) continue;

    const stripTop = seg.y - 17;
    const stripBot = seg.y - 2;
    const hCov = textHorizontalCoverage(seg.x1, seg.x2, stripTop, stripBot, runs);
    if (hCov < 0.16) {
      // A line preceded by a short text label on the same baseline (e.g. "Name: _____") is a strong form signal
      const hasLeftLabel = runs.some(
        (r) =>
          r.x + r.w <= seg.x1 + 4 &&
          seg.x1 - (r.x + r.w) <= 28 &&
          Math.abs(r.y + r.h - seg.y) <= 8 &&
          r.str.trim().length >= 2
      );
      tryAdd('text', { x: seg.x1 + 1, y: seg.y - 17, w: w - 2, h: 16 }, 11, undefined, hasLeftLabel);
    }
  }

  // Pass 4: Short colon-ended form labels with clear blank space to the right (e.g. "Date:", "Email:")
  for (const run of runs) {
    const trimmed = run.str.trim();
    if (!trimmed.endsWith(':') || trimmed.length < 2 || trimmed.length > 28) continue;
    if (run.fontSize > 15) continue; // skip big headings
    if (/^\d+\./.test(trimmed)) continue; // skip numbered section headings

    const startX = run.x + run.w + 6;
    if (startX > pageW - 95) continue;

    // Find nearest text run to the right on the same line
    let rightLimit = pageW - 44;
    for (const other of runs) {
      if (other === run) continue;
      const sameLine = Math.abs(other.y + other.h - (run.y + run.h)) < Math.max(8, run.fontSize * 0.8);
      if (sameLine && other.x > startX && other.x - 8 < rightLimit) {
        rightLimit = other.x - 8;
      }
    }

    const availW = rightLimit - startX;
    if (availW < 75) continue;

    // Skip if this colon label is simply the title directly above a form box/field
    const hasFieldDirectlyBelow = occupied.some(
      (b) =>
        b.y >= run.y + run.h - 2 &&
        b.y <= run.y + run.h + 26 &&
        b.x <= run.x + 30 &&
        b.x + b.w >= run.x + run.w * 0.6
    );
    if (hasFieldDirectlyBelow) continue;

    // Check if there is already a blank line/field nearby right after this label
    const bh = Math.max(18, run.fontSize * 1.6);
    const by = run.y + run.h - bh + 2;
    const box: Box = { x: startX, y: by, w: Math.min(availW, 220), h: bh };
    if (textCoverage(box, runs, false) < 0.05) {
      tryAdd('text', box, Math.min(13, Math.max(10, run.fontSize)), undefined, true);
    }
  }

  // Sort in reading order (top-to-bottom in 14pt bands, then left-to-right)
  results.sort((a, b) => {
    const rowA = Math.round(a.box.y / 14);
    const rowB = Math.round(b.box.y / 14);
    if (rowA !== rowB) return rowA - rowB;
    return a.box.x - b.box.x;
  });

  const fields = results.map((r, idx) => ({
    id: `det_${idx}_${Math.round(r.box.x)}_${Math.round(r.box.y)}`,
    kind: r.kind,
    x: r.box.x / pageW,
    y: r.box.y / pageH,
    w: r.box.w / pageW,
    h: r.box.h / pageH,
    fontSize: r.fontSize,
    placeholder: r.placeholder,
  }));

  return {
    fields,
    isFormLike: acroFields.length >= 2 || strongFormSignals >= 2,
  };
}
