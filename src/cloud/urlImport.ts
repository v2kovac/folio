export interface UrlImportedPdf {
  name: string;
  buffer: ArrayBuffer;
}

function normalizePdfUrl(raw: string): string {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// PDF links are supported');
  }
  // Convert Dropbox web share links (?dl=0 -> ?dl=1 / raw=1)
  if (parsed.hostname.endsWith('dropbox.com')) {
    parsed.searchParams.set('dl', '1');
    return parsed.toString();
  }
  return parsed.toString();
}

function filenameFromUrl(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    const seg = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    if (seg && seg.toLowerCase().endsWith('.pdf')) return seg;
    if (seg) return `${seg}.pdf`;
  } catch {
    // ignore
  }
  return 'document.pdf';
}

export async function fetchPdfFromUrl(rawUrl: string): Promise<UrlImportedPdf> {
  const url = normalizePdfUrl(rawUrl);
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) {
    throw new Error(`Could not fetch PDF (HTTP ${res.status})`);
  }
  const buffer = await res.arrayBuffer();
  const header = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));
  const magic = String.fromCharCode(...header);
  if (!magic.includes('%PDF')) {
    throw new Error('That link did not return a PDF file (it may require sign-in or be an HTML page)');
  }
  return { name: filenameFromUrl(url), buffer };
}
