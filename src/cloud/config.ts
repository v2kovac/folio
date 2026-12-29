// Public client-side OAuth / Picker identifiers (no client secrets).
// Values can be baked in or overridden via Vite env vars at build time.
export const CLOUD_CONFIG = {
  googleClientId: (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) || '',
  googleApiKey: (import.meta.env.VITE_GOOGLE_API_KEY as string | undefined) || '',
  googleAppId: (import.meta.env.VITE_GOOGLE_APP_ID as string | undefined) || '',
  dropboxAppKey: (import.meta.env.VITE_DROPBOX_APP_KEY as string | undefined) || '',
  onedriveClientId: (import.meta.env.VITE_ONEDRIVE_CLIENT_ID as string | undefined) || '',
};

export function getOAuthRedirectUri(): string {
  return `${window.location.origin}${window.location.pathname}`;
}
