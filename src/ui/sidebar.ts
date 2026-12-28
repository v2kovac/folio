import { store } from '../state';
import { renderPageToCanvas } from '../pdf/renderer';
import { iconSvg } from '../icons';

export class PageSidebar {
  el: HTMLElement;
  private listEl: HTMLDivElement;
  private onJumpToPage: (index: number) => void;
  private onMergeClick: () => void;
  private dragFromIndex: number | null = null;
  private thumbObserver: IntersectionObserver;
  private lastActiveIndex = -1;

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

    // Render sidebar thumbnails lazily as they enter view so 100-page PDFs never jam the PDF worker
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
          const buf = doc.sourceDocs[page.docId];
          const canvas = card.querySelector<HTMLCanvasElement>('.thumb-canvas');
          if (buf && canvas) {
            card.dataset.rendered = '1';
            this.thumbObserver.unobserve(card);
            void renderPageToCanvas(canvas, page.docId, buf, page.sourcePageIndex, page.rotation, 0.2)
              .then(() => card.classList.add('is-loaded'))
              .catch(() => {
                card.dataset.rendered = '0';
              });
          }
        }
      },
      { root: this.listEl, rootMargin: '240px 0px' }
    );
  }

  render(deferThumbnails = false): void {
    const doc = store.doc;
    this.thumbObserver.disconnect();
    this.el.classList.toggle('is-collapsed', !store.sidebarOpen || !doc);
    if (!doc) {
      this.listEl.innerHTML = '';
      return;
    }

    const countEl = this.el.querySelector<HTMLElement>('[data-count]')!;
    countEl.textContent = String(doc.pages.length);
    this.listEl.innerHTML = '';

    doc.pages.forEach((page, index) => {
      const card = document.createElement('div');
      card.className = `thumb-card${index === store.currentPageIndex ? ' is-active' : ''}`;
      card.draggable = true;
      card.dataset.index = String(index);
      card.dataset.pageId = page.id;

      card.innerHTML = `
        <div class="thumb-canvas-wrap">
          <canvas class="thumb-canvas" width="1" height="1"></canvas>
          <div class="thumb-actions">
            <button type="button" class="thumb-action-btn" data-rotate title="Rotate 90° CW">${iconSvg('rotate-cw', 12)}</button>
            ${
              doc.pages.length > 1
                ? `<button type="button" class="thumb-action-btn is-danger" data-delete title="Delete page">${iconSvg('trash', 12)}</button>`
                : ''
            }
          </div>
        </div>
        <div class="thumb-label">${index + 1}</div>
      `;

      card.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        this.onJumpToPage(index);
        if (window.innerWidth <= 768 && store.sidebarOpen) {
          store.toggleSidebar();
        }
      });

      card.querySelector('[data-rotate]')!.addEventListener('click', (e) => {
        e.stopPropagation();
        store.rotatePage(index, 90);
      });

      card.querySelector('[data-delete]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        store.deletePage(index);
      });

      // Drag and drop reordering
      card.addEventListener('dragstart', (e) => {
        this.dragFromIndex = index;
        card.classList.add('is-dragging');
        e.dataTransfer?.setData('text/plain', String(index));
      });
      card.addEventListener('dragend', () => {
        this.dragFromIndex = null;
        card.classList.remove('is-dragging');
        this.listEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
      });
      card.addEventListener('dragover', (e) => {
        if (this.dragFromIndex === null || this.dragFromIndex === index) return;
        e.preventDefault();
        card.classList.add('is-drop-target');
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('is-drop-target');
      });
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.classList.remove('is-drop-target');
        if (this.dragFromIndex !== null && this.dragFromIndex !== index) {
          store.reorderPage(this.dragFromIndex, index);
        }
        this.dragFromIndex = null;
      });

      this.listEl.appendChild(card);
      if (!deferThumbnails) {
        this.thumbObserver.observe(card);
      }
    });
  }

  startThumbnails(): void {
    if (!store.doc || !store.sidebarOpen) return;
    this.listEl.querySelectorAll<HTMLElement>('.thumb-card').forEach((card) => {
      if (card.dataset.rendered !== '1') {
        this.thumbObserver.observe(card);
      }
    });
  }

  syncActive(): void {
    const doc = store.doc;
    const wasCollapsed = this.el.classList.contains('is-collapsed');
    this.el.classList.toggle('is-collapsed', !store.sidebarOpen || !doc);
    if (wasCollapsed && store.sidebarOpen && doc) {
      this.startThumbnails();
    }
    const activeChanged = this.lastActiveIndex !== store.currentPageIndex;
    this.lastActiveIndex = store.currentPageIndex;
    this.listEl.querySelectorAll<HTMLElement>('.thumb-card').forEach((card) => {
      const idx = Number(card.dataset.index);
      const active = idx === store.currentPageIndex;
      card.classList.toggle('is-active', active);
      if (active && activeChanged && store.sidebarOpen) {
        // Scroll ONLY the sidebar list container directly (never ancestor containers) if card is out of view
        const top = card.offsetTop;
        const bottom = top + card.offsetHeight;
        if (top < this.listEl.scrollTop + 8) {
          this.listEl.scrollTop = Math.max(0, top - 12);
        } else if (bottom > this.listEl.scrollTop + this.listEl.clientHeight - 8) {
          this.listEl.scrollTop = bottom - this.listEl.clientHeight + 12;
        }
      }
    });
  }
}
