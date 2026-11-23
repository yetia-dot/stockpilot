/* StockPilot service worker.
 *
 * - App files (same origin): network first, falling back to the saved copy
 *   when offline, so a version you deploy shows up as soon as a device is
 *   online again.
 * - The two big on-demand libraries (scanner, Excel writer) are pre-cached
 *   during install, so Excel export and scanning keep working offline.
 * - Supabase requests (database / sign-in) are never cached: stale stock
 *   numbers or stale permissions would be dangerous. The app's own
 *   IndexedDB cache handles offline reads instead.
 */
const VERSION = 'stockpilot-v3';

// Everything needed to open the app offline.
const SHELL = [
  './', 'index.html', 'styles.css', 'config.js',
  'lib/format.js', 'app.js', 'reports.js', 'admin.js',
  'vendor/supabase.js',
  'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'
];

// Loaded on demand by the app, pre-cached here so that "offline" does not
// mean "no Excel export" or "no scanner".
const ON_DEMAND = ['vendor/zxing.min.js', 'vendor/xlsx.mini.min.js'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // Add one at a time: addAll fails as a unit, and one missing icon should
    // not leave the whole app uncached.
    await Promise.all(SHELL.map(u => cache.add(u).catch(() => { /* retried at runtime */ })));
    await Promise.all(ON_DEMAND.map(u => cache.add(u).catch(() => { /* retried at runtime */ })));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;   // Supabase etc: straight to the network

  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    } catch {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
      return Response.error();
    }
  })());
});
