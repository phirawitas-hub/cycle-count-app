const CACHE_NAME = 'cycle-count-pwa-v290';

const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(APP_SHELL);
    })
  );

  // Keep an active counting page on its current worker. The new worker takes
  // over after old clients close; it never clears IndexedDB pending work.
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys
          .filter(key => key.startsWith('cycle-count-pwa-') && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      );
    })
  );

  // Do not claim an already-open counting page during a release.
});

self.addEventListener('fetch', event => {
  const request = event.request;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (
    url.origin !== location.origin ||
    url.hostname.includes('supabase') ||
    url.pathname.includes('/rest/v1/')
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;
    event.respondWith(
      fetch(request, controller ? { signal: controller.signal } : undefined)
        .then(response => {
          if (timeoutId) clearTimeout(timeoutId);
          if (response && response.ok) {
            const copy = response.clone();

            caches.open(CACHE_NAME).then(cache => {
              cache.put(request, copy);
            }).catch(() => {});
          }

          return response;
        })
        .catch(() => {
          if (timeoutId) clearTimeout(timeoutId);
          return caches.match('./index.html');
        })
    );

    return;
  }

  event.respondWith(
    caches.match(request).then(cached => {
      return cached || fetch(request);
    })
  );
});
