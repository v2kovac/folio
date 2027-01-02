import { store } from '../state';
import { hasSourceDoc } from '../storage';
import { renderThumbBatch, type ThumbBatchRequest, type ThumbBatchResultItem } from '../pdf/renderer';
import { getPersistedThumbsBatch, persistThumbCanvas } from '../pdf/thumbStore';
import { iconSvg } from '../icons';

// Fixed card layout: 152px canvas wrap + 5px gap + 15px label = 172px card + 12px gap = 184px slot
const CARD_HEIGHT = 172;
const CARD_GAP = 12;
const SLOT_HEIGHT = CARD_HEIGHT + CARD_GAP;
const BUFFER_CARDS = 6;
const THUMB_MAX_PIXELS = 24_000;

export class PageSidebar {
  el: HTMLElement;
  private listEl: HTMLDivElement;
  private windowEl: HTMLDivElement;
  private onJumpToPage: (index: number) => void;
  private onMergeClick: () => void;
  private onGoToPage: () => void;
  private dragFromIndex: number | null = null;
  private mountedCards = new Map<number, HTMLDivElement>();
  private thumbCache = new Map<string, { canvas: HTMLCanvasElement; bytes: number }>();
  private thumbCacheBytes = 0;
  private mountedStart = 0;
  private mountedEnd = -1;
  private lastDocId: string | null = null;
  private lastActiveIndex = -1;
  private renderToken = 0;
  private visibleBatchGen = 0;
  private prewarmGen = 0;
  private thumbnailsEnabled = false;
  private scrollDir: 1 | -1 = 1;
  private templateCard: HTMLDivElement | null = null;
  private templateCanDelete = false;

  constructor(onJumpToPage: (index: number) => void, onMergeClick: () => void, onGoToPage: () => void) {
    this.onJumpToPage = onJumpToPage;
    this.onMergeClick = onMergeClick;
    this.onGoToPage = onGoToPage;

    this.el = document.createElement('aside');
    this.el.className = 'sidebar';
    this.el.innerHTML = `
      <div class="sidebar-header">
        <span class="sidebar-title">Pages</span>
        <button type="button" class="sidebar-count" data-count title="Go to page (G)" aria-label="Go to page"></button>
      </div>
      <div class="sidebar-list">
        <div class="sidebar-window"></div>
      </div>
      <div class="sidebar-footer">
        <button type="button" class="btn-ghost btn-sm sidebar-merge-btn" data-merge>
          ${iconSvg('file-plus', 14)}
          <span>Merge PDF</span>
        </button>
      </div>
    `;

    this.listEl = this.el.querySelector('.sidebar-list')!;
    this.windowEl = this.el.querySelector('.sidebar-window')!;
    this.el.querySelector('[data-merge]')!.addEventListener('click', () => this.onMergeClick());
    this.el.querySelector('[data-count]')!.addEventListener('click', () => {
      if (window.innerWidth <= 768 && store.sidebarOpen) {
        store.toggleSidebar();
      }
      this.onGoToPage();
    });
    this.bindListEvents();

    let sbScrollHandled = false;
    let lastSbScrollTop = 0;
    this.listEl.addEventListener(
      'scroll',
      () => {
        if (!store.sidebarOpen || !store.doc) return;
        const curTop = this.listEl.scrollTop;
        if (curTop !== lastSbScrollTop) {
          this.scrollDir = curTop > lastSbScrollTop ? 1 : -1;
        }
        if (!sbScrollHandled) {
          sbScrollHandled = true;
          lastSbScrollTop = curTop;
          this.syncWindow(false);
          this.renderVisibleThumbnails();
          requestAnimationFrame(() => {
            sbScrollHandled = false;
            if (this.listEl.scrollTop !== lastSbScrollTop) {
              const nextTop = this.listEl.scrollTop;
              this.scrollDir = nextTop > lastSbScrollTop ? 1 : -1;
              lastSbScrollTop = nextTop;
              this.syncWindow(false);
              this.renderVisibleThumbnails();
            }
          });
        }
      },
      { passive: true }
    );
  }

