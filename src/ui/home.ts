import { store } from '../state';
import { iconSvg } from '../icons';

function timeAgo(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export class HomeView {
  el: HTMLElement;
  private recentWrap: HTMLElement;
  private recentGrid: HTMLElement;

  constructor(handlers: {
    onOpenPicker: () => void;
    onTrySample: () => void;
    onOpenRecent: (id: string) => void;
    onDeleteRecent: (id: string) => void;
    onOpenPalette: () => void;
  }) {
    this.el = document.createElement('section');
    this.el.className = 'home-view';
    this.el.innerHTML = `
      <div class="home-inner">
        <div class="drop-hero" data-drop-trigger>
          <div class="drop-hero-mark">
            ${iconSvg('file-text', 26, 1.65)}
          </div>
          <h1>Edit, fill & sign PDFs locally</h1>
          <p class="drop-hero-sub">Drop any PDF here, or pick a file. Everything stays on your device — zero uploads, auto-saved in your browser.</p>
          <div class="drop-hero-actions">
            <button type="button" class="btn-primary" data-open>
              ${iconSvg('folder-open', 15)}
              <span>Open PDF</span>
            </button>
            <button type="button" class="btn-secondary" data-sample>
              ${iconSvg('sparkles', 15)}
              <span>Try Sample Form</span>
            </button>
          </div>
          <button type="button" class="palette-hint-btn" data-palette>
            <span>Press</span> <kbd class="kbd">⌘K</kbd> <span>for all commands</span>
          </button>
        </div>

        <div class="recent-section" hidden>
          <div class="recent-header">
            <h2>Recent Documents</h2>
            <span class="recent-note">Saved locally on this device</span>
          </div>
          <div class="recent-grid"></div>
        </div>
      </div>
    `;

    this.recentWrap = this.el.querySelector('.recent-section')!;
    this.recentGrid = this.el.querySelector('.recent-grid')!;

    this.el.querySelector('[data-open]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenPicker();
    });
    this.el.querySelector('[data-sample]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onTrySample();
    });
    this.el.querySelector('[data-palette]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenPalette();
    });
    this.el.querySelector('[data-drop-trigger]')!.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      handlers.onOpenPicker();
    });

    this.handlers = handlers;
  }

  private handlers: {
    onOpenRecent: (id: string) => void;
    onDeleteRecent: (id: string) => void;
  };

  render(): void {
    const docs = store.recentDocs;
    this.recentWrap.hidden = docs.length === 0;
    this.recentGrid.innerHTML = '';

    for (const doc of docs) {
      const card = document.createElement('div');
      card.className = 'recent-card';
      card.innerHTML = `
        <div class="recent-thumb">
          ${
            doc.thumbnailDataUrl
              ? `<img src="${doc.thumbnailDataUrl}" alt="${this.escape(doc.name)}" loading="lazy" />`
              : `<div class="recent-thumb-fallback">${iconSvg('file-text', 24)}</div>`
          }
          <button type="button" class="recent-del-btn" data-del title="Remove from recent" aria-label="Remove">${iconSvg('trash', 13)}</button>
        </div>
        <div class="recent-meta">
          <div class="recent-name" title="${this.escape(doc.name)}">${this.escape(doc.name)}</div>
          <div class="recent-sub">
            <span>${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'}</span>
            ${doc.editCount > 0 ? `<span>· ${doc.editCount} ${doc.editCount === 1 ? 'edit' : 'edits'}</span>` : ''}
            <span>· ${timeAgo(doc.updatedAt)}</span>
          </div>
        </div>
      `;

      card.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-del]')) return;
        this.handlers.onOpenRecent(doc.id);
      });
      card.querySelector('[data-del]')!.addEventListener('click', (e) => {
        e.stopPropagation();
        this.handlers.onDeleteRecent(doc.id);
      });

      this.recentGrid.appendChild(card);
    }
  }

  private escape(str: string): string {
    return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]!));
  }
}
