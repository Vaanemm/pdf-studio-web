/* Service Worker for PDF Studio iPad PWA — caches app shell offline while skipping Google APIs. */

const CACHE_NAME = "pdf-studio-shell-v1";
const PRECACHE = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./web/host.mjs",
  "./web/gdrive.mjs",
  "./web/storage.mjs",
  "./web/pdf-engine.mjs",
  "./web/web.css",
  "./resources/pdf.js/web/viewer.css",
  "./resources/pdf.js/build/pdf.mjs",
  "./resources/pdf.js/build/pdf.worker.mjs",
  "./resources/viewer/viewer.css",
  "./resources/viewer/shell.css",
  "./resources/viewer/main.mjs",
  "./resources/viewer/shell.mjs",
  "./resources/viewer/core.mjs",
  "./resources/viewer/annotations.mjs",
  "./resources/viewer/geometry.mjs",
  "./resources/viewer/layers.mjs",
  "./resources/viewer/pointer.mjs",
  "./resources/viewer/selection.mjs",
  "./resources/viewer/pencil.mjs",
  "./resources/viewer/toolbar.mjs",
  "./resources/viewer/tools.mjs",
  "./resources/viewer/commands.mjs",
  "./resources/viewer/card.mjs",
  "./resources/viewer/insert.mjs",
  "./resources/viewer/richtext.mjs",
  "./resources/viewer/markdown.mjs",
  "./resources/viewer/sidebar.mjs",
  "./resources/viewer/copilot.mjs",
  "./resources/viewer/ui.mjs",
  "./resources/media/icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Never intercept Google Drive API or OAuth requests.
  if (
    url.origin !== self.location.origin ||
    url.hostname.endsWith("googleapis.com") ||
    url.hostname.endsWith("google.com")
  ) {
    return;
  }
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) {
        // Refresh in background so updates arrive seamlessly.
        fetch(request)
          .then((resp) => {
            if (resp && resp.ok) {
              caches.open(CACHE_NAME).then((cache) => cache.put(request, resp.clone()));
            }
          })
          .catch(() => undefined);
        return cached;
      }
      return fetch(request).then((resp) => {
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return resp;
      });
    }),
  );
});
