export interface UrlImportedPdf {
  name: string;
  buffer: ArrayBuffer;
}

function normalizePdfUrl(raw: string): { url: string; suggestedName?: string; isGoogleDrive?: boolean } {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// PDF links are supported');
  }

  // Dropbox web share links (?dl=0 -> ?dl=1)
  if (parsed.hostname.endsWith('dropbox.com')) {
    parsed.searchParams.set('dl', '1');
    return { url: parsed.toString() };
  }

  // GitHub blob URLs -> raw.githubusercontent.com
  // e.g. https://github.com/owner/repo/blob/main/path/file.pdf
  if (parsed.hostname === 'github.com') {
    const m = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
    if (m) {
      return { url: `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}` };
    }
  }

  // arXiv abstract links -> direct PDF
  // e.g. https://arxiv.org/abs/2301.00001
  if (parsed.hostname === 'arxiv.org' || parsed.hostname === 'www.arxiv.org') {
    const m = parsed.pathname.match(/^\/abs\/(.+?)(?:\.pdf)?$/);
    if (m) {
      const id = m[1];
      return { url: `https://arxiv.org/pdf/${id}.pdf`, suggestedName: `${id.replace(/\//g, '_')}.pdf` };
    }
  }

  // Google Drive share links -> direct download endpoint
  // e.g. https://drive.google.com/file/d/<ID>/view
  if (parsed.hostname === 'drive.google.com') {
    const fileMatch = parsed.pathname.match(/^\/file\/d\/([^/]+)/);
    const id = fileMatch?.[1] || parsed.searchParams.get('id');
    if (id) {
      return {
        url: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`,
        suggestedName: 'drive-document.pdf',
        isGoogleDrive: true,
      };
    }
  }

  return { url: parsed.toString() };
}

function filenameFromUrl(urlStr: string, fallback?: string): string {
  try {
    const parsed = new URL(urlStr);
    const seg = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    if (seg && seg.toLowerCase().endsWith('.pdf')) return seg;
    if (fallback) return fallback;
    if (seg && seg !== 'uc') return `${seg}.pdf`;
  } catch {
    // ignore
  }
  return fallback || 'document.pdf';
}

export async function fetchPdfFromUrl(rawUrl: string): Promise<UrlImportedPdf> {
  const { url, suggestedName, isGoogleDrive } = normalizePdfUrl(rawUrl);
  let res: Response;
  try {
    res = await fetch(url, { mode: 'cors' });
  } catch {
    if (isGoogleDrive) {
      throw new Error('Google Drive links block direct fetch — use Open from Google Drive instead');
    }
    throw new Error('Could not fetch that link (the host may block cross-origin requests)');
  }
  if (!res.ok) {
    throw new Error(`Could not fetch PDF (HTTP ${res.status})`);
  }
  const buffer = await res.arrayBuffer();
  const header = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));
  const magic = String.fromCharCode(...header);
  if (!magic.includes('%PDF')) {
    if (isGoogleDrive) {
      throw new Error('That Google Drive link requires sign-in — use Open from Google Drive instead');
    }
    throw new Error('That link did not return a PDF file (it may require sign-in or be an HTML page)');
  }
  return { name: filenameFromUrl(url, suggestedName), buffer };
}
