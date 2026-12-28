import { iconSvg } from '../icons';

export interface FindBarCallbacks {
  onInputActivity?: () => void;
  onQueryChange: (query: string) => void;
  onStep: (delta: 1 | -1) => void;
  onClose: () => void;
}

export class FindBar {
  el: HTMLDivElement;
  private input: HTMLInputElement;
  private countEl: HTMLSpanElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private callbacks: FindBarCallbacks;
  private _isOpen = false;
  private debounceTimer: number | null = null;

  get isOpen(): boolean {
    return this._isOpen;
  }

  get query(): string {
    return this.input.value;
  }

  constructor(callbacks: FindBarCallbacks) {
    this.callbacks = callbacks;

    this.el = document.createElement('div');
    this.el.className = 'find-bar';
    this.el.setAttribute('role', 'search');
    this.el.setAttribute('aria-label', 'Find in document');
    this.el.hidden = true;
    this.el.innerHTML = `
      <span class="find-icon">${iconSvg('search', 14)}</span>
      <input class="find-input" type="search" placeholder="Find in PDF…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" />
      <span class="find-count" data-find-count></span>
      <div class="find-nav">
        <button type="button" class="icon-btn find-btn" data-find-prev title="Previous match (⇧↵)" aria-label="Previous match" disabled>${iconSvg('chevron-up', 15)}</button>
        <button type="button" class="icon-btn find-btn" data-find-next title="Next match (↵)" aria-label="Next match" disabled>${iconSvg('chevron-down', 15)}</button>
        <button type="button" class="icon-btn find-btn" data-find-close title="Close find (Esc)" aria-label="Close find">${iconSvg('x', 15)}</button>
      </div>
    `;

    this.input = this.el.querySelector('.find-input')!;
    this.countEl = this.el.querySelector('[data-find-count]')!;
    this.prevBtn = this.el.querySelector('[data-find-prev]')!;
    this.nextBtn = this.el.querySelector('[data-find-next]')!;

    this.input.addEventListener('input', () => {
      if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
      // Immediately cancel any running background scan on keystroke so typing stays 0-latency
      this.callbacks.onInputActivity?.();
      const val = this.input.value;
      if (!val.trim()) {
        this.callbacks.onQueryChange('');
        return;
      }
      const delay = val.trim().length <= 1 ? 340 : 300;
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null;
        this.callbacks.onQueryChange(this.input.value);
      }, delay);
    });

    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (this.debounceTimer !== null) {
          window.clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
          this.callbacks.onQueryChange(this.input.value);
        } else {
          this.callbacks.onStep(e.shiftKey ? -1 : 1);
        }
      }
    });

    this.prevBtn.addEventListener('click', () => this.callbacks.onStep(-1));
    this.nextBtn.addEventListener('click', () => this.callbacks.onStep(1));
    this.el.querySelector('[data-find-close]')!.addEventListener('click', () => this.close());
  }

  open(initialQuery?: string): void {
    this._isOpen = true;
    this.el.hidden = false;
    this.callbacks.onInputActivity?.();
    if (typeof initialQuery === 'string') {
      this.input.value = initialQuery;
      this.callbacks.onQueryChange(initialQuery);
    } else if (this.input.value.trim()) {
      this.callbacks.onQueryChange(this.input.value);
    }
    this.input.focus({ preventScroll: true });
    this.input.select();
  }

  close(clearQuery = false): void {
    if (!this._isOpen && !clearQuery) return;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this._isOpen = false;
    this.el.hidden = true;
    if (clearQuery) {
      this.input.value = '';
      this.setMatchStatus(0, 0, '');
    }
    this.callbacks.onClose();
  }

  setMatchStatus(
    activeIndex: number,
    total: number,
    query: string,
    opts: { searching?: boolean; capped?: boolean } = {}
  ): void {
    const hasQuery = Boolean(query.trim());
    const { searching = false, capped = false } = opts;
    if (!hasQuery) {
      this.countEl.textContent = '';
      this.countEl.classList.remove('is-empty');
    } else if (total === 0) {
      this.countEl.textContent = searching ? '…' : '0 / 0';
      this.countEl.classList.toggle('is-empty', !searching);
    } else {
      const suffix = capped ? '+' : searching ? '…' : '';
      this.countEl.textContent = `${activeIndex + 1} / ${total}${suffix}`;
      this.countEl.classList.remove('is-empty');
    }
    this.prevBtn.disabled = total === 0;
    this.nextBtn.disabled = total === 0;
  }
}
