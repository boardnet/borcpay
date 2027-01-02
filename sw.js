// Sürüm her yayında artırılmalı: eski önbellek bu sayede temizlenir.
const CACHE_PREFIX = 'hesap-app-';
const CACHE_NAME = CACHE_PREFIX + 'v2.4';
const ASSETS = [
  './index.html',
  './styles.css',
  './sync.js',
  './manifest.json',
  './icons/bp-192.png',
  './icons/yilbasi-2027-192.png',
  './vendor/firebase.js?v=13.5.1',
  './vendor/qrcode.js',
  './vendor/jspdf.umd.min.js',
  './vendor/jspdf.plugin.autotable.min.js',
  './vendor/inter-turkish-wght-normal.woff2',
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
      // Sayfa isteği, bu betiğin uyanması beklenmeden gönderilir.
      .then(() => self.registration.navigationPreload && self.registration.navigationPreload.enable())
      .then(() => self.clients.claim())
  );
});

// Sayfa, stil ve uygulama kodu: önce ağ, bağlantı yoksa önbellek. Yeni sürüm yayınlandığında kullanıcı eskisinde takılı kalmaz.
// vendor/: önce önbellek. Bu dosyalar büyüktür ve içerikleri değişirse adresleri de (?v=) değişir.
self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  if (request.url.endsWith('?kontrol')) return; // Yeni sürüm yoklaması (index.html) çevrimdışı kopyaya yazılmaz.

  e.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (request.url.includes('/vendor/')) {
      const stored = await cache.match(request);
      if (stored) return stored;
    }
    try {
      const response = (await e.preloadResponse) || await fetch(request);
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
