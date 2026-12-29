import { CLOUD_CONFIG, getOAuthRedirectUri } from './config';
import { openPkceOAuthPopup } from './oauthPopup';

let cachedToken: { token: string; expiresAt: number } | null = null;

export function isOneDriveConfigured(): boolean {
  return Boolean(CLOUD_CONFIG.onedriveClientId);
}

export async function getOneDriveToken(): Promise<string> {
  if (!isOneDriveConfigured()) throw new Error('OneDrive is not configured');
  if (cachedToken && Date.now() < cachedToken.expiresAt - 60_000) return cachedToken.token;

  const redirectUri = getOAuthRedirectUri();
  // Opens popup synchronously before async PKCE hashing so Safari/iOS never blocks it
  const { code, verifier } = await openPkceOAuthPopup((challenge, state) => {
    const params = new URLSearchParams({
      client_id: CLOUD_CONFIG.onedriveClientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'Files.ReadWrite openid profile',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    });
    return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params}`;
  });

  const body = new URLSearchParams({
    client_id: CLOUD_CONFIG.onedriveClientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

  const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
    method: 'POST',
    body,
  });
  if (!res.ok) throw new Error('OneDrive sign-in failed');
  const json = (await res.json()) as { access_token: string; expires_in?: number };
  cachedToken = {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 3500) * 1000,
  };
  return cachedToken.token;
}

export interface OneDrivePdfEntry {
  id: string;
  name: string;
  webUrl?: string;
  modified?: string;
}

export async function listOneDrivePdfs(query = ''): Promise<OneDrivePdfEntry[]> {
  const token = await getOneDriveToken();
  const q = encodeURIComponent((query.trim() || '.pdf').replace(/'/g, "''"));
  const res = await fetch(
    `https://graph.microsoft.com/v1.0/me/drive/root/search(q='${q}')?$top=40&$select=id,name,webUrl,lastModifiedDateTime,file`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`Could not list OneDrive PDFs (${res.status})`);
  const json = (await res.json()) as {
    value?: Array<{ id: string; name: string; webUrl?: string; lastModifiedDateTime?: string; file?: unknown }>;
  };
  return (json.value ?? [])
    .filter((item) => item.file && item.name.toLowerCase().endsWith('.pdf'))
    .map((item) => ({
      id: item.id,
      name: item.name,
      webUrl: item.webUrl,
      modified: item.lastModifiedDateTime,
    }));
}

export async function downloadOneDrivePdf(itemId: string): Promise<ArrayBuffer> {
  const token = await getOneDriveToken();
  const res = await fetch(
    `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(itemId)}/content`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`OneDrive download failed (${res.status})`);
  return await res.arrayBuffer();
}

export async function saveToOneDrive(opts: {
  filename: string;
  bytes: Uint8Array;
  existingItemId?: string;
  token?: string;
}): Promise<{ itemId: string; name: string; webUrl?: string }> {
  const token = opts.token ?? (await getOneDriveToken());
  const endpoint = opts.existingItemId
    ? `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(opts.existingItemId)}/content`
    : `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeURIComponent(opts.filename)}:/content`;
  const res = await fetch(endpoint, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/pdf',
    },
    body: new Blob([opts.bytes as BlobPart], { type: 'application/pdf' }),
  });
  if (!res.ok) throw new Error(`OneDrive upload failed (${res.status})`);
  const json = (await res.json()) as { id: string; name: string; webUrl?: string };
  return { itemId: json.id, name: json.name, webUrl: json.webUrl };
}
