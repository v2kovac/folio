// Shared PKCE OAuth 2.0 popup helper for client-side SPA cloud providers (Dropbox, OneDrive).

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const verifier = base64Url(raw);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64Url(new Uint8Array(digest));
  return { verifier, challenge };
}

export function randomState(): string {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  return base64Url(raw);
}

/**
 * Call early on boot: if this window is an OAuth popup callback, relay the query
 * parameters back to the opener and close immediately. Returns true if handled.
 */
export function handleOAuthPopupCallbackIfPresent(): boolean {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const error = params.get('error');
  const state = params.get('state');
  if (!state || (!code && !error)) return false;
  if (!window.opener) return false;
  try {
    window.opener.postMessage(
      {
        type: 'folio-oauth-callback',
        code,
        error,
        errorDescription: params.get('error_description') || undefined,
        state,
      },
      window.location.origin,
    );
    window.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens the OAuth popup SYNCHRONOUSLY inside the click gesture (before any async crypto/PKCE await)
 * so Safari/iOS and Chrome never block it as an unsolicited popup, then navigates it to the auth URL.
 */
export function openPkceOAuthPopup(
  buildAuthUrl: (challenge: string, state: string) => string,
): Promise<{ code: string; verifier: string }> {
  const w = 520;
  const h = 640;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
  const popup = window.open(
    'about:blank',
    'folio_oauth',
    `width=${w},height=${h},left=${left},top=${top},popup=yes`,
  );
  if (!popup) {
    return Promise.reject(new Error('Pop-up blocked — allow pop-ups for Folio to sign in'));
  }

  return new Promise((resolve, reject) => {
    const state = randomState();
    let verifier = '';
    let settled = false;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      window.clearInterval(closedTimer);
    };

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as {
        type?: string;
        code?: string;
        error?: string;
        errorDescription?: string;
        state?: string;
      } | null;
      if (!data || data.type !== 'folio-oauth-callback' || data.state !== state) return;
      settled = true;
      cleanup();
      if (data.error || !data.code) {
        reject(new Error(data.errorDescription || data.error || 'Sign-in cancelled'));
      } else {
        resolve({ code: data.code, verifier });
      }
    };

    window.addEventListener('message', onMessage);
    const closedTimer = window.setInterval(() => {
      if (!settled && popup.closed) {
        settled = true;
        cleanup();
        reject(new Error('Sign-in cancelled'));
      }
    }, 350);

    void generatePkcePair()
      .then((pair) => {
        if (settled) return;
        verifier = pair.verifier;
        popup.location.href = buildAuthUrl(pair.challenge, state);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          popup.close();
        } catch {
          // ignore
        }
        reject(err);
      });
  });
}
