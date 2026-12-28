const CACHE_NAME = 'folio-v70';
const ASSET_CACHE = 'folio-assets-v1';
const NAV_CACHE_KEY = './index.html';
const NAV_TIMEOUT_MS = 300;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(['./', NAV_CACHE_KEY, './icon.svg', './manifest.webmanifest', './sample.pdf']).catch(() => {})
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== ASSET_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.cache === 'no-store') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Network-first with short timeout fallback to cached index.html (normalized so /?doc=<id> hits cache too)
  if (req.mode === 'navigate' || req.destination === 'document') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(NAV_CACHE_KEY);
        const network = fetch(req).then((res) => {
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

  // Immutable Vite content-hashed assets (including 4.6MB pdfium.wasm): persist across app updates in ASSET_CACHE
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
