import { store, uid } from '../state';
import { loadPdfBuffer, renderBufferPageToCanvas } from '../pdf/renderer';
import { getCachedExportBytes, getOrBuildExportBytes } from '../pdf/exportCache';
import { CloudPickerModal } from '../ui/cloudPickerModal';
import {
  getGoogleAccessToken,
  pickFromGoogleDrive,
  saveToGoogleDrive,
} from '../cloud/googleDrive';
import {
  downloadDropboxPdf,
  getDropboxToken,
  listDropboxPdfs,
  saveToDropbox,
} from '../cloud/dropbox';
import {
  downloadOneDrivePdf,
  getOneDriveToken,
  listOneDrivePdfs,
  saveToOneDrive,
} from '../cloud/onedrive';
import { fetchPdfFromUrl } from '../cloud/urlImport';
import type { CloudSource, DocRecord, PageSpec } from '../types';

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

interface FileSystemWritableLike {
  write: (data: Blob | Uint8Array) => Promise<void>;
  close: () => Promise<void>;
}

export interface FileSystemFileHandleLike {
  name: string;
  getFile: () => Promise<File>;
  createWritable: () => Promise<FileSystemWritableLike>;
}

export interface IoActionDeps {
  showToast: (msg: string, action?: ToastAction) => void;
  openExternalUrl: (url: string) => void;
  openInput: HTMLInputElement;
  cloudPickerModal: CloudPickerModal;
  syncShell: () => void;
}

export function canNativeSharePdf(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  if (typeof navigator.canShare !== 'function') return true;
  try {
    return navigator.canShare({
      files: [new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'document.pdf', { type: 'application/pdf' })],
    });
  } catch {
    return false;
  }
}

export function isTouchUi(): boolean {
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
  );
}

