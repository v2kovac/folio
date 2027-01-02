import { saveDocViewState, store, uid } from '../state';
import { hasSourceDoc } from '../storage';
import {
  cancelPageRender,
  extractDetectedFields,
  extractFormFields,
  extractLinks,
  getAllPageSizes,
  getPageSize,
  hasActiveViewerRenders,
  loadPdfDocument,
  renderPageToCanvas,
  renderTextLayer,
} from '../pdf/renderer';
import { resolvePageMatchRects, type SearchMatch } from '../pdf/search';
import type { DetectedField, FormFieldInfo, PageSpec, PdfLinkInfo, Rotation, SavedViewState, TextOverlay } from '../types';
import {
  clampPillIntoView,
  renderPageOverlays as renderPageOverlaysImpl,
  startBoxDraw,
  startInkDraw,
  type OverlayEditorContext,
} from './overlayEditor';

interface PageHost {
  index: number;
  pageSpec: PageSpec;
  wrapper: HTMLDivElement | null;
  canvas: HTMLCanvasElement | null;
  pendingCanvas: HTMLCanvasElement | null;
  pendingScale: number;
  cropCanvas: HTMLCanvasElement | null;
  pendingCropCanvas: HTMLCanvasElement | null;
  cropScale: number;
  cropRect: { x: number; y: number; w: number; h: number } | null;
  stage: HTMLDivElement | null;
  textLayer: HTMLDivElement | null;
  linkLayer: HTMLDivElement | null;
  searchLayer: HTMLDivElement | null;
  formLayer: HTMLDivElement | null;
  detectedLayer: HTMLDivElement | null;
  overlayLayer: HTMLDivElement | null;
  draftLayer: HTMLDivElement | null;
  renderedScale: number;
  baseWidth: number;
  baseHeight: number;
  sizeResolved: boolean;
  formLoaded: boolean;
  linksLoaded: boolean;
  textLoaded: boolean;
  cancelTextLayer: (() => void) | null;
  detectedFields: DetectedField[];
  detectedOverlayIds: Set<string>;
  searchPaintSig: string;
}

interface ReadyPageHost extends PageHost {
  wrapper: HTMLDivElement;
  stage: HTMLDivElement;
  textLayer: HTMLDivElement;
  linkLayer: HTMLDivElement;
  searchLayer: HTMLDivElement;
  formLayer: HTMLDivElement;
  detectedLayer: HTMLDivElement;
  overlayLayer: HTMLDivElement;
  draftLayer: HTMLDivElement;
}

export class DocumentViewer {
  stageEl: HTMLDivElement;
  el: HTMLDivElement;
  private backdropEl: HTMLDivElement;
  private backdropTrackEl: HTMLDivElement;
  private backdropLayoutSig = '';
  private stack: HTMLDivElement;
  private windowEl: HTMLDivElement;
  private pinchOverlayEl: HTMLDivElement;
  private hosts = new Map<string, PageHost>();
  private hostList: PageHost[] = [];
  private baseTops: Float64Array = new Float64Array(0);
  private totalBaseHeight = 0;
  private uniformPageBaseH = 0;
  private refWidth = 612;
  private currentZoom = 1;
  private mountedStart = 0;
  private mountedEnd = -1;
  private renderedHosts = new Set<PageHost>();
  private mountedStages = new Set<PageHost>();
  private previewCache = new Map<string, { canvas: HTMLCanvasElement; scale: number; bytes: number }>();
  private previewCacheBytes = 0;
  private lastCacheDocId: string | null = null;
  private pageBadgeEl: HTMLDivElement;
  private pageBadgeBtn: HTMLButtonElement;
  private pageBadgeForm: HTMLFormElement;
  private pageBadgeInput: HTMLInputElement;
  private pageBadgeTotalEl: HTMLSpanElement;
  private pageBadgeEditing = false;
  private pageBadgeInitialValue = '';
  private pageBadgeTimer: number | null = null;
  private onNeedSignature: () => void;
  private onPageRendered: ((docId: string, sourcePageIndex: number, rotation: Rotation, canvas: HTMLCanvasElement) => void) | null = null;
  private onScrollSettled: (() => void) | null = null;
  private onLiveZoom: ((zoom: number) => void) | null = null;
  private rebuildToken = 0;
  private zoomSessionToken = 0;
  private scrollRenderTimer: number | null = null;
  private viewSaveTimer: number | null = null;
  private zoomRenderTimer: number | null = null;
  private lastScrollRenderAt = 0;
  private scrollDir: 1 | -1 = 1;
  private backgroundPausedUntil = 0;
  private scrubPausedUntil = 0;
  private fastScrubUntil = 0;
  private gpuZoomActive = false;
  private lastUserScrollAt = 0;
  private suppressScrollBadgeUntil = 0;
  private suppressZoomScrollUntil = 0;
  private zoomOutClampGuardUntil = 0;
  private expectedZoomScrollTop = -1;
  private nextZoomMode: 'immediate' | 'discrete' | 'continuous' = 'discrete';
  private searchMatchesByPage = new Map<string, Array<{ matchIdx: number; match: SearchMatch }>>();
  private activeSearchIndex = -1;
  private searchRenderToken = 0;
  private pendingZoomAnchor: {
    startClientX: number;
    startClientY: number;
    endClientX: number;
    endClientY: number;
    host?: PageHost;
    relX?: number;
    relY?: number;
  } | null = null;

