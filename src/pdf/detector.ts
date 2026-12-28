import * as pdfjsLib from 'pdfjs-dist';
import type { PDFPageProxy } from 'pdfjs-dist/types/src/display/api';
import type { DetectedField, FormFieldInfo, Rotation } from '../types';

const OPS = pdfjsLib.OPS;

const PAINT_OPS = new Set<number>([
  OPS.stroke,
  OPS.closeStroke,
  OPS.fill,
  OPS.eoFill,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.closeFillStroke,
  OPS.closeEOFillStroke,
]);

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface TextRun extends Box {
  str: string;
  fontSize: number;
}

interface HSegment {
  x1: number;
  x2: number;
  y: number;
}

function mulMatrix(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m: number[], x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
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

function extractGeometry(
  ops: { fnArray: number[]; argsArray: unknown[] },
  vpTransform: number[],
  pageW: number,
  pageH: number
): { segments: HSegment[]; rects: Box[]; imageBoxes: Box[] } {
  const segments: HSegment[] = [];
  const rects: Box[] = [];
  const imageBoxes: Box[] = [];

  let ctm = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  let annotationDepth = 0;

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i] as unknown[];

    if (fn === OPS.beginAnnotation) {
      annotationDepth++;
      continue;
    } else if (fn === OPS.endAnnotation) {
      annotationDepth = Math.max(0, annotationDepth - 1);
      continue;
    }
    if (annotationDepth > 0) continue;

    if (fn === OPS.save) {
      stack.push(ctm.slice());
    } else if (fn === OPS.restore) {
      ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
    } else if (fn === OPS.transform && Array.isArray(args) && args.length === 6) {
      ctm = mulMatrix(ctm, args as number[]);
    } else if (
      fn === OPS.paintImageXObject ||
      fn === OPS.paintInlineImageXObject ||
      fn === OPS.paintImageMaskXObject ||
      fn === OPS.paintImageMaskXObjectRepeat
    ) {
      const fullMat = mulMatrix(vpTransform, ctm);
      const corners = [
        applyMatrix(fullMat, 0, 0),
        applyMatrix(fullMat, 1, 0),
        applyMatrix(fullMat, 0, 1),
        applyMatrix(fullMat, 1, 1),
      ];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [px, py] of corners) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      const w = maxX - minX;
      const h = maxY - minY;
      // Track embedded graphics/logos (skip full-page scanned background images so scanned forms still detect)
      if (w >= 8 && h >= 8 && !(w > pageW * 0.82 && h > pageH * 0.82)) {
        imageBoxes.push({ x: minX, y: minY, w, h });
      }
    } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 2) {
      const paintOp = args[0] as number;
      if (!PAINT_OPS.has(paintOp)) continue;

      const fullMat = mulMatrix(vpTransform, ctm);
      const dataArr = args[1] as Array<ArrayLike<number> | null> | null;
      const drawOps = dataArr?.[0];
      if (!drawOps) continue;

      let cx = 0;
      let cy = 0;
      let subStartX = 0;
      let subStartY = 0;
      let subpathPts: Array<[number, number]> = [];

      const flushSubpath = (closed: boolean) => {
        if (subpathPts.length < 2) {
          subpathPts = [];
          return;
        }
        const pts = subpathPts;
        if (pts.length === 2) {
          const [ax, ay] = pts[0];
          const [bx, by] = pts[1];
          if (Math.abs(ay - by) <= 2.4 && Math.abs(bx - ax) >= 44) {
            segments.push({ x1: Math.min(ax, bx), x2: Math.max(ax, bx), y: (ay + by) / 2 });
          }
        } else if (closed && pts.length >= 4 && pts.length <= 5) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (const [px, py] of pts) {
            if (px < minX) minX = px;
            if (py < minY) minY = py;
            if (px > maxX) maxX = px;
            if (py > maxY) maxY = py;
          }
          const w = maxX - minX;
          const h = maxY - minY;
          if (h <= 2.8 && w >= 44) {
            segments.push({ x1: minX, x2: maxX, y: (minY + maxY) / 2 });
          } else if (w >= 9 && h >= 9) {
            rects.push({ x: minX, y: minY, w, h });
          }
        } else {
          // Also inspect individual horizontal segments inside compound paths (like tables/grids)
          for (let k = 1; k < pts.length; k++) {
            const [ax, ay] = pts[k - 1];
            const [bx, by] = pts[k];
            if (Math.abs(ay - by) <= 2.4 && Math.abs(bx - ax) >= 44) {
              segments.push({ x1: Math.min(ax, bx), x2: Math.max(ax, bx), y: (ay + by) / 2 });
            }
          }
        }
        subpathPts = [];
      };

      let idx = 0;
      const len = drawOps.length;
      while (idx < len) {
        const op = drawOps[idx++];
        if (op === 0) {
          // moveTo(x, y)
          flushSubpath(false);
          const x = drawOps[idx++];
          const y = drawOps[idx++];
          [cx, cy] = applyMatrix(fullMat, x, y);
          subStartX = cx;
          subStartY = cy;
          subpathPts.push([cx, cy]);
        } else if (op === 1) {
          // lineTo(x, y)
          const x = drawOps[idx++];
          const y = drawOps[idx++];
          [cx, cy] = applyMatrix(fullMat, x, y);
          // Skip redundant duplicate start points
          const prev = subpathPts[subpathPts.length - 1];
          if (!prev || Math.hypot(cx - prev[0], cy - prev[1]) > 0.5) {
            subpathPts.push([cx, cy]);
          }
        } else if (op === 2) {
          // curveTo(x1, y1, x2, y2, x3, y3)
          idx += 4;
          const x = drawOps[idx++];
          const y = drawOps[idx++];
          [cx, cy] = applyMatrix(fullMat, x, y);
          subpathPts.push([cx, cy]);
        } else if (op === 3) {
          // quadraticCurveTo(x1, y1, x2, y2)
          idx += 2;
          const x = drawOps[idx++];
          const y = drawOps[idx++];
          [cx, cy] = applyMatrix(fullMat, x, y);
          subpathPts.push([cx, cy]);
        } else if (op === 4) {
          // closePath
          const closed = true;
          if (subpathPts.length >= 2) {
            const last = subpathPts[subpathPts.length - 1];
            if (Math.hypot(last[0] - subStartX, last[1] - subStartY) < 1) {
              subpathPts.pop();
            }
          }
          flushSubpath(closed);
        } else {
          break;
        }
      }
      flushSubpath(false);
    }
  }

  return { segments, rects, imageBoxes };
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

