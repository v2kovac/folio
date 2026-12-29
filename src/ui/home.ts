import { store } from '../state';
import { prefetchDocument } from '../storage';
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
  private searchInput: HTMLInputElement;
  private searchClearBtn: HTMLButtonElement;
  private filterQuery = '';

  constructor(handlers: {
    onOpenPicker: () => void;
    onTrySample: () => void;
    onOpenGoogleDrive?: () => void;
    onOpenDropbox?: () => void;
    onOpenOneDrive?: () => void;
    onOpenUrl: () => void;
    onOpenRecent: (id: string) => void;
    onDeleteRecent: (id: string) => void;
    onOpenPalette: () => void;
  }) {
    const cloudButtons: string[] = [];
    if (handlers.onOpenGoogleDrive) {
      cloudButtons.push(
        `<button type="button" class="cloud-chip-btn" data-open-gdrive>${iconSvg('cloud', 14)}<span>Google Drive</span></button>`,
      );
    }
    if (handlers.onOpenDropbox) {
      cloudButtons.push(
        `<button type="button" class="cloud-chip-btn" data-open-dropbox>${iconSvg('cloud', 14)}<span>Dropbox</span></button>`,
      );
    }
    if (handlers.onOpenOneDrive) {
      cloudButtons.push(
        `<button type="button" class="cloud-chip-btn" data-open-onedrive>${iconSvg('cloud', 14)}<span>OneDrive</span></button>`,
      );
    }
    cloudButtons.push(
      `<button type="button" class="cloud-chip-btn" data-open-url>${iconSvg('link', 14)}<span>From URL</span></button>`,
    );

    this.el = document.createElement('section');
    this.el.className = 'home-view';
    this.el.innerHTML = `
      <div class="home-inner">
        <div class="drop-hero" data-drop-trigger>
          <div class="drop-hero-logo" aria-hidden="true">
            <svg viewBox="0 0 100 100" width="38" height="38">
              <path d="M57.25 39.13 L53.23 57.10 Q49.74 72.67 43.95 80.34 Q38.15 88.00 28.20 88.00 Q23.46 88.00 21.27 86.19 Q19.09 84.39 19.09 81.82 Q19.09 79.49 20.79 77.91 Q22.50 76.32 24.74 76.32 Q29.40 76.32 30.12 81.30 Q30.48 83.83 32.33 83.83 Q34.21 83.83 35.76 80.46 Q37.30 77.09 39.51 66.85 L40.76 61.03 Q41.32 58.95 41.56 57.74 L45.61 39.13 L40.39 39.13 L41.76 34.67 L46.53 34.67 Q50.31 20.95 55.34 16.47 Q60.38 12.00 67.36 12.00 Q72.01 12.00 74.96 13.81 Q77.91 15.61 77.91 18.62 Q77.91 20.63 76.49 22.13 Q75.06 23.64 72.86 23.64 Q69.69 23.64 67.40 19.18 Q65.71 15.85 63.99 15.85 Q61.98 15.85 60.90 21.19 L58.25 34.67 L64.23 34.67 L62.87 39.13 Z" fill="currentColor"/>
            </svg>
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
          <div class="drop-hero-cloud-row">${cloudButtons.join('')}</div>
          <button type="button" class="palette-hint-btn" data-palette>
            <span>Press</span> <kbd class="kbd">⌘K</kbd> <span>for all commands</span>
          </button>
        </div>

        <div class="recent-section" hidden>
          <div class="recent-header">
            <div class="recent-title-group">
              <h2>Recent Documents</h2>
              <span class="recent-note">Saved locally on this device</span>
            </div>
            <div class="recent-search" role="search">
              <span class="recent-search-icon">${iconSvg('search', 14)}</span>
              <input class="recent-search-input" type="search" placeholder="Search documents…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Search recent documents" />
              <button type="button" class="icon-btn recent-search-clear" data-recent-clear aria-label="Clear search" hidden>${iconSvg('x', 13)}</button>
            </div>
          </div>
          <div class="recent-grid"></div>
        </div>
      </div>
    `;

    this.recentWrap = this.el.querySelector('.recent-section')!;
    this.recentGrid = this.el.querySelector('.recent-grid')!;
    this.searchInput = this.el.querySelector('.recent-search-input')!;
    this.searchClearBtn = this.el.querySelector('[data-recent-clear]')!;

    this.searchInput.addEventListener('input', () => {
      this.filterQuery = this.searchInput.value;
      this.searchClearBtn.hidden = !this.filterQuery;
      this.render();
    });
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.filterQuery) {
          e.preventDefault();
          this.clearSearch();
        } else {
          this.searchInput.blur();
        }
      } else if (e.key === 'Enter') {
        const firstMatch = this.getFilteredDocs()[0];
        if (firstMatch) {
          e.preventDefault();
          this.handlers.onOpenRecent(firstMatch.id);
        }
      }
    });
    this.searchClearBtn.addEventListener('click', () => {
      this.clearSearch();
      this.searchInput.focus({ preventScroll: true });
    });

    this.el.querySelector('[data-open]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenPicker();
    });
    this.el.querySelector('[data-sample]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onTrySample();
    });
    this.el.querySelector('[data-open-gdrive]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenGoogleDrive?.();
    });
    this.el.querySelector('[data-open-dropbox]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenDropbox?.();
    });
    this.el.querySelector('[data-open-onedrive]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenOneDrive?.();
    });
    this.el.querySelector('[data-open-url]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenUrl();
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

  focusSearch(): boolean {
    if (store.recentDocs.length === 0) return false;
    this.searchInput.scrollIntoView({ block: 'nearest' });
    this.searchInput.focus();
    this.searchInput.select();
    return true;
  }

  private clearSearch(): void {
    this.filterQuery = '';
    this.searchInput.value = '';
    this.searchClearBtn.hidden = true;
    this.render();
  }

  private getFilteredDocs() {
    const q = this.filterQuery.trim().toLowerCase();
    if (!q) return store.recentDocs;
    return store.recentDocs.filter((d) => d.name.toLowerCase().includes(q));
  }

  render(): void {
    const allDocs = store.recentDocs;
    this.recentWrap.hidden = allDocs.length === 0;
    if (allDocs.length === 0 && this.filterQuery) {
      this.filterQuery = '';
      this.searchInput.value = '';
      this.searchClearBtn.hidden = true;
    }

    const docs = this.getFilteredDocs();
    this.recentGrid.innerHTML = '';

    if (allDocs.length > 0 && docs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'recent-empty';
      empty.textContent = `No documents match “${this.filterQuery.trim()}”`;
      this.recentGrid.appendChild(empty);
      return;
    }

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

      // Start reading IndexedDB the moment finger/pointer touches the card (~100ms head start before click fires!)
      card.addEventListener('pointerdown', (e) => {
        if ((e.target as HTMLElement).closest('[data-del]')) return;
        prefetchDocument(doc.id);
      });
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
