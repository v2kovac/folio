import { iconSvg } from '../icons';

export interface ExportMenuItem {
  id: string;
  label: string;
  sublabel?: string;
  icon: string;
  section: 'Save & Share' | 'Email' | 'Cloud';
  primary?: boolean;
  run: () => void | Promise<void>;
}

export class ExportMenu {
  el: HTMLDivElement;
  private isOpen = false;
  private anchor: HTMLElement;
  private getItems: () => ExportMenuItem[];
  private onOutsidePointer: (e: PointerEvent) => void;
  private onKeyDown: (e: KeyboardEvent) => void;

  constructor(anchor: HTMLElement, getItems: () => ExportMenuItem[]) {
    this.anchor = anchor;
    this.getItems = getItems;
    this.el = document.createElement('div');
    this.el.className = 'export-menu';
    this.el.setAttribute('role', 'menu');
    this.el.hidden = true;
    document.body.appendChild(this.el);

    this.onOutsidePointer = (e: PointerEvent) => {
      if (!this.isOpen) return;
      const target = e.target as Node | null;
      if (target && (this.el.contains(target) || this.anchor.contains(target))) return;
      this.close();
    };
    this.onKeyDown = (e: KeyboardEvent) => {
      if (this.isOpen && e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    };
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  open(): void {
    const items = this.getItems();
    if (items.length === 0) return;

    this.el.innerHTML = '';
    const sections = ['Save & Share', 'Email', 'Cloud'] as const;
    for (const sec of sections) {
      const group = items.filter((i) => i.section === sec);
      if (group.length === 0) continue;
      const heading = document.createElement('div');
      heading.className = 'export-menu-section';
      heading.textContent = sec;
      this.el.appendChild(heading);

      for (const item of group) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `export-menu-item${item.primary ? ' is-primary' : ''}`;
        btn.setAttribute('role', 'menuitem');
        btn.dataset.exportItem = item.id;
        btn.innerHTML = `
          <span class="export-menu-icon">${iconSvg(item.icon, 15)}</span>
          <span class="export-menu-text">
            <span class="export-menu-label">${this.escape(item.label)}</span>
            ${item.sublabel ? `<span class="export-menu-sub">${this.escape(item.sublabel)}</span>` : ''}
          </span>
        `;
        btn.addEventListener('click', () => {
          this.close();
          void item.run();
        });
        this.el.appendChild(btn);
      }
    }

    this.el.hidden = false;
    this.isOpen = true;
    this.anchor.setAttribute('aria-expanded', 'true');
    this.position();
    window.addEventListener('pointerdown', this.onOutsidePointer, true);
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.el.hidden = true;
    this.anchor.setAttribute('aria-expanded', 'false');
    window.removeEventListener('pointerdown', this.onOutsidePointer, true);
    window.removeEventListener('keydown', this.onKeyDown, true);
  }

  private position(): void {
    const rect = this.anchor.getBoundingClientRect();
    const menuWidth = Math.min(280, window.innerWidth - 20);
    const right = Math.max(10, window.innerWidth - rect.right);
    this.el.style.width = `${menuWidth}px`;
    this.el.style.top = `${Math.round(rect.bottom + 8)}px`;
    this.el.style.right = `${Math.round(right)}px`;
  }

  private escape(str: string): string {
    return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]!));
  }
}
