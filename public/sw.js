/* EvoList service worker: app shell offline. */
const V = 'evolist-v17', SHELL = ['/', '/manifest.webmanifest', '/icon.svg', '/evolyric.js', '/vendor/supabase.js'];
async function clean(r) { return r.redirected ? new Response(await r.blob(), { status: r.status, statusText: r.statusText, headers: r.headers }) : r; }
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(V);
    try {
      const net = await clean(await fetch(r));
      if (net.ok) c.put(r.mode === 'navigate' ? '/' : r, net.clone());
      return net;
    } catch (err) {
      return (await c.match(r, { ignoreSearch: true })) || (r.mode === 'navigate' && await c.match('/')) || Response.error();
    }
  })());
});