  private getTemplateCard(canDelete: boolean): HTMLDivElement {
    if (this.templateCard && this.templateCanDelete === canDelete) {
      return this.templateCard;
    }
    this.templateCanDelete = canDelete;
    const card = document.createElement('div');
    card.className = 'thumb-card';
    card.draggable = true;
    const rotateSvg = iconSvg('rotate-cw', 12);
    const deleteBtnHtml = canDelete
      ? `<button type="button" class="thumb-action-btn is-danger" data-delete title="Delete page">${iconSvg('trash', 12)}</button>`
      : '';
    card.innerHTML = `
      <div class="thumb-canvas-wrap">
        <div class="thumb-actions">
          <button type="button" class="thumb-action-btn" data-rotate title="Rotate 90° CW">${rotateSvg}</button>
          ${deleteBtnHtml}
        </div>
      </div>
      <div class="thumb-label"></div>
    `;
    this.templateCard = card;
    return card;
  }

  private releaseCard(card: HTMLDivElement): void {
    const c = card.querySelector<HTMLCanvasElement>('.thumb-canvas');
    if (c) {
      const cacheKey = c.dataset.cacheKey;
      const isCachedCanvas = Boolean(cacheKey && this.thumbCache.get(cacheKey)?.canvas === c);
      if (isCachedCanvas) {
        // Keep cached canvas backing store alive for zero-copy re-attach on scroll/reopen!
        c.remove();
      } else {
        c.width = 0;
        c.height = 0;
        c.remove();
      }
    }
    card.dataset.rendered = '0';
    card.remove();
  }

  private clearMounted(): void {
    this.renderToken++;
    this.visibleBatchGen++;
    for (const card of this.mountedCards.values()) {
      this.releaseCard(card);
    }
    this.mountedCards.clear();
    this.mountedStart = 0;
    this.mountedEnd = -1;
    this.windowEl.innerHTML = '';
    this.windowEl.style.setProperty('--sb-top', '0px');
    this.windowEl.style.setProperty('--sb-bottom', '0px');
  }

  private clearThumbCache(): void {
    this.prewarmGen++;
    this.visibleBatchGen++;
    for (const entry of this.thumbCache.values()) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
    this.thumbCache.clear();
    this.thumbCacheBytes = 0;
  }

  private getThumbCacheKey(docId: string, sourcePageIndex: number, rotation: number): string {
    return `${docId}:${sourcePageIndex}:${rotation}`;
  }

  private evictThumbCache(): void {
    const isMobile = window.innerWidth <= 768;
    const maxThumbs = isMobile ? 350 : 600;
    const maxBytes = isMobile ? 36 * 1024 * 1024 : 72 * 1024 * 1024;
    while (this.thumbCache.size > 1 && (this.thumbCache.size > maxThumbs || this.thumbCacheBytes > maxBytes)) {
      const oldest = this.thumbCache.keys().next().value;
      if (oldest === undefined) break;
      const old = this.thumbCache.get(oldest);
      if (old) {
        this.thumbCacheBytes = Math.max(0, this.thumbCacheBytes - old.bytes);
        if (!old.canvas.isConnected) {
          old.canvas.width = 0;
          old.canvas.height = 0;
        }
      }
      this.thumbCache.delete(oldest);
    }
  }

  /** Store a rendered thumbnail canvas directly in LRU cache (0 extra canvas copy!). */
  private stashThumbCanvas(key: string, canvas: HTMLCanvasElement): void {
    if (canvas.width < 4 || canvas.height < 4) return;
    canvas.className = 'thumb-canvas';
    canvas.dataset.cacheKey = key;
    const existing = this.thumbCache.get(key);
    if (existing) {
      this.thumbCacheBytes = Math.max(0, this.thumbCacheBytes - existing.bytes);
      if (existing.canvas !== canvas && !existing.canvas.isConnected) {
        existing.canvas.width = 0;
        existing.canvas.height = 0;
      }
      this.thumbCache.delete(key);
    }
    const bytes = canvas.width * canvas.height * 4;
    this.thumbCache.set(key, { canvas, bytes });
    this.thumbCacheBytes += bytes;
    this.evictThumbCache();
  }

