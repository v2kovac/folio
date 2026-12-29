import { store, uid } from '../state';
import { iconSvg } from '../icons';
import type { OverlayItem, PageSpec, TextOverlay } from '../types';

const TEXT_COLORS = ['#111827', '#1d4ed8', '#dc2626', '#15803d'];
const HIGHLIGHT_COLORS = ['#fde047', '#86efac', '#f9a8d4', '#93c5fd'];

export interface OverlayHostLike {
  pageSpec: PageSpec;
  wrapper: HTMLDivElement;
  overlayLayer: HTMLDivElement;
  draftLayer: HTMLDivElement;
  baseWidth: number;
  baseHeight: number;
  detectedOverlayIds: Set<string>;
}

export interface OverlayEditorContext {
  viewportEl: HTMLElement;
  mountStage: (host: OverlayHostLike) => void;
  getPageDisplayScale: (host: OverlayHostLike) => number;
}

export function startBoxDraw(
  host: OverlayHostLike,
  startEvent: PointerEvent,
  rect: DOMRect,
  onDone: (box: { x: number; y: number; w: number; h: number }) => void
): void {
  const startX = (startEvent.clientX - rect.left) / rect.width;
  const startY = (startEvent.clientY - rect.top) / rect.height;

  const preview = document.createElement('div');
  preview.className = `draft-box is-${store.tool}`;
  host.draftLayer.appendChild(preview);

  let box = { x: startX, y: startY, w: 0, h: 0 };

  const onMove = (e: PointerEvent) => {
    const cx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const cy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    box = {
      x: Math.min(startX, cx),
      y: Math.min(startY, cy),
      w: Math.abs(cx - startX),
      h: Math.abs(cy - startY),
    };
    preview.style.left = `${box.x * 100}%`;
    preview.style.top = `${box.y * 100}%`;
    preview.style.width = `${box.w * 100}%`;
    preview.style.height = `${box.h * 100}%`;
  };

  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    preview.remove();
    onDone(box);
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

export function startInkDraw(host: OverlayHostLike, startEvent: PointerEvent, rect: DOMRect): void {
  const pts: Array<{ x: number; y: number }> = [
    {
      x: Math.max(0, Math.min(1, (startEvent.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (startEvent.clientY - rect.top) / rect.height)),
    },
  ];

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'draft-ink-svg');
  svg.setAttribute('viewBox', '0 0 1000 1000');
  svg.setAttribute('preserveAspectRatio', 'none');
  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', '#111827');
  poly.setAttribute('stroke-width', '3');
  poly.setAttribute('stroke-linecap', 'round');
  poly.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(poly);
  host.draftLayer.appendChild(svg);

  const updatePoly = () => {
    poly.setAttribute('points', pts.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(' '));
  };
  updatePoly();

  const onMove = (e: PointerEvent) => {
    const p = {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
    const last = pts[pts.length - 1];
    if (Math.hypot(p.x - last.x, p.y - last.y) > 0.002) {
      pts.push(p);
      updatePoly();
    }
  };

  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    svg.remove();
    if (pts.length < 2) return;

    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const pad = 0.006;
    const x = Math.max(0, minX - pad);
    const y = Math.max(0, minY - pad);
    const w = Math.max(0.015, Math.min(1 - x, maxX - minX + pad * 2));
    const h = Math.max(0.015, Math.min(1 - y, maxY - minY + pad * 2));

    const relPts = pts.map((p) => ({
      x: (p.x - x) / w,
      y: (p.y - y) / h,
    }));

    store.addOverlay(
      {
        id: uid('ov'),
        pageId: host.pageSpec.id,
        type: 'ink',
        x,
        y,
        w,
        h,
        points: relPts,
        color: '#111827',
        strokeWidth: 2.2,
      },
      false
    );
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

export function clampPillIntoView(viewportEl: HTMLElement, pill: HTMLDivElement): void {
  const viewRect = viewportEl.getBoundingClientRect();
  if (viewRect.width === 0) return;
  const pad = 10;
  let pRect = pill.getBoundingClientRect();
  if (pRect.top < viewRect.top + 8 && !pill.classList.contains('is-below')) {
    pill.classList.add('is-below');
    pRect = pill.getBoundingClientRect();
  }
  let screenShift = 0;
  if (pRect.left < viewRect.left + pad) {
    screenShift = viewRect.left + pad - pRect.left;
  } else if (pRect.right > viewRect.right - pad) {
    screenShift = viewRect.right - pad - pRect.right;
  }
  if (Math.abs(screenShift) > 0.5) {
    const stageShift = screenShift / Math.max(0.1, store.zoom);
    pill.style.setProperty('--pill-shift', `${stageShift.toFixed(1)}px`);
  }
}

function pillBtn(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pill-btn';
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function buildSelectionPill(ov: OverlayItem, hostEl: HTMLElement, host: OverlayHostLike): HTMLDivElement {
  const pill = document.createElement('div');
  pill.className = `overlay-pill${ov.y < 0.09 ? ' is-below' : ''}`;
  pill.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
  });

  if (ov.type === 'text') {
    const getLatestText = (): TextOverlay =>
      (store.doc?.overlays.find((o) => o.id === ov.id) as TextOverlay | undefined) ?? ov;

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'pill-btn';
    edit.title = 'Edit text';
    edit.innerHTML = iconSvg('pencil', 13);
    edit.addEventListener('click', () => {
      const ed = hostEl.querySelector<HTMLElement>('.overlay-text-edit');
      if (ed && (!ed.isContentEditable || document.activeElement !== ed)) {
        ed.contentEditable = 'true';
        ed.classList.add('is-editing');
        ed.focus({ preventScroll: true });
      }
    });

    const dotButtons: Array<{ color: string; el: HTMLButtonElement }> = [];
    let boldBtn!: HTMLButtonElement;

    const applyTextStyle = (patch: Partial<TextOverlay>) => {
      store.updateOverlay(ov.id, patch, true);
      const updated = getLatestText();
      const ed = hostEl.querySelector<HTMLElement>('.overlay-text-edit');
      if (ed && ed.isContentEditable) {
        ed.style.fontSize = `${updated.fontSize * (host.baseHeight / 792)}px`;
        ed.style.fontWeight = updated.fontWeight;
        ed.style.color = updated.color;
        boldBtn.classList.toggle('is-active', updated.fontWeight === 'bold');
        for (const d of dotButtons) {
          d.el.classList.toggle('is-active', updated.color === d.color);
        }
      }
    };

    const dec = pillBtn('A-', 'Smaller font', () =>
      applyTextStyle({ fontSize: Math.max(8, getLatestText().fontSize - 2) })
    );
    const inc = pillBtn('A+', 'Larger font', () =>
      applyTextStyle({ fontSize: Math.min(48, getLatestText().fontSize + 2) })
    );
    boldBtn = pillBtn('B', 'Toggle bold', () =>
      applyTextStyle({ fontWeight: getLatestText().fontWeight === 'bold' ? 'normal' : 'bold' })
    );
    if (ov.fontWeight === 'bold') boldBtn.classList.add('is-active');
    pill.append(edit, dec, inc, boldBtn);

    for (const c of TEXT_COLORS) {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = `pill-dot${ov.color === c ? ' is-active' : ''}`;
      dot.style.background = c;
      dot.dataset.color = c;
      dot.title = `Color ${c}`;
      dot.addEventListener('click', () => applyTextStyle({ color: c }));
      dotButtons.push({ color: c, el: dot });
      pill.appendChild(dot);
    }
  } else if (ov.type === 'highlight') {
    for (const c of HIGHLIGHT_COLORS) {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = `pill-dot${ov.color === c ? ' is-active' : ''}`;
      dot.style.background = c;
      dot.dataset.color = c;
      dot.title = `Highlight ${c}`;
      dot.addEventListener('click', () => store.updateOverlay(ov.id, { color: c }, true));
      pill.appendChild(dot);
    }
  } else if (ov.type === 'check') {
    const syms: Array<['check' | 'cross' | 'dot', string]> = [
      ['check', '✓'],
      ['cross', '✕'],
      ['dot', '•'],
    ];
    for (const [sym, label] of syms) {
      const b = pillBtn(label, sym, () => store.updateOverlay(ov.id, { symbol: sym }, true));
      if (ov.symbol === sym) b.classList.add('is-active');
      pill.appendChild(b);
    }
  }

  const dup = document.createElement('button');
  dup.type = 'button';
  dup.className = 'pill-btn';
  dup.title = 'Duplicate';
  dup.innerHTML = iconSvg('copy', 13);
  dup.addEventListener('click', () => {
    const ed = hostEl.querySelector<HTMLElement>('.overlay-text-edit');
    if (ed && ed.isContentEditable) {
      if (!ed.innerText.trim()) return;
      ed.contentEditable = 'false';
      ed.classList.remove('is-editing');
      ed.blur();
    }
    store.duplicateSelectedOverlay();
  });

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'pill-btn is-danger';
  del.title = 'Delete';
  del.innerHTML = iconSvg('trash', 13);
  del.addEventListener('click', () => {
    const ed = hostEl.querySelector<HTMLElement>('.overlay-text-edit');
    if (ed && ed.isContentEditable) {
      ed.contentEditable = 'false';
      ed.classList.remove('is-editing');
      ed.blur();
    }
    store.deleteOverlay(ov.id);
  });

  pill.append(dup, del);
  return pill;
}

export function renderPageOverlays(host: OverlayHostLike, ctx: OverlayEditorContext): void {
  const doc = store.doc;
  if (!doc) return;

  // Preserve active text editing focus if possible
  const activeEl = document.activeElement as HTMLElement | null;
  const editingId = activeEl?.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId ?? null;
  if (editingId && activeEl?.classList.contains('overlay-text-edit')) {
    return;
  }

  host.overlayLayer.innerHTML = '';
  const items = doc.overlays.filter(
    (o) => o.pageId === host.pageSpec.id && !(store.detectFields && host.detectedOverlayIds.has(o.id))
  );
  if (items.length === 0) return;
  ctx.mountStage(host);
  host.overlayLayer.style.setProperty('--page-zoom', String(store.zoom * ctx.getPageDisplayScale(host)));

  for (const ov of items) {
    const selected = ov.id === store.selectedOverlayId;
    const el = document.createElement('div');
    el.className = `overlay-item is-${ov.type}${selected ? ' is-selected' : ''}`;
    el.dataset.overlayId = ov.id;
    el.style.left = `${ov.x * 100}%`;
    el.style.top = `${ov.y * 100}%`;
    el.style.width = `${ov.w * 100}%`;
    el.style.height = `${ov.h * 100}%`;

    if (ov.type === 'whiteout') {
      el.style.background = ov.color;
    } else if (ov.type === 'highlight') {
      const fill = document.createElement('div');
      fill.className = 'overlay-highlight-fill';
      fill.style.background = ov.color;
      fill.style.opacity = String(ov.opacity);
      el.appendChild(fill);
    } else if (ov.type === 'signature') {
      const img = document.createElement('img');
      img.src = ov.dataUrl;
      img.alt = 'Signature';
      img.draggable = false;
      img.className = 'overlay-sig-img';
      el.appendChild(img);
    } else if (ov.type === 'check') {
      el.style.color = ov.color;
      el.innerHTML =
        ov.symbol === 'check'
          ? `<svg viewBox="0 0 24 24" class="overlay-check-svg"><polyline points="4 13 10 19 20 5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`
          : ov.symbol === 'cross'
            ? `<svg viewBox="0 0 24 24" class="overlay-check-svg"><line x1="5" y1="5" x2="19" y2="19" stroke="currentColor" stroke-width="3" stroke-linecap="round"/><line x1="19" y1="5" x2="5" y2="19" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`
            : `<svg viewBox="0 0 24 24" class="overlay-check-svg"><circle cx="12" cy="12" r="6" fill="currentColor"/></svg>`;
    } else if (ov.type === 'ink') {
      const pts = ov.points.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');
      el.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" class="overlay-ink-svg"><polyline points="${pts}" fill="none" stroke="${ov.color}" stroke-width="${Math.max(1.8, ov.strokeWidth * 1.4)}" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
    } else if (ov.type === 'text') {
      const editor = document.createElement('div');
      editor.className = 'overlay-text-edit';
      editor.contentEditable = 'false';
      editor.spellcheck = false;
      editor.textContent = ov.text;
      editor.dataset.placeholder = 'Type text...';
      const pxSize = ov.fontSize * (host.baseHeight / 792);
      editor.style.fontSize = `${pxSize}px`;
      editor.style.color = ov.color;
      editor.style.fontWeight = ov.fontWeight;
      editor.addEventListener('pointerdown', (e) => {
        if (editor.isContentEditable) e.stopPropagation();
      });
      editor.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && editor.isContentEditable) {
          e.preventDefault();
          e.stopPropagation();
          editor.blur();
        }
      });
      editor.addEventListener('input', () => {
        store.updateOverlay(ov.id, { text: editor.innerText }, false);
      });
      editor.addEventListener('blur', () => {
        editor.contentEditable = 'false';
        editor.classList.remove('is-editing');
        const text = editor.innerText.trim();
        if (!text) {
          store.deleteOverlay(ov.id);
        } else {
          store.updateOverlay(ov.id, { text: editor.innerText }, false);
          renderPageOverlays(host, ctx);
        }
      });
      el.appendChild(editor);
    }

    // Drag to move (with pointer capture so mobile scroll never steals an element drag)
    el.addEventListener('pointerdown', (e) => {
      if (store.tool !== 'select') return;
      const t = e.target as HTMLElement;
      if (t.classList.contains('resize-handle') || t.closest('.overlay-pill')) return;
      if (t.classList.contains('overlay-text-edit') && t.isContentEditable) return;

      e.stopPropagation();
      e.preventDefault();
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore if pointer capture isn't available
      }

      const wasSelected = store.selectedOverlayId === ov.id;
      if (!wasSelected) {
        store.selectedOverlayId = ov.id;
        host.overlayLayer.querySelectorAll('.overlay-item').forEach((n) => {
          n.classList.toggle('is-selected', (n as HTMLElement).dataset.overlayId === ov.id);
        });
      }

      const rect = host.wrapper.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = ov.x;
      const origY = ov.y;
      let moved = false;
      let snapshotted = false;

      const onMove = (me: PointerEvent) => {
        const dx = (me.clientX - startX) / rect.width;
        const dy = (me.clientY - startY) / rect.height;
        if (!moved && Math.hypot(me.clientX - startX, me.clientY - startY) < 4) return;
        moved = true;
        if (!snapshotted) {
          store.snapshotForDrag();
          snapshotted = true;
        }
        const nx = Math.max(0, Math.min(1 - ov.w, origX + dx));
        const ny = Math.max(0, Math.min(1 - ov.h, origY + dy));
        ov.x = nx;
        ov.y = ny;
        el.style.left = `${nx * 100}%`;
        el.style.top = `${ny * 100}%`;
      };

      const finish = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', finish);
        el.removeEventListener('pointercancel', finish);
        if (moved) {
          store.updateOverlay(ov.id, { x: ov.x, y: ov.y }, false);
          renderPageOverlays(host, ctx);
        } else if (wasSelected && ov.type === 'text') {
          const ed = el.querySelector<HTMLElement>('.overlay-text-edit');
          if (ed) {
            ed.contentEditable = 'true';
            ed.classList.add('is-editing');
            ed.focus({ preventScroll: true });
          }
        } else if (!wasSelected) {
          store.emit('overlays');
        }
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', finish);
      el.addEventListener('pointercancel', finish);
    });

    if (selected) {
      const handle = document.createElement('div');
      handle.className = 'resize-handle';
      handle.title = 'Drag to resize';
      handle.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        try {
          handle.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        const rect = host.wrapper.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const origW = ov.w;
        const origH = ov.h;
        const aspect = origH / Math.max(0.001, origW);
        const lockAspect = ov.type === 'signature' || ov.type === 'check';
        store.snapshotForDrag();

        const onMove = (me: PointerEvent) => {
          const dx = (me.clientX - startX) / rect.width;
          const dy = (me.clientY - startY) / rect.height;
          const nw = Math.max(0.025, Math.min(1 - ov.x, origW + dx));
          const nh = lockAspect
            ? Math.max(0.025, Math.min(1 - ov.y, nw * aspect))
            : Math.max(0.018, Math.min(1 - ov.y, origH + dy));
          ov.w = nw;
          ov.h = nh;
          el.style.width = `${nw * 100}%`;
          el.style.height = `${nh * 100}%`;
        };

        const finishResize = () => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', finishResize);
          handle.removeEventListener('pointercancel', finishResize);
          store.updateOverlay(ov.id, { w: ov.w, h: ov.h }, false);
        };

        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', finishResize);
        handle.addEventListener('pointercancel', finishResize);
      });
      const pill = buildSelectionPill(ov, el, host);
      el.appendChild(handle);
      el.appendChild(pill);
      host.overlayLayer.appendChild(el);
      clampPillIntoView(ctx.viewportEl, pill);
    } else {
      host.overlayLayer.appendChild(el);
    }
  }
}
