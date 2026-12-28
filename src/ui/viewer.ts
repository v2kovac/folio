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
  renderPageToCanvas,
  renderTextLayer,
} from '../pdf/renderer';
import { resolvePageMatchRects, type SearchMatch } from '../pdf/search';
import type { DetectedField, FormFieldInfo, OverlayItem, PageSpec, PdfLinkInfo, SavedViewState, TextOverlay } from '../types';
import { iconSvg } from '../icons';

const TEXT_COLORS = ['#111827', '#1d4ed8', '#dc2626', '#15803d'];
const HIGHLIGHT_COLORS = ['#fde047', '#86efac', '#f9a8d4', '#93c5fd'];

interface PageHost {
  index: number;
  pageSpec: PageSpec;
  wrapper: HTMLDivElement;
  canvas: HTMLCanvasElement | null;
  pendingCanvas: HTMLCanvasElement | null;
  pendingScale: number;
  stage: HTMLDivElement;
  textLayer: HTMLDivElement;
  linkLayer: HTMLDivElement;
  searchLayer: HTMLDivElement;
  formLayer: HTMLDivElement;
  detectedLayer: HTMLDivElement;
  overlayLayer: HTMLDivElement;
  draftLayer: HTMLDivElement;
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

export class DocumentViewer {
  el: HTMLDivElement;
  private stack: HTMLDivElement;
  private windowEl: HTMLDivElement;
  private hosts = new Map<string, PageHost>();
  private hostList: PageHost[] = [];
  private baseTops: Float64Array = new Float64Array(0);
  private totalBaseHeight = 0;
  private refWidth = 612;
  private currentZoom = 1;
  private mountedStart = 0;
  private mountedEnd = -1;
  private renderedHosts = new Set<PageHost>();
  private mountedStages = new Set<PageHost>();
  private previewCache = new Map<string, { canvas: HTMLCanvasElement; scale: number }>();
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
  private rebuildToken = 0;
  private zoomSessionToken = 0;
  private scrollRaf: number | null = null;
  private scrollRenderTimer: number | null = null;
  private viewSaveTimer: number | null = null;
  private zoomRenderTimer: number | null = null;
  private lastScrollRenderAt = 0;
  private scrollDir: 1 | -1 = 1;
  private backgroundPausedUntil = 0;
  private scrubPausedUntil = 0;
  private lastUserScrollAt = 0;
  private suppressScrollBadgeUntil = 0;
  private searchMatchesByPage = new Map<string, Array<{ matchIdx: number; match: SearchMatch }>>();
  private activeSearchIndex = -1;
  private searchRenderToken = 0;
  private pendingZoomAnchor: {
    startClientX: number;
    startClientY: number;
    endClientX: number;
    endClientY: number;
  } | null = null;

