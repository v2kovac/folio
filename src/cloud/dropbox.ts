import { CLOUD_CONFIG, getOAuthRedirectUri } from './config';
import { openPkceOAuthPopup } from './oauthPopup';

let cachedToken: { token: string; expiresAt: number } | null = null;

export function isDropboxConfigured(): boolean {
  return Boolean(CLOUD_CONFIG.dropboxAppKey);
}

export async function getDropboxToken(): Promise<string> {
  if (!isDropboxConfigured()) throw new Error('Dropbox is not configured');
  if (cachedToken && Date.now() < cachedToken.expiresAt - 60_000) return cachedToken.token;

  const redirectUri = getOAuthRedirectUri();
  // Opens popup synchronously before async PKCE hashing so Safari/iOS never blocks it
  const { code, verifier } = await openPkceOAuthPopup((challenge, state) => {
    const params = new URLSearchParams({
      client_id: CLOUD_CONFIG.dropboxAppKey,
      response_type: 'code',
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      token_access_type: 'online',
    });
    return `https://www.dropbox.com/oauth2/authorize?${params}`;
  });

  const body = new URLSearchParams({
    code,
    grant_type: 'authorization_code',
    client_id: CLOUD_CONFIG.dropboxAppKey,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

  const res = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body });
  if (!res.ok) throw new Error('Dropbox sign-in failed');
  const json = (await res.json()) as { access_token: string; expires_in?: number };
  cachedToken = {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 14_000) * 1000,
  };
  return cachedToken.token;
}

export interface DropboxPdfEntry {
  id: string;
  name: string;
  path: string;
  modified?: string;
}

export async function listDropboxPdfs(query = ''): Promise<DropboxPdfEntry[]> {
  const token = await getDropboxToken();
  const res = await fetch('https://api.dropboxapi.com/2/files/search_v2', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: query.trim() || '.pdf',
      options: { file_extensions: ['pdf'], max_results: 40 },
    }),
  });
  if (!res.ok) throw new Error(`Could not list Dropbox PDFs (${res.status})`);
  const json = (await res.json()) as {
    matches?: Array<{ metadata?: { metadata?: { id?: string; name?: string; path_display?: string; server_modified?: string } } }>;
  };
  return (json.matches ?? [])
    .map((m) => m.metadata?.metadata)
    .filter((m): m is { id: string; name: string; path_display: string; server_modified?: string } =>
      Boolean(m?.id && m?.name && m?.path_display),
    )
    .map((m) => ({
      id: m.id,
      name: m.name,
      path: m.path_display,
      modified: m.server_modified,
    }));
}

export async function downloadDropboxPdf(pathDisplay: string): Promise<ArrayBuffer> {
  const token = await getDropboxToken();
  const res = await fetch('https://content.dropboxapi.com/2/files/download', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Dropbox-API-Arg': JSON.stringify({ path: pathDisplay }),
    },
  });
  if (!res.ok) throw new Error(`Dropbox download failed (${res.status})`);
  return await res.arrayBuffer();
}

export async function saveToDropbox(opts: {
  filename: string;
  bytes: Uint8Array;
  existingPath?: string;
  token?: string;
}): Promise<{ path: string; name: string }> {
  const token = opts.token ?? (await getDropboxToken());
  const targetPath = opts.existingPath || `/${opts.filename.replace(/^\/+/, '')}`;
  const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Dropbox-API-Arg': JSON.stringify({
        path: targetPath,
        mode: opts.existingPath ? 'overwrite' : 'add',
        autorename: !opts.existingPath,
      }),
      'Content-Type': 'application/octet-stream',
    },
    body: new Blob([opts.bytes as BlobPart], { type: 'application/pdf' }),
  });
  if (!res.ok) throw new Error(`Dropbox upload failed (${res.status})`);
  const json = (await res.json()) as { path_display: string; name: string };
  return { path: json.path_display, name: json.name };
}
