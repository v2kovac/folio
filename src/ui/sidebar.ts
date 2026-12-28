import { store } from '../state';
import { hasSourceDoc } from '../storage';
import { cancelPageRender, renderPageToCanvas } from '../pdf/renderer';
import { iconSvg } from '../icons';

const MAX_RENDERED_THUMBS = 36;

export class PageSidebar {
  el: HTMLElement;
  private listEl: HTMLDivElement;
  private onJumpToPage: (index: number) => void;
  private onMergeClick: () => void;
  private dragFromIndex: number | null = null;
  private thumbObserver: IntersectionObserver;
  private renderedThumbCards = new Set<HTMLElement>();
  private lastActiveIndex = -1;
  private activeCardEl: HTMLElement | null = null;
  private needsBuild = false;

  constructor(onJumpToPage: (index: number) => void, onMergeClick: () => void) {
    this.onJumpToPage = onJumpToPage;
    this.onMergeClick = onMergeClick;

    this.el = document.createElement('aside');
    this.el.className = 'sidebar';
    this.el.innerHTML = `
      <div class="sidebar-header">
        <span class="sidebar-title">Pages</span>
        <span class="sidebar-count" data-count></span>
      </div>
      <div class="sidebar-list"></div>
      <div class="sidebar-footer">
        <button type="button" class="btn-ghost btn-sm sidebar-merge-btn" data-merge>
          ${iconSvg('file-plus', 14)}
          <span>Merge PDF</span>
        </button>
      </div>
    `;

    this.listEl = this.el.querySelector('.sidebar-list')!;
    this.el.querySelector('[data-merge]')!.addEventListener('click', () => this.onMergeClick());
    this.bindListEvents();

    // Lazily create & render thumbnail canvases ONLY when visible, and evict distant ones to bound GPU RAM
    this.thumbObserver = new IntersectionObserver(
      (entries) => {
        const doc = store.doc;
        if (!doc) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target as HTMLElement;
          if (card.dataset.rendered === '1') continue;
          const idx = Number(card.dataset.index);
          const page = doc.pages[idx];
          if (!page) continue;
          const wrap = card.querySelector<HTMLElement>('.thumb-canvas-wrap');
          if (!hasSourceDoc(doc, page.docId) || !wrap) continue;

          card.dataset.rendered = '1';
          const canvas = document.createElement('canvas');
          canvas.className = 'thumb-canvas is-pending';
          this.renderedThumbCards.add(card);
          void renderPageToCanvas(canvas, doc, page.docId, page.sourcePageIndex, page.rotation, 0.2, {
            onAttach: () => {
              if (card.dataset.rendered === '1' && card.isConnected) {
                wrap.prepend(canvas);
              }
            },
          })
            .then((res) => {
              if (card.dataset.rendered === '1' && card.isConnected && res.completed && canvas.width > 0) {
                if (!canvas.isConnected) wrap.prepend(canvas);
                canvas.classList.remove('is-pending');
                card.classList.add('is-loaded');
                this.evictOldThumbnails(idx);
              } else {
                canvas.width = 0;
                canvas.height = 0;
                canvas.remove();
                card.dataset.rendered = '0';
                this.renderedThumbCards.delete(card);
              }
            })
            .catch(() => {
              canvas.width = 0;
              canvas.height = 0;
              canvas.remove();
              card.dataset.rendered = '0';
              this.renderedThumbCards.delete(card);
            });
        }
      },
      { root: this.listEl, rootMargin: '240px 0px' }
    );
  }

  private evictOldThumbnails(centerIdx: number): void {
    if (this.renderedThumbCards.size <= MAX_RENDERED_THUMBS) return;
    const byDist = Array.from(this.renderedThumbCards).sort(
      (a, b) => Math.abs(Number(b.dataset.index) - centerIdx) - Math.abs(Number(a.dataset.index) - centerIdx)
    );
    while (this.renderedThumbCards.size > MAX_RENDERED_THUMBS && byDist.length > 0) {
      const card = byDist.shift()!;
      const c = card.querySelector<HTMLCanvasElement>('.thumb-canvas');
      if (c) {
        cancelPageRender(c);
        c.width = 0;
        c.height = 0;
        c.remove();
      }
      card.dataset.rendered = '0';
      card.classList.remove('is-loaded');
      this.renderedThumbCards.delete(card);
    }
  }

  private clearRenderedThumbnails(): void {
    for (const card of this.renderedThumbCards) {
      const c = card.querySelector<HTMLCanvasElement>('.thumb-canvas');
      if (c) {
        cancelPageRender(c);
        c.width = 0;
        c.height = 0;
        c.remove();
      }
    }
    this.renderedThumbCards.clear();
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
    this.thumbObserver.disconnect();
    this.clearRenderedThumbnails();
    this.activeCardEl = null;
    this.el.classList.toggle('is-collapsed', !store.sidebarOpen || !doc);
    if (!doc) {
      this.needsBuild = false;
      this.listEl.innerHTML = '';
      return;
    }

    const countEl = this.el.querySelector<HTMLElement>('[data-count]')!;
    countEl.textContent = String(doc.pages.length);

    // Don't block Page 1 paint by building thousands of sidebar DOM nodes upfront (built right after first paint)
    if (!store.sidebarOpen || (deferThumbnails && doc.pages.length > 40)) {
      this.needsBuild = true;
      this.listEl.innerHTML = '';
      return;
    }
    this.needsBuild = false;
    this.buildCards(doc, deferThumbnails);
  }

  private buildCards(doc: NonNullable<typeof store.doc>, deferThumbnails: boolean): void {
    this.listEl.innerHTML = '';
    const frag = document.createDocumentFragment();
    const templateCard = document.createElement('div');
    templateCard.className = 'thumb-card';
    templateCard.draggable = true;
    const rotateSvg = iconSvg('rotate-cw', 12);
    const deleteBtnHtml =
      doc.pages.length > 1
        ? `<button type="button" class="thumb-action-btn is-danger" data-delete title="Delete page">${iconSvg('trash', 12)}</button>`
        : '';
    templateCard.innerHTML = `
      <div class="thumb-canvas-wrap">
        <div class="thumb-actions">
          <button type="button" class="thumb-action-btn" data-rotate title="Rotate 90° CW">${rotateSvg}</button>
          ${deleteBtnHtml}
        </div>
      </div>
      <div class="thumb-label"></div>
    `;

    doc.pages.forEach((page, index) => {
      const card = templateCard.cloneNode(true) as HTMLDivElement;
      if (index === store.currentPageIndex) {
        card.classList.add('is-active');
        this.activeCardEl = card;
      }
      card.dataset.index = String(index);
      card.dataset.pageId = page.id;
      card.lastElementChild!.textContent = String(index + 1);
      frag.appendChild(card);
    });

    this.listEl.appendChild(frag);
    if (!deferThumbnails) {
      this.startThumbnails();
    }
  }

  startThumbnails(): void {
    if (!store.doc || !store.sidebarOpen) return;
    if (this.needsBuild) {
      this.needsBuild = false;
      this.buildCards(store.doc, false);
      return;
    }
    const children = this.listEl.children;
    for (let i = 0; i < children.length; i++) {
      const card = children[i] as HTMLElement;
      if (card.dataset.rendered !== '1') {
        this.thumbObserver.observe(card);
      }
    }
  }

  syncActive(): void {
    const doc = store.doc;
    const wasCollapsed = this.el.classList.contains('is-collapsed');
    this.el.classList.toggle('is-collapsed', !store.sidebarOpen || !doc);
    if (wasCollapsed && store.sidebarOpen && doc) {
      if (this.needsBuild) {
        this.needsBuild = false;
        this.buildCards(doc, false);
      } else {
        this.startThumbnails();
      }
    }
    const activeChanged = this.lastActiveIndex !== store.currentPageIndex;
    this.lastActiveIndex = store.currentPageIndex;
    if (!store.sidebarOpen || !doc) return;

    // O(1) active card update instead of scanning thousands of sidebar cards on every scroll tick
    const nextCard = this.listEl.children[store.currentPageIndex] as HTMLElement | undefined;
    if (this.activeCardEl && this.activeCardEl !== nextCard) {
      this.activeCardEl.classList.remove('is-active');
    }
    if (nextCard) {
      nextCard.classList.add('is-active');
      this.activeCardEl = nextCard;
      if (activeChanged) {
        const top = nextCard.offsetTop;
        const bottom = top + nextCard.offsetHeight;
        if (top < this.listEl.scrollTop + 8) {
          this.listEl.scrollTop = Math.max(0, top - 12);
        } else if (bottom > this.listEl.scrollTop + this.listEl.clientHeight - 8) {
          this.listEl.scrollTop = bottom - this.listEl.clientHeight + 12;
        }
      }
    }
  }
}
