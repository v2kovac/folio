import { store } from '../state';
import { prefetchDocument } from '../storage';
import { preloadGoogleAuth } from '../cloud/googleDrive';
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
  private lastRenderSig = '';

  private handlers: {
    onOpenPicker: () => void;
    onOpenGoogleDrive?: () => void;
    onOpenDropbox?: () => void;
    onOpenOneDrive?: () => void;
    onOpenUrl: () => void;
    onOpenRecent: (id: string) => void;
    onDeleteRecent: (id: string) => void;
  };
  private openMenuEl: HTMLDivElement;
  private openMenuBtn: HTMLButtonElement;
  private openMenuVisible = false;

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
            <div class="split-btn-group">
              <button type="button" class="btn-primary split-btn-main" data-open>
                ${iconSvg('folder-open', 15)}
                <span>Open PDF</span>
              </button>
              <button type="button" class="btn-primary split-btn-caret" data-open-menu aria-label="More open options" aria-haspopup="menu" aria-expanded="false">
                ${iconSvg('chevron-down', 14)}
              </button>
            </div>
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

    this.openMenuBtn = this.el.querySelector<HTMLButtonElement>('[data-open-menu]')!;
    this.openMenuEl = document.createElement('div');
    this.openMenuEl.className = 'export-menu open-source-menu';
    this.openMenuEl.setAttribute('role', 'menu');
    this.openMenuEl.hidden = true;
    document.body.appendChild(this.openMenuEl);

    const closeOpenMenu = () => {
      if (!this.openMenuVisible) return;
      this.openMenuVisible = false;
      this.openMenuEl.hidden = true;
      this.openMenuBtn.setAttribute('aria-expanded', 'false');
    };

    const toggleOpenMenu = () => {
      if (this.openMenuVisible) {
        closeOpenMenu();
        return;
      }
      const rows: Array<{ id: string; label: string; sub: string; icon: string; run: () => void }> = [
        {
          id: 'device',
          label: 'Open from Device…',
          sub: 'Files, iCloud Drive, local folders',
          icon: 'folder-open',
          run: () => this.handlers.onOpenPicker(),
        },
        {
          id: 'url',
          label: 'Open from URL…',
          sub: 'Direct web or Dropbox PDF link',
          icon: 'link',
          run: () => this.handlers.onOpenUrl(),
        },
      ];
      if (this.handlers.onOpenGoogleDrive) {
        preloadGoogleAuth();
        rows.push({
          id: 'gdrive',
          label: 'Open from Google Drive…',
          sub: 'Browse PDFs in your Google Drive',
          icon: 'cloud',
          run: () => this.handlers.onOpenGoogleDrive?.(),
        });
      }
      if (this.handlers.onOpenDropbox) {
        rows.push({
          id: 'dropbox',
          label: 'Open from Dropbox…',
          sub: 'Browse PDFs in your Dropbox',
          icon: 'cloud',
          run: () => this.handlers.onOpenDropbox?.(),
        });
      }
      if (this.handlers.onOpenOneDrive) {
        rows.push({
          id: 'onedrive',
          label: 'Open from OneDrive…',
          sub: 'Browse PDFs in Microsoft OneDrive',
          icon: 'cloud',
          run: () => this.handlers.onOpenOneDrive?.(),
        });
      }

      this.openMenuEl.innerHTML = '';
      for (const r of rows) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'export-menu-item';
        btn.setAttribute('role', 'menuitem');
        btn.dataset.openOption = r.id;
        btn.innerHTML = `
          <span class="export-menu-icon">${iconSvg(r.icon, 15)}</span>
          <span class="export-menu-text">
            <span class="export-menu-label">${r.label}</span>
            <span class="export-menu-sub">${r.sub}</span>
          </span>
        `;
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeOpenMenu();
          r.run();
        });
        this.openMenuEl.appendChild(btn);
      }

      const groupRect = this.openMenuBtn.closest('.split-btn-group')!.getBoundingClientRect();
      const menuW = Math.min(272, window.innerWidth - 20);
      const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, groupRect.left + (groupRect.width - menuW) / 2));
      this.openMenuEl.style.width = `${menuW}px`;
      this.openMenuEl.style.top = `${Math.round(groupRect.bottom + 8)}px`;
      this.openMenuEl.style.left = `${Math.round(left)}px`;
      this.openMenuEl.style.right = 'auto';
      this.openMenuEl.hidden = false;
      this.openMenuVisible = true;
      this.openMenuBtn.setAttribute('aria-expanded', 'true');
    };

    window.addEventListener(
      'pointerdown',
      (e) => {
        if (!this.openMenuVisible) return;
        const target = e.target as Node | null;
        if (target && (this.openMenuEl.contains(target) || this.openMenuBtn.contains(target))) return;
        closeOpenMenu();
      },
      true,
    );
    window.addEventListener(
      'keydown',
      (e) => {
        if (this.openMenuVisible && e.key === 'Escape') {
          e.preventDefault();
          closeOpenMenu();
        }
      },
      true,
    );

    this.el.querySelector('[data-open]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      closeOpenMenu();
      handlers.onOpenPicker();
    });
    this.openMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleOpenMenu();
    });
    this.el.querySelector('[data-sample]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      closeOpenMenu();
      handlers.onTrySample();
    });
    this.el.querySelector('[data-palette]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      closeOpenMenu();
      handlers.onOpenPalette();
    });
    this.el.querySelector('[data-drop-trigger]')!.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      closeOpenMenu();
      handlers.onOpenPicker();
    });

    this.handlers = handlers;
  }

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
    const minuteBucket = Math.floor(Date.now() / 60000);
    const sig = `${minuteBucket}|${this.filterQuery.trim()}|${docs
      .map((d) => `${d.id}:${d.updatedAt}:${d.name}:${d.pageCount}:${d.editCount}:${d.thumbnailDataUrl.length}`)
      .join(',')}`;
    if (sig === this.lastRenderSig) return;
    this.lastRenderSig = sig;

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
              ? `<img src="${doc.thumbnailDataUrl}" alt="${this.escape(doc.name)}" decoding="sync" />`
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
