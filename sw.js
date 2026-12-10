// ゆーどーる Web 版 Service Worker
// 同じ配信元のファイルは「ネット優先・失敗したらキャッシュ」。更新はすぐ反映され、
// 圏外でも起動できる（YouTube の再生自体はネットが必要）。models/ は IndexedDB に
// 取り込まれるのでここではキャッシュしない。
const CACHE = 'youdoll-web-db3a3997b2';
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('youdoll-web-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/models/')) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res && res.ok && res.status === 200) { const c = await caches.open(CACHE); c.put(req, res.clone()); }
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') { const idx = await caches.match('./index.html') || await caches.match('./'); if (idx) return idx; }
      throw err;
    }
  })());
});
