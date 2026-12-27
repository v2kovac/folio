import type { CommandItem } from '../types';
import { iconSvg } from '../icons';

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();

  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) return 100 - t.length * 0.05;
  if (exactIdx > 0) return 80 - exactIdx * 0.5;

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      consecutive++;
      score += 8 + consecutive * 4;
      if (ti === 0 || t[ti - 1] === ' ' || t[ti - 1] === '-') score += 6;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export class CommandPalette {
  private backdrop: HTMLDivElement;
  private input: HTMLInputElement;
  private listEl: HTMLDivElement;
  private getCommands: () => CommandItem[];
  private filtered: CommandItem[] = [];
  private activeIndex = 0;
  private isOpen = false;

  constructor(getCommands: () => CommandItem[]) {
    this.getCommands = getCommands;

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'modal-backdrop palette-backdrop';
    this.backdrop.hidden = true;
    this.backdrop.innerHTML = `
      <div class="palette-dialog" role="dialog" aria-modal="true" aria-label="Command palette">
        <div class="palette-header">
          <span class="palette-search-icon">${iconSvg('search', 16)}</span>
          <input class="palette-input" type="text" placeholder="Type a command or search actions..." autocomplete="off" spellcheck="false" />
          <kbd class="kbd">ESC</kbd>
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

    this.backdrop.addEventListener('mousedown', (e) => {
      if (e.target === this.backdrop) this.close();
    });

    this.input.addEventListener('input', () => {
      this.activeIndex = 0;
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

    document.body.appendChild(this.backdrop);
  }

  open(): void {
    this.isOpen = true;
    this.backdrop.hidden = false;
    this.input.value = '';
    this.activeIndex = 0;
    this.renderList();
    requestAnimationFrame(() => this.input.focus());
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.backdrop.hidden = true;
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
      this.filtered = available
        .map((cmd) => {
          const haystack = `${cmd.title} ${cmd.category} ${cmd.subtitle ?? ''} ${cmd.keywords.join(' ')}`;
          const score = Math.max(fuzzyScore(query, cmd.title) * 1.4, fuzzyScore(query, haystack));
          return { cmd, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.cmd);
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
      row.className = `palette-item${index === this.activeIndex ? ' is-active' : ''}`;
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
      row.addEventListener('mouseenter', () => {
        this.activeIndex = index;
        this.syncActiveRow(false);
      });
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