export interface DetectionResult {
  fields: DetectedField[];
  isFormLike: boolean;
}

export async function detectFillableFields(
  page: PDFPageProxy,
  extraRotation: Rotation,
  acroFields: FormFieldInfo[]
): Promise<DetectionResult> {
  const totalRotation = (page.rotate + extraRotation) % 360;
  const vp = page.getViewport({ scale: 1, rotation: totalRotation });
  const pageW = vp.width;
  const pageH = vp.height;

  const [textContent, opList] = await Promise.all([
    page.getTextContent(),
    page.getOperatorList(),
  ]);

  // Extract visual text runs
  const runs: TextRun[] = [];
  for (const rawItem of textContent.items) {
    if (!('str' in rawItem) || !rawItem.str || !rawItem.str.trim()) continue;
    const m = pdfjsLib.Util.transform(vp.transform, rawItem.transform);
    const fontSize = Math.max(6, Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 11);
    const w = Math.max(rawItem.width || fontSize * rawItem.str.length * 0.5, 4);
    const h = Math.max(rawItem.height || fontSize, fontSize * 0.9);
    const x = m[4];
    const y = m[5] - h * 0.85;
    runs.push({ str: rawItem.str, x, y, w, h, fontSize });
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

  const { segments, rects, imageBoxes } = extractGeometry(opList, vp.transform, pageW, pageH);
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
