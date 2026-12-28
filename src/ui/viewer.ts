import { store, uid } from '../state';
import { extractDetectedFields, extractFormFields, getPageSize, renderPageToCanvas } from '../pdf/renderer';
import type { DetectedField, FormFieldInfo, OverlayItem, PageSpec, TextOverlay } from '../types';
import { iconSvg } from '../icons';

const TEXT_COLORS = ['#111827', '#1d4ed8', '#dc2626', '#15803d'];
const HIGHLIGHT_COLORS = ['#fde047', '#86efac', '#f9a8d4', '#93c5fd'];

interface PageHost {
  pageSpec: PageSpec;
  wrapper: HTMLDivElement;
  canvas: HTMLCanvasElement;
  formLayer: HTMLDivElement;
  detectedLayer: HTMLDivElement;
  overlayLayer: HTMLDivElement;
  draftLayer: HTMLDivElement;
  renderedScale: number;
  baseWidth: number;
  baseHeight: number;
  sizeResolved: boolean;
  formLoaded: boolean;
  detectedFields: DetectedField[];
  detectedOverlayIds: Set<string>;
}

export class DocumentViewer {
  el: HTMLDivElement;
  private stack: HTMLDivElement;
  private hosts = new Map<string, PageHost>();
  private visiblePixels = new Map<string, number>();
  private observer: IntersectionObserver;
  private onNeedSignature: () => void;
  private rebuildToken = 0;
  private suppressObserverUntil = 0;
  private resyncTimer: number | null = null;
  private scrollRenderTimer: number | null = null;
  private lastScrollTs = 0;
  private pendingZoomAnchor: { clientX: number; clientY: number } | null = null;