  constructor(onNeedSignature: () => void) {
    this.onNeedSignature = onNeedSignature;

    this.stageEl = document.createElement('div');
    this.stageEl.className = 'viewer-stage';
    this.backdropEl = document.createElement('div');
    this.backdropEl.className = 'viewer-backdrop';
    this.backdropEl.hidden = true;
    this.backdropTrackEl = document.createElement('div');
    this.backdropTrackEl.className = 'viewer-backdrop-track';
    this.backdropEl.appendChild(this.backdropTrackEl);

    this.el = document.createElement('div');
    this.el.className = 'viewer-scroll';
    this.stack = document.createElement('div');
    this.stack.className = 'viewer-stack';
    this.windowEl = document.createElement('div');
    this.windowEl.className = 'viewer-window';
    this.stack.appendChild(this.windowEl);
    this.el.appendChild(this.stack);
    this.stageEl.append(this.backdropEl, this.el);

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        this.updateBackdrop();
      });
      ro.observe(this.el);
    }

    this.pinchOverlayEl = document.createElement('div');
    this.pinchOverlayEl.className = 'pinch-sharpen-layer';
    this.pinchOverlayEl.hidden = true;
    this.el.appendChild(this.pinchOverlayEl);

    this.pageBadgeEl = document.createElement('div');
    this.pageBadgeEl.className = 'scroll-page-badge';
    this.pageBadgeEl.innerHTML = `
      <button type="button" class="scroll-page-btn" title="Click to jump to a page (G)" aria-label="Go to page"></button>
      <form class="scroll-page-form" hidden>
        <span class="scroll-page-prefix">Page</span>
        <input class="scroll-page-input" type="text" enterkeyhint="go" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" aria-label="Page number" />
        <span class="scroll-page-total"></span>
        <button type="submit" class="scroll-page-go" title="Jump to page" aria-label="Jump to page">→</button>
      </form>
    `;
    this.pageBadgeBtn = this.pageBadgeEl.querySelector('.scroll-page-btn')!;
    this.pageBadgeForm = this.pageBadgeEl.querySelector('.scroll-page-form')!;
    this.pageBadgeInput = this.pageBadgeEl.querySelector('.scroll-page-input')!;
    this.pageBadgeTotalEl = this.pageBadgeEl.querySelector('.scroll-page-total')!;

    this.pageBadgeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openGoToPage();
    });
    this.pageBadgeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this.commitGoToPage();
    });
    this.pageBadgeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        this.commitGoToPage();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeGoToPage();
      }
    });
    this.pageBadgeInput.addEventListener('blur', () => {
      // Allow clicking the submit button before handling blur; if the user typed a new page number
      // and tapped iOS's keyboard Done / checkmark (✓) button (which blurs without firing Enter), commit the jump!
      window.setTimeout(() => {
        if (!this.pageBadgeEditing || this.pageBadgeForm.contains(document.activeElement)) return;
        const raw = this.pageBadgeInput.value.replace(/[^\d]/g, '');
        if (raw && raw !== this.pageBadgeInitialValue) {
          this.commitGoToPage();
        } else {
          this.closeGoToPage();
        }
      }, 90);
    });
    this.el.appendChild(this.pageBadgeEl);

    this.el.addEventListener(
      'pointerdown',
      (e) => {
        const targetEl = e.target as HTMLElement | null;
        // Clicking/tapping off any active text box or form input exits typing mode immediately (crucial on mobile & desktop)
        const active = document.activeElement as HTMLElement | null;
        if (
          active &&
          active !== document.body &&
          (active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.tagName === 'SELECT' ||
            active.isContentEditable)
        ) {
          const insideActive = targetEl ? active.contains(targetEl) : false;
          const insidePill = Boolean(targetEl?.closest('.overlay-pill'));
          const insideBadge = Boolean(targetEl?.closest('.scroll-page-badge'));
          if (!insideActive && !insidePill && !insideBadge) {
            active.blur();
          }
        }
      },
      { capture: true }
    );

    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el || e.target === this.stack || e.target === this.windowEl) {
        store.selectOverlay(null);
      }
    });

    this.bindStackInteractions();
    this.bindTouchZoom();

    let lastScrollY = 0;
    let scrollHandledThisFrame = false;
    const recoverAsyncZoomOutClamp = (now: number): boolean => {
      if (now >= this.zoomOutClampGuardUntil || this.gpuZoomActive || this.expectedZoomScrollTop < 0) return false;
      const maxScroll = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
      if (maxScroll > 400 && this.el.scrollTop >= maxScroll - 60 && this.expectedZoomScrollTop < maxScroll - 250) {
        const expected = this.expectedZoomScrollTop;
        this.suppressZoomScrollUntil = Math.max(this.suppressZoomScrollUntil, now + 90);
        this.el.scrollTop = expected;
        this.updateBackdrop();
        this.syncWindow(false, expected, store.zoom);
        this.syncActivePageFromScroll();
        lastScrollY = expected;
        return true;
      }
      return false;
    };
    const handleScrollFrame = () => {
      const now = performance.now();
      if (recoverAsyncZoomOutClamp(now)) return;
      const curY = this.el.scrollTop;
      // Programmatic scroll-anchoring from syncZoom() must never trigger intermediate-zoom scroll renders!
      if (now < this.suppressZoomScrollUntil && Math.abs(curY - this.expectedZoomScrollTop) <= 2) {
        lastScrollY = curY;
        return;
      }
      const deltaY = curY - lastScrollY;
      const velocity = Math.abs(deltaY);
      if (deltaY !== 0) this.scrollDir = deltaY > 0 ? 1 : -1;
      lastScrollY = curY;
      this.updateBackdrop();
      this.syncWindow();
      this.cancelOffscreenPendingRenders();
      // Chrome PDF viewer style scrub: ONLY pause mid-flight renders on true multi-page scrollbar jumps
      // (never normal finger flicks!), leaving the worker 100% idle so landing renders immediately.
      const isFastScrub = velocity > Math.max(480, this.el.clientHeight * 1.35);
      if (isFastScrub) {
        this.scrubPausedUntil = now + 180;
        this.fastScrubUntil = now + 35;
      } else if (now >= this.fastScrubUntil) {
        // Queue main-viewport renders BEFORE syncActivePageFromScroll() triggers sidebar thumbnails!
        if (!hasActiveViewerRenders() || now - this.lastScrollRenderAt >= 24) {
          this.lastScrollRenderAt = now;
          this.renderVisiblePages(false);
        }
      }
      this.syncActivePageFromScroll();
      if (performance.now() >= this.suppressScrollBadgeUntil) {
        this.showScrollPageBadge();
      }
    };

    this.el.addEventListener(
      'scroll',
      () => {
        const nowEvt = performance.now();
        if (recoverAsyncZoomOutClamp(nowEvt)) return;
        if (nowEvt < this.suppressZoomScrollUntil && Math.abs(this.el.scrollTop - this.expectedZoomScrollTop) <= 2) {
          lastScrollY = this.el.scrollTop;
          return;
        }
        if (nowEvt >= this.suppressScrollBadgeUntil) {
          this.lastUserScrollAt = nowEvt;
        }
        // Run immediately on the first scroll event of the frame (0ms lag instead of waiting a whole extra rAF!),
        // and coalesce any duplicate same-frame scroll events into the next animation frame.
        if (!scrollHandledThisFrame) {
          scrollHandledThisFrame = true;
          handleScrollFrame();
          requestAnimationFrame(() => {
            scrollHandledThisFrame = false;
            if (this.el.scrollTop !== lastScrollY) {
              handleScrollFrame();
            }
          });
        }
        if (this.scrollRenderTimer !== null) window.clearTimeout(this.scrollRenderTimer);
        this.scrollRenderTimer = window.setTimeout(() => {
          this.scrollRenderTimer = null;
          this.scrubPausedUntil = 0;
          this.fastScrubUntil = 0;
          this.lastScrollRenderAt = performance.now();
          this.updateBackdrop();
          this.syncWindow();
          this.cancelOffscreenPendingRenders();
          this.renderVisiblePages(true);
          this.scheduleSaveViewState();
          this.onScrollSettled?.();
        }, 30);
      },
      { passive: true }
    );
  }

  setOnPageRendered(fn: (docId: string, sourcePageIndex: number, rotation: Rotation, canvas: HTMLCanvasElement) => void): void {
    this.onPageRendered = fn;
  }

  setOnScrollSettled(fn: () => void): void {
    this.onScrollSettled = fn;
  }

  setOnLiveZoom(fn: (zoom: number) => void): void {
    this.onLiveZoom = fn;
  }

  /** Lazily allocate the 9 DOM nodes for a page ONLY when it enters the ~8-12 page mounted window (0ms upfront on 4,000p books!). */
  private ensureHostDom(host: PageHost): ReadyPageHost {
    if (host.wrapper && host.stage) return host as ReadyPageHost;
    const wrapper = document.createElement('div');
    wrapper.className = 'pdf-page';
    wrapper.dataset.pageId = host.pageSpec.id;
    wrapper.dataset.pageIndex = String(host.index);

    const stage = document.createElement('div');
    stage.className = 'pdf-stage';
    stage.style.width = `${host.baseWidth}px`;
    stage.style.height = `${host.baseHeight}px`;

    const textLayer = document.createElement('div');
    textLayer.className = 'pdf-text-layer';

    const linkLayer = document.createElement('div');
    linkLayer.className = 'pdf-link-layer';

    const searchLayer = document.createElement('div');
    searchLayer.className = 'pdf-search-layer';

    const formLayer = document.createElement('div');
    formLayer.className = 'pdf-form-layer';

    const detectedLayer = document.createElement('div');
    detectedLayer.className = 'pdf-detected-layer';

    const overlayLayer = document.createElement('div');
    overlayLayer.className = 'pdf-overlay-layer';

    const draftLayer = document.createElement('div');
    draftLayer.className = 'pdf-draft-layer';

    stage.append(textLayer, linkLayer, searchLayer, formLayer, detectedLayer, overlayLayer, draftLayer);

    host.wrapper = wrapper;
    host.stage = stage;
    host.textLayer = textLayer;
    host.linkLayer = linkLayer;
    host.searchLayer = searchLayer;
    host.formLayer = formLayer;
    host.detectedLayer = detectedLayer;
    host.overlayLayer = overlayLayer;
    host.draftLayer = draftLayer;
    return host as ReadyPageHost;
  }

  private showScrollPageBadge(durationMs = 1500): void {
    const total = this.hostList.length;
    if (total <= 3 && !this.pageBadgeEditing) return;
    if (this.pageBadgeEditing) return;
    this.pageBadgeBtn.textContent = `Page ${store.currentPageIndex + 1} of ${total}`;
    this.pageBadgeEl.classList.add('is-visible');
    if (this.pageBadgeTimer !== null) window.clearTimeout(this.pageBadgeTimer);
    this.pageBadgeTimer = window.setTimeout(() => {
      this.pageBadgeTimer = null;
      if (!this.pageBadgeEditing) {
        this.pageBadgeEl.classList.remove('is-visible');
      }
    }, durationMs);
  }

  openGoToPage(): void {
    const total = this.hostList.length;
    if (total <= 1) return;
    if (this.pageBadgeTimer !== null) {
      window.clearTimeout(this.pageBadgeTimer);
      this.pageBadgeTimer = null;
    }
    this.pageBadgeEditing = true;
    this.pageBadgeBtn.hidden = true;
    this.pageBadgeForm.hidden = false;
    this.pageBadgeTotalEl.textContent = `of ${total}`;
    this.pageBadgeInitialValue = String(store.currentPageIndex + 1);
    this.pageBadgeInput.value = this.pageBadgeInitialValue;
    this.pageBadgeInput.size = Math.max(2, String(total).length);
    this.pageBadgeEl.classList.add('is-visible', 'is-editing');
    this.pageBadgeInput.focus({ preventScroll: true });
    this.pageBadgeInput.select();
  }

  private commitGoToPage(): void {
    const total = this.hostList.length;
    const raw = this.pageBadgeInput.value.replace(/[^\d]/g, '');
    const parsed = parseInt(raw, 10);
    this.closeGoToPage();
    if (!Number.isNaN(parsed) && total > 0) {
      const clamped = Math.max(1, Math.min(total, parsed));
      this.scrollToPage(clamped - 1);
      this.showScrollPageBadge(1200);
    }
  }

  closeGoToPage(): void {
    if (!this.pageBadgeEditing) return;
    this.pageBadgeEditing = false;
    this.pageBadgeInput.blur();
    this.pageBadgeForm.hidden = true;
    this.pageBadgeBtn.hidden = false;
    this.pageBadgeEl.classList.remove('is-editing');
    const total = this.hostList.length;
    if (total > 3) {
      this.pageBadgeBtn.textContent = `Page ${store.currentPageIndex + 1} of ${total}`;
      this.showScrollPageBadge(900);
    } else {
      this.pageBadgeEl.classList.remove('is-visible');
    }
  }

  private getPreviewCacheKey(host: PageHost): string {
    return `${host.pageSpec.docId}:${host.pageSpec.sourcePageIndex}:${host.pageSpec.rotation}`;
  }

  private clearPreviewCache(): void {
    for (const entry of this.previewCache.values()) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
    this.previewCache.clear();
    this.previewCacheBytes = 0;
  }

  private stashPreviewCache(host: PageHost, srcCanvas: HTMLCanvasElement): void {
    if (srcCanvas.width < 10 || srcCanvas.height < 10) return;
    const key = this.getPreviewCacheKey(host);
    // Keep cached pages crisp so scrolling up/down across recent pages is instant with zero fuzzy->sharp snap
    const maxW = window.innerWidth <= 768 ? 520 : 1000;
    const w = Math.min(srcCanvas.width, maxW);
    const h = Math.max(1, Math.round(srcCanvas.height * (w / srcCanvas.width)));
    const existing = this.previewCache.get(key);
    let thumb: HTMLCanvasElement;
    if (existing) {
      this.previewCacheBytes = Math.max(0, this.previewCacheBytes - existing.bytes);
      this.previewCache.delete(key);
      thumb = existing.canvas;
    } else {
      thumb = document.createElement('canvas');
    }
    if (thumb.width !== w || thumb.height !== h) {
      thumb.width = w;
      thumb.height = h;
    }
    const ctx = thumb.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.drawImage(srcCanvas, 0, 0, w, h);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = w / Math.max(1, host.baseWidth * dpr);
    const bytes = w * h * 4;
    this.previewCache.set(key, { canvas: thumb, scale, bytes });
    this.previewCacheBytes += bytes;

    // Generous byte safety ceiling (48MB mobile / 120MB desktop) alongside count cap:
    // normal letter/A4 pages never evict earlier, while giant 5000px-tall panoramas stay inside iOS GPU RAM limits.
    const isMobile = window.innerWidth <= 768;
    const maxEntries = isMobile ? 32 : 40;
    const maxBytes = isMobile ? 48 * 1024 * 1024 : 120 * 1024 * 1024;
    while (this.previewCache.size > 1 && (this.previewCache.size > maxEntries || this.previewCacheBytes > maxBytes)) {
      const oldestKey = this.previewCache.keys().next().value;
      if (oldestKey === undefined) break;
      const old = this.previewCache.get(oldestKey);
      if (old) {
        this.previewCacheBytes = Math.max(0, this.previewCacheBytes - old.bytes);
        old.canvas.width = 0;
        old.canvas.height = 0;
      }
      this.previewCache.delete(oldestKey);
    }
  }

  private paintFromPreviewCache(host: PageHost): boolean {
    if (host.canvas) return true;
    const key = this.getPreviewCacheKey(host);
    const entry = this.previewCache.get(key);
    if (!entry || entry.canvas.width < 10) return false;
    // Refresh LRU recency
    this.previewCache.delete(key);
    this.previewCache.set(key, entry);

    const ready = this.ensureHostDom(host);
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-canvas';
    canvas.width = entry.canvas.width;
    canvas.height = entry.canvas.height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return false;
    ctx.drawImage(entry.canvas, 0, 0);
    ready.wrapper.prepend(canvas);
    host.canvas = canvas;
    host.renderedScale = entry.scale;
    this.renderedHosts.add(host);
    return true;
  }

  /** Cancel pending renders ONLY once they fall outside the active lookahead window (never kill in-flight lookahead pages!). */
  private cancelOffscreenPendingRenders(): void {
    const keepMargin = this.getPreRenderMargin() + 240;
    for (const h of this.renderedHosts) {
      if (h.pendingCanvas && !this.isNearViewport(h, keepMargin)) {
        cancelPageRender(h.pendingCanvas);
        h.pendingCanvas.width = 0;
        h.pendingCanvas.height = 0;
        h.pendingCanvas.remove();
        h.pendingCanvas = null;
        h.pendingScale = 0;
        if (!h.canvas) this.renderedHosts.delete(h);
      }
    }
  }

  /** Pause off-screen buffer rendering & form/text background work while user is actively typing in Find. */
  pauseBackgroundWork(ms = 450): void {
    this.backgroundPausedUntil = Math.max(this.backgroundPausedUntil, performance.now() + ms);
    for (const h of this.renderedHosts) {
      if (h.pendingCanvas && !this.isNearViewport(h, 120)) {
        cancelPageRender(h.pendingCanvas);
        h.pendingCanvas.width = 0;
        h.pendingCanvas.height = 0;
        h.pendingCanvas.remove();
        h.pendingCanvas = null;
        h.pendingScale = 0;
        if (!h.canvas) this.renderedHosts.delete(h);
      }
    }
  }

  private isBackgroundPaused(): boolean {
    const now = performance.now();
    return (
      now < this.backgroundPausedUntil ||
      now < this.scrubPausedUntil ||
      (window.innerWidth <= 768 && store.sidebarOpen)
    );
  }

  private getStackPaddingTop(): number {
    return window.innerWidth <= 768 ? 12 : 28;
  }

  private getPageDisplayScale(host: PageHost): number {
    return this.refWidth / Math.max(1, host.baseWidth);
  }

  private getPageDisplayHeight(host: PageHost): number {
    return host.baseHeight * this.getPageDisplayScale(host);
  }

  private recomputeLayoutMetrics(fromIndex = 0): void {
    const n = this.hostList.length;
    if (this.baseTops.length !== n) {
      this.baseTops = new Float64Array(n);
      fromIndex = 0;
    }
    const start = Math.max(0, fromIndex);
    let y = start > 0 ? this.baseTops[start - 1] + this.getPageDisplayHeight(this.hostList[start - 1]) + 20 : 0;
    for (let i = start; i < n; i++) {
      this.baseTops[i] = y;
      y += this.getPageDisplayHeight(this.hostList[i]) + 20;
    }
    this.totalBaseHeight = n > 0 ? y - 20 : 0;
    // Compute the mode (most common) page display height so .viewer-stack paints a continuous 120fps
    // GPU white page track in virtualized voids EVEN when 1+ pages are rotated or landscape!
    // (.viewer-window has opaque var(--bg-canvas) so real mounted pages always show exact gaps.)
    if (n > 1) {
      const counts = new Map<number, { count: number; sum: number }>();
      let bestCount = 0;
      let bestHeight = 0;
      for (let i = 0; i < n; i++) {
        const h = this.getPageDisplayHeight(this.hostList[i]);
        if (h <= 10) continue;
        const bucket = Math.round(h / 2) * 2;
        const entry = counts.get(bucket);
        if (entry) {
          entry.count++;
          entry.sum += h;
          if (entry.count > bestCount) {
            bestCount = entry.count;
            bestHeight = entry.sum / entry.count;
          }
        } else {
          counts.set(bucket, { count: 1, sum: h });
          if (1 > bestCount) {
            bestCount = 1;
            bestHeight = h;
          }
        }
      }
      this.uniformPageBaseH = bestHeight > 10 ? bestHeight : 0;
    } else {
      this.uniformPageBaseH = 0;
    }
    this.updateBackdrop();
  }

  private updateBackdrop(zoom = store.zoom): void {
    const n = this.hostList.length;
    if (this.uniformPageBaseH <= 0 || n <= 1 || this.gpuZoomActive) {
      if (!this.backdropEl.hidden) this.backdropEl.hidden = true;
      return;
    }
    const clientW = this.el.clientWidth;
    const clientH = this.el.clientHeight;
    const totalDocH = this.totalBaseHeight * zoom;
    if (clientW <= 0 || clientH <= 0 || totalDocH <= clientH) {
      if (!this.backdropEl.hidden) this.backdropEl.hidden = true;
      return;
    }
    const scrollTop = this.el.scrollTop;
    const maxScroll = Math.max(0, this.el.scrollHeight - clientH);
    // Hide during iOS rubber-band overscroll past top/bottom document edges so white never peeks outside the book
    if (scrollTop < -1 || (maxScroll > 0 && scrollTop > maxScroll + 1)) {
      if (!this.backdropEl.hidden) this.backdropEl.hidden = true;
      return;
    }

    const padTop = this.getStackPaddingTop();
    const padX = window.innerWidth <= 768 ? 10 : 32;
    const pageW = this.refWidth * zoom;
    const pageH = this.uniformPageBaseH * zoom;
    const gap = 20 * zoom;
    const pitch = pageH + gap;
    if (pitch <= 4) {
      if (!this.backdropEl.hidden) this.backdropEl.hidden = true;
      return;
    }

    const availW = Math.max(0, clientW - padX * 2);
    const trackX = pageW <= availW ? (clientW - pageW) / 2 : padX - this.el.scrollLeft;
    const visLeft = Math.max(0, trackX);
    const visRight = Math.min(clientW, trackX + pageW);
    const visW = Math.max(0, visRight - visLeft);
    const clipTop = Math.max(0, Math.min(clientH, padTop - scrollTop));
    const clipBot = Math.max(clipTop, Math.min(clientH, padTop + totalDocH - scrollTop));
    const clipH = Math.max(0, clipBot - clipTop);

    if (visW < 2 || clipH < 2) {
      if (!this.backdropEl.hidden) this.backdropEl.hidden = true;
      return;
    }

    if (this.backdropEl.hidden) this.backdropEl.hidden = false;

    const layoutSig = `${visLeft.toFixed(1)}|${visW.toFixed(1)}|${clipTop.toFixed(1)}|${clipH.toFixed(1)}|${pageH.toFixed(2)}|${pitch.toFixed(2)}`;
    if (layoutSig !== this.backdropLayoutSig) {
      this.backdropLayoutSig = layoutSig;
      this.backdropEl.style.left = `${visLeft.toFixed(1)}px`;
      this.backdropEl.style.top = `${clipTop.toFixed(1)}px`;
      this.backdropEl.style.width = `${visW.toFixed(1)}px`;
      this.backdropEl.style.height = `${clipH.toFixed(1)}px`;
      this.backdropTrackEl.style.setProperty('--track-page-h', `${pageH.toFixed(2)}px`);
      this.backdropTrackEl.style.setProperty('--track-pitch', `${pitch.toFixed(2)}px`);
    }

    // Phase-lock repeating white pages + gaps to the actual page at scrollTop (stays sub-pixel exact even after rotated pages!)
    const anchorIdx = this.findHostIndexNearY(scrollTop + clipTop, zoom);
    const anchorTop = anchorIdx >= 0 ? this.getPageTop(anchorIdx, zoom) : padTop;
    const phase = (((scrollTop + clipTop - anchorTop) % pitch) + pitch) % pitch;
    this.backdropTrackEl.style.transform = `translate3d(0, ${(-phase).toFixed(2)}px, 0)`;
  }

  private getPageTop(index: number, zoom = store.zoom): number {
    return this.getStackPaddingTop() + (this.baseTops[index] ?? 0) * zoom;
  }

  private getPageHeight(index: number, zoom = store.zoom): number {
    const host = this.hostList[index];
    return (host ? this.getPageDisplayHeight(host) : 792) * zoom;
  }

  private applyHostZoom(host: PageHost, zoom: number): void {
    const ready = this.ensureHostDom(host);
    const effZoom = zoom * this.getPageDisplayScale(host);
    ready.wrapper.style.width = `${(this.refWidth * zoom).toFixed(2)}px`;
    ready.wrapper.style.height = `${(host.baseHeight * effZoom).toFixed(2)}px`;
    ready.stage.style.transform = `scale(${effZoom})`;
    if (ready.overlayLayer.childElementCount > 0) {
      ready.overlayLayer.style.setProperty('--page-zoom', String(effZoom));
    }
  }

  private updateVirtualSpacers(zoom = store.zoom): void {
    const n = this.hostList.length;
    if (n === 0 || this.mountedEnd < this.mountedStart) {
      this.windowEl.style.setProperty('--virt-top', '0px');
      this.windowEl.style.setProperty('--virt-bottom', '0px');
      return;
    }
    const topPx = this.mountedStart > 0 ? this.baseTops[this.mountedStart] * zoom : 0;
    const endHost = this.hostList[this.mountedEnd];
    const endBottom = this.baseTops[this.mountedEnd] + this.getPageDisplayHeight(endHost);
    const botPx = this.mountedEnd < n - 1 ? Math.max(0, this.totalBaseHeight - endBottom) * zoom : 0;
    this.windowEl.style.setProperty('--virt-top', `${topPx.toFixed(2)}px`);
    this.windowEl.style.setProperty('--virt-bottom', `${botPx.toFixed(2)}px`);
  }

  /** Keep only the ~10-16 pages around the viewport mounted in the DOM so 4,000-page books zoom & pinch in < 1ms. */
  private syncWindow(force = false, targetYOverride?: number, zoom = store.zoom): void {
    const list = this.hostList;
    const n = list.length;
    if (n === 0) {
      this.mountedStart = 0;
      this.mountedEnd = -1;
      this.windowEl.innerHTML = '';
      this.updateVirtualSpacers(zoom);
      return;
    }

    let nextStart = 0;
    let nextEnd = n - 1;
    if (n > 20) {
      const viewTop = targetYOverride ?? this.el.scrollTop;
      const viewBot = viewTop + Math.max(600, this.el.clientHeight);
      const margin = this.getPreRenderMargin() + 450;
      const startIdx = Math.max(0, this.findHostIndexNearY(viewTop - margin, zoom));
      let endIdx = startIdx;
      while (endIdx + 1 < n && this.getPageTop(endIdx + 1, zoom) <= viewBot + margin) {
        endIdx++;
      }
      nextStart = Math.max(0, startIdx - 1);
      nextEnd = Math.min(n - 1, endIdx + 1);
    }

    if (!force && nextStart === this.mountedStart && nextEnd === this.mountedEnd) {
      this.updateVirtualSpacers(zoom);
      return;
    }

    const prevStart = this.mountedStart;
    const prevEnd = this.mountedEnd;
    const overlap = !force && prevEnd >= prevStart && nextStart <= prevEnd && nextEnd >= prevStart;

    if (!overlap) {
      // Disjoint jump (e.g. page 1 -> page 920): release old window and mount the new slice cleanly
      if (prevEnd >= prevStart) {
        for (let i = prevStart; i <= Math.min(prevEnd, n - 1); i++) {
          const h = list[i];
          if (h && this.renderedHosts.has(h)) {
            this.releaseHostCanvases(h);
            this.renderedHosts.delete(h);
          }
          if (
            h?.stage &&
            h.wrapper &&
            h.stage.parentNode === h.wrapper &&
            h.overlayLayer!.childElementCount === 0 &&
            h.formLayer!.childElementCount === 0 &&
            h.detectedLayer!.childElementCount === 0 &&
            h.searchLayer!.childElementCount === 0 &&
            h.linkLayer!.childElementCount === 0
          ) {
            h.stage.remove();
            this.mountedStages.delete(h);
          }
        }
      }
      const frag = document.createDocumentFragment();
      for (let i = nextStart; i <= nextEnd; i++) {
        const ready = this.ensureHostDom(list[i]);
        this.applyHostZoom(ready, zoom);
        this.paintFromPreviewCache(ready);
        frag.appendChild(ready.wrapper);
      }
      this.windowEl.replaceChildren(frag);
    } else {
      // Sliding window: remove pages leaving the window and insert pages entering without disturbing visible DOM nodes
      for (let i = prevStart; i < nextStart; i++) {
        const h = list[i];
        if (!h) continue;
        h.wrapper?.remove();
        if (this.renderedHosts.has(h)) {
          this.releaseHostCanvases(h);
          this.renderedHosts.delete(h);
        }
      }
      for (let i = nextEnd + 1; i <= prevEnd; i++) {
        const h = list[i];
        if (!h) continue;
        h.wrapper?.remove();
        if (this.renderedHosts.has(h)) {
          this.releaseHostCanvases(h);
          this.renderedHosts.delete(h);
        }
      }
      if (nextStart < prevStart) {
        const headFrag = document.createDocumentFragment();
        for (let i = nextStart; i < prevStart; i++) {
          const ready = this.ensureHostDom(list[i]);
          this.applyHostZoom(ready, zoom);
          this.paintFromPreviewCache(ready);
          headFrag.appendChild(ready.wrapper);
        }
        this.windowEl.prepend(headFrag);
      }
      if (nextEnd > prevEnd) {
        const tailFrag = document.createDocumentFragment();
        for (let i = prevEnd + 1; i <= nextEnd; i++) {
          const ready = this.ensureHostDom(list[i]);
          this.applyHostZoom(ready, zoom);
          this.paintFromPreviewCache(ready);
          tailFrag.appendChild(ready.wrapper);
        }
        this.windowEl.append(tailFrag);
      }
    }

    this.mountedStart = nextStart;
    this.mountedEnd = nextEnd;
    this.updateVirtualSpacers(zoom);
  }

  private getPreRenderMargin(): number {
    return Math.max(1200, Math.round(this.el.clientHeight * 2.0));
  }

  private mountStage(host: PageHost): ReadyPageHost {
    const ready = this.ensureHostDom(host);
    if (ready.stage.parentNode !== ready.wrapper) {
      ready.wrapper.appendChild(ready.stage);
    }
    this.mountedStages.add(ready);
    return ready;
  }

  private isNearViewport(host: PageHost, margin = 300): boolean {
    const viewTop = this.el.scrollTop;
    const viewBot = viewTop + this.el.clientHeight;
    const top = this.getPageTop(host.index);
    const bot = top + this.getPageHeight(host.index);
    return bot >= viewTop - margin && top <= viewBot + margin;
  }

  /** O(log N) binary search over pure JS layout offsets (0 DOM reads, <0.01ms on 4,000+ pages). */
  private findHostIndexNearY(targetY: number, zoom = store.zoom): number {
    const list = this.hostList;
    if (list.length === 0) return -1;
    let lo = 0;
    let hi = list.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.getPageTop(mid, zoom) + this.getPageHeight(mid, zoom) < targetY) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private getHostsInRange(minY: number, maxY: number, zoom = store.zoom): PageHost[] {
    const list = this.hostList;
    if (list.length === 0) return [];
    const startIdx = this.findHostIndexNearY(minY, zoom);
    const out: PageHost[] = [];
    for (let i = Math.max(0, startIdx); i < list.length; i++) {
      const top = this.getPageTop(i, zoom);
      if (top > maxY) break;
      if (top + this.getPageHeight(i, zoom) >= minY) {
        out.push(list[i]);
      }
    }
    return out;
  }

  private renderVisiblePages(loadForms = true): void {
    if (this.hostList.length === 0) return;
    this.syncWindow();
    const viewTop = this.el.scrollTop;
    const viewBot = viewTop + this.el.clientHeight;
    const margin = this.getPreRenderMargin();
    const candidates = this.getHostsInRange(viewTop - margin, viewBot + margin);

    const onScreen: Array<{ host: PageHost; overlap: number }> = [];
    const ahead: PageHost[] = [];
    const behind: PageHost[] = [];
    for (const host of candidates) {
      const top = this.getPageTop(host.index);
      const bot = top + this.getPageHeight(host.index);
      if (bot >= viewTop - 120 && top <= viewBot + 120) {
        const overlap = Math.min(viewBot, bot) - Math.max(viewTop, top);
        onScreen.push({ host, overlap });
      } else if ((this.scrollDir > 0 && top > viewBot) || (this.scrollDir < 0 && bot < viewTop)) {
        ahead.push(host);
      } else {
        behind.push(host);
      }
    }
    // Render the page with the LARGEST visible overlap FIRST so a sliver of an adjacent page never steals 20ms!
    onScreen.sort((a, b) => b.overlap - a.overlap);
    const orderedOnScreen = onScreen.map((x) => x.host);
    // Always render pages closest in our scroll direction FIRST so incoming pages are already crisp before entering screen
    if (this.scrollDir < 0) {
      ahead.reverse();
    } else {
      behind.reverse();
    }
    const buffered = [...ahead, ...behind];

    // Paint all currently visible canvases first with worker priority, then directional lookahead buffer pages
    const visibleCanvasJobs = orderedOnScreen.map((h) => this.ensureCanvasRendered(h, true));
    void Promise.all(visibleCanvasJobs).then(async () => {
      if (loadForms && !this.gpuZoomActive) {
        // When zoomed in past full-page maxPixels, keep the visible viewport razor-sharp via ~6ms viewport crop!
        for (const h of orderedOnScreen) {
          if (this.needsViewportCrop(h, store.zoom)) {
            void this.ensureCropRendered(h, store.zoom);
          } else if (h.cropCanvas) {
            this.releaseHostCrop(h);
          }
        }
      }
      if (loadForms && !this.isBackgroundPaused()) {
        for (const h of orderedOnScreen) {
          if (this.isBackgroundPaused()) break;
          if (this.isNearViewport(h, 120)) {
            void this.ensureTextLayerLoaded(h);
            void this.ensureLinksLoaded(h);
            void this.ensureFormsLoaded(h);
          }
        }
      }
      for (const h of buffered) {
        // Still allow directional lookahead buffer renders during fast scroll (only pause when typing in Find / pinching)
        if (performance.now() < this.backgroundPausedUntil) break;
        if (!this.isNearViewport(h, this.getPreRenderMargin())) continue;
        await this.ensureCanvasRendered(h, false);
      }
    });
    if (this.searchMatchesByPage.size > 0) {
      this.renderVisibleSearchHighlights();
    }
  }

  getFirstPageCanvas(): HTMLCanvasElement | null {
    const firstId = store.doc?.pages[0]?.id;
    if (!firstId) return null;
    const host = this.hosts.get(firstId);
    if (!host || !host.canvas || host.renderedScale <= 0 || host.canvas.width <= 10) return null;
    return host.canvas;
  }

  private syncActivePageFromScroll(): void {
    const list = this.hostList;
    if (list.length === 0) return;
    const viewTop = this.el.scrollTop;
    const viewBot = viewTop + this.el.clientHeight;
    const startIdx = this.findHostIndexNearY(viewTop);
    let bestIdx = startIdx;
    let bestPx = -1;
    for (let i = Math.max(0, startIdx); i < list.length; i++) {
      const top = this.getPageTop(i);
      if (top > viewBot) break;
      const bot = top + this.getPageHeight(i);
      const overlap = Math.min(viewBot, bot) - Math.max(viewTop, top);
      if (overlap > bestPx) {
        bestPx = overlap;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      store.setCurrentPage(bestIdx);
      this.evictDistantCanvases(bestIdx);
    }
  }

  private releaseHostCrop(host: PageHost): void {
    if (host.pendingCropCanvas) {
      cancelPageRender(host.pendingCropCanvas);
      host.pendingCropCanvas.width = 0;
      host.pendingCropCanvas.height = 0;
      host.pendingCropCanvas.remove();
      host.pendingCropCanvas = null;
    }
    if (host.cropCanvas) {
      cancelPageRender(host.cropCanvas);
      host.cropCanvas.width = 0;
      host.cropCanvas.height = 0;
      host.cropCanvas.remove();
      host.cropCanvas = null;
    }
    host.cropScale = 0;
    host.cropRect = null;
  }

  private releaseHostCanvases(host: PageHost): void {
    this.releaseHostCrop(host);
    if (host.pendingCanvas) {
      cancelPageRender(host.pendingCanvas);
      host.pendingCanvas.width = 0;
      host.pendingCanvas.height = 0;
      host.pendingCanvas.remove();
      host.pendingCanvas = null;
      host.pendingScale = 0;
    }
    if (host.canvas) {
      cancelPageRender(host.canvas);
      host.canvas.width = 0;
      host.canvas.height = 0;
      host.canvas.remove();
      host.canvas = null;
    }
    host.renderedScale = 0;
    if (host.cancelTextLayer) {
      host.cancelTextLayer();
      host.cancelTextLayer = null;
    }
    if (host.textLayer && host.textLayer.childElementCount > 0) {
      host.textLayer.innerHTML = '';
    }
    host.textLoaded = false;
    if (host.linkLayer && host.linkLayer.childElementCount > 0) {
      host.linkLayer.innerHTML = '';
    }
    host.linksLoaded = false;
  }

  private evictDistantCanvases(centerIndex: number): void {
    if (this.renderedHosts.size === 0) return;
    const approxPageH = Math.max(120, this.getPageHeight(centerIndex) || 500);
    const bufferPages = Math.ceil(this.getPreRenderMargin() / approxPageH);
    const keepRadius = Math.max(window.innerWidth <= 768 ? 5 : 8, bufferPages + 2);

    for (const host of Array.from(this.renderedHosts)) {
      if (Math.abs(host.index - centerIndex) <= keepRadius) continue;
      this.releaseHostCanvases(host);
      this.renderedHosts.delete(host);
      // Unmount empty stage off-screen so thousands of pages hold zero GPU transform layers
      if (
        host.stage &&
        host.textLayer!.childElementCount === 0 &&
        host.linkLayer!.childElementCount === 0 &&
        host.overlayLayer!.childElementCount === 0 &&
        host.formLayer!.childElementCount === 0 &&
        host.detectedLayer!.childElementCount === 0 &&
        host.searchLayer!.childElementCount === 0
      ) {
        host.stage.remove();
        this.mountedStages.delete(host);
      }
    }
  }

  private computeFitWidth(pageW: number, maxScale = 2.2): number {
    const gutter = window.innerWidth <= 768 ? 20 : 72;
    const avail = Math.max(240, this.el.clientWidth - gutter);
    return Math.max(0.25, Math.min(maxScale, avail / Math.max(1, pageW)));
  }

  getFitWidthScale(): number {
    const doc = store.doc;
    if (!doc || doc.pages.length === 0) return 1;
    return this.computeFitWidth(this.refWidth || 612);
  }

  private needsViewportCrop(host: PageHost, zoom: number): boolean {
    const targetScale = zoom * this.getPageDisplayScale(host);
    const cropDpr = Math.min(window.devicePixelRatio || 1, 3);
    const fullPx = host.baseWidth * targetScale * cropDpr * (host.baseHeight * targetScale * cropDpr);
    const baseMaxPx = window.innerWidth <= 768 ? 2_500_000 : 6_000_000;
    return fullPx > baseMaxPx;
  }

  private computeVisibleCropBox(host: PageHost, padRatio = 0.2): {
    crop: { x: number; y: number; w: number; h: number };
    vis: { x0: number; y0: number; x1: number; y1: number };
  } | null {
    if (!host.wrapper?.isConnected) return null;
    const viewRect = this.el.getBoundingClientRect();
    const hostRect = host.wrapper.getBoundingClientRect();
    if (hostRect.width < 10 || hostRect.height < 10) return null;
    const vx0 = Math.max(0, Math.min(1, (viewRect.left - hostRect.left) / hostRect.width));
    const vy0 = Math.max(0, Math.min(1, (viewRect.top - hostRect.top) / hostRect.height));
    const vx1 = Math.max(0, Math.min(1, (viewRect.right - hostRect.left) / hostRect.width));
    const vy1 = Math.max(0, Math.min(1, (viewRect.bottom - hostRect.top) / hostRect.height));
    if (vx1 - vx0 < 0.02 || vy1 - vy0 < 0.02) return null;
    const padX = (viewRect.width * padRatio) / hostRect.width;
    const padY = (viewRect.height * padRatio) / hostRect.height;
    const x0 = Math.max(0, vx0 - padX);
    const y0 = Math.max(0, vy0 - padY);
    const x1 = Math.min(1, vx1 + padX);
    const y1 = Math.min(1, vy1 + padY);
    return {
      crop: { x: x0, y: y0, w: Math.max(0.02, x1 - x0), h: Math.max(0.02, y1 - y0) },
      vis: { x0: vx0, y0: vy0, x1: vx1, y1: vy1 },
    };
  }

  private isCropSufficient(host: PageHost, zoom: number): boolean {
    if (!host.cropCanvas || !host.cropRect) return false;
    const targetScale = zoom * this.getPageDisplayScale(host);
    // Never reject an already-sharper crop when zooming out (eliminates wasted zoom-out re-renders!)
    if (host.cropScale < targetScale / 1.04) return false;
    const box = this.computeVisibleCropBox(host, 0);
    if (!box) return true;
    const r = host.cropRect;
    const eps = 0.015;
    return (
      r.x <= box.vis.x0 + eps &&
      r.y <= box.vis.y0 + eps &&
      r.x + r.w >= box.vis.x1 - eps &&
      r.y + r.h >= box.vis.y1 - eps
    );
  }

  /**
   * Render ONLY the visible viewport region at true native Retina (up to 3x DPR) in ~6ms, positioned in exact
   * page-relative percentages inside host.wrapper so it stays 100% pixel-locked through pinch, release, and pan.
   */
  private async ensureCropRendered(host: PageHost, zoom: number): Promise<void> {
    const doc = store.doc;
    if (!doc || !hasSourceDoc(doc, host.pageSpec.docId)) return;
    if (this.isCropSufficient(host, zoom)) return;
    const box = this.computeVisibleCropBox(host, 0.22);
    if (!box) return;

    const ready = this.ensureHostDom(host);
    if (host.pendingCropCanvas) {
      cancelPageRender(host.pendingCropCanvas);
      host.pendingCropCanvas.width = 0;
      host.pendingCropCanvas.height = 0;
      host.pendingCropCanvas.remove();
      host.pendingCropCanvas = null;
    }

    const targetScale = zoom * this.getPageDisplayScale(host);
    const cropDpr = Math.min(window.devicePixelRatio || 1, 3);
    const cropMaxPx = window.innerWidth <= 768 ? 2_500_000 : 4_500_000;
    const nextCrop = document.createElement('canvas');
    nextCrop.className = 'pdf-crop-canvas is-pending';
    host.pendingCropCanvas = nextCrop;
    this.renderedHosts.add(host);

    try {
      const res = await renderPageToCanvas(
        nextCrop,
        doc,
        host.pageSpec.docId,
        host.pageSpec.sourcePageIndex,
        host.pageSpec.rotation,
        targetScale,
        {
          priority: true,
          dpr: cropDpr,
          maxPixels: cropMaxPx,
          crop: box.crop,
          useBitmapRenderer: true,
          onAttach: () => {
            if (host.pendingCropCanvas !== nextCrop || !ready.wrapper.isConnected) return;
            if (host.cropCanvas && host.cropCanvas.parentNode === ready.wrapper) {
              host.cropCanvas.after(nextCrop);
            } else if (host.canvas && host.canvas.parentNode === ready.wrapper) {
              host.canvas.after(nextCrop);
            } else {
              ready.wrapper.prepend(nextCrop);
            }
          },
        }
      );

      if (host.pendingCropCanvas === nextCrop && res.completed && res.cropNorm && nextCrop.width > 0) {
        const cn = res.cropNorm;
        nextCrop.style.left = `${(cn.x * 100).toFixed(4)}%`;
        nextCrop.style.top = `${(cn.y * 100).toFixed(4)}%`;
        nextCrop.style.width = `${(cn.w * 100).toFixed(4)}%`;
        nextCrop.style.height = `${(cn.h * 100).toFixed(4)}%`;
        if (!nextCrop.isConnected) {
          if (host.canvas && host.canvas.parentNode === ready.wrapper) host.canvas.after(nextCrop);
          else ready.wrapper.prepend(nextCrop);
        }
        nextCrop.classList.remove('is-pending');
        const oldCrop = host.cropCanvas;
        host.cropCanvas = nextCrop;
        host.cropScale = targetScale;
        host.cropRect = cn;
        host.pendingCropCanvas = null;
        if (oldCrop && oldCrop !== nextCrop) {
          cancelPageRender(oldCrop);
          oldCrop.width = 0;
          oldCrop.height = 0;
          oldCrop.remove();
        }
      } else if (host.pendingCropCanvas === nextCrop) {
        nextCrop.width = 0;
        nextCrop.height = 0;
        nextCrop.remove();
        host.pendingCropCanvas = null;
      }
    } catch (err) {
      if (host.pendingCropCanvas === nextCrop) {
        nextCrop.width = 0;
        nextCrop.height = 0;
        nextCrop.remove();
        host.pendingCropCanvas = null;
      }
      console.warn('[viewer] ensureCropRendered failed:', err);
    }
  }

  private bindTouchZoom(): void {
    // Unified pure-GPU pinch state shared by BOTH iPhone 2-finger touch AND Mac trackpad pinch:
    // 0 DOM layout mutations during active movement -> locked 60/120fps photo smoothness,
    // plus 1:1 viewport-space Retina crop canvases OUTSIDE windowEl's CSS scale() so iOS
    // CoreAnimation composites razor-sharp text WHILE pinching & holding (never waiting for release!).
    interface LivePinchCrop {
      host: PageHost;
      canvas: HTMLCanvasElement;
      renderZoom: number;
      renderRatio: number;
      cropNorm: { x: number; y: number; w: number; h: number };
      cx0: number;
      cy0: number;
      cw0: number;
      ch0: number;
    }

    let gpuActive = false;
    let touchPinching = false;
    let bounceRaf: number | null = null;
    let startDist = 0;
    let startZoom = 1;
    let pinchStartRatio = 1;
    let targetZoom = 1;
    let visualZoom = 1;
    let startScrollLeft = 0;
    let startScrollTop = 0;
    let pinchOriginX = 0;
    let pinchOriginY = 0;
    let midClientX = 0;
    let midClientY = 0;
    let curMidX = 0;
    let curMidY = 0;
    let cachedRectLeft = 0;
    let cachedRectTop = 0;
    let cachedRectW = 0;
    let cachedRectH = 0;
    let winBaseX = 0;
    let winBaseY = 0;
    let curTx = 0;
    let curTy = 0;
    let curVisualRatio = 1;
    let cachedMinZoom = 0.4;
    let pinchAnchorHost: PageHost | null = null;
    let anchorRelX = 0.5;
    let anchorRelY = 0.5;
    let stillTimer: number | null = null;
    let wheelCommitTimer: number | null = null;
    let lastStillZoom = 1;
    let lastStillX = 0;
    let lastStillY = 0;
    let suppressOneFingerAfterPinch = false;
    let lastTapTime = 0;
    let lastDoubleTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let tapStartX = 0;
    let tapStartY = 0;

    // Live 1:1 viewport-space pinch crop state (lives in this.pinchOverlayEl, OUTSIDE windowEl's scale())
    const hostBaseRects = new Map<PageHost, { x: number; y: number; w: number; h: number }>();
    const liveCrops = new Map<PageHost, LivePinchCrop>();
    let liveRenderGen = 0;
    let liveRenderInFlight = false;
    let lastLiveRenderZoom = 1;

    const getTouchDist = (t1: Touch, t2: Touch) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    const cancelBounce = () => {
      if (bounceRaf !== null) {
        cancelAnimationFrame(bounceRaf);
        bounceRaf = null;
      }
    };

    const applyRubberBand = (raw: number, minZ: number, maxZ: number): number => {
      if (raw < minZ) {
        const clampedRaw = Math.max(0.06, raw);
        return minZ / (1 + (minZ / clampedRaw - 1) * 0.38);
      }
      if (raw > maxZ) {
        return maxZ * (1 + (raw / maxZ - 1) * 0.25);
      }
      return raw;
    };

    const disposeLiveCrop = (entry: LivePinchCrop) => {
      cancelPageRender(entry.canvas);
      entry.canvas.width = 0;
      entry.canvas.height = 0;
      entry.canvas.remove();
    };

    const clearLiveCrops = () => {
      liveRenderGen++;
      liveRenderInFlight = false;
      for (const entry of liveCrops.values()) {
        disposeLiveCrop(entry);
      }
      liveCrops.clear();
      hostBaseRects.clear();
      this.pinchOverlayEl.replaceChildren();
      this.pinchOverlayEl.hidden = true;
    };

    /** Invariant: a crop canvas may ONLY remain visible if it covers 100% of the visible viewport portion of its page (0 box seams!). */
    const doesCropCoverVisible = (
      base: { x: number; y: number; w: number; h: number },
      cn: { x: number; y: number; w: number; h: number }
    ): boolean => {
      const scrL = winBaseX + curTx + base.x * curVisualRatio;
      const scrT = winBaseY + curTy + base.y * curVisualRatio;
      const scrW = base.w * curVisualRatio;
      const scrH = base.h * curVisualRatio;
      const visL = Math.max(0, scrL);
      const visR = Math.min(cachedRectW, scrL + scrW);
      const visT = Math.max(0, scrT);
      const visB = Math.min(cachedRectH, scrT + scrH);
      if (visR - visL < 2 || visB - visT < 2) return false;
      const cropL = scrL + cn.x * scrW;
      const cropR = cropL + cn.w * scrW;
      const cropT = scrT + cn.y * scrH;
      const cropB = cropT + cn.h * scrH;
      return cropL <= visL + 1.5 && cropR >= visR - 1.5 && cropT <= visT + 1.5 && cropB >= visB - 1.5;
    };

    const releasePartialMountedCropsOnZoomOut = () => {
      for (let i = this.mountedStart; i <= Math.min(this.mountedEnd, this.hostList.length - 1); i++) {
        const h = this.hostList[i];
        if (!h?.cropCanvas || !h.cropRect) continue;
        if (h.cropRect.w < 0.98 || h.cropRect.h < 0.98) {
          this.releaseHostCrop(h);
        }
      }
    };

    /** Single GPU transform applier driving BOTH windowEl and liveCrops in lockstep (0 CSS transition desync!). */
    const applyGpuTransform = () => {
      this.windowEl.style.transform = `translate3d(${curTx.toFixed(2)}px, ${curTy.toFixed(2)}px, 0) scale(${curVisualRatio.toFixed(5)})`;
      if (curVisualRatio < 0.98) {
        releasePartialMountedCropsOnZoomOut();
      }
      if (liveCrops.size > 0) {
        for (const [host, entry] of Array.from(liveCrops.entries())) {
          const base = hostBaseRects.get(host);
          // Drop any live crop immediately if reversing to zoom-out or if its internal edge enters the viewport!
          if (!base || visualZoom < entry.renderZoom * 0.96 || !doesCropCoverVisible(base, entry.cropNorm)) {
            disposeLiveCrop(entry);
            liveCrops.delete(host);
            continue;
          }
          const sx = winBaseX + curTx + entry.cx0 * curVisualRatio;
          const sy = winBaseY + curTy + entry.cy0 * curVisualRatio;
          const relScale = curVisualRatio / entry.renderRatio;
          entry.canvas.style.transform = `translate3d(${sx.toFixed(2)}px, ${sy.toFixed(2)}px, 0) scale(${relScale.toFixed(5)})`;
        }
      }
    };

    const computeHostBaseRect = (host: PageHost): { x: number; y: number; w: number; h: number } | null => {
      const cached = hostBaseRects.get(host);
      if (cached) return cached;
      if (!host.wrapper?.isConnected || curVisualRatio <= 0.001) return null;
      const wr = host.wrapper.getBoundingClientRect();
      const rect = {
        x: (wr.left - cachedRectLeft - winBaseX - curTx) / curVisualRatio,
        y: (wr.top - cachedRectTop - winBaseY - curTy) / curVisualRatio,
        w: wr.width / curVisualRatio,
        h: wr.height / curVisualRatio,
      };
      hostBaseRects.set(host, rect);
      return rect;
    };

    const renderLivePinchOverlay = async (requestedZoom: number) => {
      if (!gpuActive || !store.doc) return;
      const doc = store.doc;
      const z = Math.round(requestedZoom * 1000) / 1000;
      // Zooming OUT already has higher-res pixels on screen — never waste work re-rendering mid-zoom-out!
      if (z <= startZoom * 1.03) return;
      if (liveRenderInFlight) return;

      const gen = liveRenderGen;
      liveRenderInFlight = true;
      lastLiveRenderZoom = z;
      const renderRatio = z / startZoom;

      try {
        // Find ALL currently visible mounted pages sorted by largest visible overlap
        const visible: Array<{ host: PageHost; overlap: number; base: { x: number; y: number; w: number; h: number } }> = [];
        for (let i = this.mountedStart; i <= Math.min(this.mountedEnd, this.hostList.length - 1); i++) {
          const h = this.hostList[i];
          if (!h?.wrapper?.isConnected || !hasSourceDoc(doc, h.pageSpec.docId)) continue;
          const base = computeHostBaseRect(h);
          if (!base || base.w < 10 || base.h < 10) continue;
          const top = winBaseY + curTy + base.y * curVisualRatio;
          const bot = top + base.h * curVisualRatio;
          const left = winBaseX + curTx + base.x * curVisualRatio;
          const right = left + base.w * curVisualRatio;
          const overlapY = Math.min(cachedRectH, bot) - Math.max(0, top);
          const overlapX = Math.min(cachedRectW, right) - Math.max(0, left);
          if (overlapY > 8 && overlapX > 8) {
            visible.push({ host: h, overlap: overlapY * overlapX, base });
          }
        }
        visible.sort((a, b) => b.overlap - a.overlap);

        const cropDpr = Math.min(window.devicePixelRatio || 1, 3);
        const cropMaxPx = window.innerWidth <= 768 ? 2_500_000 : 4_500_000;

        for (const item of visible.slice(0, 2)) {
          if (!gpuActive || gen !== liveRenderGen || store.doc !== doc) return;
          const { host, base } = item;
          const scrLeft = winBaseX + curTx + base.x * curVisualRatio;
          const scrTop = winBaseY + curTy + base.y * curVisualRatio;
          const scrW = base.w * curVisualRatio;
          const scrH = base.h * curVisualRatio;
          const vx0 = Math.max(0, Math.min(1, (0 - scrLeft) / scrW));
          const vy0 = Math.max(0, Math.min(1, (0 - scrTop) / scrH));
          const vx1 = Math.max(0, Math.min(1, (cachedRectW - scrLeft) / scrW));
          const vy1 = Math.max(0, Math.min(1, (cachedRectH - scrTop) / scrH));
          if (vx1 - vx0 < 0.02 || vy1 - vy0 < 0.02) continue;

          // Skip if an existing live crop for this host already covers the visible region at this zoom
          const existing = liveCrops.get(host);
          if (existing && existing.renderZoom >= z / 1.05) {
            const r = existing.cropNorm;
            if (r.x <= vx0 + 0.015 && r.y <= vy0 + 0.015 && r.x + r.w >= vx1 - 0.015 && r.y + r.h >= vy1 - 0.015) {
              continue;
            }
          }

          const padX = (cachedRectW * 0.45) / scrW;
          const padY = (cachedRectH * 0.45) / scrH;
          const x0 = Math.max(0, vx0 - padX);
          const y0 = Math.max(0, vy0 - padY);
          const x1 = Math.min(1, vx1 + padX);
          const y1 = Math.min(1, vy1 + padY);
          const crop = { x: x0, y: y0, w: Math.max(0.02, x1 - x0), h: Math.max(0.02, y1 - y0) };

          const targetScale = z * this.getPageDisplayScale(host);
          const canvas = document.createElement('canvas');
          canvas.className = 'pinch-sharpen-canvas';
          const res = await renderPageToCanvas(
            canvas,
            doc,
            host.pageSpec.docId,
            host.pageSpec.sourcePageIndex,
            host.pageSpec.rotation,
            targetScale,
            {
              priority: true,
              dpr: cropDpr,
              maxPixels: cropMaxPx,
              crop,
              useBitmapRenderer: true,
            }
          );

          // Discard late-arriving crop if user reversed to zoom-out or panned past its edges while in flight!
          if (
            !gpuActive ||
            gen !== liveRenderGen ||
            !res.completed ||
            !res.cropNorm ||
            canvas.width <= 0 ||
            visualZoom < z * 0.96 ||
            !doesCropCoverVisible(base, res.cropNorm)
          ) {
            cancelPageRender(canvas);
            canvas.width = 0;
            canvas.height = 0;
            continue;
          }

          const cn = res.cropNorm;
          const cx0 = base.x + cn.x * base.w;
          const cy0 = base.y + cn.y * base.h;
          const cw0 = cn.w * base.w;
          const ch0 = cn.h * base.h;
          // Exact 1:1 CSS screen pixels at renderRatio so CoreAnimation renders at scale(1) with ZERO downsampling!
          canvas.style.width = `${(cw0 * renderRatio).toFixed(2)}px`;
          canvas.style.height = `${(ch0 * renderRatio).toFixed(2)}px`;

          const entry: LivePinchCrop = {
            host,
            canvas,
            renderZoom: z,
            renderRatio,
            cropNorm: cn,
            cx0,
            cy0,
            cw0,
            ch0,
          };
          const sx = winBaseX + curTx + cx0 * curVisualRatio;
          const sy = winBaseY + curTy + cy0 * curVisualRatio;
          const relScale = curVisualRatio / renderRatio;
          canvas.style.transform = `translate3d(${sx.toFixed(2)}px, ${sy.toFixed(2)}px, 0) scale(${relScale.toFixed(5)})`;

          const prev = liveCrops.get(host);
          this.pinchOverlayEl.appendChild(canvas);
          liveCrops.set(host, entry);
          if (prev) disposeLiveCrop(prev);
        }
      } catch (err) {
        console.warn('[viewer] live pinch crop render failed:', err);
      } finally {
        if (gen === liveRenderGen) {
          liveRenderInFlight = false;
          // If fingers kept pinching further while this render was in flight, immediately sharpen again!
          if (gpuActive && targetZoom > lastLiveRenderZoom * 1.16) {
            void renderLivePinchOverlay(targetZoom);
          }
        }
      }
    };

    const sharpenWhileHolding = () => {
      stillTimer = null;
      if (!gpuActive) return;
      void renderLivePinchOverlay(targetZoom);
    };

    const reanchorActiveGpuZoom = (cx: number, cy: number) => {
      cancelBounce();
      pinchOriginX = (cx - cachedRectLeft - winBaseX - curTx) / Math.max(0.01, curVisualRatio);
      pinchOriginY = (cy - cachedRectTop - winBaseY - curTy) / Math.max(0.01, curVisualRatio);
      pinchStartRatio = curVisualRatio;
      midClientX = cx;
      midClientY = cy;
      curMidX = cx;
      curMidY = cy;
      lastStillX = cx;
      lastStillY = cy;
      // Re-anchor page & relative point under the new finger midpoint
      let bestHost: PageHost | null = pinchAnchorHost;
      let bestDist = Infinity;
      for (const [h, base] of hostBaseRects) {
        const top = winBaseY + curTy + base.y * curVisualRatio;
        const bot = top + base.h * curVisualRatio;
        const vy = cy - cachedRectTop;
        if (vy >= top && vy <= bot) {
          bestHost = h;
          break;
        }
        const d = Math.min(Math.abs(vy - top), Math.abs(vy - bot));
        if (d < bestDist) {
          bestDist = d;
          bestHost = h;
        }
      }
      pinchAnchorHost = bestHost;
      const b = bestHost ? hostBaseRects.get(bestHost) : null;
      if (b && b.w > 1 && b.h > 1) {
        const scrL = winBaseX + curTx + b.x * curVisualRatio;
        const scrT = winBaseY + curTy + b.y * curVisualRatio;
        anchorRelX = Math.max(0, Math.min(1, (cx - cachedRectLeft - scrL) / (b.w * curVisualRatio)));
        anchorRelY = Math.max(-0.1, Math.min(1.1, (cy - cachedRectTop - scrT) / (b.h * curVisualRatio)));
      }
    };

    const beginGpuZoom = (cx: number, cy: number) => {
      if (bounceRaf !== null) {
        // Seamlessly pick up mid-bounce in the exact same GPU session (0 layout snap!)
        reanchorActiveGpuZoom(cx, cy);
        return;
      }
      clearLiveCrops();
      gpuActive = true;
      this.gpuZoomActive = true;
      this.zoomSessionToken++;
      this.pauseBackgroundWork(800);
      if (this.zoomRenderTimer !== null) {
        window.clearTimeout(this.zoomRenderTimer);
        this.zoomRenderTimer = null;
      }
      if (stillTimer !== null) {
        window.clearTimeout(stillTimer);
        stillTimer = null;
      }
      startZoom = store.zoom;
      pinchStartRatio = 1;
      targetZoom = startZoom;
      visualZoom = startZoom;
      lastLiveRenderZoom = startZoom;
      startScrollLeft = this.el.scrollLeft;
      startScrollTop = this.el.scrollTop;
      midClientX = cx;
      midClientY = cy;
      curMidX = cx;
      curMidY = cy;
      lastStillZoom = startZoom;
      lastStillX = cx;
      lastStillY = cy;
      curTx = 0;
      curTy = 0;
      curVisualRatio = 1;

      const rect = this.el.getBoundingClientRect();
      const winR = this.windowEl.getBoundingClientRect();
      cachedRectLeft = rect.left;
      cachedRectTop = rect.top;
      cachedRectW = rect.width;
      cachedRectH = rect.height;
      winBaseX = winR.left - rect.left;
      winBaseY = winR.top - rect.top;
      pinchOriginX = (cx - cachedRectLeft) - winBaseX;
      pinchOriginY = (cy - cachedRectTop) - winBaseY;
      cachedMinZoom = Math.min(0.4, this.getFitWidthScale() * 0.75);

      // Snapshot untransformed layout boxes of currently mounted pages in windowEl-local coords (0 DOM reads during pinch!)
      for (let i = this.mountedStart; i <= Math.min(this.mountedEnd, this.hostList.length - 1); i++) {
        const h = this.hostList[i];
        if (!h?.wrapper?.isConnected) continue;
        const wr = h.wrapper.getBoundingClientRect();
        hostBaseRects.set(h, {
          x: wr.left - winR.left,
          y: wr.top - winR.top,
          w: wr.width,
          h: wr.height,
        });
      }

      this.pinchOverlayEl.style.left = `${rect.left.toFixed(1)}px`;
      this.pinchOverlayEl.style.top = `${rect.top.toFixed(1)}px`;
      this.pinchOverlayEl.style.width = `${rect.width.toFixed(1)}px`;
      this.pinchOverlayEl.style.height = `${rect.height.toFixed(1)}px`;
      this.pinchOverlayEl.hidden = false;

      const anchorIdx = this.findHostIndexNearY(startScrollTop + (cy - cachedRectTop), startZoom);
      pinchAnchorHost = anchorIdx >= 0 ? this.hostList[anchorIdx] : null;
      if (pinchAnchorHost?.wrapper?.isConnected) {
        const pr = pinchAnchorHost.wrapper.getBoundingClientRect();
        anchorRelX = Math.max(0, Math.min(1, (cx - pr.left) / Math.max(1, pr.width)));
        anchorRelY = Math.max(-0.1, Math.min(1.1, (cy - pr.top) / Math.max(1, pr.height)));
      } else {
        anchorRelX = 0.5;
        anchorRelY = 0.5;
      }

      this.windowEl.style.transformOrigin = '0 0';
      this.windowEl.style.willChange = 'transform';
      this.backdropEl.hidden = true;
    };

    // Synchronous GPU matrix update: 0ms rAF lag, 0 DOM layout mutations, pure GPU composite!
    const updateGpuZoom = (nextZoom: number, cx: number, cy: number, allowRubberBand = false) => {
      if (!gpuActive) return;
      targetZoom = Math.max(cachedMinZoom, Math.min(3, nextZoom));
      visualZoom = allowRubberBand ? applyRubberBand(nextZoom, cachedMinZoom, 3) : targetZoom;
      curMidX = cx;
      curMidY = cy;
      curVisualRatio = visualZoom / startZoom;
      curTx = (curMidX - cachedRectLeft) - winBaseX - pinchOriginX * curVisualRatio;
      curTy = (curMidY - cachedRectTop) - winBaseY - pinchOriginY * curVisualRatio;
      applyGpuTransform();
      this.onLiveZoom?.(targetZoom);

      // Progressive live sharpening ONLY while zooming IN (never while zooming out!)
      if (targetZoom > startZoom * 1.03) {
        if (!liveRenderInFlight && targetZoom > lastLiveRenderZoom * 1.16) {
          void renderLivePinchOverlay(targetZoom);
        }
        const moved =
          Math.abs(targetZoom - lastStillZoom) > 0.008 ||
          Math.hypot(curMidX - lastStillX, curMidY - lastStillY) > 1.5;
        if (moved || stillTimer === null) {
          lastStillZoom = targetZoom;
          lastStillX = curMidX;
          lastStillY = curMidY;
          if (stillTimer !== null) window.clearTimeout(stillTimer);
          stillTimer = window.setTimeout(sharpenWhileHolding, 45);
        }
      } else if (stillTimer !== null) {
        window.clearTimeout(stillTimer);
        stillTimer = null;
      }
    };

    const finalizeCommitGpuZoom = () => {
      if (!gpuActive) return;
      cancelBounce();
      gpuActive = false;
      this.gpuZoomActive = false;
      if (stillTimer !== null) {
        window.clearTimeout(stillTimer);
        stillTimer = null;
      }
      if (wheelCommitTimer !== null) {
        window.clearTimeout(wheelCommitTimer);
        wheelCommitTimer = null;
      }
      const committedHost = pinchAnchorHost;
      const committedRelX = anchorRelX;
      const committedRelY = anchorRelY;
      pinchAnchorHost = null;

      const committed = Math.round(targetZoom * 1000) / 1000;

      // Promote live 1:1 overlay canvases ONLY when zooming IN and the crop still covers 100% of the visible page
      liveRenderGen++;
      liveRenderInFlight = false;
      for (const entry of liveCrops.values()) {
        const { host, canvas, renderZoom, cropNorm } = entry;
        const base = hostBaseRects.get(host);
        const canPromote =
          committed > startZoom * 1.02 &&
          renderZoom >= committed / 1.06 &&
          base &&
          doesCropCoverVisible(base, cropNorm) &&
          host.wrapper?.isConnected &&
          canvas.width > 0;
        if (canPromote) {
          const ready = this.ensureHostDom(host);
          const oldCrop = host.cropCanvas;
          canvas.className = 'pdf-crop-canvas';
          canvas.style.transform = '';
          canvas.style.transformOrigin = '';
          canvas.style.left = `${(cropNorm.x * 100).toFixed(4)}%`;
          canvas.style.top = `${(cropNorm.y * 100).toFixed(4)}%`;
          canvas.style.width = `${(cropNorm.w * 100).toFixed(4)}%`;
          canvas.style.height = `${(cropNorm.h * 100).toFixed(4)}%`;
          if (host.canvas && host.canvas.parentNode === ready.wrapper) {
            host.canvas.after(canvas);
          } else {
            ready.wrapper.prepend(canvas);
          }
          host.cropCanvas = canvas;
          host.cropScale = renderZoom * this.getPageDisplayScale(host);
          host.cropRect = cropNorm;
          this.renderedHosts.add(host);
          if (oldCrop && oldCrop !== canvas) {
            cancelPageRender(oldCrop);
            oldCrop.width = 0;
            oldCrop.height = 0;
            oldCrop.remove();
          }
        } else {
          disposeLiveCrop(entry);
        }
      }
      liveCrops.clear();
      hostBaseRects.clear();
      this.pinchOverlayEl.replaceChildren();
      this.pinchOverlayEl.hidden = true;

      this.windowEl.style.transform = '';
      this.windowEl.style.transformOrigin = '';
      this.windowEl.style.willChange = '';
      if (Math.abs(committed - startZoom) >= 0.005) {
        if (committed >= startZoom) {
          this.el.scrollLeft = startScrollLeft;
          this.el.scrollTop = startScrollTop;
        }
        this.pendingZoomAnchor = {
          startClientX: midClientX,
          startClientY: midClientY,
          endClientX: curMidX,
          endClientY: curMidY,
          host: committedHost ?? undefined,
          relX: committedRelX,
          relY: committedRelY,
        };
        this.nextZoomMode = 'immediate';
        store.setZoom(committed);
      } else {
        this.el.scrollLeft = startScrollLeft;
        this.el.scrollTop = startScrollTop;
        this.updateBackdrop();
      }
    };

    const commitGpuZoom = (allowSmoothBounce = false) => {
      if (!gpuActive) return;
      if (stillTimer !== null) {
        window.clearTimeout(stillTimer);
        stillTimer = null;
      }
      if (wheelCommitTimer !== null) {
        window.clearTimeout(wheelCommitTimer);
        wheelCommitTimer = null;
      }

      // Smooth JS-driven rAF bounce-back when overscaled past min/max or off-center:
      // 100% interruptible at any millisecond with exact pixel continuity (0 CSS transition snaps!).
      const committed = Math.round(targetZoom * 1000) / 1000;
      const anchorHost = pinchAnchorHost;
      const baseRect = anchorHost ? hostBaseRects.get(anchorHost) : null;
      if (allowSmoothBounce && anchorHost && baseRect) {
        const finalRatio = committed / startZoom;
        const padX = window.innerWidth <= 768 ? 10 : 32;
        const finalPageW = this.refWidth * committed;
        let finalPageScreenX: number;
        if (finalPageW + padX * 2 <= cachedRectW) {
          finalPageScreenX = (cachedRectW - finalPageW) / 2;
        } else {
          const maxLeft = Math.max(0, padX + finalPageW + padX - cachedRectW);
          const targetLeft = Math.max(0, Math.min(maxLeft, padX + anchorRelX * finalPageW - (curMidX - cachedRectLeft)));
          finalPageScreenX = padX - targetLeft;
        }
        const finalPageDocTop = this.getPageTop(anchorHost.index, committed);
        const finalPageH = this.getPageHeight(anchorHost.index, committed);
        const maxScroll = Math.max(0, this.getStackPaddingTop() + this.totalBaseHeight * committed + 96 - cachedRectH);
        const rawTargetTop = finalPageDocTop + anchorRelY * finalPageH - (curMidY - cachedRectTop);
        const finalScrollTop = Math.max(0, Math.min(maxScroll, rawTargetTop));
        const finalPageScreenY = finalPageDocTop - finalScrollTop;

        let finalTx: number;
        let finalTy: number;
        if (Math.abs(committed - startZoom) < 0.005) {
          finalTx = 0;
          finalTy = 0;
        } else {
          finalTx = finalPageScreenX - winBaseX - baseRect.x * finalRatio;
          finalTy = finalPageScreenY - winBaseY - baseRect.y * finalRatio;
        }
        const needsBounce =
          Math.abs(visualZoom - committed) > 0.004 ||
          Math.abs(finalTx - curTx) > 3 ||
          Math.abs(finalTy - curTy) > 3;

        if (needsBounce) {
          const fromTx = curTx;
          const fromTy = curTy;
          const fromRatio = curVisualRatio;
          const tStart = performance.now();
          const durationMs = 190;
          const stepBounce = (now: number) => {
            if (!gpuActive) {
              bounceRaf = null;
              return;
            }
            const u = Math.min(1, (now - tStart) / durationMs);
            const ease = 1 - Math.pow(1 - u, 3);
            curTx = fromTx + (finalTx - fromTx) * ease;
            curTy = fromTy + (finalTy - fromTy) * ease;
            curVisualRatio = fromRatio + (finalRatio - fromRatio) * ease;
            visualZoom = startZoom * curVisualRatio;
            applyGpuTransform();
            if (u < 1) {
              bounceRaf = requestAnimationFrame(stepBounce);
            } else {
              bounceRaf = null;
              finalizeCommitGpuZoom();
            }
          };
          cancelBounce();
          bounceRaf = requestAnimationFrame(stepBounce);
          return;
        }
      }

      finalizeCommitGpuZoom();
    };

    this.el.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 1 && bounceRaf !== null) {
          // User started scrolling/tapping mid-bounce -> snap-finish bounce immediately so scroll responds with 0ms lag!
          finalizeCommitGpuZoom();
        }
        if (e.touches.length >= 2) {
          e.preventDefault();
          lastTapTime = 0; // Never let finger 1 of a pinch combine with a later tap into a bogus double-tap!
          const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          // If a pinch or bounce is already active, seamlessly re-anchor in the exact same GPU session (0 layout snap!)
          if (gpuActive) {
            touchPinching = true;
            suppressOneFingerAfterPinch = false;
            reanchorActiveGpuZoom(cx, cy);
            startDist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
            return;
          }
          touchPinching = true;
          suppressOneFingerAfterPinch = false;
          startDist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
          beginGpuZoom(cx, cy);
          return;
        }

        // Double-tap to toggle Fit Width <-> 2x Fit Width cleanly (only in select mode, never on UI controls/links/text selection)
        if (e.touches.length === 1 && store.tool === 'select') {
          const target = e.target as HTMLElement | null;
          if (target?.closest('input, textarea, select, button, a, .overlay-item')) {
            lastTapTime = 0;
            return;
          }
          if (window.getSelection()?.toString()) {
            lastTapTime = 0;
            return;
          }
          const now = Date.now();
          const t = e.touches[0];
          tapStartX = t.clientX;
          tapStartY = t.clientY;
          if (now - lastDoubleTapAt < 220) {
            // Ignore stray 3rd tap immediately after a double-tap
            e.preventDefault();
            lastTapTime = 0;
            return;
          }
          if (now - lastTapTime < 320 && Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY) < 30) {
            e.preventDefault();
            lastTapTime = 0;
            lastDoubleTapAt = now;
            const fit = Math.round(this.getFitWidthScale() * 100) / 100;
            const isNearFit = Math.abs(store.zoom - fit) < 0.08;
            const nextZoom = isNearFit ? Math.min(2.4, Math.round(fit * 2 * 100) / 100) : fit;
            this.nextZoomMode = 'immediate';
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
        if (suppressOneFingerAfterPinch) {
          e.preventDefault();
          return;
        }
        if (e.touches.length === 1 && lastTapTime > 0) {
          const t = e.touches[0];
          if (Math.hypot(t.clientX - tapStartX, t.clientY - tapStartY) > 8) {
            lastTapTime = 0; // Scrolling drag must never register as half of a double-tap!
          }
        }
        if (!touchPinching || e.touches.length !== 2) return;
        e.preventDefault();
        const dist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        updateGpuZoom(startZoom * pinchStartRatio * (dist / startDist), cx, cy, true);
      },
      { passive: false }
    );

    const finishTouchPinch = (e?: TouchEvent) => {
      const remaining = e ? e.touches.length : 0;
      if (touchPinching && remaining > 0) {
        // CRITICAL iOS UIScrollView FIX: Never shrink scrollHeight / commit zoom while the 2nd finger
        // is still touching the screen! UIKit's active touch-pan tracker still holds the pre-zoom
        // contentOffset and slams scrollTop to maxScroll (the last page of the PDF) 33ms later.
        touchPinching = false;
        suppressOneFingerAfterPinch = true;
        return;
      }
      if (remaining === 0) {
        touchPinching = false;
        suppressOneFingerAfterPinch = false;
        if (gpuActive && bounceRaf === null) {
          commitGpuZoom(true);
        }
      }
    };

    this.el.addEventListener('touchend', finishTouchPinch);
    this.el.addEventListener('touchcancel', () => {
      touchPinching = false;
      suppressOneFingerAfterPinch = false;
      if (gpuActive) finalizeCommitGpuZoom();
    });

    // Desktop trackpad pinch-to-zoom (Chrome/Edge/Firefox ctrl+wheel): uses the EXACT SAME pure-GPU transform!
    this.el.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey || !store.doc) return;
        e.preventDefault();
        if (!gpuActive) {
          beginGpuZoom(e.clientX, e.clientY);
        }
        const factor = Math.exp(-e.deltaY * 0.01);
        updateGpuZoom(targetZoom * factor, e.clientX, e.clientY);
        if (wheelCommitTimer !== null) window.clearTimeout(wheelCommitTimer);
        wheelCommitTimer = window.setTimeout(commitGpuZoom, 95);
      },
      { passive: false }
    );

    // Safari desktop trackpad pinch ONLY (disabled on touch devices where iOS fires both touch & gesturechange)
    const isTouchDevice = 'ontouchstart' in window && navigator.maxTouchPoints > 0;
    let safariGestureActive = false;
    this.el.addEventListener(
      'gesturestart',
      (e) => {
        e.preventDefault();
        if (isTouchDevice || touchPinching || !store.doc) return;
        safariGestureActive = true;
        const ge = e as unknown as { clientX?: number; clientY?: number };
        const rect = this.el.getBoundingClientRect();
        const cx = typeof ge.clientX === 'number' && ge.clientX > 0 ? ge.clientX : rect.left + rect.width / 2;
        const cy = typeof ge.clientY === 'number' && ge.clientY > 0 ? ge.clientY : rect.top + rect.height / 2;
        beginGpuZoom(cx, cy);
      },
      { passive: false }
    );
    this.el.addEventListener(
      'gesturechange',
      (e) => {
        e.preventDefault();
        if (isTouchDevice || !safariGestureActive || touchPinching || !store.doc) return;
        const ge = e as unknown as { scale?: number; clientX?: number; clientY?: number };
        if (typeof ge.scale !== 'number') return;
        const rect = this.el.getBoundingClientRect();
        const cx = typeof ge.clientX === 'number' && ge.clientX > 0 ? ge.clientX : rect.left + rect.width / 2;
        const cy = typeof ge.clientY === 'number' && ge.clientY > 0 ? ge.clientY : rect.top + rect.height / 2;
        updateGpuZoom(startZoom * ge.scale, cx, cy, true);
      },
      { passive: false }
    );
    this.el.addEventListener('gestureend', () => {
      if (!safariGestureActive) return;
      safariGestureActive = false;
      commitGpuZoom(true);
    });
  }

  zoomAroundPoint(nextZoom: number, clientX: number, clientY: number): void {
    const clamped = Math.max(0.25, Math.min(3, Math.round(nextZoom * 1000) / 1000));
    if (Math.abs(clamped - store.zoom) < 0.001) return;
    this.pendingZoomAnchor = {
      startClientX: clientX,
      startClientY: clientY,
      endClientX: clientX,
      endClientY: clientY,
    };
    store.setZoom(clamped);
  }

  getViewState(): SavedViewState | null {
    const doc = store.doc;
    if (!doc || this.hostList.length === 0) return null;
    const idx = Math.max(0, Math.min(this.hostList.length - 1, store.currentPageIndex));
    const pageTop = this.getPageTop(idx);
    const pageH = Math.max(1, this.getPageHeight(idx));
    const pageRelY = Math.max(-0.25, Math.min(1.2, (this.el.scrollTop - pageTop) / pageH));
    const host = this.hostList[idx];
    const pageW = Math.max(1, this.refWidth * store.zoom);
    const pageLeft = host?.wrapper?.isConnected ? host.wrapper.offsetLeft : 0;
    const pageRelX =
      this.el.scrollLeft > 1 ? Math.max(0, Math.min(1, (this.el.scrollLeft - pageLeft) / pageW)) : 0;
    return {
      pageIndex: idx,
      pageRelY: Math.round(pageRelY * 10000) / 10000,
      zoom: store.zoom,
      pageRelX: Math.round(pageRelX * 10000) / 10000,
      vw: window.innerWidth,
      vh: window.innerHeight,
      updatedAt: Date.now(),
    };
  }

  saveViewStateNow(): void {
    if (this.viewSaveTimer !== null) {
      window.clearTimeout(this.viewSaveTimer);
      this.viewSaveTimer = null;
    }
    const doc = store.doc;
    if (!doc) return;
    const state = this.getViewState();
    if (state) saveDocViewState(doc.id, state);
  }

  private scheduleSaveViewState(): void {
    if (!store.doc) return;
    if (this.viewSaveTimer !== null) window.clearTimeout(this.viewSaveTimer);
    this.viewSaveTimer = window.setTimeout(() => {
      this.viewSaveTimer = null;
      this.saveViewStateNow();
    }, 280);
  }

  scrollToPage(index: number, destYNorm?: number): void {
    const page = store.doc?.pages[index];
    if (!page) return;
    const host = this.hosts.get(page.id);
    if (!host) return;
    const yOffset =
      destYNorm !== undefined && destYNorm > 0 && page.rotation === 0
        ? destYNorm * this.getPageHeight(host.index)
        : 0;
    const targetTop = Math.max(0, this.getPageTop(host.index) + yOffset - 20);
    this.zoomOutClampGuardUntil = 0;
    this.syncWindow(false, targetTop);
    this.el.scrollTop = targetTop;
    this.updateBackdrop();
    this.cancelOffscreenPendingRenders();
    store.setCurrentPage(index);
    this.renderVisiblePages();
    this.scheduleSaveViewState();
  }

  async rebuildPages(
    options: {
      preservePage?: boolean;
      fitInitialZoom?: boolean;
      savedView?: SavedViewState | null;
      onZoomReady?: () => void;
      onFirstPaint?: () => void;
    } = {}
  ): Promise<void> {
    const { preservePage = false, fitInitialZoom = false, savedView = null, onZoomReady, onFirstPaint } = options;
    const token = ++this.rebuildToken;
    const targetPageIndex = store.currentPageIndex;

    const doc = store.doc;
    if (!doc) {
      for (const h of this.renderedHosts) {
        this.releaseHostCanvases(h);
      }
      this.renderedHosts.clear();
      this.mountedStages.clear();
      this.clearPreviewCache();
      this.lastCacheDocId = null;
      this.closeGoToPage();
      this.pageBadgeEl.classList.remove('is-visible');
      this.hosts.clear();
      this.hostList = [];
      this.baseTops = new Float64Array(0);
      this.totalBaseHeight = 0;
      this.uniformPageBaseH = 0;
      this.backdropEl.hidden = true;
      this.mountedStart = 0;
      this.mountedEnd = -1;
      this.stack.dataset.totalPages = '0';
      this.windowEl.innerHTML = '';
      this.updateVirtualSpacers();
      return;
    }

    if (this.lastCacheDocId !== doc.id) {
      this.clearPreviewCache();
      this.lastCacheDocId = doc.id;
    }

    // Resolve ONLY the immediate visible window (all pages if <= 12, otherwise just page 0 + active page + 1 neighbor)
    // so opening a 4,000-page book starts painting Page 1 after 2 worker IPC calls instead of 32!
    const validPages = doc.pages.filter((spec) => hasSourceDoc(doc, spec.docId));
    if (validPages.length === 0) return;

    const resolvedMap = new Map<number, { width: number; height: number }>();
    const uniqueSrcIds = Array.from(new Set(validPages.map((p) => p.docId)));
    const eagerAll = validPages.length <= 300;

    if (eagerAll) {
      // Single batch C++ call per source PDF (~0.3ms for 10 pages, ~8ms for 300 pages): 100% exact layout from frame 0!
      const allBySrc = new Map<string, { widths: Float32Array; heights: Float32Array }>();
      await Promise.all(
        uniqueSrcIds.map(async (srcId) => {
          if (!hasSourceDoc(doc, srcId)) return;
          const batch = await getAllPageSizes(doc, srcId, true);
          allBySrc.set(srcId, batch);
        })
      );
      for (let i = 0; i < validPages.length; i++) {
        const spec = validPages[i];
        const batch = allBySrc.get(spec.docId);
        if (!batch || spec.sourcePageIndex >= batch.widths.length) continue;
        const natW = batch.widths[spec.sourcePageIndex] || 612;
        const natH = batch.heights[spec.sourcePageIndex] || 792;
        const swap = spec.rotation === 90 || spec.rotation === 270;
        resolvedMap.set(i, { width: swap ? natH : natW, height: swap ? natW : natH });
      }
    } else {
      // Fetch Page 0, Page 1, and target page sizes INSIDE loadDoc (1 single IPC instead of 5 sequential round-trips!)
      const eagerIndices = new Set<number>([0]);
      if (validPages.length > 1) eagerIndices.add(1);
      const center = Math.max(0, Math.min(validPages.length - 1, targetPageIndex));
      eagerIndices.add(center);
      if (center + 1 < validPages.length) eagerIndices.add(center + 1);

      const bySrc = new Map<string, Set<number>>();
      for (const i of eagerIndices) {
        const spec = validPages[i];
        if (!hasSourceDoc(doc, spec.docId)) continue;
        let set = bySrc.get(spec.docId);
        if (!set) {
          set = new Set();
          bySrc.set(spec.docId, set);
        }
        set.add(spec.sourcePageIndex);
      }

      const loadedSizes = new Map<string, Record<number, { width: number; height: number; baseRotation: number }>>();
      await Promise.all(
        Array.from(bySrc.entries()).map(async ([srcId, srcPages]) => {
          const info = await loadPdfDocument(doc, srcId, Array.from(srcPages));
          if (info.pageSizes) loadedSizes.set(srcId, info.pageSizes);
        })
      );

      const missing: number[] = [];
      for (const i of eagerIndices) {
        const spec = validPages[i];
        const raw = loadedSizes.get(spec.docId)?.[spec.sourcePageIndex];
        if (raw) {
          const swap = spec.rotation === 90 || spec.rotation === 270;
          resolvedMap.set(i, { width: swap ? raw.height : raw.width, height: swap ? raw.width : raw.height });
        } else if (hasSourceDoc(doc, spec.docId)) {
          missing.push(i);
        }
      }
      if (missing.length > 0) {
        await Promise.all(
          missing.map(async (i) => {
            const spec = validPages[i];
            const size = await getPageSize(doc, spec.docId, spec.sourcePageIndex, spec.rotation);
            resolvedMap.set(i, { width: size.width, height: size.height });
          })
        );
      }
    }
    if (token !== this.rebuildToken) return;

    const firstSpec = validPages[0];
    const firstResolved = resolvedMap.get(0) ?? { width: 612, height: 792 };
    const firstSwap = firstSpec.rotation === 90 || firstSpec.rotation === 270;
    const firstNatural = firstSwap
      ? { width: firstResolved.height, height: firstResolved.width }
      : firstResolved;
    // Anchor uniform column width to Page 1's natural unrotated width,
    // and estimate unresolved body pages from Page 2 if available (cover pages often differ from body pages!).
    this.refWidth = Math.max(100, firstNatural.width);
    const bodySpec = validPages[1];
    const bodyResolved = resolvedMap.get(1);
    const bodySwap = bodySpec && (bodySpec.rotation === 90 || bodySpec.rotation === 270);
    const fallbackSize = bodyResolved
      ? bodySwap
        ? { width: bodyResolved.height, height: bodyResolved.width }
        : bodyResolved
      : firstNatural;

    const sizes = validPages.map((spec, i) => {
      const exact = resolvedMap.get(i);
      if (exact) return { spec, width: exact.width, height: exact.height, resolved: true };
      const rotSwap = spec.rotation === 90 || spec.rotation === 270;
      return {
        spec,
        width: rotSwap ? fallbackSize.height : fallbackSize.width,
        height: rotSwap ? fallbackSize.width : fallbackSize.height,
        resolved: false,
      };
    });

    // Set initial zoom BEFORE creating wrappers & starting canvas renders (no double-render race!):
    // If reopening on the same viewport class/width, restore saved zoom; otherwise fit cleanly to width.
    const curVw = window.innerWidth;
    const sameViewport =
      Boolean(savedView) &&
      Math.abs(savedView!.vw - curVw) <= 48 &&
      (savedView!.vw <= 768) === (curVw <= 768);
    if (fitInitialZoom && sizes.length > 0) {
      if (sameViewport && savedView && savedView.zoom >= 0.25 && savedView.zoom <= 3) {
        store.zoom = savedView.zoom;
      } else {
        store.zoom = Math.round(this.computeFitWidth(this.refWidth, 1.25) * 100) / 100;
      }
      onZoomReady?.();
    }
    this.currentZoom = store.zoom;
    this.windowEl.style.gap = `${(20 * store.zoom).toFixed(2)}px`;

    // Reuse already-rendered hosts when merging/reordering/deleting pages so painted canvases never flash blank
    const prevHosts = new Map(this.hosts);
    this.hosts.clear();
    this.hostList = [];
    const nextRendered = new Set<PageHost>();
    const nextMounted = new Set<PageHost>();

    // Index existing overlays by pageId in O(overlays) instead of scanning overlays per page (O(pages * overlays))
    const pagesWithOverlays = new Set(doc.overlays.map((o) => o.pageId));

    for (let i = 0; i < sizes.length; i++) {
      const { spec, width, height, resolved } = sizes[i];
      const reusable = prevHosts.get(spec.id);
      if (
        reusable &&
        reusable.pageSpec.docId === spec.docId &&
        reusable.pageSpec.sourcePageIndex === spec.sourcePageIndex &&
        reusable.pageSpec.rotation === spec.rotation &&
        (!resolved || (Math.abs(reusable.baseWidth - width) < 0.5 && Math.abs(reusable.baseHeight - height) < 0.5))
      ) {
        reusable.index = i;
        reusable.pageSpec = { ...spec };
        if (reusable.wrapper) reusable.wrapper.dataset.pageIndex = String(i);
        if (resolved) reusable.sizeResolved = true;
        this.hosts.set(spec.id, reusable);
        this.hostList.push(reusable);
        if (reusable.renderedScale > 0 && reusable.canvas) nextRendered.add(reusable);
        if (pagesWithOverlays.has(spec.id) || (reusable.overlayLayer && reusable.overlayLayer.childElementCount > 0)) {
          this.renderPageOverlays(reusable);
        }
        if (reusable.stage && reusable.wrapper && reusable.stage.parentNode === reusable.wrapper) {
          nextMounted.add(reusable);
        }
        continue;
      }

      // Lightweight plain-JS host record: DOM nodes (wrapper + stage + 7 layers) are created LAZILY in ensureHostDom()
      // ONLY when a page enters the ~8-12 page visible window (drops 18,684 DOM allocations -> ~100 on 2,000+ page books!).
      const host: PageHost = {
        index: i,
        pageSpec: { ...spec },
        wrapper: null,
        canvas: null,
        pendingCanvas: null,
        pendingScale: 0,
        cropCanvas: null,
        pendingCropCanvas: null,
        cropScale: 0,
        cropRect: null,
        stage: null,
        textLayer: null,
        linkLayer: null,
        searchLayer: null,
        formLayer: null,
        detectedLayer: null,
        overlayLayer: null,
        draftLayer: null,
        renderedScale: 0,
        baseWidth: width,
        baseHeight: height,
        sizeResolved: resolved,
        formLoaded: false,
        linksLoaded: false,
        textLoaded: false,
        cancelTextLayer: null,
        detectedFields: [],
        detectedOverlayIds: new Set(),
        searchPaintSig: '',
      };
      this.hosts.set(spec.id, host);
      this.hostList.push(host);
      if (pagesWithOverlays.has(spec.id)) {
        this.renderPageOverlays(host);
        if (host.stage && host.wrapper && host.stage.parentNode === host.wrapper) nextMounted.add(host);
      }
    }

    // Release canvases of any removed or replaced (e.g. rotated) hosts
    for (const old of prevHosts.values()) {
      if (this.hosts.get(old.pageSpec.id) !== old) {
        this.releaseHostCanvases(old);
      }
    }
    this.renderedHosts = nextRendered;
    this.mountedStages = nextMounted;
    this.stack.dataset.totalPages = String(sizes.length);
    this.recomputeLayoutMetrics(0);

    let initialScrollTop = this.el.scrollTop;
    let initialScrollLeft = 0;
    if (savedView && !preservePage && sizes.length > 0) {
      const clampedIdx = Math.max(0, Math.min(sizes.length - 1, savedView.pageIndex));
      const relY = Math.max(-0.15, Math.min(1.0, savedView.pageRelY || 0));
      initialScrollTop = Math.max(0, this.getPageTop(clampedIdx) + relY * this.getPageHeight(clampedIdx));
      if (sameViewport && savedView.pageRelX > 0) {
        const padX = window.innerWidth <= 768 ? 10 : 32;
        const pageW = this.refWidth * store.zoom;
        const maxLeft = Math.max(0, padX + pageW + padX - this.el.clientWidth);
        initialScrollLeft = Math.max(0, Math.min(maxLeft, padX + savedView.pageRelX * pageW));
      }
    } else if (preservePage && targetPageIndex > 0 && targetPageIndex < sizes.length) {
      initialScrollTop = Math.max(0, this.getPageTop(targetPageIndex) - 20);
    } else if (!preservePage) {
      initialScrollTop = 0;
    }
    this.mountedStart = 0;
    this.mountedEnd = -1;
    this.suppressScrollBadgeUntil = performance.now() + 200;
    this.syncWindow(true, initialScrollTop);
    this.el.scrollTop = initialScrollTop;
    if (!preservePage) this.el.scrollLeft = initialScrollLeft;
    this.updateBackdrop();

    this.syncCursorClass();
    if (this.searchMatchesByPage.size > 0) {
      this.renderVisibleSearchHighlights();
    }

    // Paint ALL currently on-screen pages first with exclusive worker access, then forms + 1.5x viewport pre-render buffer
    const viewTop = this.el.scrollTop;
    const viewBot = viewTop + this.el.clientHeight;
    const margin = this.getPreRenderMargin();
    const candidates = this.getHostsInRange(viewTop - margin, viewBot + margin);
    const visibleHosts: PageHost[] = [];
    const bufferHosts: PageHost[] = [];
    for (const host of candidates) {
      const top = this.getPageTop(host.index);
      const bot = top + this.getPageHeight(host.index);
      if (bot >= viewTop - 120 && top <= viewBot + 120) {
        visibleHosts.push(host);
      } else {
        bufferHosts.push(host);
      }
    }
    if (visibleHosts.length === 0 && this.hostList.length > 0) {
      visibleHosts.push(this.hostList[Math.min(targetPageIndex, this.hostList.length - 1)]);
    }

    let revealed = false;
    const revealOnce = () => {
      if (revealed) return;
      revealed = true;
      onFirstPaint?.();
    };

    try {
      // PRIORITY 0: Paint the primary visible page FIRST and reveal immediately (don't block Home->Doc
      // transition waiting on a 2nd/3rd partially visible page!), then paint any remaining visible pages right behind it.
      const primaryHost =
        visibleHosts.find((h) => h.index === targetPageIndex) ?? visibleHosts[0];
      if (primaryHost) {
        await this.ensureCanvasRendered(primaryHost, true);
        if (token !== this.rebuildToken) return;
        revealOnce();
      }
      const restVisible = visibleHosts.filter((h) => h !== primaryHost);
      if (restVisible.length > 0) {
        await Promise.all(restVisible.map((vh) => this.ensureCanvasRendered(vh, true)));
        if (token !== this.rebuildToken) return;
      }
      revealOnce();
    } finally {
      revealOnce();
    }

    // PRIORITY 1: Interactive layers (text selection + links + forms) ONLY after every visible pixel is painted
    for (const vh of visibleHosts) {
      if (token !== this.rebuildToken) return;
      void this.ensureTextLayerLoaded(vh);
      void this.ensureLinksLoaded(vh);
      void this.ensureFormsLoaded(vh);
    }

    // PRIORITY 2: Pre-render off-screen buffer pages sequentially
    for (const bh of bufferHosts) {
      if (token !== this.rebuildToken || this.isBackgroundPaused()) return;
      if (!this.isNearViewport(bh, this.getPreRenderMargin())) continue;
      await this.ensureCanvasRendered(bh, false);
    }

    // PRIORITY 3: For huge (>300 page) books, resolve all exact page sizes once in a single background C++ pass
    // (~100ms for 4,000 pages) so scrubbing the scrollbar later NEVER triggers per-page layout shifts or page-number jumps!
    if (!eagerAll && token === this.rebuildToken) {
      void this.resolveAllPageSizesInBackground(doc, uniqueSrcIds, token);
    }
  }

  private async resolveAllPageSizesInBackground(doc: NonNullable<typeof store.doc>, srcIds: string[], token: number): Promise<void> {
    const allBySrc = new Map<string, { widths: Float32Array; heights: Float32Array }>();
    try {
      for (const srcId of srcIds) {
        if (token !== this.rebuildToken || store.doc !== doc) return;
        if (!hasSourceDoc(doc, srcId)) continue;
        const batch = await getAllPageSizes(doc, srcId, false);
        allBySrc.set(srcId, batch);
      }
    } catch {
      return;
    }
    if (token !== this.rebuildToken || store.doc !== doc) return;

    let changed = false;
    const anchorIdx = Math.max(0, Math.min(this.hostList.length - 1, store.currentPageIndex));
    const anchorVisOffset = this.el.scrollTop - this.getPageTop(anchorIdx);

    for (const host of this.hostList) {
      const batch = allBySrc.get(host.pageSpec.docId);
      if (!batch || host.pageSpec.sourcePageIndex >= batch.widths.length) continue;
      const natW = batch.widths[host.pageSpec.sourcePageIndex] || 612;
      const natH = batch.heights[host.pageSpec.sourcePageIndex] || 792;
      const swap = host.pageSpec.rotation === 90 || host.pageSpec.rotation === 270;
      const w = swap ? natH : natW;
      const h = swap ? natW : natH;
      host.sizeResolved = true;
      if (Math.abs(host.baseWidth - w) > 0.5 || Math.abs(host.baseHeight - h) > 0.5) {
        host.baseWidth = w;
        host.baseHeight = h;
        if (host.stage) {
          host.stage.style.width = `${w}px`;
          host.stage.style.height = `${h}px`;
        }
        if (host.wrapper?.isConnected) this.applyHostZoom(host, store.zoom);
        changed = true;
      }
    }
    if (!changed) return;

    this.recomputeLayoutMetrics(0);
    // Only adjust scrollTop when the user isn't actively dragging the scrollbar
    if (performance.now() - this.lastUserScrollAt > 140) {
      const nextScrollTop = Math.max(0, this.getPageTop(anchorIdx) + anchorVisOffset);
      this.suppressScrollBadgeUntil = performance.now() + 140;
      this.updateVirtualSpacers();
      if (Math.abs(this.el.scrollTop - nextScrollTop) > 1) {
        this.el.scrollTop = nextScrollTop;
      }
      this.updateBackdrop();
    } else {
      this.updateVirtualSpacers();
      this.updateBackdrop();
    }
  }

  syncFormValues(): void {
    const doc = store.doc;
    if (!doc) return;
    for (const host of this.mountedStages) {
      if (!host.formLayer || host.formLayer.childElementCount === 0) continue;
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
    const prevZoom = this.currentZoom || zoom;
    const zoomToken = ++this.zoomSessionToken;
    const viewRect = this.el.getBoundingClientRect();
    const anchor = this.pendingZoomAnchor;
    this.pendingZoomAnchor = null;

    // Anchor zoom around the pinch/cursor point (or viewport center) so zooming NEVER jumps you to another page
    const startClientX = anchor ? anchor.startClientX : viewRect.left + viewRect.width / 2;
    const startClientY = anchor ? anchor.startClientY : viewRect.top + viewRect.height / 2;
    const endClientX = anchor ? anchor.endClientX : startClientX;
    const endClientY = anchor ? anchor.endClientY : startClientY;

    const startOffsetX = startClientX - viewRect.left;
    const startOffsetY = startClientY - viewRect.top;
    const endOffsetX = endClientX - viewRect.left;
    const endOffsetY = endClientY - viewRect.top;
    const docAnchorX = this.el.scrollLeft + startOffsetX;
    const docAnchorY = this.el.scrollTop + startOffsetY;

    const nearIdx = this.findHostIndexNearY(docAnchorY, prevZoom);
    let anchorHost: PageHost | undefined = anchor?.host;
    if (!anchorHost && nearIdx >= 0) {
      let bestDist = Infinity;
      for (let i = Math.max(0, nearIdx - 1); i <= Math.min(this.hostList.length - 1, nearIdx + 1); i++) {
        const top = this.getPageTop(i, prevZoom);
        const bottom = top + this.getPageHeight(i, prevZoom);
        if (docAnchorY >= top && docAnchorY <= bottom) {
          anchorHost = this.hostList[i];
          break;
        }
        const dist = Math.min(Math.abs(docAnchorY - top), Math.abs(docAnchorY - bottom));
        if (dist < bestDist) {
          bestDist = dist;
          anchorHost = this.hostList[i];
        }
      }
    }

    const oldTop = anchorHost ? this.getPageTop(anchorHost.index, prevZoom) : 0;
    const oldH = anchorHost ? this.getPageHeight(anchorHost.index, prevZoom) : 1;
    const rawRelY = anchorHost ? (docAnchorY - oldTop) / Math.max(1, oldH) : 0;
    const relY = anchor?.relY !== undefined ? anchor.relY : Math.max(-0.1, Math.min(1.1, rawRelY));
    const relX =
      anchor?.relX !== undefined
        ? anchor.relX
        : anchorHost && anchorHost.wrapper?.isConnected
          ? (docAnchorX - anchorHost.wrapper.offsetLeft) / Math.max(1, anchorHost.wrapper.offsetWidth)
          : 0.5;

    // Compute target scrollTop BEFORE mutating page heights/spacers so zooming OUT never shrinks
    // scrollHeight underneath a large scrollTop (which causes iOS UIScrollView to clamp to the bottom of the PDF!).
    const targetTop = anchorHost
      ? Math.max(
          0,
          this.getPageTop(anchorHost.index, zoom) + relY * this.getPageHeight(anchorHost.index, zoom) - endOffsetY
        )
      : undefined;

    if (targetTop !== undefined && zoom < prevZoom) {
      // Cancel any active iOS UIScrollView touch-pan/momentum tracker whose cached pre-zoom contentOffset
      // would otherwise overwrite scrollTop and slam to maxScroll (last page) when scrollHeight shrinks!
      if (this.el.scrollTop > targetTop + 20) {
        this.el.style.overflow = 'hidden';
        void this.el.offsetHeight;
        this.el.style.overflow = '';
      }
      this.expectedZoomScrollTop = targetTop;
      this.suppressZoomScrollUntil = performance.now() + 140;
      this.zoomOutClampGuardUntil = performance.now() + 260;
      this.el.scrollTop = targetTop;
    } else {
      this.zoomOutClampGuardUntil = 0;
    }

    // Apply non-inherited width/height/transform directly to ONLY the ~6-12 mounted pages (0 style recalc on 3,000 text spans!)
    this.currentZoom = zoom;
    this.windowEl.style.gap = `${(20 * zoom).toFixed(2)}px`;
    if (this.mountedEnd >= this.mountedStart) {
      for (let i = this.mountedStart; i <= Math.min(this.mountedEnd, this.hostList.length - 1); i++) {
        const h = this.hostList[i];
        if (zoom < prevZoom && h.cropCanvas && h.cropRect && (h.cropRect.w < 0.98 || h.cropRect.h < 0.98)) {
          this.releaseHostCrop(h);
        }
        this.applyHostZoom(h, zoom);
      }
    }

    if (anchorHost && targetTop !== undefined) {
      this.syncWindow(false, targetTop, zoom);
      this.el.scrollTop = targetTop;
      // Record exact programmatic scrollTop so the async scroll event NEVER hijacks zoom with stale intermediate renders!
      this.expectedZoomScrollTop = this.el.scrollTop;
      this.suppressZoomScrollUntil = performance.now() + 140;
      // Guard against async iOS UIScrollView bottom-clamp after shrinking scrollHeight on zoom-out
      if (zoom < prevZoom) {
        this.zoomOutClampGuardUntil = performance.now() + 260;
        const expected = targetTop;
        const tok = zoomToken;
        const verifyNotBottomClamped = () => {
          const maxScroll = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
          const clampedToBottom = maxScroll > 400 && this.el.scrollTop >= maxScroll - 60 && expected < maxScroll - 250;
          if (tok === this.zoomSessionToken && !this.gpuZoomActive && clampedToBottom) {
            this.expectedZoomScrollTop = expected;
            this.suppressZoomScrollUntil = performance.now() + 90;
            this.el.scrollTop = expected;
            this.syncWindow(false, expected, store.zoom);
            this.syncActivePageFromScroll();
          }
        };
        requestAnimationFrame(() => {
          verifyNotBottomClamped();
          requestAnimationFrame(verifyNotBottomClamped);
        });
      }
      const anchorWrap = anchorHost.wrapper;
      const pageLeft = anchorWrap?.isConnected ? anchorWrap.offsetLeft : 0;
      const pageW = anchorWrap?.isConnected ? anchorWrap.offsetWidth : this.refWidth * zoom;
      const padRight = window.innerWidth <= 768 ? 10 : 32;
      const maxAnchorLeft = Math.max(0, pageLeft + pageW + padRight - this.el.clientWidth);
      if (maxAnchorLeft > 1 && anchorWrap?.isConnected) {
        const targetLeft = pageLeft + relX * pageW - endOffsetX;
        this.el.scrollLeft = Math.max(0, Math.min(maxAnchorLeft, targetLeft));
      } else {
        this.el.scrollLeft = 0;
      }
      this.syncActivePageFromScroll();
      this.updateBackdrop(zoom);
      this.scheduleSaveViewState();
    } else {
      this.syncWindow(false, undefined, zoom);
      this.updateBackdrop(zoom);
      this.scheduleSaveViewState();
    }

    // Re-clamp any visible selection pill for the new zoom (O(mountedStages), never scanning 4,000 pages)
    for (const host of this.mountedStages) {
      if (!host.overlayLayer || host.overlayLayer.childElementCount === 0) continue;
      host.overlayLayer.querySelectorAll<HTMLDivElement>('.overlay-pill').forEach((pill) => {
        pill.style.removeProperty('--pill-shift');
        clampPillIntoView(this.el, pill);
      });
    }

    const mode = this.nextZoomMode;
    this.nextZoomMode = 'discrete';

    // Cancel any queued stale-scale pending renders from a previous zoom step so they never block the new zoom!
    for (const h of this.renderedHosts) {
      if (h.pendingCanvas && zoom * this.getPageDisplayScale(h) > h.pendingScale * 1.05) {
        cancelPageRender(h.pendingCanvas);
        h.pendingCanvas.width = 0;
        h.pendingCanvas.height = 0;
        h.pendingCanvas.remove();
        h.pendingCanvas = null;
        h.pendingScale = 0;
        if (!h.canvas) this.renderedHosts.delete(h);
      }
    }

    const runZoomSharpen = () => {
      this.zoomRenderTimer = null;
      if (zoomToken !== this.zoomSessionToken) return;
      const viewTop = this.el.scrollTop;
      const viewBot = viewTop + this.el.clientHeight;
      const margin = window.innerWidth <= 768 ? 400 : this.getPreRenderMargin();
      const nearby = this.getHostsInRange(viewTop - margin, viewBot + margin);
      const nearbySet = new Set(nearby);
      const onScreen: Array<{ host: PageHost; overlap: number }> = [];
      const buffered: PageHost[] = [];

      for (const host of nearby) {
        const top = this.getPageTop(host.index);
        const bot = top + this.getPageHeight(host.index);
        const isVis = bot >= viewTop - 80 && top <= viewBot + 80;
        const targetScale = store.zoom * this.getPageDisplayScale(host);
        if (!this.needsViewportCrop(host, store.zoom) && host.cropCanvas) {
          // Keep promoted pinch crop visible until the full-page canvas is sharp so small pinches never flash blurry!
          if (host.renderedScale > 0 && targetScale <= host.renderedScale * 1.08) {
            this.releaseHostCrop(host);
          }
        }
        if (isVis && this.needsViewportCrop(host, store.zoom)) {
          // High zoom: if viewport crop is already at final native-Retina scale (e.g. promoted from pinch overlay!),
          // skip re-rendering completely -> ZERO post-release sharpening pop!
          if (!this.isCropSufficient(host, store.zoom)) {
            onScreen.push({ host, overlap: Math.min(viewBot, bot) - Math.max(viewTop, top) });
          }
          continue;
        }
        if (host.renderedScale > 0 && targetScale <= host.renderedScale * 1.08) continue;
        if (isVis) {
          onScreen.push({ host, overlap: Math.min(viewBot, bot) - Math.max(viewTop, top) });
        } else {
          buffered.push(host);
        }
      }
      onScreen.sort((a, b) => b.overlap - a.overlap);
      for (const host of this.renderedHosts) {
        const targetScale = store.zoom * this.getPageDisplayScale(host);
        if (!nearbySet.has(host)) {
          if (host.cropCanvas) this.releaseHostCrop(host);
          if (targetScale > host.renderedScale * 1.08) host.renderedScale = 0;
        }
      }

      void Promise.all(
        onScreen.map(async (x) => {
          if (this.needsViewportCrop(x.host, store.zoom)) {
            await this.ensureCropRendered(x.host, store.zoom);
          } else {
            await this.ensureCanvasRendered(x.host, true);
            if (!this.needsViewportCrop(x.host, store.zoom) && x.host.cropCanvas) {
              this.releaseHostCrop(x.host);
            }
          }
        })
      ).then(async () => {
        const maxBuf = window.innerWidth <= 768 ? 1 : buffered.length;
        for (let i = 0; i < Math.min(maxBuf, buffered.length); i++) {
          const h = buffered[i];
          if (zoomToken !== this.zoomSessionToken || this.isBackgroundPaused()) break;
          if (!this.isNearViewport(h, margin)) continue;
          await this.ensureCanvasRendered(h, false);
        }
      });
    };

    if (this.zoomRenderTimer !== null) window.clearTimeout(this.zoomRenderTimer);
    if (mode === 'immediate') {
      // Pinch release & double-tap: sharpen immediately with 0ms dead delay!
      runZoomSharpen();
    } else {
      // Discrete button/key zoom: 16ms (1 frame to coalesce rapid taps); continuous trackpad wheel: 55ms
      const delayMs = mode === 'continuous' ? 55 : 16;
      this.zoomRenderTimer = window.setTimeout(runZoomSharpen, delayMs);
    }
  }

  syncCursorClass(): void {
    this.el.dataset.tool = store.tool;
    this.el.dataset.detect = store.detectFields ? 'on' : 'off';
  }

  renderAllOverlays(): void {
    const doc = store.doc;
    if (!doc) return;
    const targets = new Set<PageHost>(this.mountedStages);
    for (const ov of doc.overlays) {
      const h = this.hosts.get(ov.pageId);
      if (h) targets.add(h);
    }
    for (const host of targets) {
      if (host.detectedLayer && host.detectedLayer.childElementCount > 0) {
        this.syncDetectedValues(host);
      }
      this.renderPageOverlays(host);
    }
  }

  setSearchMatches(matches: SearchMatch[], activeIndex: number, scrollToActive = true): void {
    const token = ++this.searchRenderToken;
    const prevHadMatches = this.searchMatchesByPage.size > 0;
    this.activeSearchIndex = matches.length > 0 ? Math.max(0, Math.min(matches.length - 1, activeIndex)) : -1;

    this.searchMatchesByPage.clear();
    matches.forEach((match, matchIdx) => {
      const list = this.searchMatchesByPage.get(match.pageId);
      if (list) list.push({ matchIdx, match });
      else this.searchMatchesByPage.set(match.pageId, [{ matchIdx, match }]);
    });

    // Clear highlights on any pages that no longer have matches (O(mounted pages), never O(4000))
    if (matches.length === 0) {
      if (prevHadMatches) {
        for (const host of this.mountedStages) {
          if (host.searchLayer && host.searchLayer.childElementCount > 0) host.searchLayer.innerHTML = '';
          host.searchPaintSig = '';
        }
      }
      return;
    }

    if (scrollToActive && this.activeSearchIndex >= 0) {
      const active = matches[this.activeSearchIndex];
      const host = this.hosts.get(active.pageId);
      const doc = store.doc;
      if (host && doc) {
        const pageEntries = this.searchMatchesByPage.get(active.pageId) ?? [];
        void resolvePageMatchRects(
          doc,
          host.pageSpec,
          pageEntries.map((e) => e.match)
        ).then((rectGroups) => {
          if (token !== this.searchRenderToken || store.doc !== doc) return;
          this.paintPageSearchHighlights(host, pageEntries, rectGroups);
          const activeLocalIdx = pageEntries.findIndex((e) => e.matchIdx === this.activeSearchIndex);
          const activeRect = rectGroups[activeLocalIdx]?.[0];
          const targetY = Math.max(
            0,
            this.getPageTop(host.index) +
              (activeRect ? activeRect.y * this.getPageHeight(host.index) : 0) -
              Math.max(80, this.el.clientHeight * 0.34)
          );
          this.syncWindow(false, targetY);
          this.el.scrollTop = targetY;
          this.updateBackdrop();
          if (activeRect && this.el.scrollWidth > this.el.clientWidth + 2 && host.wrapper?.isConnected) {
            const targetX =
              host.wrapper.offsetLeft + activeRect.x * host.wrapper.offsetWidth - this.el.clientWidth * 0.25;
            this.el.scrollLeft = Math.max(0, targetX);
          }
          store.setCurrentPage(active.pageIndex);
          // Paint the matched page immediately; nearby pages fill in naturally without blocking search typing
          void this.ensureCanvasRendered(host, true);
          this.renderVisibleSearchHighlights();
        });
        return;
      }
    }

    this.renderVisibleSearchHighlights();
  }

  private getPageSearchSig(pageEntries: Array<{ matchIdx: number; match: SearchMatch }>): string {
    let activeLocal = -1;
    for (let i = 0; i < pageEntries.length; i++) {
      if (pageEntries[i].matchIdx === this.activeSearchIndex) {
        activeLocal = i;
        break;
      }
    }
    const first = pageEntries[0]?.match;
    const last = pageEntries[pageEntries.length - 1]?.match;
    return `${pageEntries.length}:${activeLocal}:${first?.charStart ?? -1}:${last?.charEnd ?? -1}`;
  }

  private renderVisibleSearchHighlights(): void {
    const doc = store.doc;
    if (!doc) return;
    const token = this.searchRenderToken;
    const viewTop = this.el.scrollTop;
    const viewBot = viewTop + this.el.clientHeight;
    const margin = Math.max(400, this.el.clientHeight * 0.75);
    const nearby = this.getHostsInRange(viewTop - margin, viewBot + margin);

    for (const host of nearby) {
      const pageEntries = this.searchMatchesByPage.get(host.pageSpec.id);
      if (!pageEntries) {
        if (host.searchLayer && host.searchLayer.childElementCount > 0) host.searchLayer.innerHTML = '';
        host.searchPaintSig = '';
        continue;
      }
      const sig = this.getPageSearchSig(pageEntries);
      if (host.searchPaintSig === sig && host.searchLayer && host.searchLayer.childElementCount > 0) continue;
      void resolvePageMatchRects(
        doc,
        host.pageSpec,
        pageEntries.map((e) => e.match)
      ).then((rectGroups) => {
        if (token !== this.searchRenderToken || store.doc !== doc) return;
        this.paintPageSearchHighlights(host, pageEntries, rectGroups);
      });
    }
  }

  private paintPageSearchHighlights(
    host: PageHost,
    pageEntries: Array<{ matchIdx: number; match: SearchMatch }>,
    rectGroups: Array<Array<{ x: number; y: number; w: number; h: number }>>
  ): void {
    const ready = this.mountStage(host);
    host.searchPaintSig = this.getPageSearchSig(pageEntries);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < pageEntries.length; i++) {
      const isActive = pageEntries[i].matchIdx === this.activeSearchIndex;
      const rects = rectGroups[i] ?? [];
      for (const r of rects) {
        const mark = document.createElement('div');
        mark.className = `search-highlight${isActive ? ' is-active' : ''}`;
        mark.style.left = `${r.x * 100}%`;
        mark.style.top = `${r.y * 100}%`;
        mark.style.width = `${r.w * 100}%`;
        mark.style.height = `${r.h * 100}%`;
        frag.appendChild(mark);
      }
    }
    ready.searchLayer.replaceChildren(frag);
  }

  private async ensureCanvasRendered(host: PageHost, force = false, zoomOverride?: number): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    if (!hasSourceDoc(doc, host.pageSpec.docId)) return;

    const targetScale = (zoomOverride ?? store.zoom) * this.getPageDisplayScale(host);
    const effectiveScale = Math.max(host.renderedScale, host.pendingScale);
    const threshold = zoomOverride !== undefined ? 1.04 : 1.08;
    const needsSharpen = effectiveScale === 0 || (!host.canvas && !host.pendingCanvas) || targetScale > effectiveScale * threshold;
    if (!needsSharpen) return;
    if (!force && !this.isNearViewport(host, this.getPreRenderMargin())) return;

    const ready = this.ensureHostDom(host);

    // Cancel any stale lower-res pending render while keeping any existing painted canvas visible underneath
    if (host.pendingCanvas) {
      cancelPageRender(host.pendingCanvas);
      host.pendingCanvas.width = 0;
      host.pendingCanvas.height = 0;
      host.pendingCanvas.remove();
      host.pendingCanvas = null;
      host.pendingScale = 0;
    }

    const nextCanvas = document.createElement('canvas');
    nextCanvas.className = 'pdf-canvas is-pending';
    host.pendingCanvas = nextCanvas;
    host.pendingScale = targetScale;
    this.renderedHosts.add(host);

    try {
      const res = await renderPageToCanvas(
        nextCanvas,
        doc,
        host.pageSpec.docId,
        host.pageSpec.sourcePageIndex,
        host.pageSpec.rotation,
        targetScale,
        {
          priority: force,
          onAttach: () => {
            if (host.pendingCanvas !== nextCanvas || !ready.wrapper.isConnected) return;
            // Attach to live DOM BEFORE drawing the ImageBitmap so WebKit paints immediately on reveal
            if (host.canvas && host.canvas.parentNode === ready.wrapper) {
              host.canvas.after(nextCanvas);
            } else {
              ready.wrapper.prepend(nextCanvas);
            }
          },
        }
      );

      // Refine page dimensions lazily if this page resolved before the background batch completed
      if (!host.sizeResolved && res.baseWidth > 0 && res.baseHeight > 0) {
        host.sizeResolved = true;
        if (Math.abs(host.baseWidth - res.baseWidth) > 0.5 || Math.abs(host.baseHeight - res.baseHeight) > 0.5) {
          const anchorIdx = Math.max(0, Math.min(this.hostList.length - 1, store.currentPageIndex));
          const anchorVisOffset = this.el.scrollTop - this.getPageTop(anchorIdx);
          host.baseWidth = res.baseWidth;
          host.baseHeight = res.baseHeight;
          ready.stage.style.width = `${res.baseWidth}px`;
          ready.stage.style.height = `${res.baseHeight}px`;
          this.applyHostZoom(host, store.zoom);
          this.recomputeLayoutMetrics(host.index);
          this.updateVirtualSpacers();
          // Preserve exact visual position of the active page without fighting an active scrollbar drag
          if (performance.now() - this.lastUserScrollAt > 140) {
            const nextScrollTop = Math.max(0, this.getPageTop(anchorIdx) + anchorVisOffset);
            if (Math.abs(this.el.scrollTop - nextScrollTop) > 1) {
              this.suppressScrollBadgeUntil = performance.now() + 120;
              this.el.scrollTop = nextScrollTop;
            }
          }
        }
      }

      if (host.pendingCanvas === nextCanvas && res.completed && nextCanvas.width > 0) {
        if (!nextCanvas.isConnected) ready.wrapper.prepend(nextCanvas);
        nextCanvas.classList.remove('is-pending');
        const oldCanvas = host.canvas;
        host.canvas = nextCanvas;
        host.renderedScale = targetScale;
        host.pendingCanvas = null;
        host.pendingScale = 0;
        if (oldCanvas && oldCanvas !== nextCanvas) {
          cancelPageRender(oldCanvas);
          oldCanvas.width = 0;
          oldCanvas.height = 0;
          oldCanvas.remove();
        }
        if (!this.gpuZoomActive) {
          this.stashPreviewCache(host, nextCanvas);
          this.onPageRendered?.(host.pageSpec.docId, host.pageSpec.sourcePageIndex, host.pageSpec.rotation, nextCanvas);
        }
        this.mountStage(host);
      } else if (host.pendingCanvas === nextCanvas) {
        nextCanvas.width = 0;
        nextCanvas.height = 0;
        nextCanvas.remove();
        host.pendingCanvas = null;
        host.pendingScale = 0;
        if (!host.canvas) this.renderedHosts.delete(host);
      }
    } catch (err) {
      if (host.pendingCanvas === nextCanvas) {
        nextCanvas.width = 0;
        nextCanvas.height = 0;
        nextCanvas.remove();
        host.pendingCanvas = null;
        host.pendingScale = 0;
        if (!host.canvas) this.renderedHosts.delete(host);
      }
      console.warn('[viewer] ensureCanvasRendered failed:', err);
    }
  }

  private async ensureTextLayerLoaded(host: PageHost): Promise<void> {
    const doc = store.doc;
    if (!doc || host.textLoaded) return;
    if (!this.isNearViewport(host, 200)) return;
    if (!hasSourceDoc(doc, host.pageSpec.docId)) return;

    host.textLoaded = true;
    const ready = this.mountStage(host);
    const task = renderTextLayer(
      ready.textLayer,
      doc,
      host.pageSpec.docId,
      host.pageSpec.sourcePageIndex,
      host.pageSpec.rotation
    );
    host.cancelTextLayer = task.cancel;
    try {
      await task.promise;
    } catch {
      if (host.cancelTextLayer === task.cancel) {
        host.textLoaded = false;
      }
    } finally {
      if (host.cancelTextLayer === task.cancel) {
        host.cancelTextLayer = null;
      }
    }
  }

  private async ensureLinksLoaded(host: PageHost): Promise<void> {
    const doc = store.doc;
    if (!doc || host.linksLoaded) return;
    if (!this.isNearViewport(host, 200)) return;
    if (!hasSourceDoc(doc, host.pageSpec.docId)) return;

    host.linksLoaded = true;
    const links = await extractLinks(
      doc,
      host.pageSpec.docId,
      host.pageSpec.sourcePageIndex,
      host.pageSpec.rotation
    ).catch(() => [] as PdfLinkInfo[]);
    if (store.doc !== doc || !host.linksLoaded) return;
    this.renderLinks(host, links);
  }

  private async ensureFormsLoaded(host: PageHost): Promise<void> {
    const doc = store.doc;
    if (!doc || host.formLoaded) return;
    if (!hasSourceDoc(doc, host.pageSpec.docId)) return;

    host.formLoaded = true;
    const fields = await extractFormFields(
      doc,
      host.pageSpec.docId,
      host.pageSpec.sourcePageIndex,
      host.pageSpec.rotation
    ).catch(() => [] as FormFieldInfo[]);
    if (store.doc !== doc) return;
    if (host.index === 0) {
      store.registerFirstPageFormFields(fields.map((f) => f.name));
    }
    this.renderFormFields(host, fields);

    // Skip expensive vector/text form detection if the user already scrolled away or is typing in Find
    if (!this.isNearViewport(host, 200) || this.isBackgroundPaused()) {
      host.formLoaded = false;
      return;
    }

    const { fields: detected, isFormLike } = await extractDetectedFields(
      doc,
      host.pageSpec.docId,
      host.pageSpec.sourcePageIndex,
      host.pageSpec.rotation,
      fields
    ).catch(() => ({ fields: [] as DetectedField[], isFormLike: false }));
    if (store.doc !== doc) return;
    host.detectedFields = detected;
    const ready = this.ensureHostDom(host);
    ready.detectedLayer.classList.toggle('is-form-like', isFormLike);
    host.detectedOverlayIds = new Set(detected.map((d) => `${host.pageSpec.id}__${d.id}`));
    this.renderDetectedFields(ready);
    if (detected.length > 0 || ready.overlayLayer.childElementCount > 0) {
      this.renderPageOverlays(ready);
    }
  }

  private syncDetectedValues(host: PageHost): void {
    const doc = store.doc;
    if (!doc || !host.detectedLayer) return;
    host.detectedLayer.querySelectorAll<HTMLElement>('[data-detected-overlay-id]').forEach((el) => {
      const overlayId = el.dataset.detectedOverlayId!;
      const existing = doc.overlays.find((o) => o.id === overlayId);
      if (el instanceof HTMLButtonElement) {
        const checked = existing?.type === 'check';
        el.classList.toggle('is-checked', checked);
        el.setAttribute('aria-pressed', String(checked));
        el.innerHTML = checked
          ? `<svg viewBox="0 0 24 24"><polyline points="4 13 10 19 20 5" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
          : '';
      } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (document.activeElement === el) return;
        const val = existing?.type === 'text' ? existing.text : '';
        if (el.value !== val) el.value = val;
        el.classList.toggle('is-filled', Boolean(val.trim()));
      }
    });
  }

  private renderDetectedFields(host: PageHost): void {
    const doc = store.doc;
    if (!doc) return;

    if (host.detectedFields.length === 0) {
      if (host.detectedLayer) host.detectedLayer.innerHTML = '';
      return;
    }
    const ready = this.mountStage(host);
    ready.detectedLayer.innerHTML = '';

    const baseScale = host.baseHeight / 792;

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
        btn.dataset.detectedOverlayId = overlayId;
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
          this.syncDetectedValues(host);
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
        input.dataset.detectedOverlayId = overlayId;
        input.value = val;
        input.placeholder = field.placeholder ?? '';
        input.spellcheck = false;
        input.style.fontSize = `${(field.fontSize * baseScale).toFixed(1)}px`;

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

      ready.detectedLayer.appendChild(wrap);
    }
  }

  private renderLinks(host: PageHost, links: PdfLinkInfo[]): void {
    const doc = store.doc;
    if (!doc || links.length === 0) {
      if (host.linkLayer) host.linkLayer.innerHTML = '';
      return;
    }
    const ready = this.mountStage(host);
    ready.linkLayer.innerHTML = '';

    const frag = document.createDocumentFragment();
    for (const link of links) {
      if (link.destPageIndex !== undefined) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pdf-link-hotspot';
        btn.style.left = `${link.x * 100}%`;
        btn.style.top = `${link.y * 100}%`;
        btn.style.width = `${link.w * 100}%`;
        btn.style.height = `${link.h * 100}%`;
        const targetPageIdx = doc.pages.findIndex(
          (p) => p.docId === host.pageSpec.docId && p.sourcePageIndex === link.destPageIndex
        );
        if (targetPageIdx < 0) continue;
        btn.title = `Go to page ${targetPageIdx + 1}`;
        btn.setAttribute('aria-label', `Go to page ${targetPageIdx + 1}`);
        btn.dataset.destPageIndex = String(targetPageIdx);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const curDoc = store.doc;
          if (!curDoc) return;
          const idx = curDoc.pages.findIndex(
            (p) => p.docId === host.pageSpec.docId && p.sourcePageIndex === link.destPageIndex
          );
          if (idx >= 0) this.scrollToPage(idx, link.destY);
        });
        frag.appendChild(btn);
      } else if (link.url) {
        const a = document.createElement('a');
        a.className = 'pdf-link-hotspot';
        a.href = link.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = link.url;
        a.setAttribute('aria-label', link.url);
        a.style.left = `${link.x * 100}%`;
        a.style.top = `${link.y * 100}%`;
        a.style.width = `${link.w * 100}%`;
        a.style.height = `${link.h * 100}%`;
        a.addEventListener('click', (e) => e.stopPropagation());
        frag.appendChild(a);
      }
    }
    ready.linkLayer.appendChild(frag);
  }

  private renderFormFields(host: PageHost, fields: FormFieldInfo[]): void {
    const doc = store.doc;
    if (!doc || fields.length === 0) {
      if (host.formLayer) host.formLayer.innerHTML = '';
      return;
    }
    const ready = this.mountStage(host);
    ready.formLayer.innerHTML = '';

    const baseScale = host.baseHeight / 792;

    for (const field of fields) {
      const stored = doc.formValues[field.name];
      const currentVal = stored !== undefined ? stored : field.defaultValue;
      const boxPtH = field.h * host.baseHeight;
      const singleFontPt = Math.max(7.5, Math.min(boxPtH * 0.62, 11 * baseScale));
      const multiFontPt = Math.max(7.5, 10.5 * baseScale);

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
        select.style.fontSize = `${singleFontPt.toFixed(1)}px`;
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
        ta.style.fontSize = `${multiFontPt.toFixed(1)}px`;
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
        input.style.fontSize = `${singleFontPt.toFixed(1)}px`;
        input.value = String(currentVal ?? '');
        input.addEventListener('input', () => {
          store.setFormValue(field.name, input.value);
        });
        wrap.appendChild(input);
      }

      ready.formLayer.appendChild(wrap);
    }
  }

  private bindStackInteractions(): void {
    this.stack.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      const wrapper = target.closest<HTMLElement>('.pdf-page');
      const pageId = wrapper?.dataset.pageId;
      if (!pageId) return;
      const host = this.hosts.get(pageId);
      if (!host) return;

      // Let native form inputs and overlay handles handle themselves when in select mode
      if (store.tool === 'select') {
        if (!target.closest('.overlay-item') && !target.closest('.overlay-pill')) {
          store.selectOverlay(null);
        }
        return;
      }

      // Prevent stealing focus from overlay edits
      if (target.closest('.overlay-pill')) return;

      const ready = this.mountStage(host);
      const rect = ready.wrapper.getBoundingClientRect();
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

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
        const el = ready.overlayLayer.querySelector<HTMLElement>(`[data-overlay-id="${item.id}"] .overlay-text-edit`);
        if (el) {
          el.contentEditable = 'true';
          el.classList.add('is-editing');
          el.focus({ preventScroll: true });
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
        startBoxDraw(ready, e, rect, (box) => {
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
        startInkDraw(ready, e, rect);
      }
    });
  }

  private getOverlayContext(): OverlayEditorContext {
    return {
      viewportEl: this.el,
      mountStage: (h) => this.mountStage(h as PageHost),
      getPageDisplayScale: (h) => this.getPageDisplayScale(h as PageHost),
    };
  }

  private renderPageOverlays(host: PageHost): void {
    renderPageOverlaysImpl(this.ensureHostDom(host), this.getOverlayContext());
  }
}
