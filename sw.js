const CACHE_NAME = 'eb-notify-v2.75.0';
const PRECACHE_URLS = ['./index.html','./drug.html','./support.js','./manifest.json','./icons/icon-192.svg','./icons/icon-512.svg','./icons/icon-192-maskable.svg','./icons/icon-512-maskable.svg','./firebase-init.js','./firebase-sync.js','./notify.js'];
const CDN_PATTERNS = ['fonts.gstatic.com','unpkg.com/react','unpkg.com/react-dom','cdnjs.cloudflare.com','gstatic.com/firebasejs'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(PRECACHE_URLS.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.hostname.includes('firestore.googleapis.com') || url.hostname.includes('firebaseio.com') || url.hostname.includes('identitytoolkit.googleapis.com') || url.hostname.includes('securetoken.googleapis.com')) return;
  // sw.js itself is polled by the page (new-version check) with cache-busting URLs — never cache it.
  if (url.origin === location.origin && url.pathname.endsWith('/sw.js')) return;
  const isCDN = CDN_PATTERNS.some(p => url.href.includes(p));
  if (isCDN) { event.respondWith(cacheFirst(event.request)); return; }
  // App code (our own .js files — firebase-sync.js, notify.js, support.js …) is
  // network-first: these were cache-first under a fixed CACHE_NAME, so a phone
  // that had visited once kept running the OLD firebase-sync.js against a NEW
  // index.html indefinitely (e.g. the login screen's live box status never
  // loaded because the cached firebase-sync.js had no startLoginBoxes). Large
  // vendored libs, fonts and images stay cache-first.
  if (url.origin === location.origin && /\.js$/i.test(url.pathname) && !url.pathname.includes('/vendor/')) { event.respondWith(networkFirst(event.request, { cache: 'no-cache' })); return; }
  // Dosing page: the one page that must open with no or very weak signal. One cached
  // copy serves every ?id=, and a stalled network is given up on after 3 seconds.
  if (url.origin === location.origin && url.pathname.endsWith('/drug.html')) { event.respondWith(drugPage(event.request)); return; }
  if (url.origin === location.origin && /\.(js|svg|css|png|jpg|woff2?|ttf)$/i.test(url.pathname)) { event.respondWith(cacheFirst(event.request)); return; }
  event.respondWith(networkFirst(event.request));
});
async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try { const r = await fetch(request); if (r.ok) { const c = await caches.open(CACHE_NAME); c.put(request, r.clone()); } return r; } catch(e) { return offlineFallback(); }
}
async function drugPage(request) {
  const c = await caches.open(CACHE_NAME), cached = await c.match('./drug.html');
  const net = fetch(request).then(r => { if (r.ok) c.put('./drug.html', r.clone()); return r; });
  net.catch(() => {});
  if (!cached) return net.catch(offlineFallback);
  return Promise.race([net.catch(() => cached), new Promise(ok => setTimeout(() => ok(cached), 3000))]).then(r => r.ok ? r : cached);
}
// `init` no-cache: ask the server whether our own .js changed. Without it the browser's
// HTTP cache could pair a new index.html with an hour-old firebase-sync.js.
async function networkFirst(request, init) {
  try { const r = await fetch(request, init); if (r.ok) { const c = await caches.open(CACHE_NAME); c.put(request, r.clone()); } return r; }
  catch { const cached = await caches.match(request); if (cached) return cached; if (request.headers.get('accept')?.includes('text/html')) { const i = await caches.match('./index.html'); if (i) return i; } return offlineFallback(); }
}
function offlineFallback() {
  return new Response(`<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"><title>EB Notify - Offline</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#EDF2F7;color:#1A6FA3;text-align:center}</style></head><body><div><h1>EB Notify</h1><p>ไม่มีอินเทอร์เน็ต กรุณาเชื่อมต่อแล้วลองใหม่</p><button onclick="location.reload()">ลองใหม่</button></div></body></html>`,{status:503,headers:{'Content-Type':'text/html; charset=utf-8'}});
}
