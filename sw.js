/**
 * Offline support.
 *   Pages, scripts, styles: network first, so an update is never held back; the saved copy is the fallback.
 *   Dictionary, fonts, images: saved copy first, refreshed quietly in the background.
 */
const CACHE = 'saebyok-1';
const SHELL = ['./', 'app.css', 'engine.js', 'app.js', 'manifest.json', 'img/brush.webp', 'img/favicon-32x32.png', 'img/android-chrome-192x192.png',
  'fonts/PIC-HwanGothic-Light-KP-97KPS.woff2', 'fonts/PIC-HwanGothic-Black-KP-97KPS.woff2'];
const DATA = ['data/dict.txt', 'data/gloss.txt', 'news.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(async c => { await c.addAll(SHELL); await Promise.all(DATA.map(u => c.add(u).catch(() => {}))); }).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('saebyok-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const keep = async (req, res) => { if (res.ok) { const c = await caches.open(CACHE); await c.put(req, res); } };

async function networkFirst(req) {
  try {
    const res = await fetch(req, { cache: 'no-cache', signal: AbortSignal.timeout(4000) });
    if (res.ok) await keep(req, res.clone());
    return res;
  } catch {
    const hit = (await caches.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' && (await caches.match('./')));
    return hit || Response.error();
  }
}
async function savedFirst(e) {
  const hit = await caches.match(e.request);
  const fresh = fetch(e.request.url, { cache: 'no-cache', mode: 'cors', credentials: 'same-origin' });
  if (hit) { e.waitUntil(fresh.then(r => keep(e.request, r)).catch(() => {})); return hit; }
  const res = await fresh;
  e.waitUntil(keep(e.request, res.clone()));
  return res;
}
self.addEventListener('fetch', e => {
  const { request: r } = e, u = new URL(r.url);
  if (r.method !== 'GET') return;
  const here = u.origin === location.origin;
  if (here && /\/(data|fonts|img)\//.test(u.pathname)) e.respondWith(savedFirst(e));
  else if (here) e.respondWith(networkFirst(r));
  else if (/^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) e.respondWith(savedFirst(e));
});
