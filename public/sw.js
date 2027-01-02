const CACHE_NAME = 'folio-v108';
const ASSET_CACHE = 'folio-assets-v1';
const WASM_CACHE = 'folio-wasm-2.15.1';
const SHARE_CACHE = 'folio-share-target';
const NAV_CACHE_KEY = './index.html';
const NAV_TIMEOUT_MS = 1200;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Bypass browser HTTP cache (GitHub Pages max-age=600) so new SW always caches the genuinely fresh index.html
      await Promise.allSettled([
        fetch(new Request(NAV_CACHE_KEY, { cache: 'reload' })).then((res) => {
          if (res && res.status === 200) return cache.put(NAV_CACHE_KEY, res);
        }),
        cache.addAll(['./icon.svg', './manifest.webmanifest', './sample.pdf']),
      ]);
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== ASSET_CACHE && k !== WASM_CACHE && k !== SHARE_CACHE)
          .map((k) => caches.delete(k)),
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Android Web Share Target: receive shared PDF POST, stash in Cache Storage, redirect to ?shared=1
  if (req.method === 'POST' && url.searchParams.get('share-target') === '1') {
    event.respondWith(
      (async () => {
        try {
          const formData = await req.formData();
          const file = formData.get('pdf');
          if (file && typeof file !== 'string') {
            const cache = await caches.open(SHARE_CACHE);
            const buf = await file.arrayBuffer();
            await cache.put(
              '/__shared-pdf',
              new Response(buf, {
                headers: {
                  'Content-Type': 'application/pdf',
                  'X-Folio-Filename': encodeURIComponent(file.name || 'shared.pdf'),
                },
              }),
            );
            return Response.redirect('./?shared=1', 303);
          }
        } catch {
          // fall through to home
        }
        return Response.redirect('./', 303);
      })(),
    );
    return;
  }

  if (req.method !== 'GET' || req.cache === 'no-store') return;

  // Network-first with short timeout fallback to cached index.html (normalized so /?doc=<id> hits cache too)
  if (req.mode === 'navigate' || req.destination === 'document') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(NAV_CACHE_KEY);
        // Revalidate against server ETag so browser HTTP cache never hands back a stale pre-deploy index.html on reload
        const network = fetch(new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' })).then((res) => {
          if (res && res.status === 200) {
            cache.put(NAV_CACHE_KEY, res.clone());
          }
          return res;
        });

        if (!cached) {
          return network;
        }

        // If network is fast, serve fresh HTML; if network stalls (>700ms) or fails, return cached shell immediately
        return new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve(cached);
            }
          }, NAV_TIMEOUT_MS);

          network
            .then((res) => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(res);
              }
            })
            .catch(() => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(cached);
              }
            });
        });
      })
    );
    return;
  }

  // Versioned 4.65MB PDFium WASM binary: strict cache-first, persists across app deploys with zero background refetch
  if (url.pathname.endsWith('/pdfium.wasm')) {
    event.respondWith(
      caches.open(WASM_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.status === 200 && res.type === 'basic') {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Immutable Vite content-hashed assets (JS/CSS): persist across app updates in ASSET_CACHE
  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      caches.open(ASSET_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.status === 200 && res.type === 'basic') {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Static sample PDF: pure cache-first in versioned shell cache
  if (url.pathname.endsWith('/sample.pdf')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  // Other unhashed static files (icons, manifest): cache-first with background refresh
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