  /** Downsample a page already rendered by the main viewer into the thumbnail cache (~0.1ms, 0 PDFium work!). */
  ingestRenderedPage(docId: string, sourcePageIndex: number, rotation: number, srcCanvas: HTMLCanvasElement): void {
    if (srcCanvas.width < 10 || srcCanvas.height < 10) return;
    const key = this.getThumbCacheKey(docId, sourcePageIndex, rotation);
    if (this.thumbCache.has(key)) return;
    const maxW = 184;
    const scale = Math.min(1, maxW / srcCanvas.width);
    const w = Math.max(1, Math.round(srcCanvas.width * scale));
    const h = Math.max(1, Math.round(srcCanvas.height * scale));
    const thumb = document.createElement('canvas');
    thumb.width = w;
    thumb.height = h;
    const ctx = thumb.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.drawImage(srcCanvas, 0, 0, w, h);
    this.stashThumbCanvas(key, thumb);
    persistThumbCanvas(key, thumb);

    // If a mounted card is still blank for this page, paint it immediately!
    const doc = store.doc;
    if (!doc || !store.sidebarOpen) return;
    for (const [idx, card] of this.mountedCards) {
      if (card.dataset.rendered === '1') continue;
      const p = doc.pages[idx];
      if (!p || this.getThumbCacheKey(p.docId, p.sourcePageIndex, p.rotation) !== key) continue;
      this.attachCachedCanvasToCard(card, key, thumb);
    }
  }

  private attachCachedCanvasToCard(card: HTMLDivElement, cacheKey: string, cachedCanvas: HTMLCanvasElement): boolean {
    const wrap = card.querySelector<HTMLElement>('.thumb-canvas-wrap');
    if (!wrap) return false;
    if (!cachedCanvas.isConnected) {
      // Zero-copy direct DOM attach (0 drawImage, 0 context creation!)
      cachedCanvas.className = 'thumb-canvas';
      cachedCanvas.dataset.cacheKey = cacheKey;
      wrap.prepend(cachedCanvas);
      card.dataset.rendered = '1';
      return true;
    }
    const copy = document.createElement('canvas');
    copy.className = 'thumb-canvas';
    copy.width = cachedCanvas.width;
    copy.height = cachedCanvas.height;
    const ctx = copy.getContext('2d', { alpha: false });
    if (!ctx) return false;
    ctx.drawImage(cachedCanvas, 0, 0);
    wrap.prepend(copy);
    card.dataset.rendered = '1';
    return true;
  }

  private createCard(index: number): HTMLDivElement {
    const doc = store.doc!;
    const page = doc.pages[index];
    const card = this.getTemplateCard(doc.pages.length > 1).cloneNode(true) as HTMLDivElement;
    card.draggable = window.innerWidth > 768;
    if (index === store.currentPageIndex) card.classList.add('is-active');
    card.dataset.index = String(index);
    card.dataset.pageId = page.id;
    card.lastElementChild!.textContent = String(index + 1);

    // Attach synchronously from in-memory thumbnail cache so thumbnails never pop in/out when scrolling or reopening sidebar
    const cacheKey = this.getThumbCacheKey(page.docId, page.sourcePageIndex, page.rotation);
    const cached = this.thumbCache.get(cacheKey);
    if (cached && cached.canvas.width > 4) {
      this.thumbCache.delete(cacheKey);
      this.thumbCache.set(cacheKey, cached);
      this.attachCachedCanvasToCard(card, cacheKey, cached.canvas);
    }
    return card;
  }

