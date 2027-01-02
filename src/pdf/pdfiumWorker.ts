import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import type { FormFieldInfo, PdfLinkInfo, Rotation } from '../types';
import { detectFillableFields, type Box, type DetectionResult, type HSegment, type TextRun } from './detector';

interface SyncAccessHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface FileHandleWithSync extends FileSystemFileHandle {
  createSyncAccessHandle?: (options?: { mode?: 'readwrite' | 'read-only' | 'readwrite-unsafe' }) => Promise<SyncAccessHandleLike>;
}

interface LoadedDoc {
  docPtr: number;
  formInfo: number;
  formHandle: number;
  numPages: number;
  memPtr: number;
  faPtr: number;
  getBlockPtr: number;
  syncHandle: SyncAccessHandleLike | null;
  pageCache: Map<number, number>;
}

export interface TextLayerLine {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
  avgGapW: number;
  angle: Rotation;
  isSerif: boolean;
  isMono: boolean;
  isBold: boolean;
}

export interface SearchRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SearchBatchPage {
  docId: string;
  sourcePageIndex: number;
  pageId: string;
  pageIndex: number;
}

export interface SearchBatchMatch {
  pageId: string;
  pageIndex: number;
  matchIndexInPage: number;
  charStart: number;
  charEnd: number;
}

const OPFS_DIR_NAME = 'folio-pdfs';
const OPFS_BLOCK_SIZE = 262144; // 256 KB blocks (cuts OPFS read syscalls ~3.5x on large PDFs)
const OPFS_MAX_BLOCKS = 4; // 1 MB total LRU read cache per open OPFS document
const PAGE_CACHE_MAX = 6; // Keep last 6 parsed FPDF_PAGE handles open so zoom/text/links/forms/thumbs skip 1.4-5.4ms re-parse
const utf16Decoder = new TextDecoder('utf-16le');
const utf8Decoder = new TextDecoder('utf-8');

let pdfiumMod: WrappedPdfiumModule | null = null;
let initPromise: Promise<WrappedPdfiumModule> | null = null;
let supportsReadOnlySync = true;
const docs = new Map<string, LoadedDoc>();
const pageTextCache = new Map<string, { text: string; hasAnnots: boolean }>();
// Reusable RGBA staging & WASM bitmap buffers (0 per-page malloc/GC churn on scroll & zoom)
let renderScratch: Uint8ClampedArray<ArrayBuffer> | null = null;
let wasmBitmapPtr = 0;
let wasmBitmapCap = 0;
let offscreenCanvas: OffscreenCanvas | null = null;
let offscreenCtx: OffscreenCanvasRenderingContext2D | null = null;

// Reusable tiny scratch buffers in WASM heap (allocated once at init, 0 per-call malloc overhead on hot paths)
let scratchI32A = 0;
let scratchI32B = 0;
let scratchF32A = 0;
let scratchF32B = 0;
let scratchF32Rect = 0; // 4 floats = 16 bytes
let scratchF32Mat = 0; // 6 floats = 24 bytes
let scratchF64Rect = 0; // 4 doubles = 32 bytes

