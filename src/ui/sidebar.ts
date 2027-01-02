import { store } from '../state';
import { hasSourceDoc } from '../storage';
import { cancelPageRender, renderPageToCanvas } from '../pdf/renderer';
import { iconSvg } from '../icons';

// Fixed card layout: 152px canvas wrap + 5px gap + 15px label = 172px card + 12px gap = 184px slot
const CARD_HEIGHT = 172;
const CARD_GAP = 12;
const SLOT_HEIGHT = CARD_HEIGHT + CARD_GAP;
const BUFFER_CARDS = 6;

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
  private scrollRaf: number | null = null;
  private renderTimer: number | null = null;
  private renderToken = 0;
  private thumbnailsEnabled = false;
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

    this.listEl.addEventListener(
      'scroll',
      () => {
        if (!store.sidebarOpen || !store.doc) return;
        if (this.scrollRaf === null) {
          this.scrollRaf = requestAnimationFrame(() => {
            this.scrollRaf = null;
            this.syncWindow(false);
            // Zero debounce: dedicated secondary PDFium worker(s) render thumbnails in parallel immediately!
            this.renderVisibleThumbnails();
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
      cancelPageRender(c);
      c.width = 0;
      c.height = 0;
      c.remove();
    }
    card.dataset.rendered = '0';
    card.remove();
  }

  private clearMounted(): void {
    this.renderToken++;
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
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

  private stashThumbCache(key: string, src: HTMLCanvasElement): void {
    if (src.width < 4 || src.height < 4) return;
    const existing = this.thumbCache.get(key);
    let copy: HTMLCanvasElement;
    if (existing) {
      this.thumbCacheBytes = Math.max(0, this.thumbCacheBytes - existing.bytes);
      this.thumbCache.delete(key);
      copy = existing.canvas;
    } else {
      copy = document.createElement('canvas');
    }
    copy.width = src.width;
    copy.height = src.height;
    const ctx = copy.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.drawImage(src, 0, 0);
    const bytes = copy.width * copy.height * 4;
    this.thumbCache.set(key, { canvas: copy, bytes });
    this.thumbCacheBytes += bytes;

    const isMobile = window.innerWidth <= 768;
    const maxThumbs = isMobile ? 200 : 400;
    const maxBytes = isMobile ? 36 * 1024 * 1024 : 72 * 1024 * 1024;
    while (this.thumbCache.size > 1 && (this.thumbCache.size > maxThumbs || this.thumbCacheBytes > maxBytes)) {
      const oldest = this.thumbCache.keys().next().value;
      if (oldest === undefined) break;
      const old = this.thumbCache.get(oldest);
      if (old) {
        this.thumbCacheBytes = Math.max(0, this.thumbCacheBytes - old.bytes);
        old.canvas.width = 0;
        old.canvas.height = 0;
      }
      this.thumbCache.delete(oldest);
    }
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

    // Paint synchronously from in-memory thumbnail cache so thumbnails never pop in/out when scrolling or reopening sidebar
    const cacheKey = this.getThumbCacheKey(page.docId, page.sourcePageIndex, page.rotation);
    const cached = this.thumbCache.get(cacheKey);
    if (cached && cached.canvas.width > 4) {
      this.thumbCache.delete(cacheKey);
      this.thumbCache.set(cacheKey, cached);
      const wrap = card.querySelector<HTMLElement>('.thumb-canvas-wrap');
      if (wrap) {
        const canvas = document.createElement('canvas');
        canvas.className = 'thumb-canvas';
        canvas.width = cached.canvas.width;
        canvas.height = cached.canvas.height;
        const ctx = canvas.getContext('2d', { alpha: false });
        if (ctx) {
          ctx.drawImage(cached.canvas, 0, 0);
          wrap.prepend(canvas);
          card.dataset.rendered = '1';
        }
      }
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

  private renderVisibleThumbnails(): void {
    const doc = store.doc;
    if (!doc || !store.sidebarOpen || !this.thumbnailsEnabled) return;
    const token = this.renderToken;

    const viewTop = this.listEl.scrollTop;
    const viewH = Math.max(400, this.listEl.clientHeight);
    const visStart = Math.max(this.mountedStart, Math.floor(viewTop / SLOT_HEIGHT));
    const visEnd = Math.min(this.mountedEnd, Math.ceil((viewTop + viewH) / SLOT_HEIGHT));
    const center = Math.round((visStart + visEnd) / 2);

    // Order visible cards first (center-outward), then the full mounted ±6 buffer so scrolling hits warm canvases
    const ordered: number[] = [];
    for (let i = visStart; i <= visEnd; i++) ordered.push(i);
    ordered.sort((a, b) => Math.abs(a - center) - Math.abs(b - center));
    for (let d = 1; d <= BUFFER_CARDS; d++) {
      const below = visEnd + d;
      if (below <= this.mountedEnd) ordered.push(below);
      const above = visStart - d;
      if (above >= this.mountedStart) ordered.push(above);
    }

    for (const i of ordered) {
      const card = this.mountedCards.get(i);
      if (!card || card.dataset.rendered === '1') continue;
      const page = doc.pages[i];
      if (!page || !hasSourceDoc(doc, page.docId)) continue;
      const wrap = card.querySelector<HTMLElement>('.thumb-canvas-wrap');
      if (!wrap) continue;

      card.dataset.rendered = '1';
      const canvas = document.createElement('canvas');
      canvas.className = 'thumb-canvas is-pending';
      const cacheKey = this.getThumbCacheKey(page.docId, page.sourcePageIndex, page.rotation);

      // Cap thumbnails strictly to 48K pixels (~1ms in PDFium WASM on secondary worker pool!)
      void renderPageToCanvas(canvas, doc, page.docId, page.sourcePageIndex, page.rotation, 0.32, {
        lane: 'thumb',
        dpr: 1,
        maxPixels: 48_000,
        onAttach: () => {
          if (token === this.renderToken && card.dataset.rendered === '1' && card.isConnected) {
            wrap.prepend(canvas);
          }
        },
      })
        .then((res) => {
          if (token === this.renderToken && card.dataset.rendered === '1' && card.isConnected && res.completed && canvas.width > 0) {
            if (!canvas.isConnected) wrap.prepend(canvas);
            canvas.classList.remove('is-pending');
            this.stashThumbCache(cacheKey, canvas);
          } else {
            canvas.width = 0;
            canvas.height = 0;
            canvas.remove();
            if (card.isConnected) card.dataset.rendered = '0';
          }
        })
        .catch(() => {
          canvas.width = 0;
          canvas.height = 0;
          canvas.remove();
          if (card.isConnected) card.dataset.rendered = '0';
        });
    }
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

    if (wasCollapsed) {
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
