import { store } from '../state';
import { renderPageToCanvas } from '../pdf/renderer';
import { iconSvg } from '../icons';

export class PageSidebar {
  el: HTMLElement;
  private listEl: HTMLDivElement;
  private onJumpToPage: (index: number) => void;
  private onMergeClick: () => void;
  private dragFromIndex: number | null = null;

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
  }

  render(): void {
    const doc = store.doc;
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

      const overlayCount = doc.overlays.filter((o) => o.pageId === page.id).length;

      card.innerHTML = `
        <div class="thumb-canvas-wrap">
          <canvas class="thumb-canvas"></canvas>
          <div class="thumb-actions">
            <button type="button" class="thumb-action-btn" data-rotate title="Rotate 90° CW">${iconSvg('rotate-cw', 12)}</button>
            ${
              doc.pages.length > 1
                ? `<button type="button" class="thumb-action-btn is-danger" data-delete title="Delete page">${iconSvg('trash', 12)}</button>`
                : ''
            }
          </div>
          ${overlayCount > 0 ? `<span class="thumb-badge">${overlayCount}</span>` : ''}
        </div>
        <div class="thumb-label">${index + 1}</div>
      `;

      const canvas = card.querySelector<HTMLCanvasElement>('.thumb-canvas')!;
      const buf = doc.sourceDocs[page.docId];
      if (buf) {
        void renderPageToCanvas(canvas, page.docId, buf, page.sourcePageIndex, page.rotation, 0.2).catch(() => {});
      }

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
    });
  }

  syncActive(): void {
    const doc = store.doc;
    this.el.classList.toggle('is-collapsed', !store.sidebarOpen || !doc);
    this.listEl.querySelectorAll<HTMLElement>('.thumb-card').forEach((card) => {
      const idx = Number(card.dataset.index);
      card.classList.toggle('is-active', idx === store.currentPageIndex);
      if (!doc) return;
      const pageId = card.dataset.pageId;
      if (!pageId) return;
      const count = doc.overlays.filter((o) => o.pageId === pageId).length;
      const wrap = card.querySelector<HTMLElement>('.thumb-canvas-wrap');
      if (!wrap) return;
      let badge = wrap.querySelector<HTMLElement>('.thumb-badge');
      if (count > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'thumb-badge';
          wrap.appendChild(badge);
        }
        badge.textContent = String(count);
      } else if (badge) {
        badge.remove();
      }
    });
  }
}
