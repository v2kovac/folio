import { CLOUD_CONFIG } from './config';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

interface TokenState {
  token: string;
  expiresAt: number;
}

let cachedToken: TokenState | null = null;
let gisLoaded: Promise<void> | null = null;
let pickerLoaded: Promise<void> | null = null;

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: { access_token?: string; expires_in?: number; error?: string; error_description?: string }) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => { requestAccessToken: (opts?: { prompt?: string }) => void };
        };
      };
      picker?: {
        ViewId: { DOCS: string };
        Action: { PICKED: string; CANCEL: string };
        Document: { ID: string; NAME: string; URL: string };
        Feature: { NAV_HIDDEN: string };
        View: new (viewId: string) => { setMimeTypes: (m: string) => unknown };
        DocsView: new (viewId?: string) => {
          setMimeTypes: (m: string) => unknown;
          setIncludeFolders: (b: boolean) => unknown;
          setSelectFolderEnabled: (b: boolean) => unknown;
        };
        PickerBuilder: new () => {
          setAppId: (id: string) => ReturnType<Window['google'] extends never ? never : any>;
          setOAuthToken: (token: string) => any;
          setDeveloperKey: (key: string) => any;
          setOrigin: (origin: string) => any;
          addView: (view: unknown) => any;
          setTitle: (title: string) => any;
          setCallback: (cb: (data: Record<string, any>) => void) => any;
          build: () => { setVisible: (visible: boolean) => void };
        };
      };
    };
    gapi?: {
      load: (name: string, opts: { callback: () => void; onerror?: () => void }) => void;
    };
  }
}

export function isGoogleDriveConfigured(): boolean {
  return Boolean(CLOUD_CONFIG.googleClientId && CLOUD_CONFIG.googleApiKey);
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

async function ensureGis(): Promise<void> {
  if (!gisLoaded) {
    gisLoaded = loadScript('https://accounts.google.com/gsi/client');
  }
  await gisLoaded;
  if (!window.google?.accounts?.oauth2) {
    gisLoaded = null;
    throw new Error('Google sign-in script failed to initialize');
  }
}

async function ensurePicker(): Promise<void> {
  if (!pickerLoaded) {
    pickerLoaded = loadScript('https://apis.google.com/js/api.js').then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (!window.gapi) {
            reject(new Error('Google Picker loader unavailable'));
            return;
          }
          window.gapi.load('picker', {
            callback: () => resolve(),
            onerror: () => reject(new Error('Google Picker failed to load')),
          });
        }),
    );
  }
  await pickerLoaded;
}

export async function getGoogleAccessToken(forceConsent = false): Promise<string> {
  if (!isGoogleDriveConfigured()) {
    throw new Error('Google Drive is not configured yet');
  }
  if (!forceConsent && cachedToken && Date.now() < cachedToken.expiresAt - 60_000) {
    return cachedToken.token;
  }
  await ensureGis();
  return new Promise<string>((resolve, reject) => {
    const client = window.google!.accounts!.oauth2!.initTokenClient({
      client_id: CLOUD_CONFIG.googleClientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error_description || resp.error || 'Google sign-in cancelled'));
          return;
        }
        cachedToken = {
          token: resp.access_token,
          expiresAt: Date.now() + (resp.expires_in ?? 3500) * 1000,
        };
        resolve(resp.access_token);
      },
      error_callback: (err) => {
        reject(new Error(err.message || err.type || 'Google sign-in popup closed'));
      },
    });
    client.requestAccessToken({ prompt: forceConsent ? 'consent' : '' });
  });
}

export interface DrivePickedPdf {
  fileId: string;
  name: string;
  buffer: ArrayBuffer;
  webUrl?: string;
}

export async function pickFromGoogleDrive(): Promise<DrivePickedPdf | null> {
  const [token] = await Promise.all([getGoogleAccessToken(), ensurePicker()]);
  const pickerApi = window.google?.picker;
  if (!pickerApi) throw new Error('Google Picker unavailable');

  const picked = await new Promise<{ id: string; name: string; url?: string } | null>((resolve) => {
    const view = new pickerApi.DocsView(pickerApi.ViewId.DOCS);
    view.setMimeTypes('application/pdf');
    view.setIncludeFolders(true);

    const appId = CLOUD_CONFIG.googleAppId || CLOUD_CONFIG.googleClientId.split('-')[0];
    const picker = new pickerApi.PickerBuilder()
      .setAppId(appId)
      .setOAuthToken(token)
      .setDeveloperKey(CLOUD_CONFIG.googleApiKey)
      .setOrigin(window.location.origin)
      .setTitle('Select a PDF from Google Drive')
      .addView(view)
      .setCallback((data: Record<string, any>) => {
        if (data.action === pickerApi.Action.PICKED) {
          const doc = data.docs?.[0];
          if (doc?.id) {
            resolve({ id: doc.id, name: doc.name || 'document.pdf', url: doc.url });
          } else {
            resolve(null);
          }
        } else if (data.action === pickerApi.Action.CANCEL) {
          resolve(null);
        }
      })
      .build();
    picker.setVisible(true);
  });

  if (!picked) return null;

  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(picked.id)}?alt=media`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    throw new Error(`Could not download from Google Drive (${res.status})`);
  }
  const buffer = await res.arrayBuffer();
  return {
    fileId: picked.id,
    name: picked.name.toLowerCase().endsWith('.pdf') ? picked.name : `${picked.name}.pdf`,
    buffer,
    webUrl: picked.url,
  };
}

export async function saveToGoogleDrive(opts: {
  filename: string;
  bytes: Uint8Array;
  existingFileId?: string;
}): Promise<{ fileId: string; name: string; webUrl?: string }> {
  const token = await getGoogleAccessToken();
  const pdfBlob = new Blob([opts.bytes as BlobPart], { type: 'application/pdf' });

  if (opts.existingFileId) {
    const res = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(opts.existingFileId)}?uploadType=media&fields=id,name,webViewLink`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/pdf',
        },
        body: pdfBlob,
      },
    );
    if (res.ok) {
      const json = (await res.json()) as { id: string; name: string; webViewLink?: string };
      return { fileId: json.id, name: json.name, webUrl: json.webViewLink };
    }
    // If original file cannot be overwritten (e.g., read-only shared doc), fall through to save a new copy
  }

  const metadata = { name: opts.filename, mimeType: 'application/pdf' };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', pdfBlob);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    },
  );
  if (!res.ok) {
    throw new Error(`Google Drive upload failed (${res.status})`);
  }
  const json = (await res.json()) as { id: string; name: string; webViewLink?: string };
  return { fileId: json.id, name: json.name, webUrl: json.webViewLink };
}