function heapU8(m: WrappedPdfiumModule): Uint8Array {
  return (m.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
}

function malloc(m: WrappedPdfiumModule, size: number): number {
  return m.pdfium.wasmExports.malloc(size);
}

function free(m: WrappedPdfiumModule, ptr: number): void {
  if (ptr) m.pdfium.wasmExports.free(ptr);
}

async function ensurePdfium(wasmUrl?: string): Promise<WrappedPdfiumModule> {
  if (pdfiumMod) return pdfiumMod;
  if (!initPromise) {
    initPromise = (async () => {
      const url = wasmUrl || new URL('./pdfium.wasm', self.location.href).href;
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`Failed to fetch PDFium WASM (${resp.status})`);
      const wasmBinary = await resp.arrayBuffer();
      const mod = await init({ wasmBinary });
      mod.PDFiumExt_Init();
      scratchI32A = malloc(mod, 4);
      scratchI32B = malloc(mod, 4);
      scratchF32A = malloc(mod, 4);
      scratchF32B = malloc(mod, 4);
      scratchF32Rect = malloc(mod, 16);
      scratchF32Mat = malloc(mod, 24);
      scratchF64Rect = malloc(mod, 32);
      // Warm up PDFium's rasterizer hot path once during idle boot so V8/WebKit tiers up WASM before the first PDF opens
      try {
        const wDoc = mod.FPDF_CreateNewDocument();
        if (wDoc) {
          const wPage = mod.FPDFPage_New(wDoc, 0, 64, 64);
          if (wPage) {
            const wBmp = mod.FPDFBitmap_CreateEx(64, 64, 4, 0, 0);
            if (wBmp) {
              mod.FPDFBitmap_FillRect(wBmp, 0, 0, 64, 64, 0xffffffff);
              mod.FPDF_RenderPageBitmap(wBmp, wPage, 0, 0, 64, 64, 0, 0x10);
              mod.FPDFBitmap_Destroy(wBmp);
            }
            mod.FPDF_ClosePage(wPage);
          }
          mod.FPDF_CloseDocument(wDoc);
        }
      } catch {
        // Warmup is best-effort
      }
      pdfiumMod = mod;
      return mod;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function getOpfsDir(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
  } catch {
    return null;
  }
}

async function writeOpfsFile(srcId: string, buffer: ArrayBuffer): Promise<boolean> {
  const dir = await getOpfsDir();
  if (!dir) return false;
  let handle: SyncAccessHandleLike | null = null;
  try {
    const fh = (await dir.getFileHandle(`${srcId}.pdf`, { create: true })) as FileHandleWithSync;
    if (typeof fh.createSyncAccessHandle === 'function') {
      handle = await fh.createSyncAccessHandle();
      handle.truncate(0);
      handle.write(new Uint8Array(buffer), { at: 0 });
      handle.flush();
      handle.close();
      handle = null;
      return true;
    }
    return false;
  } catch {
    if (handle) {
      try {
        handle.close();
      } catch {
        // ignore
      }
    }
    return false;
  }
}

function readUtf16(m: WrappedPdfiumModule, fn: (ptr: number, len: number) => number): string {
  const len = fn(0, 0);
  if (len <= 2) return '';
  const ptr = malloc(m, len);
  try {
    fn(ptr, len);
    return utf16Decoder.decode(heapU8(m).subarray(ptr, ptr + len - 2));
  } finally {
    free(m, ptr);
  }
}

function mulMat(a: number[], b: number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function applyMat(m: number[], x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

const SUBPX_SCALE = 100;

interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

/**
 * Sample FPDF_PageToDevice at 3 basis points ONCE per page to extract the exact 2D affine matrix.
 * Transforms thousands of characters/path vertices in pure float math (~200x faster than per-char WASM FFI).
 */
function buildPageToVisualMatrix(
  m: WrappedPdfiumModule,
  page: number,
  pageW: number,
  pageH: number,
  fpdfRot: number
): Affine2D {
  const devW = Math.max(1, Math.round(pageW * SUBPX_SCALE));
  const devH = Math.max(1, Math.round(pageH * SUBPX_SCALE));
  const dv = new DataView(heapU8(m).buffer);
  const sample = (px: number, py: number): [number, number] => {
    m.FPDF_PageToDevice(page, 0, 0, devW, devH, fpdfRot, px, py, scratchI32A, scratchI32B);
    return [dv.getInt32(scratchI32A, true) / SUBPX_SCALE, dv.getInt32(scratchI32B, true) / SUBPX_SCALE];
  };
  const [e, f] = sample(0, 0);
  const [x1, y1] = sample(100, 0);
  const [x2, y2] = sample(0, 100);
  return {
    a: (x1 - e) / 100,
    b: (y1 - f) / 100,
    c: (x2 - e) / 100,
    d: (y2 - f) / 100,
    e,
    f,
  };
}

function mapRectAffine(aff: Affine2D, left: number, top: number, right: number, bottom: number): Box {
  const x1 = aff.a * left + aff.c * top + aff.e;
  const y1 = aff.b * left + aff.d * top + aff.f;
  const x2 = aff.a * right + aff.c * bottom + aff.e;
  const y2 = aff.b * right + aff.d * bottom + aff.f;
  const minX = x1 < x2 ? x1 : x2;
  const maxX = x1 < x2 ? x2 : x1;
  const minY = y1 < y2 ? y1 : y2;
  const maxY = y1 < y2 ? y2 : y1;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function getVisualPageSize(
  m: WrappedPdfiumModule,
  page: number,
  extraRotation: Rotation
): { pageW: number; pageH: number; natW: number; natH: number; fpdfRot: number } {
  const natW = m.FPDF_GetPageWidthF(page) || 612;
  const natH = m.FPDF_GetPageHeightF(page) || 792;
  const swap = extraRotation === 90 || extraRotation === 270;
  return {
    pageW: swap ? natH : natW,
    pageH: swap ? natW : natH,
    natW,
    natH,
    fpdfRot: (extraRotation / 90) & 3,
  };
}

/**
 * Tiny 512 KB (8 x 64 KB) LRU block cache in front of FileSystemSyncAccessHandle.read().
 * Eliminates hundreds of synchronous cross-process OPFS IPC syscalls on PDFium's small seeks/xref reads.
 */
function createCachedOpfsReader(handle: SyncAccessHandleLike, fileLen: number) {
  const cache = new Map<number, { data: Uint8Array; len: number }>();

  const getBlock = (blockIdx: number): { data: Uint8Array; len: number } | null => {
    const hit = cache.get(blockIdx);
    if (hit) {
      cache.delete(blockIdx);
      cache.set(blockIdx, hit);
      return hit;
    }
    const offset = blockIdx * OPFS_BLOCK_SIZE;
    if (offset >= fileLen) return null;
    const toRead = Math.min(OPFS_BLOCK_SIZE, fileLen - offset);
    let data: Uint8Array;
    if (cache.size >= OPFS_MAX_BLOCKS) {
      const oldestKey = cache.keys().next().value!;
      const recycled = cache.get(oldestKey)!;
      cache.delete(oldestKey);
      data = recycled.data;
    } else {
      data = new Uint8Array(OPFS_BLOCK_SIZE);
    }
    const read = handle.read(data.subarray(0, toRead), { at: offset });
    if (read <= 0) return null;
    const entry = { data, len: read };
    cache.set(blockIdx, entry);
    return entry;
  };

  return (dst: Uint8Array, pos: number, size: number): boolean => {
    if (size === 0) return true;
    // Large contiguous read (> 128 KB): bypass cache directly into WASM heap
    if (size > OPFS_BLOCK_SIZE * 2) {
      return handle.read(dst, { at: pos }) > 0;
    }
    let copied = 0;
    while (copied < size) {
      const curPos = pos + copied;
      const blockIdx = Math.floor(curPos / OPFS_BLOCK_SIZE);
      const inBlock = curPos - blockIdx * OPFS_BLOCK_SIZE;
      const block = getBlock(blockIdx);
      if (!block || inBlock >= block.len) return copied > 0;
      const take = Math.min(size - copied, block.len - inBlock);
      dst.set(block.data.subarray(inBlock, inBlock + take), copied);
      copied += take;
    }
    return true;
  };
}

function getCachedPage(m: WrappedPdfiumModule, entry: LoadedDoc, pageIndex: number): number {
  const hit = entry.pageCache.get(pageIndex);
  if (hit) {
    entry.pageCache.delete(pageIndex);
    entry.pageCache.set(pageIndex, hit);
    return hit;
  }
  const page = m.FPDF_LoadPage(entry.docPtr, pageIndex);
  if (!page) return 0;
  while (entry.pageCache.size >= PAGE_CACHE_MAX) {
    const oldestKey = entry.pageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldPtr = entry.pageCache.get(oldestKey)!;
    entry.pageCache.delete(oldestKey);
    try {
      m.FPDF_ClosePage(oldPtr);
    } catch {
      // ignore
    }
  }
  entry.pageCache.set(pageIndex, page);
  return page;
}

function readPageSizeFast(
  m: WrappedPdfiumModule,
  docPtr: number,
  pageIndex: number
): { width: number; height: number; baseRotation: number } {
  const ok = m.FPDF_GetPageSizeByIndexF(docPtr, pageIndex, scratchF32Rect);
  const dv = new DataView(heapU8(m).buffer);
  const width = ok ? dv.getFloat32(scratchF32Rect, true) : 612;
  const height = ok ? dv.getFloat32(scratchF32Rect + 4, true) : 792;
  const baseRotQuarter = m.EPDF_GetPageRotationByIndex(docPtr, pageIndex);
  const baseRotation = ((((baseRotQuarter || 0) % 4) + 4) % 4) * 90;
  return { width, height, baseRotation };
}

async function handleLoadDoc(
  m: WrappedPdfiumModule,
  docId: string,
  opfsKey?: string,
  buffer?: ArrayBuffer,
  eagerPages?: number[]
): Promise<{ numPages: number; pageSizes?: Record<number, { width: number; height: number; baseRotation: number }> }> {
  const existing = docs.get(docId);
  if (existing) {
    if (!eagerPages?.length) return { numPages: existing.numPages };
    const pageSizes: Record<number, { width: number; height: number; baseRotation: number }> = {};
    for (const idx of eagerPages) {
      if (idx >= 0 && idx < existing.numPages) {
        pageSizes[idx] = readPageSizeFast(m, existing.docPtr, idx);
      }
    }
    return { numPages: existing.numPages, pageSizes };
  }

  let docPtr = 0;
  let memPtr = 0;
  let faPtr = 0;
  let getBlockPtr = 0;
  let syncHandle: SyncAccessHandleLike | null = null;

  // Path A: Zero-copy random-access OPFS read via FPDF_LoadCustomDocument + 1 MB LRU block cache
  if (opfsKey) {
    try {
      const dir = await getOpfsDir();
      if (dir) {
        const fh = (await dir.getFileHandle(`${opfsKey}.pdf`)) as FileHandleWithSync;
        if (typeof fh.createSyncAccessHandle === 'function') {
          try {
            // Prefer shared 'read-only' lock (Chrome 121+) so multiple tabs can open the same OPFS PDF concurrently;
            // remember if browser lacks mode support (Safari/iOS) so we don't fail+retry on every open.
            if (supportsReadOnlySync) {
              try {
                syncHandle = await fh.createSyncAccessHandle({ mode: 'read-only' });
              } catch (err) {
                const errName = (err as { name?: string })?.name;
                if (errName === 'TypeError' || errName === 'NotSupportedError') {
                  supportsReadOnlySync = false;
                }
                syncHandle = await fh.createSyncAccessHandle();
              }
            } else {
              syncHandle = await fh.createSyncAccessHandle();
            }
            const fileLen = syncHandle.getSize();
            if (fileLen > 0) {
              const readCached = createCachedOpfsReader(syncHandle, fileLen);
              getBlockPtr = m.pdfium.addFunction((_param: number, pos: number, pBuf: number, size: number) => {
                try {
                  const dst = heapU8(m).subarray(pBuf, pBuf + size);
                  return readCached(dst, pos, size) ? 1 : 0;
                } catch {
                  return 0;
                }
              }, 'iiiii');
              faPtr = malloc(m, 12);
              const dv = new DataView(heapU8(m).buffer);
              dv.setUint32(faPtr, fileLen, true);
              dv.setUint32(faPtr + 4, getBlockPtr, true);
              dv.setUint32(faPtr + 8, 0, true);
              docPtr = m.FPDF_LoadCustomDocument(faPtr, '');
            }
            if (!docPtr) {
              syncHandle.close();
              syncHandle = null;
              if (faPtr) {
                free(m, faPtr);
                faPtr = 0;
              }
              if (getBlockPtr) {
                m.pdfium.removeFunction(getBlockPtr);
                getBlockPtr = 0;
              }
            }
          } catch {
            // Another tab (or older client) holds an exclusive SyncAccessHandle lock on this OPFS file —
            // clean up and fall through to fh.getFile() below, which works concurrently without locking!
            if (syncHandle) {
              try {
                syncHandle.close();
              } catch {
                // ignore
              }
              syncHandle = null;
            }
          }
        }
        if (!docPtr && !buffer) {
          const file = await fh.getFile();
          buffer = await file.arrayBuffer();
        }
      }
    } catch {
      if (syncHandle) {
        try {
          syncHandle.close();
        } catch {
          // ignore
        }
        syncHandle = null;
      }
    }
  }

  // Path B: In-memory buffer load (unsaved upload / Sample / legacy IndexedDB doc)
  if (!docPtr && buffer) {
    const bytes = new Uint8Array(buffer);
    memPtr = malloc(m, bytes.byteLength);
    heapU8(m).set(bytes, memPtr);
    docPtr = m.FPDF_LoadMemDocument(memPtr, bytes.byteLength, '');
    if (!docPtr) {
      free(m, memPtr);
      memPtr = 0;
    }
  }

  if (!docPtr) {
    throw new Error(`Could not load PDF document (${docId})`);
  }

  const formInfo = m.PDFiumExt_OpenFormFillInfo();
  const formHandle = m.PDFiumExt_InitFormFillEnvironment(docPtr, formInfo);
  const numPages = m.FPDF_GetPageCount(docPtr);

  docs.set(docId, {
    docPtr,
    formInfo,
    formHandle,
    numPages,
    memPtr,
    faPtr,
    getBlockPtr,
    syncHandle,
    pageCache: new Map(),
  });

  if (eagerPages?.length) {
    const pageSizes: Record<number, { width: number; height: number; baseRotation: number }> = {};
    for (const idx of eagerPages) {
      if (idx >= 0 && idx < numPages) {
        pageSizes[idx] = readPageSizeFast(m, docPtr, idx);
      }
    }
    return { numPages, pageSizes };
  }

  return { numPages };
}

function closeOneDoc(m: WrappedPdfiumModule, docId: string): void {
  const entry = docs.get(docId);
  if (!entry) return;
  docs.delete(docId);
  for (const pagePtr of entry.pageCache.values()) {
    try {
      m.FPDF_ClosePage(pagePtr);
    } catch {
      // ignore
    }
  }
  entry.pageCache.clear();
  try {
    if (entry.formHandle) m.PDFiumExt_ExitFormFillEnvironment(entry.formHandle);
    if (entry.formInfo) m.PDFiumExt_CloseFormFillInfo(entry.formInfo);
    m.FPDF_CloseDocument(entry.docPtr);
  } catch {
    // ignore cleanup errors
  }
  if (entry.syncHandle) {
    try {
      entry.syncHandle.close();
    } catch {
      // ignore
    }
  }
  if (entry.memPtr) free(m, entry.memPtr);
  if (entry.faPtr) free(m, entry.faPtr);
  if (entry.getBlockPtr) {
    try {
      m.pdfium.removeFunction(entry.getBlockPtr);
    } catch {
      // ignore
    }
  }
  const prefix = `${docId}:`;
  for (const key of Array.from(pageTextCache.keys())) {
    if (key.startsWith(prefix)) pageTextCache.delete(key);
  }
  if (docs.size === 0) {
    renderScratch = null;
    if (wasmBitmapPtr) {
      free(m, wasmBitmapPtr);
      wasmBitmapPtr = 0;
      wasmBitmapCap = 0;
    }
    offscreenCanvas = null;
    offscreenCtx = null;
  }
}

function handleGetPageSize(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation
): { width: number; height: number; baseRotation: number } {
  const entry = docs.get(docId);
  if (!entry) throw new Error(`Document not loaded: ${docId}`);
  const ok = m.FPDF_GetPageSizeByIndexF(entry.docPtr, pageIndex, scratchF32Rect);
  const dv = new DataView(heapU8(m).buffer);
  const natW = ok ? dv.getFloat32(scratchF32Rect, true) : 612;
  const natH = ok ? dv.getFloat32(scratchF32Rect + 4, true) : 792;
  const baseRotQuarter = m.EPDF_GetPageRotationByIndex(entry.docPtr, pageIndex);
  const baseRotation = (((baseRotQuarter || 0) % 4) + 4) % 4 * 90;
  const swap = extraRotation === 90 || extraRotation === 270;
  return {
    width: swap ? natH : natW,
    height: swap ? natW : natH,
    baseRotation,
  };
}

function handleGetAllPageSizes(
  m: WrappedPdfiumModule,
  docId: string
): { widths: Float32Array; heights: Float32Array } {
  const entry = docs.get(docId);
  if (!entry) throw new Error(`Document not loaded: ${docId}`);
  const n = entry.numPages;
  const widths = new Float32Array(n);
  const heights = new Float32Array(n);
  let dv = new DataView(heapU8(m).buffer);
  for (let i = 0; i < n; i++) {
    const ok = m.FPDF_GetPageSizeByIndexF(entry.docPtr, i, scratchF32Rect);
    const curBuf = heapU8(m).buffer;
    if (dv.buffer !== curBuf) dv = new DataView(curBuf);
    widths[i] = ok ? dv.getFloat32(scratchF32Rect, true) : 612;
    heights[i] = ok ? dv.getFloat32(scratchF32Rect + 4, true) : 792;
  }
  return { widths, heights };
}

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

async function handleRenderPage(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation,
  cssScale: number,
  dpr: number,
  maxPixels: number,
  renderAnnotations: boolean,
  crop?: NormalizedRect,
  fastThumb = false
): Promise<{
  bitmap?: ImageBitmap;
  rgbaBuffer?: ArrayBuffer;
  targetW: number;
  targetH: number;
  width: number;
  height: number;
  baseWidth: number;
  baseHeight: number;
  cropNorm?: NormalizedRect;
}> {
  const entry = docs.get(docId);
  if (!entry) throw new Error(`Document not loaded: ${docId}`);

  const page = getCachedPage(m, entry, pageIndex);
  if (!page) throw new Error(`Failed to load page ${pageIndex}`);

  let bitmap = 0;
  try {
    const { pageW: baseWidth, pageH: baseHeight, fpdfRot } = getVisualPageSize(m, page, extraRotation);
    const width = baseWidth * cssScale;
    const height = baseHeight * cssScale;
    const fullW = Math.max(1, Math.round(width * dpr));
    const fullH = Math.max(1, Math.round(height * dpr));

    let targetW: number;
    let targetH: number;
    let startX = 0;
    let startY = 0;
    let sizeX: number;
    let sizeY: number;
    let cropNorm: NormalizedRect | undefined;

    if (crop) {
      const cx0 = Math.max(0, Math.min(fullW - 1, Math.floor(Math.max(0, crop.x) * fullW)));
      const cy0 = Math.max(0, Math.min(fullH - 1, Math.floor(Math.max(0, crop.y) * fullH)));
      const cx1 = Math.max(cx0 + 1, Math.min(fullW, Math.ceil(Math.min(1, crop.x + crop.w) * fullW)));
      const cy1 = Math.max(cy0 + 1, Math.min(fullH, Math.ceil(Math.min(1, crop.y + crop.h) * fullH)));
      const rawCropW = cx1 - cx0;
      const rawCropH = cy1 - cy0;
      const pixelScale = rawCropW * rawCropH > maxPixels ? Math.sqrt(maxPixels / (rawCropW * rawCropH)) : 1;
      targetW = Math.max(1, Math.floor(rawCropW * pixelScale));
      targetH = Math.max(1, Math.floor(rawCropH * pixelScale));
      sizeX = Math.max(1, Math.round(fullW * pixelScale));
      sizeY = Math.max(1, Math.round(fullH * pixelScale));
      startX = -Math.round(cx0 * pixelScale);
      startY = -Math.round(cy0 * pixelScale);
      cropNorm = { x: cx0 / fullW, y: cy0 / fullH, w: rawCropW / fullW, h: rawCropH / fullH };
    } else {
      const pixelScale = fullW * fullH > maxPixels ? Math.sqrt(maxPixels / (fullW * fullH)) : 1;
      targetW = Math.max(1, Math.floor(fullW * pixelScale));
      targetH = Math.max(1, Math.floor(fullH * pixelScale));
      sizeX = targetW;
      sizeY = targetH;
    }

    const rowBytes = targetW * 4;
    const totalBytes = rowBytes * targetH;

    // Reuse a pre-allocated WASM heap buffer (avoids 300-1200us malloc/free per page on scroll & zoom)
    if (totalBytes > wasmBitmapCap) {
      if (wasmBitmapPtr) {
        free(m, wasmBitmapPtr);
        wasmBitmapPtr = 0;
        wasmBitmapCap = 0;
      }
      const alloc = malloc(m, totalBytes);
      if (alloc) {
        wasmBitmapPtr = alloc;
        wasmBitmapCap = totalBytes;
      }
    }
    bitmap = wasmBitmapPtr
      ? m.FPDFBitmap_CreateEx(targetW, targetH, 4, wasmBitmapPtr, rowBytes)
      : m.FPDFBitmap_CreateEx(targetW, targetH, 4, 0, 0);
    if (!bitmap) throw new Error('FPDFBitmap_CreateEx failed');
    m.FPDFBitmap_FillRect(bitmap, 0, 0, targetW, targetH, 0xffffffff);

    // 0x10 = FPDF_REVERSE_BYTE_ORDER (outputs RGBA instead of BGRA); 0x01 = FPDF_ANNOT
    // Optional fastMode (thumbnails): 0x7000 = NO_SMOOTHTEXT | NO_SMOOTHIMAGE | NO_SMOOTHPATH (~2x faster!)
    const flags = 0x10 | (renderAnnotations ? 0x01 : 0) | (fastThumb ? 0x7000 : 0);
    m.FPDF_RenderPageBitmap(bitmap, page, startX, startY, sizeX, sizeY, fpdfRot, flags);

    const bufPtr = m.FPDFBitmap_GetBuffer(bitmap);
    const stride = m.FPDFBitmap_GetStride(bitmap);
    const canOffscreen = typeof OffscreenCanvas !== 'undefined' && typeof ImageData === 'function';
    const canBitmap = typeof createImageBitmap === 'function' && typeof ImageData === 'function';
    let rgba: Uint8ClampedArray<ArrayBuffer>;
    if (canOffscreen || canBitmap) {
      if (!renderScratch || renderScratch.byteLength < totalBytes) {
        renderScratch = new Uint8ClampedArray(new ArrayBuffer(totalBytes));
      }
      rgba = renderScratch.subarray(0, totalBytes) as Uint8ClampedArray<ArrayBuffer>;
    } else {
      rgba = new Uint8ClampedArray(new ArrayBuffer(totalBytes));
    }
    const heap = heapU8(m);
    if (stride === rowBytes) {
      rgba.set(heap.subarray(bufPtr, bufPtr + totalBytes));
    } else {
      for (let y = 0; y < targetH; y++) {
        const srcOff = bufPtr + y * stride;
        rgba.set(heap.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
      }
    }

    m.FPDFBitmap_Destroy(bitmap);
    bitmap = 0;

    // Fast path: OffscreenCanvas putImageData + transferToImageBitmap skips Chrome's 4-6ms CPU premultiply-alpha pass!
    if (canOffscreen) {
      if (!offscreenCanvas) {
        offscreenCanvas = new OffscreenCanvas(targetW, targetH);
        offscreenCtx = offscreenCanvas.getContext('2d', { alpha: false });
      } else if (offscreenCanvas.width !== targetW || offscreenCanvas.height !== targetH) {
        offscreenCanvas.width = targetW;
        offscreenCanvas.height = targetH;
      }
      if (offscreenCtx) {
        offscreenCtx.putImageData(new ImageData(rgba, targetW, targetH), 0, 0);
        const imageBitmap = offscreenCanvas.transferToImageBitmap();
        return { bitmap: imageBitmap, targetW, targetH, width, height, baseWidth, baseHeight, cropNorm };
      }
    }
    if (canBitmap) {
      const imgData = new ImageData(rgba, targetW, targetH);
      let imageBitmap: ImageBitmap;
      try {
        imageBitmap = await createImageBitmap(imgData, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      } catch {
        imageBitmap = await createImageBitmap(imgData);
      }
      return { bitmap: imageBitmap, targetW, targetH, width, height, baseWidth, baseHeight, cropNorm };
    }
    return { rgbaBuffer: rgba.buffer, targetW, targetH, width, height, baseWidth, baseHeight, cropNorm };
  } catch (err) {
    if (bitmap) m.FPDFBitmap_Destroy(bitmap);
    throw err;
  }
}

function handleExtractFormFields(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation
): FormFieldInfo[] {
  const entry = docs.get(docId);
  if (!entry) return [];

  const page = getCachedPage(m, entry, pageIndex);
  if (!page) return [];

  const { pageW, pageH, fpdfRot } = getVisualPageSize(m, page, extraRotation);
  const count = m.FPDFPage_GetAnnotCount(page);
  if (count <= 0) return [];

  const aff = buildPageToVisualMatrix(m, page, pageW, pageH, fpdfRot);
  const fields: FormFieldInfo[] = [];

  for (let i = 0; i < count; i++) {
      const annot = m.FPDFPage_GetAnnot(page, i);
      if (!annot) continue;
      try {
        if (m.FPDFAnnot_GetSubtype(annot) !== 20) continue; // FPDF_ANNOT_WIDGET
        const ft = m.FPDFAnnot_GetFormFieldType(entry.formHandle, annot);
        if (ft !== 2 && ft !== 3 && ft !== 4 && ft !== 5 && ft !== 6) continue;

        if (!m.FPDFAnnot_GetRect(annot, scratchF32Rect)) continue;
        const dv = new DataView(heapU8(m).buffer);
        const left = dv.getFloat32(scratchF32Rect, true);
        const top = dv.getFloat32(scratchF32Rect + 4, true);
        const right = dv.getFloat32(scratchF32Rect + 8, true);
        const bottom = dv.getFloat32(scratchF32Rect + 12, true);

        const box = mapRectAffine(aff, left, top, right, bottom);
        if (box.w < 4 || box.h < 4) continue;

        const name = readUtf16(m, (p, l) => m.FPDFAnnot_GetFormFieldName(entry.formHandle, annot, p, l));
        if (!name) continue;

        const flags = m.FPDFAnnot_GetFormFieldFlags(entry.formHandle, annot);
        const val = readUtf16(m, (p, l) => m.FPDFAnnot_GetFormFieldValue(entry.formHandle, annot, p, l));
        const expVal = readUtf16(m, (p, l) => m.FPDFAnnot_GetFormFieldExportValue(entry.formHandle, annot, p, l));
        const isChecked = m.FPDFAnnot_IsChecked(entry.formHandle, annot);

        const checkBox = ft === 2;
        const radioButton = ft === 3;
        const fieldType: 'Tx' | 'Btn' | 'Ch' = ft === 6 ? 'Tx' : checkBox || radioButton ? 'Btn' : 'Ch';
        const exportValue = expVal || 'Yes';

        let defaultValue: string | boolean = '';
        let options: Array<{ exportValue: string; displayValue: string }> | undefined;

        if (checkBox) {
          defaultValue = isChecked || Boolean(val && val !== 'Off' && val !== 'false');
        } else if (radioButton) {
          defaultValue = isChecked ? exportValue : val && val !== 'Off' ? val : '';
        } else if (fieldType === 'Ch') {
          const optCount = m.FPDFAnnot_GetOptionCount(entry.formHandle, annot);
          options = [];
          let selectedOpt = '';
          for (let o = 0; o < optCount; o++) {
            const label = readUtf16(m, (p, l) => m.FPDFAnnot_GetOptionLabel(entry.formHandle, annot, o, p, l));
            options.push({ exportValue: label, displayValue: label });
            if (!selectedOpt && m.FPDFAnnot_IsOptionSelected(entry.formHandle, annot, o)) {
              selectedOpt = label;
            }
          }
          defaultValue = val || selectedOpt;
        } else {
          defaultValue = val;
        }

        fields.push({
          id: `${name}_${i}`,
          name,
          fieldType,
          checkBox,
          radioButton,
          exportValue,
          multiLine: ft === 6 && Boolean(flags & 4096),
          options,
          defaultValue,
          x: box.x / pageW,
          y: box.y / pageH,
          w: box.w / pageW,
          h: box.h / pageH,
        });
      } finally {
        m.FPDFPage_CloseAnnot(annot);
      }
    }

    return fields;
}

const SAFE_LINK_URI = /^(https?:\/\/|mailto:)/i;

function handleExtractLinks(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation
): PdfLinkInfo[] {
  const entry = docs.get(docId);
  if (!entry) return [];

  const page = getCachedPage(m, entry, pageIndex);
  if (!page) return [];

  const { pageW, pageH, fpdfRot } = getVisualPageSize(m, page, extraRotation);
    const aff = buildPageToVisualMatrix(m, page, pageW, pageH, fpdfRot);
    const links: PdfLinkInfo[] = [];

    new DataView(heapU8(m).buffer).setInt32(scratchI32A, 0, true);
    while (m.FPDFLink_Enumerate(page, scratchI32A, scratchI32B)) {
      const dv = new DataView(heapU8(m).buffer);
      const link = dv.getUint32(scratchI32B, true);
      if (!link || !m.FPDFLink_GetAnnotRect(link, scratchF32Rect)) continue;

      const left = dv.getFloat32(scratchF32Rect, true);
      const top = dv.getFloat32(scratchF32Rect + 4, true);
      const right = dv.getFloat32(scratchF32Rect + 8, true);
      const bottom = dv.getFloat32(scratchF32Rect + 12, true);
      const box = mapRectAffine(aff, left, top, right, bottom);
      if (box.w < 2 || box.h < 2) continue;

      let destPtr = 0;
      let destPageIndex: number | undefined;
      let destY: number | undefined;
      let url: string | undefined;

      const directDest = m.FPDFLink_GetDest(entry.docPtr, link);
      if (directDest) {
        const idx = m.FPDFDest_GetDestPageIndex(entry.docPtr, directDest);
        if (idx >= 0) {
          destPtr = directDest;
          destPageIndex = idx;
        }
      }

      if (destPageIndex === undefined) {
        const action = m.FPDFLink_GetAction(link);
        if (action) {
          const actType = m.FPDFAction_GetType(action);
          if (actType === 1) {
            // PDFACTION_GOTO
            const actDest = m.FPDFAction_GetDest(entry.docPtr, action);
            if (actDest) {
              const idx = m.FPDFDest_GetDestPageIndex(entry.docPtr, actDest);
              if (idx >= 0) {
                destPtr = actDest;
                destPageIndex = idx;
              }
            }
          } else if (actType === 3) {
            // PDFACTION_URI
            const len = m.FPDFAction_GetURIPath(entry.docPtr, action, 0, 0);
            if (len > 1 && len < 4096) {
              const uBuf = malloc(m, len);
              try {
                m.FPDFAction_GetURIPath(entry.docPtr, action, uBuf, len);
                const raw = utf8Decoder.decode(heapU8(m).subarray(uBuf, uBuf + len - 1)).trim();
                if (SAFE_LINK_URI.test(raw)) url = raw;
              } finally {
                free(m, uBuf);
              }
            }
          }
        }
      }

      if (destPtr && destPageIndex !== undefined) {
        if (
          m.FPDFDest_GetLocationInPage(
            destPtr,
            scratchF64Rect,
            scratchF64Rect + 4,
            scratchF64Rect + 8,
            scratchF64Rect + 12,
            scratchF64Rect + 16,
            scratchF64Rect + 20
          )
        ) {
          const dv2 = new DataView(heapU8(m).buffer);
          if (dv2.getInt32(scratchF64Rect + 4, true)) {
            const yPt = dv2.getFloat32(scratchF64Rect + 16, true);
            const sizeOk = m.FPDF_GetPageSizeByIndexF(entry.docPtr, destPageIndex, scratchF32Mat);
            const destH = sizeOk ? dv2.getFloat32(scratchF32Mat + 4, true) : 0;
            if (destH > 1) {
              const normY = 1 - yPt / destH;
              if (Number.isFinite(normY) && normY > 0.02 && normY < 0.98) {
                destY = normY;
              }
            }
          }
        }
      }

      if (destPageIndex !== undefined || url) {
        links.push({
          x: Math.max(0, box.x / pageW),
          y: Math.max(0, box.y / pageH),
          w: Math.min(1, box.w / pageW),
          h: Math.min(1, box.h / pageH),
          destPageIndex,
          destY,
          url,
        });
      }
    }

    return links;
}

/**
 * Extract line-grouped word spans using exact C++ glyph boxes (FPDFText_GetCharBox) in natural page orientation,
 * then map line anchors for any extra Folio rotation (0/90/180/270).
 * Grouping words inside positioned block line divs gives exact per-word alignment, unbroken multi-word/multi-line
 * selection highlights (zero stray (0,0) rects), and clean spaces/newlines on copy in both Chrome and WebKit.
 */
function handleExtractTextLayer(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation
): { pageW: number; pageH: number; lines: TextLayerLine[] } {
  const entry = docs.get(docId);
  if (!entry) return { pageW: 612, pageH: 792, lines: [] };

  const page = getCachedPage(m, entry, pageIndex);
  if (!page) return { pageW: 612, pageH: 792, lines: [] };

  let tp = 0;
  const fontNameBuf = malloc(m, 96);
  try {
    const { pageW, pageH, natW, natH } = getVisualPageSize(m, page, extraRotation);
    tp = m.FPDFText_LoadPage(page);
    if (!tp) return { pageW, pageH, lines: [] };

    const count = m.FPDFText_CountChars(tp);
    if (count <= 0) return { pageW, pageH, lines: [] };

    // Extract in natural unrotated page coords (fpdfRot = 0) so words & lines stay intact on rotated pages
    const aff = buildPageToVisualMatrix(m, page, natW, natH, 0);
    const dv = new DataView(heapU8(m).buffer);

    interface RawWord {
      str: string;
      x: number;
      y: number;
      w: number;
      h: number;
      fontSize: number;
      isSerif: boolean;
      isMono: boolean;
      isBold: boolean;
    }

    const rawLines: RawWord[][] = [];
    let curLine: RawWord[] = [];

    let curStr = '';
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let lastRight = 0;
    let lastMidY = 0;
    let curFontSize = 11;
    let curSerif = false;
    let curMono = false;
    let curBold = false;
    let hasVisible = false;

    const flushWord = (endLine: boolean) => {
      if (hasVisible && curStr) {
        const rawW = Math.max(1.5, maxX - minX);
        const rawH = Math.max(curFontSize * 0.72, maxY - minY);
        const padY = Math.min(curFontSize * 0.08, 1.2);
        const clampedH = Math.min(curFontSize * 1.18, rawH + padY * 2);
        const adjY = Math.max(0, minY - padY);
        curLine.push({
          str: curStr,
          x: minX,
          y: adjY,
          w: rawW,
          h: clampedH,
          fontSize: curFontSize,
          isSerif: curSerif,
          isMono: curMono,
          isBold: curBold,
        });
      }
      curStr = '';
      minX = Infinity;
      minY = Infinity;
      maxX = -Infinity;
      maxY = -Infinity;
      hasVisible = false;

      if (endLine && curLine.length > 0) {
        rawLines.push(curLine);
        curLine = [];
      }
    };

    for (let i = 0; i < count; i++) {
      const code = m.FPDFText_GetUnicode(tp, i);
      if (code === 0) continue;
      if (code === 10 || code === 13) {
        flushWord(true);
        continue;
      }
      if (code === 32 || code === 160 || code === 9) {
        flushWord(false);
        continue;
      }

      const fs = Math.max(4, m.FPDFText_GetFontSize(tp, i) || curFontSize);

      let gotBox = false;
      let left = 0;
      let right = 0;
      let bottom = 0;
      let top = 0;
      if (
        m.FPDFText_GetCharBox(
          tp,
          i,
          scratchF64Rect,
          scratchF64Rect + 8,
          scratchF64Rect + 16,
          scratchF64Rect + 24
        )
      ) {
        left = dv.getFloat64(scratchF64Rect, true);
        right = dv.getFloat64(scratchF64Rect + 8, true);
        bottom = dv.getFloat64(scratchF64Rect + 16, true);
        top = dv.getFloat64(scratchF64Rect + 24, true);
        if (Math.abs(right - left) > 0.01 || Math.abs(top - bottom) > 0.01) {
          gotBox = true;
        }
      }
      if (!gotBox && m.FPDFText_GetLooseCharBox(tp, i, scratchF32Rect)) {
        left = dv.getFloat32(scratchF32Rect, true);
        top = dv.getFloat32(scratchF32Rect + 4, true);
        right = dv.getFloat32(scratchF32Rect + 8, true);
        bottom = dv.getFloat32(scratchF32Rect + 12, true);
        if (Math.abs(right - left) > 0.01 || Math.abs(top - bottom) > 0.01) {
          gotBox = true;
        }
      }
      if (!gotBox) continue;

      const box = mapRectAffine(aff, left, top, right, bottom);
      const midY = box.y + box.h * 0.5;

      if (hasVisible) {
        const dy = Math.abs(midY - lastMidY);
        const dx = box.x - lastRight;
        const sizeDiff = Math.abs(fs - curFontSize) / Math.max(6, curFontSize);
        if (dy > Math.max(curFontSize, fs) * 0.55 || dx < -curFontSize * 1.5) {
          flushWord(true);
        } else if (dx > Math.max(curFontSize, fs) * 1.15) {
          // Wide column/tab jump: start a separate line segment so multi-column layouts stay aligned
          flushWord(true);
        } else if (dx > Math.max(curFontSize, fs) * 0.16 || dx < -curFontSize * 0.5 || sizeDiff > 0.22) {
          flushWord(false);
        }
      } else if (curLine.length > 0) {
        const prev = curLine[curLine.length - 1];
        const prevMidY = prev.y + prev.h * 0.5;
        const gap = box.x - (prev.x + prev.w);
        if (
          Math.abs(midY - prevMidY) > Math.max(prev.fontSize, fs) * 0.6 ||
          box.x < prev.x - prev.fontSize ||
          gap > Math.max(prev.fontSize, fs) * 1.15
        ) {
          rawLines.push(curLine);
          curLine = [];
        }
      }

      if (!hasVisible) {
        curFontSize = fs;
        const n = m.FPDFText_GetFontInfo(tp, i, fontNameBuf, 96, scratchI32A);
        const flags = dv.getInt32(scratchI32A, true);
        const rawFont =
          n > 1
            ? utf8Decoder.decode(heapU8(m).subarray(fontNameBuf, fontNameBuf + Math.min(n - 1, 95))).toLowerCase()
            : '';
        curMono = Boolean(flags & 1) || /mono|courier|consolas|menlo|code/.test(rawFont);
        curSerif =
          !curMono &&
          (Boolean(flags & 2) ||
            /serif|times|georgia|garamond|cambria|palatino|baskerville|minion|caslon|roman|book|century/.test(rawFont));
        curBold = m.FPDFText_GetFontWeight(tp, i) >= 600 || /bold|black|heavy/.test(rawFont);
        minX = box.x;
        minY = box.y;
        maxX = box.x + box.w;
        maxY = box.y + box.h;
        hasVisible = true;
      } else {
        if (box.x < minX) minX = box.x;
        if (box.y < minY) minY = box.y;
        if (box.x + box.w > maxX) maxX = box.x + box.w;
        if (box.y + box.h > maxY) maxY = box.y + box.h;
      }

      curStr += String.fromCharCode(code);
      lastRight = box.x + box.w;
      lastMidY = midY;
    }
    flushWord(true);

    const mapAnchor = (x: number, y: number): [number, number] => {
      if (extraRotation === 90) return [natH - y, x];
      if (extraRotation === 180) return [natW - x, natH - y];
      if (extraRotation === 270) return [y, natW - x];
      return [x, y];
    };

    const lines: TextLayerLine[] = rawLines.map((wl) => {
      let lx = Infinity;
      let ly = Infinity;
      let lRight = -Infinity;
      let lBot = -Infinity;
      let maxFs = 4;
      let gapSum = 0;
      let gapCount = 0;
      for (let wi = 0; wi < wl.length; wi++) {
        const w = wl[wi];
        if (w.x < lx) lx = w.x;
        if (w.y < ly) ly = w.y;
        if (w.x + w.w > lRight) lRight = w.x + w.w;
        if (w.y + w.h > lBot) lBot = w.y + w.h;
        if (w.fontSize > maxFs) maxFs = w.fontSize;
        if (wi > 0) {
          const prev = wl[wi - 1];
          const g = w.x - (prev.x + prev.w);
          if (g > 0 && g < maxFs * 1.4) {
            gapSum += g;
            gapCount++;
          }
        }
      }
      const first = wl[0];
      const lineH = Math.min(maxFs * 1.18, Math.max(maxFs * 0.9, lBot - ly));
      const [ax, ay] = mapAnchor(lx, ly);
      return {
        str: wl.map((w) => w.str).join(' '),
        x: ax,
        y: ay,
        w: Math.max(2, lRight - lx),
        h: lineH,
        fontSize: first.fontSize,
        avgGapW: gapCount > 0 ? gapSum / gapCount : 0,
        angle: extraRotation,
        isSerif: first.isSerif,
        isMono: first.isMono,
        isBold: first.isBold,
      };
    });

    return { pageW, pageH, lines };
  } finally {
    free(m, fontNameBuf);
    if (tp) m.FPDFText_ClosePage(tp);
  }
}

/** Fast line-level text runs for form detection (zero font queries, vectorized affine math). */
function extractDetectionTextRuns(
  m: WrappedPdfiumModule,
  page: number,
  aff: Affine2D
): TextRun[] {
  const tp = m.FPDFText_LoadPage(page);
  if (!tp) return [];

  try {
    const count = m.FPDFText_CountChars(tp);
    if (count <= 0) return [];

    const dv = new DataView(heapU8(m).buffer);
    const runs: TextRun[] = [];
    let curStr = '';
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let lastRight = 0;
    let lastMidY = 0;
    let curFontSize = 11;
    let hasVisible = false;

    const flush = () => {
      if (hasVisible && curStr.trim()) {
        runs.push({
          str: curStr,
          x: minX,
          y: minY,
          w: Math.max(2, maxX - minX),
          h: Math.max(curFontSize * 0.85, maxY - minY),
          fontSize: curFontSize,
        });
      }
      curStr = '';
      minX = Infinity;
      minY = Infinity;
      maxX = -Infinity;
      maxY = -Infinity;
      hasVisible = false;
    };

    for (let i = 0; i < count; i++) {
      const code = m.FPDFText_GetUnicode(tp, i);
      if (code === 0) continue;
      if (code === 10 || code === 13) {
        flush();
        continue;
      }
      const isSpace = code === 32 || code === 160 || code === 9;
      if (!m.FPDFText_GetLooseCharBox(tp, i, scratchF32Rect)) {
        if (isSpace && hasVisible && !curStr.endsWith(' ')) {
          curStr += ' ';
          lastRight += curFontSize * 0.28;
        }
        continue;
      }
      const left = dv.getFloat32(scratchF32Rect, true);
      const top = dv.getFloat32(scratchF32Rect + 4, true);
      const right = dv.getFloat32(scratchF32Rect + 8, true);
      const bottom = dv.getFloat32(scratchF32Rect + 12, true);
      const box = mapRectAffine(aff, left, top, right, bottom);
      const fs = Math.max(4, m.FPDFText_GetFontSize(tp, i) || curFontSize);
      const midY = box.y + box.h * 0.5;

      if (isSpace) {
        if (hasVisible) {
          if (Math.abs(midY - lastMidY) > Math.max(curFontSize, fs) * 0.6 || box.x - lastRight > curFontSize * 1.1) {
            flush();
          } else {
            if (!curStr.endsWith(' ')) curStr += ' ';
            if (box.w > 0.5) {
              maxX = Math.max(maxX, box.x + box.w);
              lastRight = Math.max(lastRight, box.x + box.w);
            }
          }
        }
        continue;
      }

      if (hasVisible) {
        const dy = Math.abs(midY - lastMidY);
        const dx = box.x - lastRight;
        if (dy > Math.max(curFontSize, fs) * 0.55 || dx > Math.max(curFontSize, fs) * 0.9 || dx < -curFontSize * 0.6) {
          flush();
        } else if (dx > curFontSize * 0.16 && !curStr.endsWith(' ')) {
          curStr += ' ';
        }
      }

      if (!hasVisible) {
        curFontSize = fs;
        minX = box.x;
        minY = box.y;
        maxX = box.x + box.w;
        maxY = box.y + box.h;
        hasVisible = true;
      } else {
        if (box.x < minX) minX = box.x;
        if (box.y < minY) minY = box.y;
        if (box.x + box.w > maxX) maxX = box.x + box.w;
        if (box.y + box.h > maxY) maxY = box.y + box.h;
      }
      curStr += String.fromCharCode(code);
      lastRight = box.x + box.w;
      lastMidY = midY;
    }
    flush();

    return runs;
  } finally {
    m.FPDFText_ClosePage(tp);
  }
}

function handleExtractDetectedFields(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation,
  acroFields: FormFieldInfo[]
): DetectionResult {
  const entry = docs.get(docId);
  if (!entry) return { fields: [], isFormLike: acroFields.length >= 2 };

  const page = getCachedPage(m, entry, pageIndex);
  if (!page) return { fields: [], isFormLike: acroFields.length >= 2 };

  const { pageW, pageH, fpdfRot } = getVisualPageSize(m, page, extraRotation);
    const aff = buildPageToVisualMatrix(m, page, pageW, pageH, fpdfRot);
    const dv = new DataView(heapU8(m).buffer);

    const segments: HSegment[] = [];
    const rects: Box[] = [];
    const imageBoxes: Box[] = [];

    const flushSubpath = (pts: Array<[number, number]>, closed: boolean) => {
      if (pts.length < 2) return;
      if (pts.length === 2) {
        const [ax, ay] = pts[0];
        const [bx, by] = pts[1];
        if (Math.abs(ay - by) <= 2.4 && Math.abs(bx - ax) >= 44) {
          segments.push({ x1: Math.min(ax, bx), x2: Math.max(ax, bx), y: (ay + by) / 2 });
        }
      } else if (closed && pts.length >= 4 && pts.length <= 5) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const [px, py] of pts) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
        const w = maxX - minX;
        const h = maxY - minY;
        if (h <= 2.8 && w >= 44) {
          segments.push({ x1: minX, x2: maxX, y: (minY + maxY) / 2 });
        } else if (w >= 9 && h >= 9) {
          rects.push({ x: minX, y: minY, w, h });
        }
      } else {
        for (let k = 1; k < pts.length; k++) {
          const [ax, ay] = pts[k - 1];
          const [bx, by] = pts[k];
          if (Math.abs(ay - by) <= 2.4 && Math.abs(bx - ax) >= 44) {
            segments.push({ x1: Math.min(ax, bx), x2: Math.max(ax, bx), y: (ay + by) / 2 });
          }
        }
      }
    };

    const readObjMatrix = (obj: number): number[] => {
      if (!m.FPDFPageObj_GetMatrix(obj, scratchF32Mat)) return [1, 0, 0, 1, 0, 0];
      return [
        dv.getFloat32(scratchF32Mat, true),
        dv.getFloat32(scratchF32Mat + 4, true),
        dv.getFloat32(scratchF32Mat + 8, true),
        dv.getFloat32(scratchF32Mat + 12, true),
        dv.getFloat32(scratchF32Mat + 16, true),
        dv.getFloat32(scratchF32Mat + 20, true),
      ];
    };

    const walkObject = (obj: number, parentMat: number[], depth: number) => {
      if (!obj || depth > 6) return;
      const objType = m.FPDFPageObj_GetType(obj);

      if (objType === 3) {
        if (
          m.FPDFPageObj_GetBounds(
            obj,
            scratchF32Rect,
            scratchF32Rect + 4,
            scratchF32Rect + 8,
            scratchF32Rect + 12
          )
        ) {
          const l = dv.getFloat32(scratchF32Rect, true);
          const b = dv.getFloat32(scratchF32Rect + 4, true);
          const r = dv.getFloat32(scratchF32Rect + 8, true);
          const t = dv.getFloat32(scratchF32Rect + 12, true);
          const [p1x, p1y] = applyMat(parentMat, l, t);
          const [p2x, p2y] = applyMat(parentMat, r, b);
          const box = mapRectAffine(aff, p1x, p1y, p2x, p2y);
          if (box.w >= 8 && box.h >= 8 && !(box.w > pageW * 0.82 && box.h > pageH * 0.82)) {
            imageBoxes.push(box);
          }
        }
        return;
      }

      if (objType === 5) {
        const formMat = mulMat(parentMat, readObjMatrix(obj));
        const subCount = m.FPDFFormObj_CountObjects(obj);
        for (let j = 0; j < subCount; j++) {
          walkObject(m.FPDFFormObj_GetObject(obj, j), formMat, depth + 1);
        }
        return;
      }

      if (objType !== 2) return;

      if (m.FPDFPath_GetDrawMode(obj, scratchI32A, scratchI32B)) {
        const fillMode = dv.getInt32(scratchI32A, true);
        const stroke = dv.getInt32(scratchI32B, true);
        if (fillMode === 0 && stroke === 0) return;
      }

      const segCount = m.FPDFPath_CountSegments(obj);
      if (segCount < 2 || segCount > 4000) return;

      const mat = mulMat(parentMat, readObjMatrix(obj));
      let subpathPts: Array<[number, number]> = [];
      let subStartX = 0;
      let subStartY = 0;

      for (let s = 0; s < segCount; s++) {
        const seg = m.FPDFPath_GetPathSegment(obj, s);
        if (!seg) continue;
        const st = m.FPDFPathSegment_GetType(seg);
        const isClose = m.FPDFPathSegment_GetClose(seg);
        if (!m.FPDFPathSegment_GetPoint(seg, scratchF32A, scratchF32B)) continue;
        const rawX = dv.getFloat32(scratchF32A, true);
        const rawY = dv.getFloat32(scratchF32B, true);
        const [px, py] = applyMat(mat, rawX, rawY);
        const vx = aff.a * px + aff.c * py + aff.e;
        const vy = aff.b * px + aff.d * py + aff.f;

        if (st === 2) {
          flushSubpath(subpathPts, false);
          subpathPts = [[vx, vy]];
          subStartX = vx;
          subStartY = vy;
        } else {
          const prev = subpathPts[subpathPts.length - 1];
          if (!prev || Math.hypot(vx - prev[0], vy - prev[1]) > 0.5) {
            subpathPts.push([vx, vy]);
          }
          if (isClose) {
            if (subpathPts.length >= 2) {
              const last = subpathPts[subpathPts.length - 1];
              if (Math.hypot(last[0] - subStartX, last[1] - subStartY) < 1) {
                subpathPts.pop();
              }
            }
            flushSubpath(subpathPts, true);
            subpathPts = [];
          }
        }
      }
      flushSubpath(subpathPts, false);
    };

    const objCount = m.FPDFPage_CountObjects(page);
    const identity = [1, 0, 0, 1, 0, 0];
    for (let i = 0; i < objCount; i++) {
      walkObject(m.FPDFPage_GetObject(page, i), identity, 0);
    }

    const runs = extractDetectionTextRuns(m, page, aff);

    return detectFillableFields({
      pageW,
      pageH,
      runs,
      segments,
      rects,
      imageBoxes,
      acroFields,
    });
}

function getPageLowerTextInWorker(
  m: WrappedPdfiumModule,
  docId: string,
  sourcePageIndex: number
): { text: string; hasAnnots: boolean; wasCached: boolean } {
  const key = `${docId}:${sourcePageIndex}`;
  const hit = pageTextCache.get(key);
  if (hit !== undefined) return { text: hit.text, hasAnnots: hit.hasAnnots, wasCached: true };

  const entry = docs.get(docId);
  if (!entry) return { text: '', hasAnnots: false, wasCached: true };

  const cachedPage = entry.pageCache.get(sourcePageIndex);
  const page = cachedPage || m.FPDF_LoadPage(entry.docPtr, sourcePageIndex);
  if (!page) return { text: '', hasAnnots: false, wasCached: false };

  let tp = 0;
  let buf = 0;
  try {
    const hasAnnots = m.FPDFPage_GetAnnotCount(page) > 0;
    tp = m.FPDFText_LoadPage(page);
    if (!tp) {
      pageTextCache.set(key, { text: '', hasAnnots });
      return { text: '', hasAnnots, wasCached: false };
    }
    const count = m.FPDFText_CountChars(tp);
    if (count <= 0) {
      pageTextCache.set(key, { text: '', hasAnnots });
      return { text: '', hasAnnots, wasCached: false };
    }
    buf = malloc(m, (count + 2) * 2);
    const written = m.FPDFText_GetText(tp, 0, count, buf);
    const text =
      written > 1
        ? utf16Decoder.decode(heapU8(m).subarray(buf, buf + (written - 1) * 2)).toLowerCase()
        : '';
    pageTextCache.set(key, { text, hasAnnots });
    return { text, hasAnnots, wasCached: false };
  } finally {
    if (buf) free(m, buf);
    if (tp) m.FPDFText_ClosePage(tp);
    if (!cachedPage) m.FPDF_ClosePage(page);
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function handleSearchBatch(
  m: WrappedPdfiumModule,
  pages: SearchBatchPage[],
  rawQuery: string,
  maxMatches: number
): { matches: SearchBatchMatch[]; annotPageIds: string[]; allCached: boolean } {
  const query = rawQuery.trim().toLowerCase();
  if (!query || pages.length === 0 || maxMatches <= 0) {
    return { matches: [], annotPageIds: [], allCached: true };
  }

  const matches: SearchBatchMatch[] = [];
  const annotPageIds: string[] = [];
  let allCached = true;
  const hasSpaces = /\s/.test(query);
  const phraseRe = hasSpaces ? new RegExp(escapeRegExp(query).replace(/\s+/g, '\\s+'), 'g') : null;

  for (const p of pages) {
    const { text, hasAnnots, wasCached } = getPageLowerTextInWorker(m, p.docId, p.sourcePageIndex);
    if (!wasCached) allCached = false;
    if (hasAnnots) annotPageIds.push(p.pageId);
    if (!text) continue;

    let matchIndexInPage = 0;
    if (phraseRe) {
      phraseRe.lastIndex = 0;
      let hit: RegExpExecArray | null;
      while ((hit = phraseRe.exec(text)) !== null) {
        matches.push({
          pageId: p.pageId,
          pageIndex: p.pageIndex,
          matchIndexInPage: matchIndexInPage++,
          charStart: hit.index,
          charEnd: hit.index + hit[0].length,
        });
        if (matches.length >= maxMatches) return { matches, annotPageIds, allCached };
        if (hit[0].length === 0) phraseRe.lastIndex++;
      }
    } else {
      let pos = 0;
      while (pos <= text.length - query.length) {
        const found = text.indexOf(query, pos);
        if (found === -1) break;
        matches.push({
          pageId: p.pageId,
          pageIndex: p.pageIndex,
          matchIndexInPage: matchIndexInPage++,
          charStart: found,
          charEnd: found + query.length,
        });
        if (matches.length >= maxMatches) return { matches, annotPageIds, allCached };
        pos = found + Math.max(1, query.length);
      }
    }
  }

  return { matches, annotPageIds, allCached };
}

function handleResolveSearchRects(
  m: WrappedPdfiumModule,
  docId: string,
  pageIndex: number,
  extraRotation: Rotation,
  ranges: Array<{ charStart: number; charEnd: number }>
): SearchRect[][] {
  const entry = docs.get(docId);
  if (!entry || ranges.length === 0) return ranges.map(() => []);

  const page = getCachedPage(m, entry, pageIndex);
  if (!page) return ranges.map(() => []);

  let tp = 0;
  try {
    tp = m.FPDFText_LoadPage(page);
    if (!tp) return ranges.map(() => []);

    const { pageW, pageH, fpdfRot } = getVisualPageSize(m, page, extraRotation);
    const aff = buildPageToVisualMatrix(m, page, pageW, pageH, fpdfRot);
    const dv = new DataView(heapU8(m).buffer);
    const totalChars = m.FPDFText_CountChars(tp);
    const out: SearchRect[][] = [];

    for (const range of ranges) {
      const rects: SearchRect[] = [];
      if (range.charEnd > range.charStart && totalChars > 0) {
        const cs = m.FPDFText_GetCharIndexFromTextIndex(tp, range.charStart);
        const ceRaw = m.FPDFText_GetCharIndexFromTextIndex(tp, Math.max(range.charStart, range.charEnd - 1));
        const charStart = cs >= 0 ? cs : Math.min(totalChars - 1, range.charStart);
        const charEnd = ceRaw >= 0 ? ceRaw + 1 : Math.min(totalChars, range.charEnd);
        const charCount = Math.max(1, charEnd - charStart);
        const rectCount = m.FPDFText_CountRects(tp, charStart, charCount);

        for (let r = 0; r < rectCount; r++) {
          if (
            m.FPDFText_GetRect(
              tp,
              r,
              scratchF64Rect,
              scratchF64Rect + 8,
              scratchF64Rect + 16,
              scratchF64Rect + 24
            )
          ) {
            const left = dv.getFloat64(scratchF64Rect, true);
            const top = dv.getFloat64(scratchF64Rect + 8, true);
            const right = dv.getFloat64(scratchF64Rect + 16, true);
            const bottom = dv.getFloat64(scratchF64Rect + 24, true);
            const box = mapRectAffine(aff, left, top, right, bottom);
            if (box.w > 0.5 && box.h > 0.5) {
              rects.push({
                x: Math.max(0, box.x / pageW),
                y: Math.max(0, box.y / pageH),
                w: Math.min(1, box.w / pageW),
                h: Math.min(1, box.h / pageH),
              });
            }
          }
        }
      }
      out.push(rects);
    }

    return out;
  } finally {
    if (tp) m.FPDFText_ClosePage(tp);
  }
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as { id: number; type: string; payload?: Record<string, unknown> };
  const { id, type, payload = {} } = msg;

  try {
    if (type === 'init') {
      await ensurePdfium(payload.wasmUrl as string | undefined);
      self.postMessage({ id, ok: true, result: true });
      return;
    }

    if (type === 'writeOpfs') {
      const saved = await writeOpfsFile(payload.srcId as string, payload.buffer as ArrayBuffer);
      self.postMessage({ id, ok: true, result: saved });
      return;
    }

    if (type === 'clearSearchCache') {
      pageTextCache.clear();
      self.postMessage({ id, ok: true, result: true });
      return;
    }

    const m = await ensurePdfium(payload.wasmUrl as string | undefined);

    if (type === 'loadDoc') {
      const res = await handleLoadDoc(
        m,
        payload.docId as string,
        payload.opfsKey as string | undefined,
        payload.buffer as ArrayBuffer | undefined,
        payload.eagerPages as number[] | undefined
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'closeDoc') {
      const docId = payload.docId as string | undefined;
      if (docId) {
        closeOneDoc(m, docId);
      } else {
        for (const k of Array.from(docs.keys())) closeOneDoc(m, k);
      }
      self.postMessage({ id, ok: true, result: true });
    } else if (type === 'getPageSize') {
      const res = handleGetPageSize(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'getAllPageSizes') {
      const res = handleGetAllPageSizes(m, payload.docId as string);
      self.postMessage({ id, ok: true, result: res }, { transfer: [res.widths.buffer, res.heights.buffer] });
    } else if (type === 'renderPage') {
      const res = await handleRenderPage(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation,
        payload.cssScale as number,
        payload.dpr as number,
        payload.maxPixels as number,
        Boolean(payload.renderAnnotations),
        payload.crop as NormalizedRect | undefined,
        Boolean(payload.fastThumb)
      );
      const transfer: Transferable[] = [];
      if (res.bitmap) transfer.push(res.bitmap);
      else if (res.rgbaBuffer) transfer.push(res.rgbaBuffer);
      self.postMessage({ id, ok: true, result: res }, { transfer });
    } else if (type === 'renderThumbBatch') {
      const items = payload.items as Array<{ docId: string; pageIndex: number; extraRotation: Rotation }>;
      const maxPixels = (payload.maxPixels as number) || 24_000;
      const results: Array<{
        bitmap?: ImageBitmap;
        rgbaBuffer?: ArrayBuffer;
        targetW: number;
        targetH: number;
      } | null> = [];
      const transfer: Transferable[] = [];
      for (const item of items) {
        try {
          const r = await handleRenderPage(
            m,
            item.docId,
            item.pageIndex,
            item.extraRotation,
            0.28,
            1,
            maxPixels,
            false,
            undefined,
            true
          );
          if (r.bitmap) {
            transfer.push(r.bitmap);
            results.push({ bitmap: r.bitmap, targetW: r.targetW, targetH: r.targetH });
          } else if (r.rgbaBuffer) {
            transfer.push(r.rgbaBuffer);
            results.push({ rgbaBuffer: r.rgbaBuffer, targetW: r.targetW, targetH: r.targetH });
          } else {
            results.push(null);
          }
        } catch {
          results.push(null);
        }
      }
      self.postMessage({ id, ok: true, result: results }, { transfer });
    } else if (type === 'extractFormFields') {
      const res = handleExtractFormFields(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'extractLinks') {
      const res = handleExtractLinks(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'extractDetectedFields') {
      const res = handleExtractDetectedFields(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation,
        (payload.acroFields as FormFieldInfo[]) ?? []
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'extractTextLayer') {
      const res = handleExtractTextLayer(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'searchBatch') {
      const res = handleSearchBatch(
        m,
        payload.pages as SearchBatchPage[],
        payload.query as string,
        payload.maxMatches as number
      );
      self.postMessage({ id, ok: true, result: res });
    } else if (type === 'resolveSearchRects') {
      const res = handleResolveSearchRects(
        m,
        payload.docId as string,
        payload.pageIndex as number,
        payload.extraRotation as Rotation,
        payload.ranges as Array<{ charStart: number; charEnd: number }>
      );
      self.postMessage({ id, ok: true, result: res });
    } else {
      throw new Error(`Unknown worker message: ${type}`);
    }
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
