// Public client-side OAuth / Picker identifiers (no client secrets).
// Locked by Google Cloud Console to https://folio.serbdev.com (+ local dev origins)
// and non-sensitive drive.file scope so each visitor only accesses their own picked files.
export const CLOUD_CONFIG = {
  googleClientId:
    (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ||
    '991044788785-o962mp7n7onmisklmio74om7f1utupv5.apps.googleusercontent.com',
  googleApiKey:
    (import.meta.env.VITE_GOOGLE_API_KEY as string | undefined) ||
    'AIzaSyDK1CC6q5s_-1vlqDCVJa1Q1QuiJdyzZmE',
  googleAppId:
    (import.meta.env.VITE_GOOGLE_APP_ID as string | undefined) ||
    '991044788785',
  dropboxAppKey:
    (import.meta.env.VITE_DROPBOX_APP_KEY as string | undefined) || 'n38uyk7mnb7oa46',
  onedriveClientId:
    (import.meta.env.VITE_ONEDRIVE_CLIENT_ID as string | undefined) ||
    'c0092c3b-66d8-4dc2-a89e-e5135dbbff95',
};

export function getOAuthRedirectUri(): string {
  return `${window.location.origin}${window.location.pathname}`;
}
