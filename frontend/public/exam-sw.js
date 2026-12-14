/* EraEdu exam offline shell.
 * Serves the app's own files for exam pages (/quiz/take/...) only when the
 * network fails, so an exam can be reopened after a refresh or browser
 * restart without a connection. It never caches or answers /api requests:
 * answers and timing always come from the server or from the page's own
 * IndexedDB copy. Online, every navigation goes to the network first.
 */
const CACHE = 'eraedu-exam-shell-v1';
const BASE = new URL(self.registration.scope).pathname;
const SHELL_KEY = `${BASE}__exam_shell__`;
const isExamPage = (path) => path.startsWith(`${BASE}quiz/take/`);
const isCacheableAsset = (path) => path.startsWith(`${BASE}assets/`) || path.startsWith(`${BASE}models/`);

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('eraedu-exam-shell-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'cache-exam-shell' || !Array.isArray(data.urls) || typeof data.page !== 'string') return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const keep = new Set([new URL(SHELL_KEY, self.location.origin).href]);
    const page = new URL(data.page, self.location.origin);
    if (page.origin === self.location.origin && isExamPage(page.pathname)) {
      try {
        const response = await fetch(page.href, { credentials: 'same-origin', cache: 'no-cache' });
        if (response.ok) await cache.put(SHELL_KEY, response);
      } catch { /* offline right now; keep the previous shell */ }
    }
    for (const raw of data.urls.slice(0, 300)) {
      const url = new URL(String(raw), self.location.origin);
      if (url.origin !== self.location.origin || !isCacheableAsset(url.pathname)) continue;
      keep.add(url.href);
      if (await cache.match(url.href, { ignoreVary: true })) continue;
      try {
        const response = await fetch(url.href, { credentials: 'same-origin' });
        if (response.ok) await cache.put(url.href, response);
      } catch { /* try again next time */ }
    }
    // Drop files from older deployments; models stay for camera monitoring.
    for (const request of await cache.keys()) {
      const path = new URL(request.url).pathname;
      if (!keep.has(request.url) && path.startsWith(`${BASE}assets/`)) await cache.delete(request);
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith(`${BASE}api/`)) return;

  if (request.mode === 'navigate') {
    if (!isExamPage(url.pathname)) return;
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(SHELL_KEY, copy)));
        }
        return response;
      } catch (error) {
        const cached = await caches.match(SHELL_KEY, { ignoreVary: true });
        if (cached) return cached;
        throw error;
      }
    })());
    return;
  }

  if (isCacheableAsset(url.pathname)) {
    // Content-hashed files never change, so a cached copy is always correct.
    event.respondWith((async () => {
      // Module scripts carry an Origin header the cached copy may not have;
      // the files are content-hashed, so ignoring Vary is safe here.
      const cached = await caches.match(request, { ignoreVary: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)));
      }
      return response;
    })());
  }
});
