// Always gets the newest Beam when there is internet, and opens from the saved copy when there isn't.
const NAME = 'beam-site';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith((async () => {
    const box = await caches.open(NAME);
    try {
      const r = await fetch(e.request.url, { cache: 'no-cache', signal: AbortSignal.timeout(6000) });
      if (r.ok) await box.put(e.request.url.split(/[?#]/)[0], r.clone());
      return r;
    } catch (err) { const old = await box.match(e.request.url.split(/[?#]/)[0]); if (old) return old; throw err; }
  })());
});
