const CACHE_NAME = 'tiktok-live-overlay-pwa-15';

self.addEventListener('install', (event) => {
  event.waitUntil(
    fetch('/__overlays.json', { cache: 'no-store' })
      .then((response) => {
        if (!response.ok) throw new Error('No se pudieron cargar las plantillas');
        return response.json();
      })
      .then((templates) => caches.open(CACHE_NAME).then((cache) => cache.addAll([
        '/__overlays.json',
        '/',
        '/overlay-client.js',
        '/overlay-chrome.js',
        '/overlay-audio-unlock.js',
        '/manifest.webmanifest',
        '/icons/icon-192.png',
        '/icons/icon-512.png',
        ...templates.map((slug) => `/${encodeURIComponent(slug)}/`),
      ])))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  const isPwaAsset = url.pathname === '/manifest.webmanifest'
    || url.pathname === '/overlay-client.js'
    || url.pathname === '/overlay-chrome.js'
    || url.pathname === '/overlay-audio-unlock.js'
    || url.pathname === '/__overlays.json'
    || url.pathname.startsWith('/icons/');

  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/socket.io/')) {
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const key = new Request(`${url.origin}${url.pathname}`);

    if (url.pathname === '/__overlays.json') {
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(key, response.clone());
        return response;
      } catch (error) {
        const cached = await cache.match(key);
        if (cached) return cached;
        throw error;
      }
    }

    if (request.mode !== 'navigate' || isPwaAsset) {
      const cached = await cache.match(key);
      if (cached) return cached;
    }

    try {
      const response = await fetch(request);
      if (response.ok && (isPwaAsset || response.headers.get('X-Overlay-Template') === 'true')) {
        await cache.put(key, response.clone());
      }
      return response;
    } catch (error) {
      const cached = await cache.match(key);
      if (cached) return cached;
      if (request.mode === 'navigate' && url.pathname === '/') {
        const root = await cache.match(`${url.origin}/`);
        if (root) return root;
        const catalog = await cache.match('/__overlays.json');
        const templates = catalog ? await catalog.json() : [];
        const fallback = templates.length ? await cache.match(`/${templates[0]}/`) : null;
        if (fallback) return fallback;
      }
      throw error;
    }
  })());
});