  private updateSpacers(total: number): void {
    if (total === 0 || this.mountedEnd < this.mountedStart) {
      this.windowEl.style.setProperty('--sb-top', '0px');
      this.windowEl.style.setProperty('--sb-bottom', '0px');
      return;
    }
    const topPx = this.mountedStart * SLOT_HEIGHT;
    const tailCount = Math.max(0, total - 1 - this.mountedEnd);
    const botPx = tailCount * SLOT_HEIGHT;
    this.windowEl.style.setProperty('--sb-top', `${topPx}px`);
    this.windowEl.style.setProperty('--sb-bottom', `${botPx}px`);
  }

  /** Keep only ~12-18 visible thumbnail cards mounted so 4,000-page books use ~120 DOM nodes instead of 60,000. */
  private syncWindow(force: boolean, scrollTopOverride?: number): void {
    const doc = store.doc;
    if (!doc || !store.sidebarOpen) {
      if (this.mountedCards.size > 0) this.clearMounted();
      return;
    }
    const total = doc.pages.length;
    if (total === 0) {
      this.clearMounted();
      return;
    }

    const viewTop = scrollTopOverride ?? this.listEl.scrollTop;
    const viewH = Math.max(400, this.listEl.clientHeight);
    let nextStart = 0;
    let nextEnd = total - 1;
    if (total > 40) {
      const firstVis = Math.max(0, Math.floor(viewTop / SLOT_HEIGHT));
      const lastVis = Math.min(total - 1, Math.ceil((viewTop + viewH) / SLOT_HEIGHT));
      nextStart = Math.max(0, firstVis - BUFFER_CARDS);
      nextEnd = Math.min(total - 1, lastVis + BUFFER_CARDS);
    }

    if (!force && nextStart === this.mountedStart && nextEnd === this.mountedEnd) {
      this.updateSpacers(total);
      if (scrollTopOverride !== undefined) this.listEl.scrollTop = scrollTopOverride;
      return;
    }

    const prevStart = this.mountedStart;
    const prevEnd = this.mountedEnd;
    const overlap = !force && prevEnd >= prevStart && nextStart <= prevEnd && nextEnd >= prevStart;

    if (!overlap) {
      for (const card of this.mountedCards.values()) {
        this.releaseCard(card);
      }
      this.mountedCards.clear();
      const frag = document.createDocumentFragment();
      for (let i = nextStart; i <= nextEnd; i++) {
        const card = this.createCard(i);
        this.mountedCards.set(i, card);
        frag.appendChild(card);
      }
      this.windowEl.replaceChildren(frag);
    } else {
      for (let i = prevStart; i < nextStart; i++) {
        const card = this.mountedCards.get(i);
        if (card) {
          this.releaseCard(card);
          this.mountedCards.delete(i);
        }
      }
      for (let i = nextEnd + 1; i <= prevEnd; i++) {
        const card = this.mountedCards.get(i);
        if (card) {
          this.releaseCard(card);
          this.mountedCards.delete(i);
        }
      }
      if (nextStart < prevStart) {
        const headFrag = document.createDocumentFragment();
        for (let i = nextStart; i < prevStart; i++) {
          const card = this.createCard(i);
          this.mountedCards.set(i, card);
          headFrag.appendChild(card);
        }
        this.windowEl.prepend(headFrag);
      }
      if (nextEnd > prevEnd) {
        const tailFrag = document.createDocumentFragment();
        for (let i = prevEnd + 1; i <= nextEnd; i++) {
          const card = this.createCard(i);
          this.mountedCards.set(i, card);
          tailFrag.appendChild(card);
        }
        this.windowEl.append(tailFrag);
      }
    }

    this.mountedStart = nextStart;
    this.mountedEnd = nextEnd;
    this.updateSpacers(total);
    if (scrollTopOverride !== undefined) {
      this.listEl.scrollTop = scrollTopOverride;
    }
  }

