import { iconSvg } from '../icons';

export interface CloudPickerEntry {
  id: string;
  name: string;
  subtitle?: string;
}

export class CloudPickerModal {
  el: HTMLDivElement;
  private titleEl: HTMLElement;
  private searchRow: HTMLElement;
  private searchInput: HTMLInputElement;
  private listEl: HTMLElement;
  private urlForm: HTMLFormElement;
  private urlInput: HTMLInputElement;
  private statusEl: HTMLElement;
  private resolveFn: ((val: string | null) => void) | null = null;
  private loadEntries: ((query: string) => Promise<CloudPickerEntry[]>) | null = null;
  private searchTimer: number | null = null;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'modal-backdrop';
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="modal-dialog cloud-modal" role="dialog" aria-modal="true" aria-label="Open PDF">
        <div class="modal-header">
          <h3 data-cloud-title>Open PDF</h3>
          <button type="button" class="icon-btn" data-close aria-label="Close">${iconSvg('x', 16)}</button>
        </div>
        <div class="cloud-search-row" data-cloud-search-row>
          <span class="cloud-search-icon">${iconSvg('search', 14)}</span>
          <input type="search" class="cloud-search-input" placeholder="Search PDFs…" autocomplete="off" />
        </div>
        <form class="cloud-url-form" data-cloud-url-form hidden>
          <input type="url" class="cloud-url-input" placeholder="https://example.com/document.pdf" required autocomplete="off" />
          <button type="submit" class="btn-primary">Open PDF</button>
        </form>
        <div class="cloud-status" data-cloud-status hidden></div>
        <div class="cloud-list" data-cloud-list></div>
      </div>
    `;
    document.body.appendChild(this.el);

    this.titleEl = this.el.querySelector('[data-cloud-title]')!;
    this.searchRow = this.el.querySelector('[data-cloud-search-row]')!;
    this.searchInput = this.el.querySelector('.cloud-search-input')!;
    this.listEl = this.el.querySelector('[data-cloud-list]')!;
    this.urlForm = this.el.querySelector('[data-cloud-url-form]')!;
    this.urlInput = this.el.querySelector('.cloud-url-input')!;
    this.statusEl = this.el.querySelector('[data-cloud-status]')!;

    this.el.querySelector('[data-close]')!.addEventListener('click', () => this.finish(null));
    this.el.addEventListener('click', (e) => {
      if (e.target === this.el) this.finish(null);
    });
    window.addEventListener('keydown', (e) => {
      if (!this.el.hidden && e.key === 'Escape') {
        e.preventDefault();
        this.finish(null);
      }
    });

    this.searchInput.addEventListener('input', () => {
      if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => {
        void this.refreshList(this.searchInput.value);
      }, 220);
    });

    this.urlForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = this.urlInput.value.trim();
      if (val) this.finish(val);
    });
  }

  promptUrl(): Promise<string | null> {
    this.titleEl.textContent = 'Open PDF from URL';
    this.searchRow.hidden = true;
    this.listEl.hidden = true;
    this.urlForm.hidden = false;
    this.statusEl.hidden = false;
    this.statusEl.textContent =
      'Paste any direct PDF link (works with web, GitHub, arXiv, and Dropbox links).';
    this.urlInput.value = '';
    this.el.hidden = false;
    requestAnimationFrame(() => this.urlInput.focus({ preventScroll: true }));
    return new Promise((resolve) => {
      this.resolveFn = resolve;
    });
  }

  pickFromList(
    title: string,
    loader: (query: string) => Promise<CloudPickerEntry[]>,
  ): Promise<string | null> {
    this.titleEl.textContent = title;
    this.loadEntries = loader;
    this.searchRow.hidden = false;
    this.listEl.hidden = false;
    this.urlForm.hidden = true;
    this.searchInput.value = '';
    this.listEl.innerHTML = '';
    this.el.hidden = false;
    void this.refreshList('');
    return new Promise((resolve) => {
      this.resolveFn = resolve;
    });
  }

  private async refreshList(query: string): Promise<void> {
    if (!this.loadEntries) return;
    this.statusEl.hidden = false;
    this.statusEl.textContent = 'Loading PDFs…';
    this.listEl.innerHTML = '';
    try {
      const entries = await this.loadEntries(query);
      if (this.el.hidden) return;
      if (entries.length === 0) {
        this.statusEl.textContent = query ? `No PDFs matching “${query}”` : 'No PDF files found';
        return;
      }
      this.statusEl.hidden = true;
      for (const entry of entries) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cloud-list-item';
        btn.innerHTML = `
          <span class="cloud-item-icon">${iconSvg('file-text', 16)}</span>
          <span class="cloud-item-meta">
            <span class="cloud-item-name">${this.escape(entry.name)}</span>
            ${entry.subtitle ? `<span class="cloud-item-sub">${this.escape(entry.subtitle)}</span>` : ''}
          </span>
        `;
        btn.addEventListener('click', () => this.finish(entry.id));
        this.listEl.appendChild(btn);
      }
    } catch (err) {
      this.statusEl.hidden = false;
      this.statusEl.textContent = err instanceof Error ? err.message : 'Could not load PDFs';
    }
  }

  private finish(result: string | null): void {
    this.el.hidden = true;
    this.loadEntries = null;
    const fn = this.resolveFn;
    this.resolveFn = null;
    fn?.(result);
  }

  private escape(str: string): string {
    return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]!));
  }
}