  constructor(onNeedSignature: () => void) {
    this.onNeedSignature = onNeedSignature;

    this.el = document.createElement('div');
    this.el.className = 'viewer-scroll';
    this.stack = document.createElement('div');
    this.stack.className = 'viewer-stack';
    this.windowEl = document.createElement('div');
    this.windowEl.className = 'viewer-window';
    this.stack.appendChild(this.windowEl);
    this.el.appendChild(this.stack);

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

    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el || e.target === this.stack || e.target === this.windowEl) {
        store.selectOverlay(null);
      }
    });

    this.bindStackInteractions();
    this.bindTouchZoom();

    let lastScrollY = 0;
    this.el.addEventListener(
      'scroll',
      () => {
        const nowEvt = performance.now();
        if (nowEvt >= this.suppressScrollBadgeUntil) {
          this.lastUserScrollAt = nowEvt;
        }
        if (this.scrollRaf === null) {
          this.scrollRaf = requestAnimationFrame(() => {
            this.scrollRaf = null;
            const curY = this.el.scrollTop;
            const deltaY = curY - lastScrollY;
            const velocity = Math.abs(deltaY);
            if (deltaY !== 0) this.scrollDir = deltaY > 0 ? 1 : -1;
            lastScrollY = curY;
            this.syncWindow();
            this.syncActivePageFromScroll();
            if (performance.now() >= this.suppressScrollBadgeUntil) {
              this.showScrollPageBadge();
            }
            this.cancelOffscreenPendingRenders();
            const now = performance.now();
            if (velocity >= 300) {
              // Keep text/links/forms paused during fast flick/scrub so 100% of the worker renders crisp pages + lookahead
              this.scrubPausedUntil = now + 220;
            }
            // Kick off crisp on-screen + directional lookahead renders immediately (0ms delay if worker is idle)
            if (!hasActiveViewerRenders() || now - this.lastScrollRenderAt >= 24) {
              this.lastScrollRenderAt = now;
              this.renderVisiblePages(false);
            }
          });
        }
        if (this.scrollRenderTimer !== null) window.clearTimeout(this.scrollRenderTimer);
        this.scrollRenderTimer = window.setTimeout(() => {
          this.scrollRenderTimer = null;
          this.scrubPausedUntil = 0;
          this.lastScrollRenderAt = performance.now();
          this.syncWindow();
          this.cancelOffscreenPendingRenders();
          this.renderVisiblePages(true);
          this.scheduleSaveViewState();
        }, 75);
      },
      { passive: true }
    );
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
    this.previewCache.set(key, { canvas: thumb, scale });

    const maxEntries = window.innerWidth <= 768 ? 24 : 36;
    while (this.previewCache.size > maxEntries) {
      const oldestKey = this.previewCache.keys().next().value;
      if (oldestKey === undefined) break;
      const old = this.previewCache.get(oldestKey);
      if (old) {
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

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-canvas';
    canvas.width = entry.canvas.width;
    canvas.height = entry.canvas.height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return false;
    ctx.drawImage(entry.canvas, 0, 0);
    host.wrapper.prepend(canvas);
    host.wrapper.classList.add('is-painted');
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
    return now < this.backgroundPausedUntil || now < this.scrubPausedUntil;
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
  }

  private getPageTop(index: number, zoom = store.zoom): number {
    return this.getStackPaddingTop() + (this.baseTops[index] ?? 0) * zoom;
  }

  private getPageHeight(index: number, zoom = store.zoom): number {
    const host = this.hostList[index];
    return (host ? this.getPageDisplayHeight(host) : 792) * zoom;
  }

  private applyHostZoom(host: PageHost, zoom: number): void {
    const effZoom = zoom * this.getPageDisplayScale(host);
    host.wrapper.style.width = `${(this.refWidth * zoom).toFixed(2)}px`;
    host.wrapper.style.height = `${(host.baseHeight * effZoom).toFixed(2)}px`;
    host.stage.style.transform = `scale(${effZoom})`;
    if (host.overlayLayer.childElementCount > 0) {
      host.overlayLayer.style.setProperty('--page-zoom', String(effZoom));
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
          if (h?.stage.parentNode === h?.wrapper && h.overlayLayer.childElementCount === 0 && h.formLayer.childElementCount === 0 && h.detectedLayer.childElementCount === 0 && h.searchLayer.childElementCount === 0 && h.linkLayer.childElementCount === 0) {
            h.stage.remove();
            this.mountedStages.delete(h);
          }
        }
      }
      const frag = document.createDocumentFragment();
      for (let i = nextStart; i <= nextEnd; i++) {
        this.applyHostZoom(list[i], zoom);
        this.paintFromPreviewCache(list[i]);
        frag.appendChild(list[i].wrapper);
      }
      this.windowEl.replaceChildren(frag);
    } else {
      // Sliding window: remove pages leaving the window and insert pages entering without disturbing visible DOM nodes
      for (let i = prevStart; i < nextStart; i++) {
        const h = list[i];
        if (!h) continue;
        h.wrapper.remove();
        if (this.renderedHosts.has(h)) {
          this.releaseHostCanvases(h);
          this.renderedHosts.delete(h);
        }
      }
      for (let i = nextEnd + 1; i <= prevEnd; i++) {
        const h = list[i];
        if (!h) continue;
        h.wrapper.remove();
        if (this.renderedHosts.has(h)) {
          this.releaseHostCanvases(h);
          this.renderedHosts.delete(h);
        }
      }
      if (nextStart < prevStart) {
        const headFrag = document.createDocumentFragment();
        for (let i = nextStart; i < prevStart; i++) {
          this.applyHostZoom(list[i], zoom);
          this.paintFromPreviewCache(list[i]);
          headFrag.appendChild(list[i].wrapper);
        }
        this.windowEl.prepend(headFrag);
      }
      if (nextEnd > prevEnd) {
        const tailFrag = document.createDocumentFragment();
        for (let i = prevEnd + 1; i <= nextEnd; i++) {
          this.applyHostZoom(list[i], zoom);
          this.paintFromPreviewCache(list[i]);
          tailFrag.appendChild(list[i].wrapper);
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

  private mountStage(host: PageHost): void {
    if (host.stage.parentNode !== host.wrapper) {
      host.wrapper.appendChild(host.stage);
    }
    this.mountedStages.add(host);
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

    const onScreen: PageHost[] = [];
    const ahead: PageHost[] = [];
    const behind: PageHost[] = [];
    for (const host of candidates) {
      const top = this.getPageTop(host.index);
      const bot = top + this.getPageHeight(host.index);
      if (bot >= viewTop - 120 && top <= viewBot + 120) {
        onScreen.push(host);
      } else if ((this.scrollDir > 0 && top > viewBot) || (this.scrollDir < 0 && bot < viewTop)) {
        ahead.push(host);
      } else {
        behind.push(host);
      }
    }
    // Always render pages closest in our scroll direction FIRST so incoming pages are already crisp before entering screen
    if (this.scrollDir < 0) {
      ahead.reverse();
    } else {
      behind.reverse();
    }
    const buffered = [...ahead, ...behind];

    // Paint all currently visible canvases first with worker priority, then directional lookahead buffer pages
    const visibleCanvasJobs = onScreen.map((h) => this.ensureCanvasRendered(h, true));
    void Promise.all(visibleCanvasJobs).then(async () => {
      if (loadForms && !this.isBackgroundPaused()) {
        for (const h of onScreen) {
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

  private releaseHostCanvases(host: PageHost): void {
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
    host.wrapper.classList.remove('is-painted');
    if (host.cancelTextLayer) {
      host.cancelTextLayer();
      host.cancelTextLayer = null;
    }
    if (host.textLayer.childElementCount > 0) {
      host.textLayer.innerHTML = '';
    }
    host.textLoaded = false;
    if (host.linkLayer.childElementCount > 0) {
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
        host.textLayer.childElementCount === 0 &&
        host.linkLayer.childElementCount === 0 &&
        host.overlayLayer.childElementCount === 0 &&
        host.formLayer.childElementCount === 0 &&
        host.detectedLayer.childElementCount === 0 &&
        host.searchLayer.childElementCount === 0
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

  private bindTouchZoom(): void {
    let pinching = false;
    let startDist = 0;
    let startZoom = 1;
    let targetZoom = 1;
    let startScrollLeft = 0;
    let startScrollTop = 0;
    let midClientX = 0;
    let midClientY = 0;
    let curMidX = 0;
    let curMidY = 0;
    let cachedRectLeft = 0;
    let cachedRectTop = 0;
    let cachedWinLeft = 0;
    let cachedWinTop = 0;
    let cachedMinZoom = 0.4;
    let pinchRaf: number | null = null;
    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const getTouchDist = (t1: Touch, t2: Touch) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    const applyPinchTransform = () => {
      pinchRaf = null;
      if (!pinching) return;
      const visualRatio = targetZoom / startZoom;
      const originX = startScrollLeft + (midClientX - cachedRectLeft) - cachedWinLeft;
      const originY = startScrollTop + (midClientY - cachedRectTop) - cachedWinTop;
      const tx = curMidX - midClientX + originX * (1 - visualRatio);
      const ty = curMidY - midClientY + originY * (1 - visualRatio);
      this.windowEl.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${visualRatio.toFixed(4)})`;
    };

    this.el.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2) {
          e.preventDefault();
          pinching = true;
          this.zoomSessionToken++;
          this.pauseBackgroundWork(600);
          if (this.zoomRenderTimer !== null) {
            window.clearTimeout(this.zoomRenderTimer);
            this.zoomRenderTimer = null;
          }
          startDist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
          startZoom = store.zoom;
          targetZoom = startZoom;
          startScrollLeft = this.el.scrollLeft;
          startScrollTop = this.el.scrollTop;
          midClientX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          midClientY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          curMidX = midClientX;
          curMidY = midClientY;
          const rect = this.el.getBoundingClientRect();
          cachedRectLeft = rect.left;
          cachedRectTop = rect.top;
          cachedWinLeft = this.windowEl.offsetLeft;
          cachedWinTop = this.windowEl.offsetTop;
          cachedMinZoom = Math.min(0.4, this.getFitWidthScale() * 0.75);
          // Transform ONLY the ~10-page viewer-window (~5,000px) instead of the 2,000,000px stack!
          this.windowEl.style.transformOrigin = '0 0';
          this.windowEl.style.willChange = 'transform';
          return;
        }

        // Double-tap to toggle Fit Width <-> Zoomed In (only in select mode, not on inputs/buttons/links/active text selection)
        if (e.touches.length === 1 && store.tool === 'select') {
          const target = e.target as HTMLElement | null;
          if (target?.closest('input, textarea, select, button, a, .overlay-item')) return;
          if (window.getSelection()?.toString()) return;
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
        targetZoom = Math.max(cachedMinZoom, Math.min(3, startZoom * (dist / startDist)));
        curMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        curMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        if (pinchRaf === null) {
          pinchRaf = requestAnimationFrame(applyPinchTransform);
        }
      },
      { passive: false }
    );

    const finishPinch = () => {
      if (!pinching) return;
      pinching = false;
      if (pinchRaf !== null) {
        cancelAnimationFrame(pinchRaf);
        pinchRaf = null;
      }
      this.windowEl.style.transform = '';
      this.windowEl.style.transformOrigin = '';
      this.windowEl.style.willChange = '';
      // Restore scroll to where the pinch started before anchoring so mid-pinch scroll drift never jumps pages
      this.el.scrollLeft = startScrollLeft;
      this.el.scrollTop = startScrollTop;
      const committed = Math.round(targetZoom * 1000) / 1000;
      if (Math.abs(committed - startZoom) >= 0.005) {
        this.pendingZoomAnchor = {
          startClientX: midClientX,
          startClientY: midClientY,
          endClientX: curMidX,
          endClientY: curMidY,
        };
        store.setZoom(committed);
      }
    };

    this.el.addEventListener('touchend', finishPinch);
    this.el.addEventListener('touchcancel', finishPinch);

    // Desktop trackpad pinch-to-zoom (rAF-coalesced so 120Hz wheel events never thrash layout)
    let pendingWheelZoom: { zoom: number; x: number; y: number } | null = null;
    let wheelRaf: number | null = null;
    const flushWheelZoom = () => {
      wheelRaf = null;
      if (!pendingWheelZoom) return;
      const { zoom, x, y } = pendingWheelZoom;
      pendingWheelZoom = null;
      this.zoomAroundPoint(zoom, x, y);
    };
    this.el.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey || !store.doc) return;
        e.preventDefault();
        const base = pendingWheelZoom ? pendingWheelZoom.zoom : store.zoom;
        const factor = Math.exp(-e.deltaY * 0.01);
        const nextZoom = Math.max(0.25, Math.min(3, base * factor));
        pendingWheelZoom = { zoom: nextZoom, x: e.clientX, y: e.clientY };
        if (wheelRaf === null) {
          wheelRaf = requestAnimationFrame(flushWheelZoom);
        }
      },
      { passive: false }
    );

    // Safari desktop trackpad pinch (ignored while touch-pinching on iOS)
    let safariGestureStartZoom = 1;
    let safariGestureActive = false;
    this.el.addEventListener(
      'gesturestart',
      (e) => {
        e.preventDefault();
        if (pinching || !store.doc) return;
        safariGestureActive = true;
        safariGestureStartZoom = store.zoom;
      },
      { passive: false }
    );
    this.el.addEventListener(
      'gesturechange',
      (e) => {
        e.preventDefault();
        if (!safariGestureActive || pinching || !store.doc) return;
        const ge = e as unknown as { scale?: number; clientX?: number; clientY?: number };
        if (typeof ge.scale !== 'number') return;
        const rect = this.el.getBoundingClientRect();
        const cx = typeof ge.clientX === 'number' && ge.clientX > 0 ? ge.clientX : rect.left + rect.width / 2;
        const cy = typeof ge.clientY === 'number' && ge.clientY > 0 ? ge.clientY : rect.top + rect.height / 2;
        const nextZoom = Math.max(0.25, Math.min(3, safariGestureStartZoom * ge.scale));
        this.zoomAroundPoint(nextZoom, cx, cy);
      },
      { passive: false }
    );
    this.el.addEventListener('gestureend', () => {
      safariGestureActive = false;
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
    const pageLeft = host?.wrapper.isConnected ? host.wrapper.offsetLeft : 0;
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
    this.syncWindow(false, targetTop);
    this.el.scrollTop = targetTop;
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
      const eagerIndices = new Set<number>([0]);
      if (validPages.length > 1) eagerIndices.add(1);
      const center = Math.max(0, Math.min(validPages.length - 1, targetPageIndex));
      eagerIndices.add(center);
      if (center + 1 < validPages.length) eagerIndices.add(center + 1);
      await Promise.all(
        Array.from(eagerIndices).map(async (i) => {
          const spec = validPages[i];
          if (!hasSourceDoc(doc, spec.docId)) return;
          const size = await getPageSize(doc, spec.docId, spec.sourcePageIndex, spec.rotation);
          resolvedMap.set(i, { width: size.width, height: size.height });
        })
      );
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
        reusable.wrapper.dataset.pageIndex = String(i);
        if (resolved) reusable.sizeResolved = true;
        this.hosts.set(spec.id, reusable);
        this.hostList.push(reusable);
        if (reusable.renderedScale > 0 && reusable.canvas) nextRendered.add(reusable);
        if (pagesWithOverlays.has(spec.id) || reusable.overlayLayer.childElementCount > 0) {
          this.renderPageOverlays(reusable);
        }
        if (reusable.stage.parentNode === reusable.wrapper) nextMounted.add(reusable);
        continue;
      }

      const wrapper = document.createElement('div');
      wrapper.className = 'pdf-page';
      wrapper.dataset.pageId = spec.id;
      wrapper.dataset.pageIndex = String(i);
      wrapper.style.setProperty('--base-w', `${width}px`);
      wrapper.style.setProperty('--base-h', `${height}px`);

      // Canonical 1:1 PDF-point stage (mounted lazily on active pages so 4,000-page books have ~10 DOM layers, not 4,000)
      const stage = document.createElement('div');
      stage.className = 'pdf-stage';
      stage.style.width = `${width}px`;
      stage.style.height = `${height}px`;

      const textLayer = document.createElement('div');
      textLayer.className = 'pdf-text-layer textLayer';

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

      const host: PageHost = {
        index: i,
        pageSpec: { ...spec },
        wrapper,
        canvas: null,
        pendingCanvas: null,
        pendingScale: 0,
        stage,
        textLayer,
        linkLayer,
        searchLayer,
        formLayer,
        detectedLayer,
        overlayLayer,
        draftLayer,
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
        if (host.stage.parentNode === host.wrapper) nextMounted.add(host);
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
      // PRIORITY 0: Paint ALL on-screen pages in parallel with 100% exclusive worker + main-thread access.
      // Never let Page 1's text layer, form detector, thumbnail JPEG encode, or IndexedDB save cut ahead of visible Page 2!
      await Promise.all(visibleHosts.map((vh) => this.ensureCanvasRendered(vh, true)));
      if (token !== this.rebuildToken) return;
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
        host.stage.style.width = `${w}px`;
        host.stage.style.height = `${h}px`;
        if (host.wrapper.isConnected) this.applyHostZoom(host, store.zoom);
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
    } else {
      this.updateVirtualSpacers();
    }
  }

  syncFormValues(): void {
    const doc = store.doc;
    if (!doc) return;
    for (const host of this.mountedStages) {
      if (host.formLayer.childElementCount === 0) continue;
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
    let anchorHost: PageHost | undefined;
    if (nearIdx >= 0) {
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
    const relY = Math.max(-0.1, Math.min(1.1, rawRelY));
    const relX =
      anchorHost && anchorHost.wrapper.isConnected
        ? (docAnchorX - anchorHost.wrapper.offsetLeft) / Math.max(1, anchorHost.wrapper.offsetWidth)
        : 0.5;

    // Apply non-inherited width/height/transform directly to ONLY the ~6-12 mounted pages (0 style recalc on 3,000 text spans!)
    this.currentZoom = zoom;
    this.windowEl.style.gap = `${(20 * zoom).toFixed(2)}px`;
    if (this.mountedEnd >= this.mountedStart) {
      for (let i = this.mountedStart; i <= Math.min(this.mountedEnd, this.hostList.length - 1); i++) {
        this.applyHostZoom(this.hostList[i], zoom);
      }
    }

    if (anchorHost) {
      const targetTop = Math.max(
        0,
        this.getPageTop(anchorHost.index, zoom) + relY * this.getPageHeight(anchorHost.index, zoom) - endOffsetY
      );
      this.syncWindow(false, targetTop, zoom);
      this.el.scrollTop = targetTop;
      const pageLeft = anchorHost.wrapper.offsetLeft;
      const pageW = anchorHost.wrapper.offsetWidth;
      const padRight = window.innerWidth <= 768 ? 10 : 32;
      const maxAnchorLeft = Math.max(0, pageLeft + pageW + padRight - this.el.clientWidth);
      if (maxAnchorLeft > 1 && anchorHost.wrapper.isConnected) {
        const targetLeft = pageLeft + relX * pageW - endOffsetX;
        this.el.scrollLeft = Math.max(0, Math.min(maxAnchorLeft, targetLeft));
      } else {
        this.el.scrollLeft = 0;
      }
      this.syncActivePageFromScroll();
      this.scheduleSaveViewState();
    } else {
      this.syncWindow(false, undefined, zoom);
      this.scheduleSaveViewState();
    }

    // Re-clamp any visible selection pill for the new zoom (O(mountedStages), never scanning 4,000 pages)
    for (const host of this.mountedStages) {
      if (host.overlayLayer.childElementCount === 0) continue;
      host.overlayLayer.querySelectorAll<HTMLDivElement>('.overlay-pill').forEach((pill) => {
        pill.style.removeProperty('--pill-shift');
        this.clampPillIntoView(pill);
      });
    }

    // Debounce crisp high-res re-rendering during continuous trackpad/pinch zoom so zooming stays locked at 60-120fps.
    // Sharpen ONLY currently visible on-screen pages first (never flooding mobile with 4-5 off-screen Retina renders!).
    if (this.zoomRenderTimer !== null) window.clearTimeout(this.zoomRenderTimer);
    this.zoomRenderTimer = window.setTimeout(() => {
      this.zoomRenderTimer = null;
      const viewTop = this.el.scrollTop;
      const viewBot = viewTop + this.el.clientHeight;
      const margin = window.innerWidth <= 768 ? 400 : this.getPreRenderMargin();
      const nearby = this.getHostsInRange(viewTop - margin, viewBot + margin);
      const nearbySet = new Set(nearby);
      const onScreen: PageHost[] = [];
      const buffered: PageHost[] = [];

      for (const host of nearby) {
        if (host.renderedScale > 0 && store.zoom <= host.renderedScale * 1.15) continue;
        const top = this.getPageTop(host.index);
        const bot = top + this.getPageHeight(host.index);
        if (bot >= viewTop - 80 && top <= viewBot + 80) onScreen.push(host);
        else buffered.push(host);
      }
      for (const host of this.renderedHosts) {
        if (!nearbySet.has(host) && store.zoom > host.renderedScale * 1.15) {
          host.renderedScale = 0;
    host.wrapper.classList.remove('is-painted');
        }
      }

      void Promise.all(onScreen.map((h) => this.ensureCanvasRendered(h, true))).then(async () => {
        // On mobile, cap post-zoom background sharpen to at most 1 adjacent buffer page so rapid pinches never queue up
        const maxBuf = window.innerWidth <= 768 ? 1 : buffered.length;
        for (let i = 0; i < Math.min(maxBuf, buffered.length); i++) {
          const h = buffered[i];
          if (zoomToken !== this.zoomSessionToken || this.isBackgroundPaused()) break;
          if (!this.isNearViewport(h, margin)) continue;
          await this.ensureCanvasRendered(h, false);
        }
      });
    }, 180);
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
      if (host.detectedLayer.childElementCount > 0) {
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
          if (host.searchLayer.childElementCount > 0) host.searchLayer.innerHTML = '';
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
          if (activeRect && this.el.scrollWidth > this.el.clientWidth + 2 && host.wrapper.isConnected) {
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
        if (host.searchLayer.childElementCount > 0) host.searchLayer.innerHTML = '';
        host.searchPaintSig = '';
        continue;
      }
      const sig = this.getPageSearchSig(pageEntries);
      if (host.searchPaintSig === sig && host.searchLayer.childElementCount > 0) continue;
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
    this.mountStage(host);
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
    host.searchLayer.replaceChildren(frag);
  }

  private async ensureCanvasRendered(host: PageHost, force = false): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    if (!hasSourceDoc(doc, host.pageSpec.docId)) return;

    const targetScale = store.zoom * this.getPageDisplayScale(host);
    const effectiveScale = Math.max(host.renderedScale, host.pendingScale);
    const needsSharpen = effectiveScale === 0 || (!host.canvas && !host.pendingCanvas) || targetScale > effectiveScale * 1.12;
    if (!needsSharpen) return;
    if (!force && !this.isNearViewport(host, this.getPreRenderMargin())) return;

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
            if (host.pendingCanvas !== nextCanvas || !host.wrapper.isConnected) return;
            // Attach to live DOM BEFORE drawing the ImageBitmap so WebKit paints immediately on reveal
            if (host.canvas && host.canvas.parentNode === host.wrapper) {
              host.canvas.after(nextCanvas);
            } else {
              host.wrapper.prepend(nextCanvas);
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
          host.stage.style.width = `${res.baseWidth}px`;
          host.stage.style.height = `${res.baseHeight}px`;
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
        if (!nextCanvas.isConnected) host.wrapper.prepend(nextCanvas);
        nextCanvas.classList.remove('is-pending');
        host.wrapper.classList.add('is-painted');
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
        if (force) this.stashPreviewCache(host, nextCanvas);
        this.mountStage(host);
      } else if (host.pendingCanvas === nextCanvas) {
        nextCanvas.width = 0;
        nextCanvas.height = 0;
        nextCanvas.remove();
        host.pendingCanvas = null;
        host.pendingScale = 0;
        if (!host.canvas) this.renderedHosts.delete(host);
      }
    } catch {
      if (host.pendingCanvas === nextCanvas) {
        nextCanvas.width = 0;
        nextCanvas.height = 0;
        nextCanvas.remove();
        host.pendingCanvas = null;
        host.pendingScale = 0;
        if (!host.canvas) this.renderedHosts.delete(host);
      }
    }
  }

  private async ensureTextLayerLoaded(host: PageHost): Promise<void> {
    const doc = store.doc;
    if (!doc || host.textLoaded) return;
    if (!this.isNearViewport(host, 200)) return;
    if (!hasSourceDoc(doc, host.pageSpec.docId)) return;

    host.textLoaded = true;
    this.mountStage(host);
    const task = renderTextLayer(
      host.textLayer,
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
    host.detectedLayer.classList.toggle('is-form-like', isFormLike);
    host.detectedOverlayIds = new Set(detected.map((d) => `${host.pageSpec.id}__${d.id}`));
    this.renderDetectedFields(host);
    if (detected.length > 0 || host.overlayLayer.childElementCount > 0) {
      this.renderPageOverlays(host);
    }
  }

  private syncDetectedValues(host: PageHost): void {
    const doc = store.doc;
    if (!doc) return;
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

    host.detectedLayer.innerHTML = '';
    if (host.detectedFields.length === 0) return;
    this.mountStage(host);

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

      host.detectedLayer.appendChild(wrap);
    }
  }

  private renderLinks(host: PageHost, links: PdfLinkInfo[]): void {
    host.linkLayer.innerHTML = '';
    const doc = store.doc;
    if (!doc || links.length === 0) return;
    this.mountStage(host);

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
    host.linkLayer.appendChild(frag);
  }

  private renderFormFields(host: PageHost, fields: FormFieldInfo[]): void {
    host.formLayer.innerHTML = '';
    const doc = store.doc;
    if (!doc || fields.length === 0) return;
    this.mountStage(host);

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

      host.formLayer.appendChild(wrap);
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

      this.mountStage(host);
      const rect = host.wrapper.getBoundingClientRect();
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
        const el = host.overlayLayer.querySelector<HTMLElement>(`[data-overlay-id="${item.id}"] .overlay-text-edit`);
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
    if (items.length === 0) return;
    this.mountStage(host);
    host.overlayLayer.style.setProperty('--page-zoom', String(store.zoom * this.getPageDisplayScale(host)));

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
        const pill = this.buildSelectionPill(ov, el, host);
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

  private buildSelectionPill(ov: OverlayItem, hostEl: HTMLElement, host: PageHost): HTMLDivElement {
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

      const dec = this.pillBtn('A-', 'Smaller font', () =>
        applyTextStyle({ fontSize: Math.max(8, getLatestText().fontSize - 2) })
      );
      const inc = this.pillBtn('A+', 'Larger font', () =>
        applyTextStyle({ fontSize: Math.min(48, getLatestText().fontSize + 2) })
      );
      boldBtn = this.pillBtn('B', 'Toggle bold', () =>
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
