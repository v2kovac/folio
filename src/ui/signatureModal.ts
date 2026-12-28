import { store } from '../state';
import { iconSvg } from '../icons';

type SigTab = 'draw' | 'type' | 'upload';

const INK_COLORS = [
  { label: 'Ink Black', value: '#111827' },
  { label: 'Classic Navy', value: '#1e3a8a' },
  { label: 'Royal Blue', value: '#1d4ed8' },
];

const TYPE_STYLES = [
  { label: 'Editorial', font: 'italic 54px "Snell Roundhand", "Apple Chancery", "Brush Script MT", Georgia, serif' },
  { label: 'Classic Serif', font: 'italic 46px "Baskerville", "Palatino Linotype", Georgia, serif' },
  { label: 'Clean Script', font: 'italic 600 44px "Segoe Script", "Bradley Hand", cursive' },
];

export class SignatureModal {
  private backdrop: HTMLDivElement;
  private savedList: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private typeInput: HTMLInputElement;
  private typePreview: HTMLCanvasElement;
  private uploadInput: HTMLInputElement;
  private uploadPreview: HTMLImageElement;

  private tab: SigTab = 'draw';
  private inkColor = INK_COLORS[0].value;
  private typeStyleIndex = 0;
  private uploadedDataUrl: string | null = null;
  private hasDrawn = false;
  private drawing = false;
  private lastPt: { x: number; y: number } | null = null;
  private onSelect: ((dataUrl: string) => void) | null = null;
  private onViewportChange: () => void;

