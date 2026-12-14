// Lets an open exam page reload without a connection. A small service worker
// (public/exam-sw.js) keeps a copy of the app files this page already loaded
// and serves them only when the network fails, and only for exam pages
// (/quiz/take/...). API requests are never cached or answered by it.
export async function registerExamOfflineShell(): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  const base = import.meta.env.BASE_URL || '/';
  try {
    const registration = await navigator.serviceWorker.register(`${base}exam-sw.js`, { scope: base });
    const origin = window.location.origin;
    const urls = new Set<string>([window.location.pathname]);
    for (const entry of performance.getEntriesByType('resource')) {
      const url = new URL(entry.name, origin);
      if (url.origin === origin && url.pathname.startsWith(`${base}assets/`)) urls.add(url.pathname);
    }
    document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>('script[src], link[rel="stylesheet"][href], link[rel="modulepreload"][href]')
      .forEach((element) => {
        const raw = element instanceof HTMLScriptElement ? element.src : element.href;
        const url = new URL(raw, origin);
        if (url.origin === origin && url.pathname.startsWith(`${base}assets/`)) urls.add(url.pathname);
      });
    const message = { type: 'cache-exam-shell', page: window.location.pathname, urls: [...urls] };
    const worker = registration.active ?? (await navigator.serviceWorker.ready).active;
    worker?.postMessage(message);
  } catch {
    // Offline reload is a convenience: without it the exam still works and
    // answers are still kept on this device for the next time the page opens.
  }
}