  private paintBatchItemToCanvas(item: ThumbBatchResultItem): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas');
    canvas.className = 'thumb-canvas';
    canvas.width = item.targetW;
    canvas.height = item.targetH;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      item.bitmap?.close();
      return null;
    }
    if (item.bitmap) {
      ctx.drawImage(item.bitmap, 0, 0);
      item.bitmap.close();
      return canvas;
    }
    if (item.rgbaBuffer) {
      ctx.putImageData(new ImageData(new Uint8ClampedArray(item.rgbaBuffer), item.targetW, item.targetH), 0, 0);
      return canvas;
    }
    return null;
  }

  private async decodeBlobToCanvas(blob: Blob): Promise<HTMLCanvasElement | null> {
    try {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.className = 'thumb-canvas';
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        bmp.close();
        return null;
      }
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      return canvas;
    } catch {
      return null;
    }
  }

  private prewarmThumbIndices(indices: number[]): void {
    const doc = store.doc;
    if (!doc || indices.length === 0) return;
    const docId = doc.id;
    const gen = ++this.prewarmGen;

    const missing: Array<{ index: number; cacheKey: string; req: ThumbBatchRequest }> = [];
    const seenKeys = new Set<string>();
    for (const i of indices) {
      if (i < 0 || i >= doc.pages.length) continue;
      const page = doc.pages[i];
      if (!page || !hasSourceDoc(doc, page.docId)) continue;
      const cacheKey = this.getThumbCacheKey(page.docId, page.sourcePageIndex, page.rotation);
      if (this.thumbCache.has(cacheKey) || seenKeys.has(cacheKey)) continue;
      seenKeys.add(cacheKey);
      missing.push({
        index: i,
        cacheKey,
        req: { srcId: page.docId, pageIndex: page.sourcePageIndex, extraRotation: page.rotation },
      });
    }
    if (missing.length === 0) return;

    void (async () => {
      // 1) Hydrate any previously persisted thumbnails straight from IndexedDB (~1-2ms, 0 PDFium work!)
      const diskHits = await getPersistedThumbsBatch(missing.map((m) => m.cacheKey));
      if (gen !== this.prewarmGen || store.doc?.id !== docId) return;

      const toRender: typeof missing = [];
      for (const m of missing) {
        if (this.thumbCache.has(m.cacheKey)) continue;
        const blob = diskHits.get(m.cacheKey);
        if (blob) {
          const canvas = await this.decodeBlobToCanvas(blob);
          if (gen !== this.prewarmGen || store.doc?.id !== docId) {
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            return;
          }
          if (canvas) {
            this.stashThumbCanvas(m.cacheKey, canvas);
            const card = this.mountedCards.get(m.index);
            if (card && card.isConnected && card.dataset.rendered !== '1') {
              this.attachCachedCanvasToCard(card, m.cacheKey, canvas);
            }
            continue;
          }
        }
        toRender.push(m);
      }

      // 2) Render remaining uncached thumbnails in small 2-page lowQueue batches (~6ms/chunk, immediately preemptable by visible scroll!)
      for (let off = 0; off < toRender.length; off += 2) {
        if (gen !== this.prewarmGen || store.doc?.id !== docId) return;
        const chunk = toRender.slice(off, off + 2).filter((m) => !this.thumbCache.has(m.cacheKey));
        if (chunk.length === 0) continue;
        try {
          const results = await renderThumbBatch(
            doc,
            chunk.map((c) => c.req),
            {
              lane: 'low',
              maxPixels: THUMB_MAX_PIXELS,
              isCancelled: () => gen !== this.prewarmGen || store.doc?.id !== docId,
            }
          );
          if (gen !== this.prewarmGen || store.doc?.id !== docId) {
            for (const r of results) r?.bitmap?.close();
            return;
          }
          for (let j = 0; j < chunk.length; j++) {
            const r = results[j];
            if (!r) continue;
            const canvas = this.paintBatchItemToCanvas(r);
            if (!canvas) continue;
            const m = chunk[j];
            this.stashThumbCanvas(m.cacheKey, canvas);
            persistThumbCanvas(m.cacheKey, canvas);
            const card = this.mountedCards.get(m.index);
            if (card && card.isConnected && card.dataset.rendered !== '1') {
              this.attachCachedCanvasToCard(card, m.cacheKey, canvas);
            }
          }
        } catch {
          return;
        }
      }
    })();
  }

  /** Pre-warm ±20 pages around current page during idle time (disk cache first, then lowQueue batches) so sidebar opens & scrolls with 0ms pop-in. */
  prewarmAroundCurrent(): void {
    const doc = store.doc;
    if (!doc || doc.pages.length === 0) return;
    const c = store.currentPageIndex;
    const radius = 20;
    const targets: number[] = [];
    for (let d = 0; d <= radius; d++) {
      if (d === 0) targets.push(c);
      else {
        if (c + d < doc.pages.length) targets.push(c + d);
        if (c - d >= 0) targets.push(c - d);
      }
    }
    this.prewarmThumbIndices(targets);
  }

  private renderVisibleThumbnails(): void {
    const doc = store.doc;
    if (!doc || !store.sidebarOpen || !this.thumbnailsEnabled) return;
    const docId = doc.id;
    const token = this.renderToken;
    const batchGen = ++this.visibleBatchGen;

    const viewTop = this.listEl.scrollTop;
    const viewH = Math.max(400, this.listEl.clientHeight);
    // Include every card with any visible pixel inside .sidebar-list (accounting for 12px top padding)
    // in ONE immediate thumb batch -> 1 synchronized frame, zero straggler edge cards waiting on lowQueue!
    const visStart = Math.max(this.mountedStart, Math.floor(Math.max(0, viewTop - 20) / SLOT_HEIGHT));
    const visEnd = Math.min(this.mountedEnd, Math.ceil((viewTop + viewH + 20) / SLOT_HEIGHT));
    const center = Math.round((visStart + visEnd) / 2);

    const ordered: number[] = [];
    for (let i = visStart; i <= visEnd; i++) ordered.push(i);
    ordered.sort((a, b) => Math.abs(a - center) - Math.abs(b - center));

    const missing: Array<{ index: number; card: HTMLDivElement; cacheKey: string; req: ThumbBatchRequest }> = [];
    for (const i of ordered) {
      const card = this.mountedCards.get(i);
      if (!card || card.dataset.rendered === '1') continue;
      const page = doc.pages[i];
      if (!page || !hasSourceDoc(doc, page.docId)) continue;
      const cacheKey = this.getThumbCacheKey(page.docId, page.sourcePageIndex, page.rotation);
      const cached = this.thumbCache.get(cacheKey);
      if (cached && cached.canvas.width > 4) {
        this.attachCachedCanvasToCard(card, cacheKey, cached.canvas);
        continue;
      }
      missing.push({
        index: i,
        card,
        cacheKey,
        req: { srcId: page.docId, pageIndex: page.sourcePageIndex, extraRotation: page.rotation },
      });
    }

    const scheduleLookahead = () => {
      if (token !== this.renderToken || store.doc?.id !== docId || !store.sidebarOpen) return;
      const ahead: number[] = [];
      for (let k = 1; k <= 20; k++) {
        const idx = this.scrollDir > 0 ? visEnd + k : visStart - k;
        if (idx >= 0 && idx < doc.pages.length) ahead.push(idx);
      }
      for (let k = 1; k <= 4; k++) {
        const idx = this.scrollDir > 0 ? visStart - k : visEnd + k;
        if (idx >= 0 && idx < doc.pages.length) ahead.push(idx);
      }
      if (ahead.length > 0) this.prewarmThumbIndices(ahead);
    };

    if (missing.length === 0) {
      scheduleLookahead();
      return;
    }

    // Cancel stale background prewarms so the visible batch gets exclusive immediate worker access
    this.prewarmGen++;

    void (async () => {
      // 1) Check persistent IndexedDB cache first (~1-2ms for all visible cards!)
      const diskHits = await getPersistedThumbsBatch(missing.map((m) => m.cacheKey));
      if (batchGen !== this.visibleBatchGen || token !== this.renderToken || store.doc?.id !== docId) return;

      const cold: typeof missing = [];
      for (const m of missing) {
        if (!m.card.isConnected || m.card.dataset.rendered === '1') continue;
        const cachedNow = this.thumbCache.get(m.cacheKey);
        if (cachedNow && cachedNow.canvas.width > 4) {
          this.attachCachedCanvasToCard(m.card, m.cacheKey, cachedNow.canvas);
          continue;
        }
        const blob = diskHits.get(m.cacheKey);
        if (blob) {
          const canvas = await this.decodeBlobToCanvas(blob);
          if (batchGen !== this.visibleBatchGen || token !== this.renderToken || store.doc?.id !== docId) {
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            return;
          }
          if (canvas && m.card.isConnected) {
            this.stashThumbCanvas(m.cacheKey, canvas);
            this.attachCachedCanvasToCard(m.card, m.cacheKey, canvas);
            continue;
          }
        }
        cold.push(m);
      }

      if (cold.length === 0) {
        scheduleLookahead();
        return;
      }

      // 2) Render ALL cold visible thumbnails in ONE batched worker RPC (0x7010 fast flags, ~15ms total, 1 synchronized paint!)
      try {
        const results = await renderThumbBatch(
          doc,
          cold.map((c) => c.req),
          {
            lane: 'thumb',
            maxPixels: THUMB_MAX_PIXELS,
            isCancelled: () => batchGen !== this.visibleBatchGen || token !== this.renderToken || store.doc?.id !== docId,
          }
        );
        if (batchGen !== this.visibleBatchGen || token !== this.renderToken || store.doc?.id !== docId) {
          for (const r of results) r?.bitmap?.close();
          return;
        }
        for (let j = 0; j < cold.length; j++) {
          const r = results[j];
          if (!r) continue;
          const m = cold[j];
          const canvas = this.paintBatchItemToCanvas(r);
          if (!canvas) continue;
          this.stashThumbCanvas(m.cacheKey, canvas);
          persistThumbCanvas(m.cacheKey, canvas);
          if (m.card.isConnected && m.card.dataset.rendered !== '1') {
            this.attachCachedCanvasToCard(m.card, m.cacheKey, canvas);
          }
        }
      } catch (err) {
        console.warn('[sidebar] renderThumbBatch failed:', err);
      }
      scheduleLookahead();
    })();
  }

  private bindListEvents(): void {
    this.listEl.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const card = target.closest<HTMLElement>('.thumb-card');
      if (!card) return;
      const index = Number(card.dataset.index);
      if (Number.isNaN(index)) return;

      if (target.closest('[data-rotate]')) {
        e.stopPropagation();
        store.rotatePage(index, 90);
        return;
      }
      if (target.closest('[data-delete]')) {
        e.stopPropagation();
        store.deletePage(index);
        return;
      }
      if (target.closest('button')) return;

      this.onJumpToPage(index);
      if (window.innerWidth <= 768 && store.sidebarOpen) {
        store.toggleSidebar();
      }
    });

    this.listEl.addEventListener('dragstart', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.thumb-card');
      if (!card) return;
      const index = Number(card.dataset.index);
      this.dragFromIndex = index;
      card.classList.add('is-dragging');
      e.dataTransfer?.setData('text/plain', String(index));
    });

    this.listEl.addEventListener('dragend', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.thumb-card');
      this.dragFromIndex = null;
      card?.classList.remove('is-dragging');
      this.listEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
    });

    this.listEl.addEventListener('dragover', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.thumb-card');
      if (!card || this.dragFromIndex === null) return;
      const index = Number(card.dataset.index);
      if (this.dragFromIndex === index) return;
      e.preventDefault();
      card.classList.add('is-drop-target');
    });

    this.listEl.addEventListener('dragleave', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.thumb-card');
      card?.classList.remove('is-drop-target');
    });

    this.listEl.addEventListener('drop', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.thumb-card');
      if (!card) return;
      e.preventDefault();
      card.classList.remove('is-drop-target');
      const index = Number(card.dataset.index);
      if (this.dragFromIndex !== null && this.dragFromIndex !== index) {
        store.reorderPage(this.dragFromIndex, index);
      }
      this.dragFromIndex = null;
    });
  }

  render(deferThumbnails = false): void {
    const doc = store.doc;
    const sameDoc = Boolean(doc && this.lastDocId === doc.id);
    const prevScrollTop = sameDoc ? this.listEl.scrollTop : 0;
    if (!sameDoc) this.clearThumbCache();
    this.lastDocId = doc?.id ?? null;

    this.clearMounted();
    this.thumbnailsEnabled = !deferThumbnails;
    this.el.classList.toggle('is-collapsed', !store.sidebarOpen || !doc);
    if (!doc) return;

    const countEl = this.el.querySelector<HTMLElement>('[data-count]')!;
    countEl.textContent = String(doc.pages.length);

    if (!store.sidebarOpen) return;
    const maxScroll = Math.max(0, doc.pages.length * SLOT_HEIGHT - Math.max(300, this.listEl.clientHeight));
    const targetTop = sameDoc
      ? Math.min(prevScrollTop, maxScroll)
      : this.computeScrollTopForIndex(store.currentPageIndex, true);
    this.syncWindow(true, targetTop);
    if (!deferThumbnails) {
      this.renderVisibleThumbnails();
    }
  }

  startThumbnails(): void {
    this.thumbnailsEnabled = true;
    if (!store.doc || !store.sidebarOpen) return;
    if (this.mountedCards.size === 0) {
      const targetTop = this.computeScrollTopForIndex(store.currentPageIndex, true);
      this.syncWindow(true, targetTop);
    }
    this.renderVisibleThumbnails();
  }

  private computeScrollTopForIndex(index: number, centerIfOffscreen = false, currentTop = this.listEl.scrollTop): number {
    const top = index * SLOT_HEIGHT;
    const bottom = top + CARD_HEIGHT;
    const viewH = Math.max(300, this.listEl.clientHeight);
    if (top < currentTop + 8) {
      return Math.max(0, centerIfOffscreen ? top - viewH * 0.35 : top - 12);
    }
    if (bottom > currentTop + viewH - 8) {
      return Math.max(0, centerIfOffscreen ? top - viewH * 0.35 : bottom - viewH + 12);
    }
    return currentTop;
  }

  syncActive(): void {
    const doc = store.doc;
    const wasCollapsed = this.el.classList.contains('is-collapsed');
    const isCollapsed = !store.sidebarOpen || !doc;
    this.el.classList.toggle('is-collapsed', isCollapsed);

    // Immediately cancel pending thumbnail renders & free DOM when sidebar closes!
    if (isCollapsed) {
      if (this.mountedCards.size > 0) this.clearMounted();
      this.lastActiveIndex = store.currentPageIndex;
      return;
    }

    if (wasCollapsed && this.lastDocId === doc.id) {
      this.thumbnailsEnabled = true;
      const targetTop = this.computeScrollTopForIndex(store.currentPageIndex, true, 0);
      this.syncWindow(true, targetTop);
      this.renderVisibleThumbnails();
    }

    const activeChanged = this.lastActiveIndex !== store.currentPageIndex;
    const prevIdx = this.lastActiveIndex;
    this.lastActiveIndex = store.currentPageIndex;

    if (prevIdx >= 0) {
      this.mountedCards.get(prevIdx)?.classList.remove('is-active');
    }
    if (activeChanged) {
      const nextTop = this.computeScrollTopForIndex(store.currentPageIndex, false);
      this.syncWindow(false, nextTop);
      this.renderVisibleThumbnails();
    }
    this.mountedCards.get(store.currentPageIndex)?.classList.add('is-active');
  }
}