  constructor() {
    this.backdrop = document.createElement('div');
    this.backdrop.className = 'modal-backdrop';
    this.backdrop.hidden = true;
    this.backdrop.innerHTML = `
      <div class="modal-dialog sig-dialog" role="dialog" aria-modal="true" aria-label="Signature">
        <div class="modal-header">
          <h2>Signature</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">${iconSvg('x', 16)}</button>
        </div>

        <div class="sig-saved-wrap" hidden>
          <div class="sig-section-label">Saved Signatures</div>
          <div class="sig-saved-list"></div>
        </div>

        <div class="sig-tabs" role="tablist">
          <button type="button" class="sig-tab is-active" data-tab="draw">Draw</button>
          <button type="button" class="sig-tab" data-tab="type">Type</button>
          <button type="button" class="sig-tab" data-tab="upload">Upload</button>
        </div>

        <div class="sig-panel" data-panel="draw">
          <div class="sig-pad-wrap">
            <canvas class="sig-canvas" width="960" height="320"></canvas>
            <span class="sig-pad-hint">Sign here</span>
          </div>
          <div class="sig-controls">
            <div class="color-dots" data-ink-dots></div>
            <button type="button" class="btn-ghost btn-sm" data-clear>Clear</button>
          </div>
        </div>

        <div class="sig-panel" data-panel="type" hidden>
          <input class="sig-type-input" type="text" placeholder="Type your full name..." autocomplete="off" />
          <div class="sig-type-preview-wrap">
            <canvas class="sig-type-preview" width="960" height="240"></canvas>
          </div>
          <div class="sig-controls">
            <div class="color-dots" data-type-dots></div>
            <div class="sig-style-pills" data-style-pills></div>
          </div>
        </div>

        <div class="sig-panel" data-panel="upload" hidden>
          <label class="sig-upload-box">
            <input class="sig-upload-input" type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp" hidden />
            <span class="sig-upload-icon">${iconSvg('upload', 20)}</span>
            <span>Choose a PNG, JPG, or SVG signature</span>
            <img class="sig-upload-preview" alt="Signature preview" hidden />
          </label>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn-ghost" data-close>Cancel</button>
          <button type="button" class="btn-primary" data-apply>Use Signature</button>
        </div>
      </div>
    `;

    this.savedList = this.backdrop.querySelector('.sig-saved-list')!;
    this.canvas = this.backdrop.querySelector('.sig-canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    this.typeInput = this.backdrop.querySelector('.sig-type-input')!;
    this.typePreview = this.backdrop.querySelector('.sig-type-preview')!;
    this.uploadInput = this.backdrop.querySelector('.sig-upload-input')!;
    this.uploadPreview = this.backdrop.querySelector('.sig-upload-preview')!;

    this.onViewportChange = () => this.syncVisualViewport();
    this.setupEvents();
    this.renderColorDots();
    this.renderStylePills();
    document.body.appendChild(this.backdrop);
  }

  private syncVisualViewport(): void {
    if (this.backdrop.hidden) return;
    const vv = window.visualViewport;
    if (!vv) return;
    this.backdrop.style.top = `${vv.offsetTop}px`;
    this.backdrop.style.left = `${vv.offsetLeft}px`;
    this.backdrop.style.width = `${vv.width}px`;
    this.backdrop.style.height = `${vv.height}px`;
    this.backdrop.style.right = 'auto';
    this.backdrop.style.bottom = 'auto';
  }

  get isOpen(): boolean {
    return !this.backdrop.hidden;
  }

  open(onSelect: (dataUrl: string) => void): void {
    this.onSelect = onSelect;
    this.backdrop.hidden = false;
    this.renderSaved();
    this.clearCanvas();
    this.typeInput.value = '';
    this.renderTypedCanvas();
    this.uploadedDataUrl = null;
    this.uploadPreview.hidden = true;
    this.setTab('draw');
    this.syncVisualViewport();
    window.visualViewport?.addEventListener('resize', this.onViewportChange);
    window.visualViewport?.addEventListener('scroll', this.onViewportChange);
  }

  close(): void {
    this.typeInput.blur();
    this.backdrop.hidden = true;
    this.backdrop.style.top = '';
    this.backdrop.style.left = '';
    this.backdrop.style.width = '';
    this.backdrop.style.height = '';
    this.backdrop.style.right = '';
    this.backdrop.style.bottom = '';
    window.visualViewport?.removeEventListener('resize', this.onViewportChange);
    window.visualViewport?.removeEventListener('scroll', this.onViewportChange);
    this.onSelect = null;
  }

  private setupEvents(): void {
    this.backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === this.backdrop) {
        e.preventDefault();
        this.close();
      }
    });
    this.backdrop.addEventListener(
      'touchmove',
      (e) => {
        if (e.target === this.backdrop) e.preventDefault();
      },
      { passive: false }
    );
    window.addEventListener(
      'keydown',
      (e) => {
        if (this.backdrop.hidden) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.close();
        }
      },
      true
    );
    this.backdrop.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => this.close());
    });
    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => this.setTab(btn.dataset.tab as SigTab));
    });
    this.backdrop.querySelector('[data-clear]')!.addEventListener('click', () => this.clearCanvas());
    this.backdrop.querySelector('[data-apply]')!.addEventListener('click', () => void this.applyCurrent());

    // Smooth drawing
    const getPos = (e: PointerEvent) => {
      const rect = this.canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / rect.width) * this.canvas.width,
        y: ((e.clientY - rect.top) / rect.height) * this.canvas.height,
      };
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      this.drawing = true;
      this.hasDrawn = true;
      this.backdrop.querySelector('.sig-pad-hint')?.setAttribute('hidden', '');
      this.lastPt = getPos(e);
      this.ctx.beginPath();
      this.ctx.fillStyle = this.inkColor;
      this.ctx.arc(this.lastPt.x, this.lastPt.y, 2.8, 0, Math.PI * 2);
      this.ctx.fill();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.drawing || !this.lastPt) return;
      const pt = getPos(e);
      this.ctx.strokeStyle = this.inkColor;
      this.ctx.lineWidth = 5.5;
      this.ctx.lineCap = 'round';
      this.ctx.lineJoin = 'round';
      this.ctx.beginPath();
      this.ctx.moveTo(this.lastPt.x, this.lastPt.y);
      this.ctx.lineTo(pt.x, pt.y);
      this.ctx.stroke();
      this.lastPt = pt;
    });

    const endDraw = () => {
      this.drawing = false;
      this.lastPt = null;
    };
    this.canvas.addEventListener('pointerup', endDraw);
    this.canvas.addEventListener('pointercancel', endDraw);

    this.typeInput.addEventListener('input', () => this.renderTypedCanvas());
    this.typeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.applyCurrent();
      }
    });

    this.uploadInput.addEventListener('change', async () => {
      const file = this.uploadInput.files?.[0];
      if (!file) return;
      const url = await this.fileToPngDataUrl(file);
      this.uploadedDataUrl = url;
      this.uploadPreview.src = url;
      this.uploadPreview.hidden = false;
    });
  }

  private setTab(tab: SigTab): void {
    this.tab = tab;
    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tab === tab);
    });
    this.backdrop.querySelectorAll<HTMLElement>('[data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab;
    });
    if (tab === 'type') {
      requestAnimationFrame(() => this.typeInput.focus({ preventScroll: true }));
    }
  }

  private renderColorDots(): void {
    const containers = [
      this.backdrop.querySelector('[data-ink-dots]')!,
      this.backdrop.querySelector('[data-type-dots]')!,
    ];
    containers.forEach((el) => {
      el.innerHTML = '';
      INK_COLORS.forEach((c) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `color-dot${c.value === this.inkColor ? ' is-active' : ''}`;
        btn.style.background = c.value;
        btn.title = c.label;
        btn.addEventListener('click', () => {
          this.inkColor = c.value;
          this.renderColorDots();
          this.renderTypedCanvas();
        });
        el.appendChild(btn);
      });
    });
  }

  private renderStylePills(): void {
    const wrap = this.backdrop.querySelector('[data-style-pills]')!;
    wrap.innerHTML = '';
    TYPE_STYLES.forEach((st, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn-ghost btn-sm${i === this.typeStyleIndex ? ' is-active' : ''}`;
      btn.textContent = st.label;
      btn.addEventListener('click', () => {
        this.typeStyleIndex = i;
        this.renderStylePills();
        this.renderTypedCanvas();
      });
      wrap.appendChild(btn);
    });
  }

  private renderSaved(): void {
    const wrap = this.backdrop.querySelector<HTMLElement>('.sig-saved-wrap')!;
    const sigs = store.signatures;
    wrap.hidden = sigs.length === 0;
    this.savedList.innerHTML = '';
    sigs.forEach((sig) => {
      const card = document.createElement('div');
      card.className = 'sig-saved-card';
      card.innerHTML = `
        <button type="button" class="sig-saved-pick" title="Use saved signature">
          <img src="${sig.dataUrl}" alt="${sig.name}" />
        </button>
        <button type="button" class="sig-saved-del" title="Delete signature" aria-label="Delete">${iconSvg('x', 12)}</button>
      `;
      card.querySelector('.sig-saved-pick')!.addEventListener('click', () => {
        store.activeSignatureDataUrl = sig.dataUrl;
        const cb = this.onSelect;
        this.close();
        cb?.(sig.dataUrl);
      });
      card.querySelector('.sig-saved-del')!.addEventListener('click', async (e) => {
        e.stopPropagation();
        await store.removeSavedSignature(sig.id);
        this.renderSaved();
      });
      this.savedList.appendChild(card);
    });
  }

  private clearCanvas(): void {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.hasDrawn = false;
    this.backdrop.querySelector('.sig-pad-hint')?.removeAttribute('hidden');
  }

  private renderTypedCanvas(): void {
    const ctx = this.typePreview.getContext('2d')!;
    ctx.clearRect(0, 0, this.typePreview.width, this.typePreview.height);
    const text = this.typeInput.value.trim();
    if (!text) return;

    const style = TYPE_STYLES[this.typeStyleIndex];
    ctx.fillStyle = this.inkColor;
    ctx.font = style.font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, this.typePreview.width / 2, this.typePreview.height / 2);
  }

  private trimCanvas(source: HTMLCanvasElement): string | null {
    const ctx = source.getContext('2d')!;
    const { width, height } = source;
    const imgData = ctx.getImageData(0, 0, width, height).data;

    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    let found = false;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (imgData[(y * width + x) * 4 + 3] > 10) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          found = true;
        }
      }
    }
    if (!found) return null;

    const pad = 16;
    const sx = Math.max(0, minX - pad);
    const sy = Math.max(0, minY - pad);
    const sw = Math.min(width - sx, maxX - minX + pad * 2);
    const sh = Math.min(height - sy, maxY - minY + pad * 2);

    const out = document.createElement('canvas');
    out.width = sw;
    out.height = sh;
    out.getContext('2d')!.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    return out.toDataURL('image/png');
  }

  private async fileToPngDataUrl(file: File): Promise<string> {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      const maxW = 900;
      const scale = Math.min(1, maxW / img.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private async applyCurrent(): Promise<void> {
    let dataUrl: string | null = null;
    let name = 'Signature';

    if (this.tab === 'draw') {
      if (!this.hasDrawn) return;
      dataUrl = this.trimCanvas(this.canvas);
    } else if (this.tab === 'type') {
      const text = this.typeInput.value.trim();
      if (!text) return;
      name = text;
      dataUrl = this.trimCanvas(this.typePreview);
    } else if (this.tab === 'upload') {
      dataUrl = this.uploadedDataUrl;
    }

    if (!dataUrl) return;
    store.activeSignatureDataUrl = dataUrl;
    const cb = this.onSelect;
    this.close();
    cb?.(dataUrl);
    void store.addSavedSignature(name, dataUrl);
  }
}