  constructor(onNeedSignature: () => void) {
    this.onNeedSignature = onNeedSignature;

    this.el = document.createElement('div');
    this.el.className = 'viewer-scroll';
    this.stack = document.createElement('div');
    this.stack.className = 'viewer-stack';
    this.el.appendChild(this.stack);

    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el || e.target === this.stack) {
        store.selectOverlay(null);
      }
    });

    this.bindTouchZoom();

    this.el.addEventListener(
      'scroll',
      () => {
        this.lastScrollTs = Date.now();
        if (this.scrollRenderTimer !== null) window.clearTimeout(this.scrollRenderTimer);
        this.scrollRenderTimer = window.setTimeout(() => {
          this.scrollRenderTimer = null;
          this.renderVisiblePages();
        }, 65);
      },
      { passive: true }
    );

    this.observer = new IntersectionObserver(
      (entries) => {
        const fastScrolling = Date.now() - this.lastScrollTs < 80;
        for (const entry of entries) {
          const pageId = (entry.target as HTMLElement).dataset.pageId;
          if (!pageId) continue;
          const host = this.hosts.get(pageId);
          if (!host) continue;
          if (entry.isIntersecting) {
            this.visiblePixels.set(pageId, entry.intersectionRect.height);
            if (!fastScrolling) {
              void this.ensureRendered(host);
            }
          } else {
            this.visiblePixels.set(pageId, 0);
          }
        }
        if (Date.now() < this.suppressObserverUntil || !store.doc) {
          this.scheduleVisiblePageSync();
          return;
        }
        this.syncBestVisiblePage();
      },
      { root: this.el, rootMargin: '200px 0px', threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] }
    );
  }

  private isNearViewport(host: PageHost, margin = 300): boolean {
    const viewRect = this.el.getBoundingClientRect();
    const r = host.wrapper.getBoundingClientRect();
    return r.bottom >= viewRect.top - margin && r.top <= viewRect.bottom + margin;
  }

  private renderVisiblePages(): void {
    for (const host of this.hosts.values()) {
      if (this.isNearViewport(host, 250)) {
        void this.ensureRendered(host);
      }
    }
  }

  private scheduleVisiblePageSync(): void {
    const remaining = this.suppressObserverUntil - Date.now();
    if (remaining <= 0) return;
    if (this.resyncTimer !== null) window.clearTimeout(this.resyncTimer);
    this.resyncTimer = window.setTimeout(() => {
      this.resyncTimer = null;
      this.syncBestVisiblePage();
    }, remaining + 20);
  }

  private syncBestVisiblePage(): void {
    if (!store.doc) return;
    let bestIdx = -1;
    let bestPx = 0;
    store.doc.pages.forEach((p, idx) => {
      const px = this.visiblePixels.get(p.id) ?? 0;
      if (px > bestPx) {
        bestPx = px;
        bestIdx = idx;
      }
    });
    if (bestIdx >= 0) {
      store.setCurrentPage(bestIdx);
      this.evictDistantCanvases(bestIdx);
    }
  }

  private evictDistantCanvases(centerIndex: number): void {
    const doc = store.doc;
    if (!doc || doc.pages.length <= 12) return;
    doc.pages.forEach((p, idx) => {
      if (Math.abs(idx - centerIndex) <= 5) return;
      const host = this.hosts.get(p.id);
      if (!host || host.renderedScale === 0) return;
      host.renderedScale = 0;
      host.canvas.width = 1;
      host.canvas.height = 1;
    });
  }

  getFitWidthScale(): number {
    const doc = store.doc;
    if (!doc || doc.pages.length === 0) return 1;
    const activePage = doc.pages[store.currentPageIndex] ?? doc.pages[0];
    const host = this.hosts.get(activePage.id) ?? this.hosts.get(doc.pages[0].id);
    const pageW = host?.baseWidth || 612;
    const gutter = window.innerWidth <= 768 ? 20 : 72;
    const avail = Math.max(240, this.el.clientWidth - gutter);
    return Math.max(0.25, Math.min(2.2, avail / pageW));
  }

  private bindTouchZoom(): void {
    let pinching = false;
    let startDist = 0;
    let startZoom = 1;
    let targetZoom = 1;
    let startScrollLeft = 0;
    let startScrollTop = 0;
    let midClientX = 0;
    let midClientY = 0;
    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const getTouchDist = (t1: Touch, t2: Touch) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    this.el.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2) {
          e.preventDefault();
          pinching = true;
          startDist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
          startZoom = store.zoom;
          targetZoom = startZoom;
          startScrollLeft = this.el.scrollLeft;
          startScrollTop = this.el.scrollTop;
          midClientX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          midClientY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          this.stack.style.transformOrigin = '0 0';
          this.stack.style.willChange = 'transform';
          return;
        }

        // Double-tap to toggle Fit Width <-> Zoomed In (only in select mode, not on inputs/buttons)
        if (e.touches.length === 1 && store.tool === 'select') {
          const target = e.target as HTMLElement | null;
          if (target?.closest('input, textarea, select, button, .overlay-item')) return;
          const now = Date.now();
          const t = e.touches[0];
          if (now - lastTapTime < 300 && Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY) < 28) {
            e.preventDefault();
            lastTapTime = 0;
            const fit = Math.round(this.getFitWidthScale() * 100) / 100;
            const isNearFit = Math.abs(store.zoom - fit) < 0.08;
            const nextZoom = isNearFit ? Math.min(2.2, Math.round(fit * 1.75 * 100) / 100) : fit;
            this.zoomAroundPoint(nextZoom, t.clientX, t.clientY);
          } else {
            lastTapTime = now;
            lastTapX = t.clientX;
            lastTapY = t.clientY;
          }
        }
      },
      { passive: false }
    );

    this.el.addEventListener(
      'touchmove',
      (e) => {
        if (!pinching || e.touches.length !== 2) return;
        e.preventDefault();
        const dist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
        const minZoom = Math.min(0.4, this.getFitWidthScale() * 0.75);
        targetZoom = Math.max(minZoom, Math.min(3, startZoom * (dist / startDist)));
        const visualRatio = targetZoom / startZoom;

        const rect = this.el.getBoundingClientRect();
        const curMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const curMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const originX = startScrollLeft + (midClientX - rect.left);
        const originY = startScrollTop + (midClientY - rect.top);
        const tx = curMidX - midClientX + originX * (1 - visualRatio);
        const ty = curMidY - midClientY + originY * (1 - visualRatio);

        this.stack.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${visualRatio.toFixed(4)})`;
      },
      { passive: false }
    );

    const finishPinch = () => {
      if (!pinching) return;
      pinching = false;
      this.stack.style.transform = '';
      this.stack.style.transformOrigin = '';
      this.stack.style.willChange = '';
      const committed = Math.round(targetZoom * 100) / 100;
      if (Math.abs(committed - startZoom) >= 0.01) {
        this.zoomAroundPoint(committed, midClientX, midClientY);
      }
    };

    this.el.addEventListener('touchend', finishPinch);
    this.el.addEventListener('touchcancel', finishPinch);
  }

  zoomAroundPoint(nextZoom: number, clientX: number, clientY: number): void {
    if (Math.abs(nextZoom - store.zoom) < 0.005) return;
    this.pendingZoomAnchor = { clientX, clientY };
    store.setZoom(nextZoom);
  }

  scrollToPage(index: number): void {
    const page = store.doc?.pages[index];
    if (!page) return;
    const host = this.hosts.get(page.id);
    if (!host) return;
    this.suppressObserverUntil = Date.now() + 120;
    this.el.scrollTop = Math.max(0, host.wrapper.offsetTop - 20);
    store.setCurrentPage(index);
    void this.ensureRendered(host);
  }

  async rebuildPages(options: { preservePage?: boolean; fitInitialZoom?: boolean } = {}): Promise<void> {
    const { preservePage = false, fitInitialZoom = false } = options;
    const token = ++this.rebuildToken;
    const targetPageIndex = store.currentPageIndex;

    const doc = store.doc;
    if (!doc) {
      this.observer.disconnect();
      this.hosts.clear();
      this.stack.innerHTML = '';
      return;
    }

    // For <=12 pages resolve all sizes in parallel; for large PDFs resolve only the target page first for instant first paint
    const sizes: Array<{ spec: PageSpec; width: number; height: number; sizeResolved: boolean }> = [];
    if (doc.pages.length <= 12) {
      const resolved = await Promise.all(
        doc.pages.map(async (spec) => {
          const buf = doc.sourceDocs[spec.docId];
          if (!buf) return null;
          const size = await getPageSize(spec.docId, buf, spec.sourcePageIndex, spec.rotation);
          return { spec, width: size.width, height: size.height, sizeResolved: true };
        })
      );
      if (token !== this.rebuildToken) return;
      for (const item of resolved) {
        if (item) sizes.push(item);
      }
    } else {
      const pivotIdx = Math.max(0, Math.min(doc.pages.length - 1, targetPageIndex));
      const pivotSpec = doc.pages[pivotIdx];
      const pivotBuf = pivotSpec ? doc.sourceDocs[pivotSpec.docId] : undefined;
      const pivotSize =
        pivotSpec && pivotBuf
          ? await getPageSize(pivotSpec.docId, pivotBuf, pivotSpec.sourcePageIndex, pivotSpec.rotation)
          : { width: 612, height: 792 };
      if (token !== this.rebuildToken) return;
      doc.pages.forEach((spec, idx) => {
        if (!doc.sourceDocs[spec.docId]) return;
        sizes.push({
          spec,
          width: pivotSize.width,
          height: pivotSize.height,
          sizeResolved: idx === pivotIdx,
        });
      });
    }

    if (token !== this.rebuildToken) return;

    // Set initial fit-width zoom BEFORE creating wrappers & starting canvas renders (no double-render race!)
    if (fitInitialZoom && sizes.length > 0) {
      const gutter = window.innerWidth <= 768 ? 20 : 72;
      const avail = Math.max(240, this.el.clientWidth - gutter);
      const fit = Math.max(0.25, Math.min(1.25, avail / sizes[0].width));
      store.zoom = Math.round(fit * 100) / 100;
    }

    if (preservePage) {
      this.suppressObserverUntil = Date.now() + 250;
    } else {
      this.suppressObserverUntil = 0;
    }
    this.observer.disconnect();
    this.hosts.clear();
    this.visiblePixels.clear();
    this.stack.innerHTML = '';

    for (let i = 0; i < sizes.length; i++) {
      const { spec, width, height, sizeResolved } = sizes[i];

      const wrapper = document.createElement('div');
      wrapper.className = 'pdf-page';
      wrapper.dataset.pageId = spec.id;
      wrapper.style.width = `${width * store.zoom}px`;
      wrapper.style.height = `${height * store.zoom}px`;

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.width = 1;
      canvas.height = 1;

      const formLayer = document.createElement('div');
      formLayer.className = 'pdf-form-layer';

      const detectedLayer = document.createElement('div');
      detectedLayer.className = 'pdf-detected-layer';

      const overlayLayer = document.createElement('div');
      overlayLayer.className = 'pdf-overlay-layer';

      const draftLayer = document.createElement('div');
      draftLayer.className = 'pdf-draft-layer';

      wrapper.append(canvas, formLayer, detectedLayer, overlayLayer, draftLayer);
      this.stack.appendChild(wrapper);

      const host: PageHost = {
        pageSpec: spec,
        wrapper,
        canvas,
        formLayer,
        detectedLayer,
        overlayLayer,
        draftLayer,
        renderedScale: 0,
        baseWidth: width,
        baseHeight: height,
        sizeResolved,
        formLoaded: false,
        detectedFields: [],
        detectedOverlayIds: new Set(),
      };
      this.hosts.set(spec.id, host);
      this.bindPageInteractions(host);
      this.renderPageOverlays(host);
      this.observer.observe(wrapper);

      if (Math.abs(i - targetPageIndex) <= 1) {
        void this.ensureRendered(host);
      }
    }

    if (preservePage && targetPageIndex > 0 && targetPageIndex < sizes.length) {
      const targetHost = this.hosts.get(sizes[targetPageIndex].spec.id);
      targetHost?.wrapper.scrollIntoView({ behavior: 'auto', block: 'start' });
    }

    this.syncCursorClass();
  }

  syncFormValues(): void {
    const doc = store.doc;
    if (!doc) return;
    for (const host of this.hosts.values()) {
      host.formLayer.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-field-name]').forEach((el) => {
        const name = el.dataset.fieldName!;
        const val = doc.formValues[name];
        if (el instanceof HTMLInputElement && el.type === 'checkbox') {
          el.checked = val !== undefined ? Boolean(val) : el.dataset.defaultChecked === '1';
        } else if (el instanceof HTMLInputElement && el.type === 'radio') {
          el.checked = val !== undefined ? val === el.dataset.exportValue : el.dataset.defaultChecked === '1';
        } else {
          el.value = val !== undefined ? String(val) : (el.dataset.defaultValue ?? '');
        }
      });
    }
  }

  syncZoom(): void {
    const zoom = store.zoom;
    const viewRect = this.el.getBoundingClientRect();
    const anchor = this.pendingZoomAnchor;
    this.pendingZoomAnchor = null;

    // Anchor zoom around the pinch/tap point or viewport center so zooming NEVER jumps you to another page
    const anchorClientX = anchor ? anchor.clientX : viewRect.left + viewRect.width / 2;
    const anchorClientY = anchor ? anchor.clientY : viewRect.top + viewRect.height / 2;
    const offsetXInView = anchorClientX - viewRect.left;
    const offsetYInView = anchorClientY - viewRect.top;
    const docAnchorX = this.el.scrollLeft + offsetXInView;
    const docAnchorY = this.el.scrollTop + offsetYInView;

    let anchorHost: PageHost | undefined;
    let bestDist = Infinity;
    for (const host of this.hosts.values()) {
      const top = host.wrapper.offsetTop;
      const bottom = top + host.wrapper.offsetHeight;
      if (docAnchorY >= top && docAnchorY <= bottom) {
        anchorHost = host;
        break;
      }
      const dist = Math.min(Math.abs(docAnchorY - top), Math.abs(docAnchorY - bottom));
      if (dist < bestDist) {
        bestDist = dist;
        anchorHost = host;
      }
    }

    const relY = anchorHost
      ? (docAnchorY - anchorHost.wrapper.offsetTop) / Math.max(1, anchorHost.wrapper.offsetHeight)
      : 0;
    const relX = anchorHost
      ? (docAnchorX - anchorHost.wrapper.offsetLeft) / Math.max(1, anchorHost.wrapper.offsetWidth)
      : 0.5;

    this.suppressObserverUntil = Date.now() + 120;

    for (const host of this.hosts.values()) {
      host.wrapper.style.width = `${host.baseWidth * zoom}px`;
      host.wrapper.style.height = `${host.baseHeight * zoom}px`;
      this.syncFormScales(host);
      this.syncDetectedScales(host);
      this.renderPageOverlays(host);
    }

    if (anchorHost) {
      const targetTop = anchorHost.wrapper.offsetTop + relY * anchorHost.wrapper.offsetHeight - offsetYInView;
      this.el.scrollTop = Math.max(0, targetTop);
      if (this.el.scrollWidth > this.el.clientWidth + 2) {
        const targetLeft = anchorHost.wrapper.offsetLeft + relX * anchorHost.wrapper.offsetWidth - offsetXInView;
        this.el.scrollLeft = Math.max(0, targetLeft);
      } else {
        this.el.scrollLeft = 0;
      }
    }

    // Re-render visible canvases crisply at new zoom
    for (const host of this.hosts.values()) {
      if (this.isNearViewport(host, 400)) {
        void this.ensureRendered(host, true);
      } else {
        host.renderedScale = 0;
      }
    }
  }

  syncCursorClass(): void {
    this.el.dataset.tool = store.tool;
    this.el.dataset.detect = store.detectFields ? 'on' : 'off';
  }

  renderAllOverlays(): void {
    for (const host of this.hosts.values()) {
      this.renderDetectedFields(host);
      this.renderPageOverlays(host);
    }
  }

  private async ensureRendered(host: PageHost, force = false): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    const buf = doc.sourceDocs[host.pageSpec.docId];
    if (!buf) return;

    if (!host.sizeResolved) {
      host.sizeResolved = true;
      const size = await getPageSize(
        host.pageSpec.docId,
        buf,
        host.pageSpec.sourcePageIndex,
        host.pageSpec.rotation
      ).catch(() => null);
      if (!this.isNearViewport(host, 450)) {
        host.sizeResolved = false;
        return;
      }
      if (size && (Math.abs(size.width - host.baseWidth) > 0.5 || Math.abs(size.height - host.baseHeight) > 0.5)) {
        host.baseWidth = size.width;
        host.baseHeight = size.height;
        host.wrapper.style.width = `${size.width * store.zoom}px`;
        host.wrapper.style.height = `${size.height * store.zoom}px`;
      }
    }

    if (force || Math.abs(host.renderedScale - store.zoom) > 0.005) {
      if (!force && !this.isNearViewport(host, 450)) return;
      host.renderedScale = store.zoom;
      await renderPageToCanvas(
        host.canvas,
        host.pageSpec.docId,
        buf,
        host.pageSpec.sourcePageIndex,
        host.pageSpec.rotation,
        store.zoom
      ).catch(() => {});
    }

    if (!host.formLoaded) {
      host.formLoaded = true;
      const fields = await extractFormFields(
        host.pageSpec.docId,
        buf,
        host.pageSpec.sourcePageIndex,
        host.pageSpec.rotation
      ).catch(() => [] as FormFieldInfo[]);
      this.renderFormFields(host, fields);

      const detected = await extractDetectedFields(
        host.pageSpec.docId,
        buf,
        host.pageSpec.sourcePageIndex,
        host.pageSpec.rotation,
        fields
      ).catch(() => [] as DetectedField[]);
      host.detectedFields = detected;
      host.detectedOverlayIds = new Set(detected.map((d) => `${host.pageSpec.id}__${d.id}`));
      this.renderDetectedFields(host);
      this.renderPageOverlays(host);
    }
  }

  private syncFormScales(host: PageHost): void {
    const scaleRatio = (host.baseHeight / 792) * store.zoom;
    host.formLayer.querySelectorAll<HTMLElement>('[data-form-height]').forEach((el) => {
      const normH = Number(el.dataset.formHeight) || 0.03;
      const isMulti = el.dataset.formMulti === '1';
      const pxH = normH * host.baseHeight * store.zoom;
      const targetPt = isMulti ? 10.5 : 11;
      const fontSize = Math.max(7.5, Math.min(pxH * 0.62, targetPt * scaleRatio));
      el.style.fontSize = `${fontSize.toFixed(1)}px`;
    });
  }

  private syncDetectedScales(host: PageHost): void {
    const scaleRatio = (host.baseHeight / 792) * store.zoom;
    host.detectedLayer.querySelectorAll<HTMLElement>('[data-base-font]').forEach((el) => {
      const baseFont = Number(el.dataset.baseFont) || 12;
      el.style.fontSize = `${Math.max(6, baseFont * scaleRatio).toFixed(1)}px`;
    });
  }

  private renderDetectedFields(host: PageHost): void {
    const doc = store.doc;
    if (!doc) return;

    // Don't rebuild while actively typing inside an input/textarea on this page (but DO rebuild for checkbox clicks!)
    const active = document.activeElement as HTMLElement | null;
    if (
      active &&
      host.detectedLayer.contains(active) &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    ) {
      return;
    }

    host.detectedLayer.innerHTML = '';
    if (!store.detectFields || host.detectedFields.length === 0) return;

    const scaleRatio = (host.baseHeight / 792) * store.zoom;

    for (const field of host.detectedFields) {
      const overlayId = `${host.pageSpec.id}__${field.id}`;
      const existing = doc.overlays.find((o) => o.id === overlayId);

      const wrap = document.createElement('div');
      wrap.className = 'detected-field-wrap';
      wrap.style.left = `${field.x * 100}%`;
      wrap.style.top = `${field.y * 100}%`;
      wrap.style.width = `${field.w * 100}%`;
      wrap.style.height = `${field.h * 100}%`;

      if (field.kind === 'checkbox') {
        const checked = existing?.type === 'check';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `detected-checkbox${checked ? ' is-checked' : ''}`;
        btn.setAttribute('aria-label', 'Detected checkbox');
        btn.setAttribute('aria-pressed', String(checked));
        if (checked) {
          btn.innerHTML = `<svg viewBox="0 0 24 24"><polyline points="4 13 10 19 20 5" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        }
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          store.snapshotForDrag();
          const nowChecked = !doc.overlays.some((o) => o.id === overlayId);
          if (nowChecked) {
            store.setOverlayById(
              {
                id: overlayId,
                pageId: host.pageSpec.id,
                type: 'check',
                x: field.x,
                y: field.y,
                w: field.w,
                h: field.h,
                symbol: 'check',
                color: '#111827',
              },
              overlayId
            );
          } else {
            store.setOverlayById(null, overlayId);
          }
          this.renderDetectedFields(host);
        });
        wrap.appendChild(btn);
      } else {
        const val = existing?.type === 'text' ? existing.text : '';
        const input = field.kind === 'textarea'
          ? document.createElement('textarea')
          : document.createElement('input');
        if (input instanceof HTMLInputElement) {
          input.type = 'text';
        }
        input.className = `detected-input${field.kind === 'textarea' ? ' is-multiline' : ''}${val ? ' is-filled' : ''}`;
        input.value = val;
        input.placeholder = field.placeholder ?? '';
        input.spellcheck = false;
        input.dataset.baseFont = String(field.fontSize);
        input.style.fontSize = `${Math.max(6, field.fontSize * scaleRatio).toFixed(1)}px`;

        let snapshotted = false;
        input.addEventListener('focus', () => {
          snapshotted = false;
          store.selectOverlay(null);
        });
        input.addEventListener('input', () => {
          if (!snapshotted) {
            store.snapshotForDrag();
            snapshotted = true;
          }
          const text = input.value;
          input.classList.toggle('is-filled', Boolean(text.trim()));
          if (!text.trim()) {
            store.setOverlayById(null, overlayId);
          } else {
            store.setOverlayById(
              {
                id: overlayId,
                pageId: host.pageSpec.id,
                type: 'text',
                x: field.x,
                y: field.y,
                w: field.w,
                h: field.h,
                text,
                fontSize: field.fontSize,
                color: '#111827',
                fontWeight: 'normal',
              },
              overlayId
            );
          }
        });
        wrap.appendChild(input);
      }

      host.detectedLayer.appendChild(wrap);
    }
  }

  private renderFormFields(host: PageHost, fields: FormFieldInfo[]): void {
    host.formLayer.innerHTML = '';
    const doc = store.doc;
    if (!doc || fields.length === 0) return;

    for (const field of fields) {
      const stored = doc.formValues[field.name];
      const currentVal = stored !== undefined ? stored : field.defaultValue;

      const wrap = document.createElement('div');
      wrap.className = 'form-field-wrap';
      wrap.style.left = `${field.x * 100}%`;
      wrap.style.top = `${field.y * 100}%`;
      wrap.style.width = `${field.w * 100}%`;
      wrap.style.height = `${field.h * 100}%`;

      if (field.checkBox) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'pdf-form-checkbox';
        input.dataset.fieldName = field.name;
        input.dataset.defaultChecked = field.defaultValue ? '1' : '0';
        input.checked = Boolean(currentVal);
        input.title = field.name;
        input.addEventListener('change', () => {
          store.setFormValue(field.name, input.checked);
        });
        wrap.appendChild(input);
      } else if (field.radioButton) {
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = `pdf_radio_${field.name}`;
        input.className = 'pdf-form-radio';
        input.dataset.fieldName = field.name;
        input.dataset.exportValue = field.exportValue ?? '';
        input.dataset.defaultChecked = field.defaultValue === field.exportValue ? '1' : '0';
        input.checked = currentVal === field.exportValue;
        input.addEventListener('change', () => {
          if (input.checked && field.exportValue) {
            store.setFormValue(field.name, field.exportValue);
          }
        });
        wrap.appendChild(input);
      } else if (field.fieldType === 'Ch' && field.options && field.options.length > 0) {
        const select = document.createElement('select');
        select.className = 'pdf-form-input pdf-form-select';
        select.dataset.fieldName = field.name;
        select.dataset.defaultValue = String(field.defaultValue ?? '');
        select.dataset.formHeight = String(field.h);
        for (const opt of field.options) {
          const o = document.createElement('option');
          o.value = opt.exportValue;
          o.textContent = opt.displayValue;
          if (String(currentVal) === opt.exportValue) o.selected = true;
          select.appendChild(o);
        }
        select.addEventListener('change', () => {
          store.setFormValue(field.name, select.value);
        });
        wrap.appendChild(select);
      } else if (field.multiLine) {
        const ta = document.createElement('textarea');
        ta.className = 'pdf-form-input pdf-form-textarea';
        ta.dataset.fieldName = field.name;
        ta.dataset.defaultValue = String(field.defaultValue ?? '');
        ta.dataset.formHeight = String(field.h);
        ta.dataset.formMulti = '1';
        ta.value = String(currentVal ?? '');
        ta.placeholder = '';
        ta.addEventListener('input', () => {
          store.setFormValue(field.name, ta.value);
        });
        wrap.appendChild(ta);
      } else {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'pdf-form-input';
        input.dataset.fieldName = field.name;
        input.dataset.defaultValue = String(field.defaultValue ?? '');
        input.dataset.formHeight = String(field.h);
        input.value = String(currentVal ?? '');
        input.addEventListener('input', () => {
          store.setFormValue(field.name, input.value);
        });
        wrap.appendChild(input);
      }

      host.formLayer.appendChild(wrap);
    }

    this.syncFormScales(host);
  }

  private bindPageInteractions(host: PageHost): void {
    host.wrapper.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;

      // Let native form inputs and overlay handles handle themselves when in select mode
      if (store.tool === 'select') {
        if (!target.closest('.overlay-item') && !target.closest('.overlay-pill')) {
          store.selectOverlay(null);
        }
        return;
      }

      // Prevent stealing focus from overlay edits
      if (target.closest('.overlay-pill')) return;

      const rect = host.wrapper.getBoundingClientRect();
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      const pageId = host.pageSpec.id;

      if (store.tool === 'text') {
        e.preventDefault();
        const item: TextOverlay = {
          id: uid('ov'),
          pageId,
          type: 'text',
          x: Math.min(0.75, nx),
          y: Math.max(0, ny - 0.014),
          w: 0.24,
          h: 0.04,
          text: '',
          fontSize: 13,
          color: '#111827',
          fontWeight: 'normal',
        };
        store.addOverlay(item, true);
        store.setTool('select');
        const el = host.overlayLayer.querySelector<HTMLElement>(`[data-overlay-id="${item.id}"] .overlay-text-edit`);
        if (el) {
          el.contentEditable = 'true';
          el.classList.add('is-editing');
          el.focus();
        }
        return;
      }

      if (store.tool === 'date') {
        e.preventDefault();
        const today = new Date().toLocaleDateString(undefined, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        });
        const item: TextOverlay = {
          id: uid('ov'),
          pageId,
          type: 'text',
          x: Math.min(0.8, nx),
          y: Math.max(0, ny - 0.014),
          w: 0.18,
          h: 0.036,
          text: today,
          fontSize: 13,
          color: '#111827',
          fontWeight: 'normal',
        };
        store.addOverlay(item, true);
        store.setTool('select');
        return;
      }

      if (store.tool === 'check') {
        e.preventDefault();
        const sizeW = 0.032;
        const sizeH = sizeW * (host.baseWidth / host.baseHeight);
        store.addOverlay(
          {
            id: uid('ov'),
            pageId,
            type: 'check',
            x: Math.max(0, Math.min(1 - sizeW, nx - sizeW / 2)),
            y: Math.max(0, Math.min(1 - sizeH, ny - sizeH / 2)),
            w: sizeW,
            h: sizeH,
            symbol: 'check',
            color: '#111827',
          },
          true
        );
        return;
      }

      if (store.tool === 'signature') {
        e.preventDefault();
        const sigUrl = store.activeSignatureDataUrl;
        if (!sigUrl) {
          this.onNeedSignature();
          return;
        }
        const img = new Image();
        img.onload = () => {
          const w = 0.24;
          const aspect = img.height / Math.max(1, img.width);
          const h = Math.min(0.22, w * aspect * (host.baseWidth / host.baseHeight));
          store.addOverlay(
            {
              id: uid('ov'),
              pageId,
              type: 'signature',
              x: Math.max(0, Math.min(1 - w, nx - w / 2)),
              y: Math.max(0, Math.min(1 - h, ny - h / 2)),
              w,
              h,
              dataUrl: sigUrl,
            },
            true
          );
          store.setTool('select');
        };
        img.src = sigUrl;
        return;
      }

      if (store.tool === 'highlight' || store.tool === 'whiteout') {
        e.preventDefault();
        const toolKind = store.tool;
        this.startBoxDraw(host, e, rect, (box) => {
          if (box.w < 0.01 && box.h < 0.008) return;
          if (toolKind === 'highlight') {
            store.addOverlay(
              {
                id: uid('ov'),
                pageId,
                type: 'highlight',
                ...box,
                color: '#fde047',
                opacity: 0.36,
              },
              true
            );
          } else {
            store.addOverlay(
              {
                id: uid('ov'),
                pageId,
                type: 'whiteout',
                ...box,
                color: '#ffffff',
              },
              true
            );
          }
        });
        return;
      }

      if (store.tool === 'ink') {
        e.preventDefault();
        this.startInkDraw(host, e, rect);
      }
    });
  }

  private startBoxDraw(
    host: PageHost,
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

  private startInkDraw(host: PageHost, startEvent: PointerEvent, rect: DOMRect): void {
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

  private renderPageOverlays(host: PageHost): void {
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
        const pxSize = ov.fontSize * (host.baseHeight / 792) * store.zoom;
        editor.style.fontSize = `${pxSize}px`;
        editor.style.color = ov.color;
        editor.style.fontWeight = ov.fontWeight;
        editor.addEventListener('pointerdown', (e) => {
          if (editor.isContentEditable) e.stopPropagation();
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
            this.renderPageOverlays(host);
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
            this.renderPageOverlays(host);
          } else if (wasSelected && ov.type === 'text') {
            const ed = el.querySelector<HTMLElement>('.overlay-text-edit');
            if (ed) {
              ed.contentEditable = 'true';
              ed.classList.add('is-editing');
              ed.focus();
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
        const pill = this.buildSelectionPill(ov, el);
        el.appendChild(handle);
        el.appendChild(pill);
        host.overlayLayer.appendChild(el);
        this.clampPillIntoView(pill);
      } else {
        host.overlayLayer.appendChild(el);
      }
    }
  }

  private clampPillIntoView(pill: HTMLDivElement): void {
    const viewRect = this.el.getBoundingClientRect();
    if (viewRect.width === 0) return;
    const pad = 10;
    let pRect = pill.getBoundingClientRect();
    if (pRect.top < viewRect.top + 8 && !pill.classList.contains('is-below')) {
      pill.classList.add('is-below');
      pRect = pill.getBoundingClientRect();
    }
    let shift = 0;
    if (pRect.left < viewRect.left + pad) {
      shift = viewRect.left + pad - pRect.left;
    } else if (pRect.right > viewRect.right - pad) {
      shift = viewRect.right - pad - pRect.right;
    }
    if (Math.abs(shift) > 0.5) {
      pill.style.transform = `translateX(calc(-50% + ${Math.round(shift)}px))`;
    }
  }

  private buildSelectionPill(ov: OverlayItem, hostEl: HTMLElement): HTMLDivElement {
    const pill = document.createElement('div');
    pill.className = `overlay-pill${ov.y < 0.09 ? ' is-below' : ''}`;
    pill.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
    });

    const commitEditingText = () => {
      const ed = hostEl.querySelector<HTMLElement>('.overlay-text-edit');
      if (ed && ed.isContentEditable) {
        ed.contentEditable = 'false';
        ed.classList.remove('is-editing');
        ed.blur();
      }
    };

    if (ov.type === 'text') {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'pill-btn';
      edit.title = 'Edit text';
      edit.innerHTML = iconSvg('pencil', 13);
      edit.addEventListener('click', () => {
        const ed = hostEl.querySelector<HTMLElement>('.overlay-text-edit');
        if (ed) {
          ed.contentEditable = 'true';
          ed.classList.add('is-editing');
          ed.focus();
        }
      });
      const dec = this.pillBtn('A-', 'Smaller font', () => {
        commitEditingText();
        store.updateOverlay(ov.id, { fontSize: Math.max(8, ov.fontSize - 2) }, true);
      });
      const inc = this.pillBtn('A+', 'Larger font', () => {
        commitEditingText();
        store.updateOverlay(ov.id, { fontSize: Math.min(48, ov.fontSize + 2) }, true);
      });
      const bold = this.pillBtn('B', 'Toggle bold', () => {
        commitEditingText();
        store.updateOverlay(ov.id, { fontWeight: ov.fontWeight === 'bold' ? 'normal' : 'bold' }, true);
      });
      if (ov.fontWeight === 'bold') bold.classList.add('is-active');
      pill.append(edit, dec, inc, bold);

      for (const c of TEXT_COLORS) {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = `pill-dot${ov.color === c ? ' is-active' : ''}`;
        dot.style.background = c;
        dot.addEventListener('click', () => {
          commitEditingText();
          store.updateOverlay(ov.id, { color: c }, true);
        });
        pill.appendChild(dot);
      }
    } else if (ov.type === 'highlight') {
      for (const c of HIGHLIGHT_COLORS) {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = `pill-dot${ov.color === c ? ' is-active' : ''}`;
        dot.style.background = c;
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
        const b = this.pillBtn(label, sym, () => store.updateOverlay(ov.id, { symbol: sym }, true));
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
      commitEditingText();
      store.duplicateSelectedOverlay();
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'pill-btn is-danger';
    del.title = 'Delete';
    del.innerHTML = iconSvg('trash', 13);
    del.addEventListener('click', () => {
      commitEditingText();
      store.deleteOverlay(ov.id);
    });

    pill.append(dup, del);
    return pill;
  }

  private pillBtn(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill-btn';
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }
}
