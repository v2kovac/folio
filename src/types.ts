export type ToolId =
  | 'select'
  | 'text'
  | 'signature'
  | 'check'
  | 'date'
  | 'highlight'
  | 'whiteout'
  | 'ink';

export type Rotation = 0 | 90 | 180 | 270;

export interface PageSpec {
  id: string;
  docId: string;
  sourcePageIndex: number; // 0-based index in sourceDocs[docId]
  rotation: Rotation; // extra clockwise rotation applied in Folio
}

export interface BaseOverlay {
  id: string;
  pageId: string;
  x: number; // normalized 0..1 from visual left
  y: number; // normalized 0..1 from visual top
  w: number; // normalized 0..1 width
  h: number; // normalized 0..1 height
}

export interface TextOverlay extends BaseOverlay {
  type: 'text';
  text: string;
  fontSize: number; // in PDF pt (at 100% scale, relative to 792pt height)
  color: string;
  fontWeight: 'normal' | 'bold';
}

export interface SignatureOverlay extends BaseOverlay {
  type: 'signature';
  dataUrl: string; // PNG data URL
}

export interface CheckOverlay extends BaseOverlay {
  type: 'check';
  symbol: 'check' | 'cross' | 'dot';
  color: string;
}

export interface WhiteoutOverlay extends BaseOverlay {
  type: 'whiteout';
  color: string;
}

export interface HighlightOverlay extends BaseOverlay {
  type: 'highlight';
  color: string;
  opacity: number;
}

export interface InkOverlay extends BaseOverlay {
  type: 'ink';
  points: Array<{ x: number; y: number }>; // normalized 0..1 within overlay bounding box
  color: string;
  strokeWidth: number; // in PDF pt
}

export type OverlayItem =
  | TextOverlay
  | SignatureOverlay
  | CheckOverlay
  | WhiteoutOverlay
  | HighlightOverlay
  | InkOverlay;

export type FormFieldValue = string | boolean;

export interface FormFieldInfo {
  id: string;
  name: string;
  fieldType: 'Tx' | 'Btn' | 'Ch';
  checkBox?: boolean;
  radioButton?: boolean;
  exportValue?: string;
  multiLine?: boolean;
  options?: Array<{ exportValue: string; displayValue: string }>;
  defaultValue: FormFieldValue;
  // normalized 0..1 in visual page coords
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DetectedField {
  id: string;
  kind: 'text' | 'textarea' | 'checkbox';
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
  placeholder?: string;
}

export interface PdfLinkInfo {
  x: number;
  y: number;
  w: number;
  h: number;
  destPageIndex?: number;
  destY?: number;
  url?: string;
}

export interface DocEdits {
  /** Only populated when the edit mutated pages (rotate/delete/duplicate/reorder/merge) so 4,000-page books stay tiny in IndexedDB */
  pages?: PageSpec[];
  formValues: Record<string, FormFieldValue>;
  overlays: OverlayItem[];
}

export interface SavedViewState {
  pageIndex: number;
  /** Normalized vertical offset from top of pageIndex into viewport top (resolution-independent) */
  pageRelY: number;
  zoom: number;
  /** Normalized horizontal scroll offset (0..1 of page width) when zoomed in */
  pageRelX: number;
  vw: number;
  vh: number;
  updatedAt: number;
}

export interface CloudSource {
  provider: 'google-drive' | 'dropbox' | 'onedrive';
  id: string;
  name: string;
  webUrl?: string;
}

export interface DocRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  thumbnailDataUrl: string;
  sourceDocs: Record<string, ArrayBuffer>;
  /** Source docIds whose binary PDFs live in OPFS (`folio-pdfs/<srcId>.pdf`) for zero-copy random-access opens */
  opfsSources?: string[];
  /** Original page counts per source docId so untouched PDFs can export via 0ms zero-copy fast path */
  sourcePageCounts?: Record<string, number>;
  /** Optional cloud storage origin so Folio can save edited PDFs right back */
  cloudSource?: CloudSource;
  pages: PageSpec[];
  formValues: Record<string, FormFieldValue>;
  overlays: OverlayItem[];
  undoStack?: DocEdits[];
  redoStack?: DocEdits[];
}

export interface DocSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  pageCount: number;
  editCount: number;
  thumbnailDataUrl: string;
}

export interface SavedSignature {
  id: string;
  name: string;
  dataUrl: string;
  createdAt: number;
}

export interface CommandItem {
  id: string;
  title: string;
  subtitle?: string;
  category: 'File' | 'Recent' | 'Tools' | 'Edit' | 'Pages' | 'View' | 'About';
  keywords: string[];
  shortcut?: string;
  icon: string;
  when?: () => boolean;
  run: () => void | Promise<void>;
}
