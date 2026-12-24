// Sürüm her yayında artırılmalı: eski önbellek bu sayede temizlenir.
const CACHE_PREFIX = 'hesap-app-';
const CACHE_NAME = CACHE_PREFIX + 'v2.1';
const ASSETS = [
  './index.html',
  './styles.css',
  './sync.js',
  './manifest.json',
  './logo.png',
  './vendor/firebase.js',
  './vendor/jspdf.umd.min.js',
  './vendor/jspdf.plugin.autotable.min.js',
  './vendor/inter-latin-wght-normal.woff2',
  './vendor/inter-latin-ext-wght-normal.woff2'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  // Aynı alan adındaki başka uygulamaların önbelleğine dokunmamak için yalnızca kendi önekimiz silinir.
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// Önce ağ, bağlantı yoksa önbellek: yeni sürüm yayınlandığında kullanıcı eskisinde takılı kalmaz.
self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(request);
      if (response.ok) e.waitUntil(cache.put(request, response.clone()));
      return response;
    } catch (err) {
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      if (request.mode === 'navigate') return cache.match('./index.html');
      throw err;
    }
  })());
});