export function isIosDevice(): boolean {
  return (
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isIosStandalonePwa(): boolean {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return standalone && isIosDevice();
}

export function hasFileSystemSave(): boolean {
  return typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function createIoActions(deps: IoActionDeps) {
  const { showToast, openExternalUrl, openInput, cloudPickerModal, syncShell } = deps;
  let activeFileHandle: FileSystemFileHandleLike | null = null;
  let activePrintCleanup: (() => void) | null = null;

  async function openPdfBuffer(
    name: string,
    buffer: ArrayBuffer,
    opts?: { cloudSource?: CloudSource; fileHandle?: FileSystemFileHandleLike | null },
  ): Promise<void> {
    try {
      activeFileHandle = opts?.fileHandle ?? null;
      const srcId = uid('src');
      const pdf = await loadPdfBuffer(srcId, buffer);
      const pages: PageSpec[] = Array.from({ length: pdf.numPages }, (_, i) => ({
        id: uid('pg'),
        docId: srcId,
        sourcePageIndex: i,
        rotation: 0,
      }));
      const now = Date.now();
      const record: DocRecord = {
        id: uid('doc'),
        name: name.replace(/\.pdf$/i, '') || 'Untitled',
        createdAt: now,
        updatedAt: now,
        thumbnailDataUrl: '',
        sourceDocs: { [srcId]: buffer },
        sourcePageCounts: { [srcId]: pdf.numPages },
        cloudSource: opts?.cloudSource,
        pages,
        formValues: {},
        overlays: [],
      };
      await store.openDocumentRecord(record, true);
      showToast(`Opened ${record.name} (${pages.length} ${pages.length === 1 ? 'page' : 'pages'})`);
    } catch (err) {
      console.error(err);
      showToast('Could not open that PDF file');
    }
  }

  async function openLocalFilePicker(): Promise<void> {
    const win = window as unknown as {
      showOpenFilePicker?: (opts: unknown) => Promise<FileSystemFileHandleLike[]>;
    };
    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const [handle] = await win.showOpenFilePicker({
          types: [{ description: 'PDF Documents', accept: { 'application/pdf': ['.pdf'] } }],
          multiple: false,
        });
        if (!handle) return;
        const file = await handle.getFile();
        const slowToast = window.setTimeout(() => showToast(`Opening ${file.name}…`), 160);
        try {
          await openPdfBuffer(file.name, await file.arrayBuffer(), { fileHandle: handle });
        } finally {
          window.clearTimeout(slowToast);
        }
        return;
      } catch (err) {
        if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') return;
        // Fall back to standard <input type="file">
      }
    }
    openInput.click();
  }

  async function handleOpenFromGoogleDrive(): Promise<void> {
    try {
      const picked = await pickFromGoogleDrive();
      if (!picked) return;
      await openPdfBuffer(picked.name, picked.buffer, {
        cloudSource: {
          provider: 'google-drive',
          id: picked.fileId,
          name: picked.name,
          webUrl: picked.webUrl,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Drive import failed';
      if (msg === 'POPUP_BLOCKED') {
        showToast('Google sign-in ready', {
          label: 'Continue',
          onClick: () => handleOpenFromGoogleDrive(),
        });
      } else if (!/cancel|closed/i.test(msg)) {
        showToast(msg);
      }
    }
  }

  async function handleOpenFromDropbox(): Promise<void> {
    try {
      // Authenticate synchronously inside click gesture before opening modal
      await getDropboxToken();
      const entriesMap = new Map<string, { name: string; path: string }>();
      const chosenPath = await cloudPickerModal.pickFromList('Open from Dropbox', async (query) => {
        const entries = await listDropboxPdfs(query);
        entriesMap.clear();
        return entries.map((e) => {
          entriesMap.set(e.path, { name: e.name, path: e.path });
          return { id: e.path, name: e.name, subtitle: e.path };
        });
      });
      if (!chosenPath) return;
      const entry = entriesMap.get(chosenPath);
      showToast(`Downloading ${entry?.name ?? 'PDF'} from Dropbox…`);
      const buf = await downloadDropboxPdf(chosenPath);
      await openPdfBuffer(entry?.name ?? 'document.pdf', buf, {
        cloudSource: { provider: 'dropbox', id: chosenPath, name: entry?.name ?? 'document.pdf' },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Dropbox import failed';
      if (!/cancel/i.test(msg)) showToast(msg);
    }
  }

  async function handleOpenFromOneDrive(): Promise<void> {
    try {
      // Authenticate synchronously inside click gesture before opening modal
      await getOneDriveToken();
      const entriesMap = new Map<string, { name: string; webUrl?: string }>();
      const chosenId = await cloudPickerModal.pickFromList('Open from OneDrive', async (query) => {
        const entries = await listOneDrivePdfs(query);
        entriesMap.clear();
        return entries.map((e) => {
          entriesMap.set(e.id, { name: e.name, webUrl: e.webUrl });
          return {
            id: e.id,
            name: e.name,
            subtitle: e.modified ? `Updated ${new Date(e.modified).toLocaleDateString()}` : undefined,
          };
        });
      });
      if (!chosenId) return;
      const entry = entriesMap.get(chosenId);
      showToast(`Downloading ${entry?.name ?? 'PDF'} from OneDrive…`);
      const buf = await downloadOneDrivePdf(chosenId);
      await openPdfBuffer(entry?.name ?? 'document.pdf', buf, {
        cloudSource: {
          provider: 'onedrive',
          id: chosenId,
          name: entry?.name ?? 'document.pdf',
          webUrl: entry?.webUrl,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OneDrive import failed';
      if (!/cancel/i.test(msg)) showToast(msg);
    }
  }

  async function handleOpenFromUrl(): Promise<void> {
    const rawUrl = await cloudPickerModal.promptUrl();
    if (!rawUrl) return;
    try {
      showToast('Fetching PDF…');
      const fetched = await fetchPdfFromUrl(rawUrl);
      await openPdfBuffer(fetched.name, fetched.buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not load PDF from that URL';
      if (/cross-origin|HTTP 403/i.test(msg)) {
        showToast('That host blocks direct browser fetch — download it & open in Folio', {
          label: 'Open Link',
          onClick: () => openExternalUrl(rawUrl),
        });
      } else {
        showToast(msg);
      }
    }
  }

  async function openPdfFile(file: File): Promise<void> {
    const slowToast = window.setTimeout(() => showToast(`Opening ${file.name}…`), 160);
    try {
      const buf = await file.arrayBuffer();
      await openPdfBuffer(file.name, buf);
    } finally {
      window.clearTimeout(slowToast);
    }
  }

  async function mergePdfFile(file: File): Promise<void> {
    if (!store.doc) {
      await openPdfFile(file);
      return;
    }
    const slowToast = window.setTimeout(() => showToast(`Merging ${file.name}…`), 160);
    try {
      const buf = await file.arrayBuffer();
      const srcId = uid('src');
      const pdf = await loadPdfBuffer(srcId, buf);
      store.appendSourceDocument(srcId, buf, pdf.numPages);
      showToast(`Merged ${pdf.numPages} ${pdf.numPages === 1 ? 'page' : 'pages'} from ${file.name}`);
    } catch (err) {
      console.error(err);
      showToast('Could not merge that PDF file');
    } finally {
      window.clearTimeout(slowToast);
    }
  }

  async function openSamplePdf(): Promise<void> {
    const { createSamplePdf } = await import('../pdf/sample');
    const buf = await createSamplePdf();
    await openPdfBuffer('Sample Sign-Off Form.pdf', buf);
  }

  async function openRecent(id: string): Promise<void> {
    try {
      const ok = await store.openRecentById(id);
      if (!ok) {
        syncShell();
        showToast('Document not found');
      }
    } catch (err) {
      console.error(err);
      const msg = err instanceof Error ? err.message : 'Could not open saved document';
      showToast(msg);
    }
  }

  async function buildExportPdf(flatten: boolean): Promise<{ bytes: Uint8Array; blob: Blob; filename: string; doc: DocRecord }> {
    const doc = store.doc;
    if (!doc) throw new Error('No document open');
    const suffix = flatten ? '-flattened' : '';
    const filename = `${doc.name || 'document'}${suffix}.pdf`;
    const bytes = await getOrBuildExportBytes(doc, flatten);
    const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
    return { bytes, blob, filename, doc };
  }

  async function handleExport(flatten: boolean): Promise<void> {
    if (isIosStandalonePwa() && canNativeSharePdf()) {
      await handleSharePdf(flatten);
      return;
    }
    const doc = store.doc;
    if (!doc) return;
    try {
      if (!getCachedExportBytes(doc.id, flatten)) {
        showToast(flatten ? 'Exporting flattened PDF…' : 'Exporting PDF…');
      }
      const { blob, filename } = await buildExportPdf(flatten);
      triggerBlobDownload(blob, filename);
      showToast(`Downloaded ${filename}`);
    } catch (err) {
      console.error(err);
      showToast('Export failed — see console for details');
    }
  }

  async function handlePrintPdf(): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    // Flatten when form fields were filled so every browser's print engine renders filled values reliably;
    // untouched PDFs skip pdf-lib completely via the <1ms zero-copy fast path.
    const flatten = Object.keys(doc.formValues).length > 0;

    // iOS Safari & iOS Home-Screen PWAs cannot print a multi-page PDF via hidden iframe;
    // the native Share Sheet provides built-in AirPrint right inside the sheet.
    if (isIosDevice() && canNativeSharePdf()) {
      await handleSharePdf(flatten);
      return;
    }

    try {
      if (!getCachedExportBytes(doc.id, flatten)) {
        showToast('Preparing PDF to print…');
      }
      const { blob } = await buildExportPdf(flatten);
      activePrintCleanup?.();

      const url = URL.createObjectURL(blob);
      const iframe = document.createElement('iframe');
      iframe.className = 'folio-print-frame';
      iframe.setAttribute('aria-hidden', 'true');
      iframe.style.cssText =
        'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;border:0;pointer-events:none;';

      let cleaned = false;
      const onAfterPrint = () => cleanup();
      const fallbackTimer = window.setTimeout(() => cleanup(), 5 * 60 * 1000);
      const cleanup = (revokeUrl = true) => {
        if (cleaned) return;
        cleaned = true;
        window.clearTimeout(fallbackTimer);
        window.removeEventListener('afterprint', onAfterPrint);
        iframe.remove();
        if (revokeUrl) URL.revokeObjectURL(url);
        if (activePrintCleanup === cleanup) activePrintCleanup = null;
      };
      activePrintCleanup = cleanup;
      window.addEventListener('afterprint', onAfterPrint);

      iframe.onload = () => {
        window.setTimeout(() => {
          if (cleaned) return;
          try {
            const win = iframe.contentWindow;
            if (!win) throw new Error('Print frame unavailable');
            win.addEventListener('afterprint', onAfterPrint, { once: true });
            win.focus();
            win.print();
          } catch {
            cleanup(false);
            const opened = window.open(url, '_blank', 'noopener,noreferrer');
            window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
            if (!opened) showToast('Could not open print dialog — use Download PDF');
          }
        }, 80);
      };

      iframe.src = url;
      document.body.appendChild(iframe);
    } catch (err) {
      console.error(err);
      showToast('Print failed — try Download PDF');
    }
  }

  async function handleSharePdf(flatten = false): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    if (!canNativeSharePdf()) {
      await handleExport(flatten);
      return;
    }
    const suffix = flatten ? '-flattened' : '';
    const filename = `${doc.name || 'document'}${suffix}.pdf`;

    // Fast 0ms path: if background export cache is warm (or untouched), call navigator.share()
    // SYNCHRONOUSLY inside the user tap so iOS opens the Share Sheet immediately in 1 step!
    const cachedBytes = getCachedExportBytes(doc.id, flatten);
    if (cachedBytes) {
      const file = new File([cachedBytes as BlobPart], filename, { type: 'application/pdf' });
      try {
        await navigator.share({ files: [file], title: doc.name });
        return;
      } catch (shareErr) {
        if (shareErr && typeof shareErr === 'object' && 'name' in shareErr && shareErr.name === 'AbortError') {
          return;
        }
        console.error(shareErr);
        showToast('Share failed');
        return;
      }
    }

    try {
      showToast('Preparing PDF to share…');
      const { bytes } = await buildExportPdf(flatten);
      const file = new File([bytes as BlobPart], filename, { type: 'application/pdf' });
      try {
        await navigator.share({ files: [file], title: doc.name });
      } catch (shareErr) {
        if (shareErr && typeof shareErr === 'object' && 'name' in shareErr && shareErr.name === 'AbortError') {
          return;
        }
        // Fallback only if a massive freshly-edited PDF outlasted iOS's tap gesture window
        showToast(`${filename} ready`, {
          label: 'Tap to Share',
          onClick: async () => {
            try {
              await navigator.share({ files: [file], title: doc.name });
            } catch (retryErr) {
              if (!(retryErr && typeof retryErr === 'object' && 'name' in retryErr && retryErr.name === 'AbortError')) {
                triggerBlobDownload(new Blob([bytes as BlobPart], { type: 'application/pdf' }), filename);
                showToast(`Downloaded ${filename}`);
              }
            }
          },
        });
      }
    } catch (err) {
      console.error(err);
      showToast('Share failed');
    }
  }

  async function handleSaveBackToFile(): Promise<void> {
    const doc = store.doc;
    if (!doc || !activeFileHandle) return;
    try {
      showToast(`Saving to ${activeFileHandle.name}…`);
      const { bytes } = await buildExportPdf(false);
      const writable = await activeFileHandle.createWritable();
      await writable.write(bytes);
      await writable.close();
      showToast(`Saved ${activeFileHandle.name}`);
    } catch (err) {
      console.error(err);
      showToast('Could not write back to file — use Download or Save As');
    }
  }

  async function handleSaveAsPdf(): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    const win = window as unknown as {
      showSaveFilePicker?: (opts: unknown) => Promise<FileSystemFileHandleLike>;
    };
    if (typeof win.showSaveFilePicker !== 'function') {
      await handleExport(false);
      return;
    }
    try {
      const suggestedName = `${doc.name || 'document'}.pdf`;
      const handle = await win.showSaveFilePicker({
        suggestedName,
        types: [{ description: 'PDF Document', accept: { 'application/pdf': ['.pdf'] } }],
      });
      showToast(`Saving ${handle.name}…`);
      const { bytes } = await buildExportPdf(false);
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      activeFileHandle = handle;
      showToast(`Saved ${handle.name}`);
    } catch (err) {
      if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') return;
      console.error(err);
      showToast('Save As failed');
    }
  }

  async function handleSaveToGoogleDrive(openInGmailAfter = false): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    try {
      // Acquire OAuth token FIRST (synchronously inside click gesture before async PDF export)
      // so Safari/iOS and Chrome never block the Google sign-in popup.
      const token = await getGoogleAccessToken();
      showToast('Saving privately to Google Drive…');
      const { bytes, filename } = await buildExportPdf(false);
      const existingFileId = doc.cloudSource?.provider === 'google-drive' ? doc.cloudSource.id : undefined;
      const saved = await saveToGoogleDrive({ filename, bytes, existingFileId, token });
      doc.cloudSource = {
        provider: 'google-drive',
        id: saved.fileId,
        name: saved.name,
        webUrl: saved.webUrl,
      };
      store.touchAndSave();
      if (openInGmailAfter) {
        const subject = encodeURIComponent(doc.name || 'PDF Document');
        const body = encodeURIComponent(
          saved.webUrl ? `Here is ${saved.name}:\n${saved.webUrl}` : `Attached: ${saved.name}`,
        );
        const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&su=${subject}&body=${body}`;
        const opened = window.open(gmailUrl, '_blank', 'noopener,noreferrer');
        if (opened) {
          showToast('Saved privately to Drive — Gmail will prompt to share');
        } else {
          // Safari/iOS blocks window.open after async upload; offer a 1-tap synchronous button
          showToast('Saved privately to Drive', {
            label: 'Open Gmail',
            onClick: () => openExternalUrl(gmailUrl),
          });
        }
      } else if (saved.webUrl) {
        showToast(`Saved ${saved.name} privately to Drive`, {
          label: 'Open',
          onClick: () => openExternalUrl(saved.webUrl!),
        });
      } else {
        showToast(`Saved ${saved.name} privately to Drive`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Drive save failed';
      if (msg === 'POPUP_BLOCKED') {
        showToast('Google sign-in ready', {
          label: 'Continue',
          onClick: () => handleSaveToGoogleDrive(openInGmailAfter),
        });
      } else if (!/cancel|closed/i.test(msg)) {
        showToast(msg);
      }
    }
  }

  async function handleSaveToDropbox(): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    try {
      // Authenticate FIRST inside click gesture so Safari/iOS never blocks the OAuth popup
      const token = await getDropboxToken();
      showToast('Saving privately to Dropbox…');
      const { bytes, filename } = await buildExportPdf(false);
      const existingPath = doc.cloudSource?.provider === 'dropbox' ? doc.cloudSource.id : undefined;
      const saved = await saveToDropbox({ filename, bytes, existingPath, token });
      doc.cloudSource = { provider: 'dropbox', id: saved.path, name: saved.name };
      store.touchAndSave();
      showToast(`Saved ${saved.name} to Dropbox`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Dropbox save failed';
      if (!/cancel/i.test(msg)) showToast(msg);
    }
  }

  async function handleSaveToOneDrive(): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    try {
      // Authenticate FIRST inside click gesture so Safari/iOS never blocks the OAuth popup
      const token = await getOneDriveToken();
      showToast('Saving privately to OneDrive…');
      const { bytes, filename } = await buildExportPdf(false);
      const existingItemId = doc.cloudSource?.provider === 'onedrive' ? doc.cloudSource.id : undefined;
      const saved = await saveToOneDrive({ filename, bytes, existingItemId, token });
      doc.cloudSource = {
        provider: 'onedrive',
        id: saved.itemId,
        name: saved.name,
        webUrl: saved.webUrl,
      };
      store.touchAndSave();
      if (saved.webUrl) {
        showToast(`Saved ${saved.name} to OneDrive`, {
          label: 'Open',
          onClick: () => openExternalUrl(saved.webUrl!),
        });
      } else {
        showToast(`Saved ${saved.name} to OneDrive`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OneDrive save failed';
      if (!/cancel/i.test(msg)) showToast(msg);
    }
  }

  async function handleCopyPageImage(): Promise<void> {
    const doc = store.doc;
    if (!doc) return;
    const page = doc.pages[store.currentPageIndex];
    if (!page) return;
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      showToast('Clipboard image copy is not supported in this browser');
      return;
    }
    try {
      const pngPromise = (async () => {
        const bytes = await getOrBuildExportBytes(doc, true);
        const buf = new Uint8Array(bytes).buffer;
        const canvas = await renderBufferPageToCanvas(buf, store.currentPageIndex, 2, true);
        return await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png')
        );
      })();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
      showToast(`Copied page ${store.currentPageIndex + 1} to clipboard`);
    } catch (err) {
      console.error(err);
      showToast('Could not copy page image');
    }
  }

  async function createPdfFromImageBlob(blob: Blob): Promise<void> {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      canvas.getContext('2d')!.drawImage(img, 0, 0);
      const pngBlob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png')
      );
      const { PDFDocument } = await import('pdf-lib');
      const pdfDoc = await PDFDocument.create();
      const embedded = await pdfDoc.embedPng(await pngBlob.arrayBuffer());
      const maxW = 612;
      const scale = Math.min(1, maxW / embedded.width);
      const page = pdfDoc.addPage([embedded.width * scale, embedded.height * scale]);
      page.drawImage(embedded, { x: 0, y: 0, width: embedded.width * scale, height: embedded.height * scale });
      const bytes = await pdfDoc.save();
      await openPdfBuffer('Pasted Image.pdf', new Uint8Array(bytes).buffer);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function tryOpenPdfUrl(urlStr: string): Promise<boolean> {
    if (!/^https?:\/\/\S+$/i.test(urlStr)) return false;
    try {
      const res = await fetch(urlStr);
      if (!res.ok) return false;
      const buf = await res.arrayBuffer();
      const head = new Uint8Array(buf.slice(0, 5));
      const isPdf = String.fromCharCode(...head) === '%PDF-';
      if (!isPdf) return false;
      const pathName = new URL(urlStr).pathname.split('/').pop() || 'Document.pdf';
      await openPdfBuffer(decodeURIComponent(pathName), buf);
      return true;
    } catch {
      return false;
    }
  }

  async function placeImageBlobOnCurrentPage(blob: Blob): Promise<void> {
    const doc = store.doc;
    if (!doc) {
      await createPdfFromImageBlob(blob);
      return;
    }
    const page = doc.pages[store.currentPageIndex];
    if (!page) return;

    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      const maxDim = 1200;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');

      const w = 0.34;
      const aspect = canvas.height / Math.max(1, canvas.width);
      const h = Math.min(0.45, Math.max(0.05, w * aspect * 0.77));
      store.addOverlay(
        {
          id: uid('ov'),
          pageId: page.id,
          type: 'signature',
          x: Math.max(0.05, (1 - w) / 2),
          y: Math.max(0.08, (1 - h) / 2),
          w,
          h,
          dataUrl,
        },
        true
      );
      store.setTool('select');
      showToast('Pasted image onto page');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function placeTextOnCurrentPage(rawText: string): void {
    const text = rawText.trim();
    if (!text) return;
    const doc = store.doc;
    if (!doc) {
      showToast('Open a PDF first to paste text onto it');
      return;
    }
    const page = doc.pages[store.currentPageIndex];
    if (!page) return;

    const lines = text.split('\n');
    const maxLen = Math.max(...lines.map((l) => l.length));
    const w = Math.min(0.7, Math.max(0.18, maxLen * 0.012 + 0.04));
    const h = Math.min(0.4, Math.max(0.036, lines.length * 0.026 + 0.012));

    store.addOverlay(
      {
        id: uid('ov'),
        pageId: page.id,
        type: 'text',
        x: Math.max(0.06, (1 - w) / 2),
        y: 0.25,
        w,
        h,
        text,
        fontSize: 13,
        color: '#111827',
        fontWeight: 'normal',
      },
      true
    );
    store.setTool('select');
    showToast('Pasted text onto page');
  }

  async function handlePasteFromClipboard(): Promise<void> {
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        // Priority 1: PDF file
        for (const item of items) {
          const pdfType = item.types.find((t) => t === 'application/pdf' || t === 'web application/pdf');
          if (pdfType) {
            const blob = await item.getType(pdfType);
            await openPdfBuffer('Pasted Document.pdf', await blob.arrayBuffer());
            return;
          }
        }
        // Priority 2: Image
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            await placeImageBlobOnCurrentPage(blob);
            return;
          }
        }
        // Priority 3: Plain text (on Home screen, try opening a copied PDF URL; inside a doc, paste text)
        for (const item of items) {
          if (item.types.includes('text/plain')) {
            const blob = await item.getType('text/plain');
            const text = (await blob.text()).trim();
            if (text) {
              if (!store.doc) {
                if (await tryOpenPdfUrl(text)) return;
                showToast('Browsers block pasting PDF files from clipboard — use Open PDF');
                return;
              }
              placeTextOnCurrentPage(text);
              return;
            }
          }
        }
        showToast(
          store.doc
            ? 'Clipboard is empty or unsupported'
            : 'Browsers block pasting PDF files from clipboard — use Open PDF'
        );
        return;
      }

      if (navigator.clipboard?.readText) {
        const text = (await navigator.clipboard.readText()).trim();
        if (!store.doc) {
          if (text && (await tryOpenPdfUrl(text))) return;
          showToast('Browsers block pasting PDF files from clipboard — use Open PDF');
        } else if (text) {
          placeTextOnCurrentPage(text);
        } else {
          showToast('Clipboard is empty');
        }
        return;
      }

      showToast('Clipboard read is not supported in this browser — use Open PDF');
    } catch (err) {
      console.error(err);
      showToast('Clipboard permission denied or unsupported');
    }
  }

  return {
    getActiveFileHandle: () => activeFileHandle,
    openPdfBuffer,
    openLocalFilePicker,
    handleOpenFromGoogleDrive,
    handleOpenFromDropbox,
    handleOpenFromOneDrive,
    handleOpenFromUrl,
    openPdfFile,
    mergePdfFile,
    openSamplePdf,
    openRecent,
    handleExport,
    handlePrintPdf,
    handleSharePdf,
    handleSaveBackToFile,
    handleSaveAsPdf,
    handleSaveToGoogleDrive,
    handleSaveToDropbox,
    handleSaveToOneDrive,
    handleCopyPageImage,
    placeImageBlobOnCurrentPage,
    placeTextOnCurrentPage,
    handlePasteFromClipboard,
  };
}
