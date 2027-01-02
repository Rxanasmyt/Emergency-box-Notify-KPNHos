const CACHE_NAME = 'eb-notify-v3.3.6';
// Libraries and fonts never change under the same name. They live in their own
// cache, which a new version of the app does not throw away.
const LIB_CACHE = 'eb-lib-1';
const LIBS = ['./vendor/react-18.3.1.min.js','./vendor/react-dom-18.3.1.min.js','./vendor/firebase-app-10.12.2.js','./vendor/firebase-firestore-10.12.2.js','./vendor/firebase-auth-10.12.2.js','./vendor/jsqr.js','./fonts/fonts.css',...['thai','latin'].flatMap(s=>[400,500,600,700].map(w=>`./fonts/ibm-plex-sans-thai-${s}-${w}.woff2`))];
const PRECACHE_URLS = ['./index.html','./drug.html','./support.js','./manifest.json','./icons/icon-192.svg','./icons/icon-192.png','./icons/icon-512.svg','./icons/icon-192-maskable.svg','./icons/icon-512-maskable.svg','./firebase-init.js','./firebase-sync.js','./notify.js'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(PRECACHE_URLS.map(u => new Request(u, { cache: 'reload' })))).then(() => caches.open(LIB_CACHE)).then(c => Promise.all(LIBS.map(u => c.match(u).then(hit => hit || c.add(u))))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME && k !== LIB_CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  // Only the app's own files. An answer from another server (database, sign-in, GitHub)
  // must never come from a stored copy: the token check read "still works" from one.
  if (url.origin !== location.origin) return;
  // sw.js itself is polled by the page (new-version check) with cache-busting URLs — never cache it.
  if (url.pathname.endsWith('/sw.js')) return;
  if (/\/(vendor|fonts)\//.test(url.pathname)) { event.respondWith(cacheFirst(event.request, LIB_CACHE)); return; }
  // App code (our own .js files — firebase-sync.js, notify.js, support.js …) is
  // network-first: these were cache-first under a fixed CACHE_NAME, so a phone
  // that had visited once kept running the OLD firebase-sync.js against a NEW
  // index.html indefinitely (e.g. the login screen's live box status never
  // loaded because the cached firebase-sync.js had no startLoginBoxes). Large
  // vendored libs, fonts and images stay cache-first.
  if (/\.js$/i.test(url.pathname) && !url.pathname.includes('/vendor/')) { event.respondWith(networkFirst(event.request, { cache: 'no-cache' })); return; }
  // Dosing page: the one page that must open with no or very weak signal. One cached
  // copy serves every ?id=, and a stalled network is given up on after 3 seconds.
  if (url.pathname.endsWith('/drug.html')) { event.respondWith(drugPage(event.request)); return; }
  if (/\.(js|svg|css|png|jpg|woff2?|ttf)$/i.test(url.pathname)) { event.respondWith(cacheFirst(event.request)); return; }
  // The app is one page whatever the address says (?view=box, ?goto=…): one stored copy,
  // not a megabyte for every box and every LINE link, and always checked for a new version.
  if (/\/(index\.html)?$/.test(url.pathname)) { event.respondWith(networkFirst(event.request, { cache: 'no-cache' }, './index.html')); return; }
  event.respondWith(networkFirst(event.request));
});
// Hosting answers a file it does not have with the app page (200): that must not be kept
// as if it were the library or font.
async function cacheFirst(request, name) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try { const r = await fetch(request); if (r.ok && !(r.headers.get('content-type') || '').includes('text/html')) { const c = await caches.open(name || CACHE_NAME); c.put(request, r.clone()); } return r; } catch(e) { return offlineFallback(); }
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
let stalledAt = 0;
// A network that is connected but does not answer used to leave a white page for
// as long as it hung: after 4 seconds the copy on the device is used instead.
async function networkFirst(request, init, key = request) {
  // Only what belongs to this address: the app page used to be shown instead of the
  // manual or a drug's PDF whenever those were slow to come.
  const stored = async () => (await caches.match(key)) || null;
  let done = false;
  const net = fetch(request, init).then(async r => { done = true; if (r.status >= 500) { const s = await stored(); if (s) return s; } if (r.status === 200) { const c = r.clone(); caches.open(CACHE_NAME).then(x => x.put(key, c)).catch(() => {}); } return r; });
  net.catch(() => {});
  // the page has asked once and got no answer: its scripts need not wait as long again
  const slow = new Promise(ok => setTimeout(ok, Date.now() - stalledAt < 20000 ? 400 : 4000)).then(async () => { if (!done) stalledAt = Date.now(); return (await stored()) || net; });
  return Promise.race([net.catch(async e => { const r = await stored(); if (r) return r; throw e; }), slow]).catch(offlineFallback);
}
// a tap on an alert shown by the app: bring the open window forward, or open one
self.addEventListener('notificationclick', event => {
  const boxId = (event.notification.data || {}).boxId || '';
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const c = list.find(x => !/view=box|drug\.html|manual\.html/.test(x.url));
    if (c) { c.postMessage({ ebOpenBox: boxId }); return c.focus(); }
    return self.clients.openWindow('./?goto=box&boxId=' + encodeURIComponent(boxId));
  }));
});
function offlineFallback() {
  return new Response(`<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"><title>EB Notify - Offline</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#EDF2F7;color:#1A6FA3;text-align:center}</style></head><body><div><h1>EB Notify</h1><p>ไม่มีอินเทอร์เน็ต กรุณาเชื่อมต่อแล้วลองใหม่</p><button onclick="location.reload()">ลองใหม่</button></div></body></html>`,{status:503,headers:{'Content-Type':'text/html; charset=utf-8'}});
}
