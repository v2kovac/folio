import type { CommandItem } from '../types';
import { iconSvg } from '../icons';

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();

  if (t === q) return 1000;
  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) return 600 - t.length * 0.1;
  if (exactIdx > 0) {
    const atWord = t[exactIdx - 1] === ' ' || t[exactIdx - 1] === '-';
    return (atWord ? 400 : 300) - exactIdx * 0.5;
  }

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      consecutive++;
      score += 4 + Math.min(consecutive * 2, 12);
      if (ti === 0 || t[ti - 1] === ' ' || t[ti - 1] === '-') score += 4;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? Math.min(250, score) : 0;
}

export class CommandPalette {
  private backdrop: HTMLDivElement;
  private input: HTMLInputElement;
  private listEl: HTMLDivElement;
  private getCommands: () => CommandItem[];
  private onSearchInDoc?: (query: string) => void;
  private canSearchInDoc?: () => boolean;
  private onJumpToPage?: (index: number) => void;
  private getPageCount?: () => number;
  private filtered: CommandItem[] = [];
  private activeIndex = 0;
  private _isOpen = false;
  private hasHover = window.matchMedia('(hover: hover)').matches;
  private onViewportChange: () => void;

  get isOpen(): boolean {
    return this._isOpen;
  }

  constructor(
    getCommands: () => CommandItem[],
    options?: {
      onSearchInDoc?: (query: string) => void;
      canSearchInDoc?: () => boolean;
      onJumpToPage?: (index: number) => void;
      getPageCount?: () => number;
    }
  ) {
    this.getCommands = getCommands;
    this.onSearchInDoc = options?.onSearchInDoc;
    this.canSearchInDoc = options?.canSearchInDoc;
    this.onJumpToPage = options?.onJumpToPage;
    this.getPageCount = options?.getPageCount;

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'modal-backdrop palette-backdrop';
    this.backdrop.hidden = true;
    this.backdrop.innerHTML = `
      <div class="palette-dialog" role="dialog" aria-modal="true" aria-label="Command palette">
        <div class="palette-header">
          <span class="palette-search-icon">${iconSvg('search', 16)}</span>
          <input class="palette-input" type="text" placeholder="Search commands…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" />
          <kbd class="kbd palette-esc-kbd">ESC</kbd>
          <button type="button" class="icon-btn palette-close-btn" data-close aria-label="Close">${iconSvg('x', 16)}</button>
        </div>
        <div class="palette-list" role="listbox"></div>
        <div class="palette-footer">
          <span><kbd class="kbd">↑↓</kbd> Navigate</span>
          <span><kbd class="kbd">↵</kbd> Run</span>
          <span><kbd class="kbd">ESC</kbd> Close</span>
        </div>
      </div>
    `;

    this.input = this.backdrop.querySelector('.palette-input')!;
    this.listEl = this.backdrop.querySelector('.palette-list')!;

    this.backdrop.querySelector('[data-close]')!.addEventListener('click', () => this.close());

    this.backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === this.backdrop) {
        e.preventDefault();
        this.close();
      }
    });

    // Prevent touch-scrolling on the backdrop or header from dragging the underlying page on iOS
    this.backdrop.addEventListener(
      'touchmove',
      (e) => {
        if (!this.listEl.contains(e.target as Node)) {
          e.preventDefault();
        }
      },
      { passive: false }
    );

    // Dismiss mobile keyboard smoothly when dragging the list without ever intercepting native iOS scroll
    let listTouchStartY = 0;
    this.listEl.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 1) {
          listTouchStartY = e.touches[0].clientY;
        }
      },
      { passive: true }
    );
    this.listEl.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length !== 1) return;
        const dy = e.touches[0].clientY - listTouchStartY;
        if (Math.abs(dy) > 12 && document.activeElement === this.input) {
          this.input.blur();
        }
      },
      { passive: true }
    );

    this.input.addEventListener('input', () => {
      this.activeIndex = 0;
      this.listEl.scrollTop = 0;
      this.renderList();
    });

    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (this.filtered.length > 0) {
          this.activeIndex = (this.activeIndex + 1) % this.filtered.length;
          this.syncActiveRow();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this.filtered.length > 0) {
          this.activeIndex = (this.activeIndex - 1 + this.filtered.length) % this.filtered.length;
          this.syncActiveRow();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const cmd = this.filtered[this.activeIndex];
        if (cmd) this.execute(cmd);
      }
    });

    this.onViewportChange = () => this.syncVisualViewport();

    window.addEventListener(
      'keydown',
      (e) => {
        if (!this._isOpen) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.close();
        } else if (document.activeElement !== this.input) {
          if (e.key === 'ArrowDown' && this.filtered.length > 0) {
            e.preventDefault();
            this.activeIndex = (this.activeIndex + 1) % this.filtered.length;
            this.syncActiveRow();
          } else if (e.key === 'ArrowUp' && this.filtered.length > 0) {
            e.preventDefault();
            this.activeIndex = (this.activeIndex - 1 + this.filtered.length) % this.filtered.length;
            this.syncActiveRow();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const cmd = this.filtered[this.activeIndex];
            if (cmd) this.execute(cmd);
          }
        }
      },
      true
    );

    document.body.appendChild(this.backdrop);
  }

  private syncVisualViewport(): void {
    if (!this._isOpen) return;
    const vv = window.visualViewport;
    if (!vv) return;
    this.backdrop.style.top = `${vv.offsetTop}px`;
    this.backdrop.style.left = `${vv.offsetLeft}px`;
    this.backdrop.style.width = `${vv.width}px`;
    this.backdrop.style.height = `${vv.height}px`;
    this.backdrop.style.right = 'auto';
    this.backdrop.style.bottom = 'auto';
    if (window.scrollY !== 0 || window.scrollX !== 0) {
      window.scrollTo(0, 0);
    }
    // Re-clamp list scrollTop when the iOS keyboard dismisses and the list expands
    const maxScroll = Math.max(0, this.listEl.scrollHeight - this.listEl.clientHeight);
    if (this.listEl.scrollTop > maxScroll) {
      this.listEl.scrollTop = maxScroll;
    }
  }

  open(): void {
    this._isOpen = true;
    this.backdrop.hidden = false;
    this.input.value = '';
    this.activeIndex = 0;
    this.listEl.scrollTop = 0;
    this.renderList();
    this.syncVisualViewport();
    window.visualViewport?.addEventListener('resize', this.onViewportChange);
    window.visualViewport?.addEventListener('scroll', this.onViewportChange);
    this.input.focus({ preventScroll: true });
    requestAnimationFrame(() => this.syncVisualViewport());
  }

  close(): void {
    if (!this._isOpen) return;
    this._isOpen = false;
    this.input.blur();
    this.backdrop.hidden = true;
    this.backdrop.style.top = '';
    this.backdrop.style.left = '';
    this.backdrop.style.width = '';
    this.backdrop.style.height = '';
    this.backdrop.style.right = '';
    this.backdrop.style.bottom = '';
    window.visualViewport?.removeEventListener('resize', this.onViewportChange);
    window.visualViewport?.removeEventListener('scroll', this.onViewportChange);
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  private execute(cmd: CommandItem): void {
    this.close();
    void cmd.run();
  }

  private renderList(): void {
    const query = this.input.value.trim();
    const available = this.getCommands().filter((c) => !c.when || c.when());

    if (!query) {
      this.filtered = available;
    } else {
      const scored = available
        .map((cmd) => {
          const haystack = `${cmd.title} ${cmd.category} ${cmd.subtitle ?? ''} ${cmd.keywords.join(' ')}`;
          const score = Math.max(fuzzyScore(query, cmd.title) * 1.4, fuzzyScore(query, haystack));
          return { cmd, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      const bestScore = scored[0]?.score ?? 0;
      this.filtered = scored.map((x) => x.cmd);

      // When a PDF is open, offer searching the typed text in the PDF (put it first when no command matches directly)
      if (this.onSearchInDoc && this.canSearchInDoc?.()) {
        const searchInDoc = this.onSearchInDoc;
        const findCmd: CommandItem = {
          id: 'dynamic.find-in-doc',
          title: `Find “${query}” in PDF`,
          subtitle: 'Search document text for this phrase',
          category: 'View',
          keywords: [],
          shortcut: '⌘F',
          icon: 'search',
          run: () => searchInDoc(query),
        };
        if (bestScore < 260) this.filtered.unshift(findCmd);
        else this.filtered.push(findCmd);
      }

      // When a PDF is open and the user types a page number (e.g. "200" or "page 200"), always put "Go to Page N" at #1
      const totalPages = this.getPageCount?.() ?? 0;
      if (this.onJumpToPage && totalPages > 1) {
        const m = query.match(/^(?:(?:go\s+to\s+)?(?:page|pg|p)\.?\s*)?(\d+)$/i);
        if (m) {
          const pageNum = parseInt(m[1], 10);
          if (pageNum >= 1 && pageNum <= totalPages) {
            const jump = this.onJumpToPage;
            this.filtered.unshift({
              id: 'dynamic.goto-page',
              title: `Go to Page ${pageNum}`,
              subtitle: `Jump directly to page ${pageNum} of ${totalPages}`,
              category: 'Pages',
              keywords: [],
              icon: 'file-text',
              run: () => jump(pageNum - 1),
            });
          }
        }
      }
    }

    this.listEl.innerHTML = '';

    if (this.filtered.length === 0) {
      this.listEl.innerHTML = `<div class="palette-empty">No matching commands for "${this.escape(query)}"</div>`;
      return;
    }

    let lastCategory = '';
    this.filtered.forEach((cmd, index) => {
      if (!query && cmd.category !== lastCategory) {
        lastCategory = cmd.category;
        const group = document.createElement('div');
        group.className = 'palette-group';
        group.textContent = cmd.category;
        this.listEl.appendChild(group);
      }

      const row = document.createElement('button');
      row.type = 'button';
      const isSelected = this.hasHover && index === this.activeIndex;
      row.className = `palette-item${isSelected ? ' is-active' : ''}`;
      row.dataset.index = String(index);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === this.activeIndex));
      row.innerHTML = `
        <span class="palette-item-icon">${iconSvg(cmd.icon, 15)}</span>
        <span class="palette-item-text">
          <span class="palette-item-title">${this.escape(cmd.title)}</span>
          ${cmd.subtitle ? `<span class="palette-item-sub">${this.escape(cmd.subtitle)}</span>` : ''}
        </span>
        ${cmd.shortcut ? `<kbd class="kbd">${this.escape(cmd.shortcut)}</kbd>` : ''}
      `;
      if (this.hasHover) {
        row.addEventListener('mouseenter', () => {
          this.activeIndex = index;
          this.syncActiveRow(false);
        });
      }
      row.addEventListener('click', () => this.execute(cmd));
      this.listEl.appendChild(row);
    });
  }

  private syncActiveRow(scroll = true): void {
    const rows = this.listEl.querySelectorAll<HTMLButtonElement>('.palette-item');
    rows.forEach((row) => {
      const idx = Number(row.dataset.index);
      const active = idx === this.activeIndex;
      row.classList.toggle('is-active', active);
      row.setAttribute('aria-selected', String(active));
      if (active && scroll) {
        row.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  private escape(str: string): string {
    return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]!));
  }
}
