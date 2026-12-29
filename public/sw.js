/* Fitness AI — Offline Service Worker */
const CACHE_NAME = "ai-fitness-trainer-__CACHE_VERSION__";
const PRECACHE_URLS = __PRECACHE_MANIFEST__;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        PRECACHE_URLS.map((url) =>
          fetch(new Request(url, { cache: "reload" })).then((response) => {
            if (!response.ok) {
              throw new Error(`Precache failed for ${url}: ${response.status}`);
            }
            return cache.put(url, response);
          })
        )
      )
    )
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("ai-fitness-trainer-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Standalone legal pages must never replace the cached app shell.
  if (request.mode === "navigate") {
    const scope = self.registration.scope;
    const legalUrls = ["./privacy.html", "./terms.html"].map(
      (page) => new URL(page, scope).href
    );
    const pageUrl = url.origin + url.pathname;
    if (legalUrls.includes(pageUrl)) {
      event.respondWith(
        (async () => {
          const cache = await caches.open(CACHE_NAME);
          try {
            const response = await fetch(new Request(request.url, { cache: "no-cache" }));
            if (response && response.status === 200 && response.type === "basic") {
              await cache.put(pageUrl, response.clone());
            }
            return response;
          } catch (error) {
            const cached = await cache.match(pageUrl);
            if (cached) return cached;
            throw error;
          }
        })()
      );
      return;
    }
  }

  // Network-first (bypassing HTTP cache) for navigations so index.html always
  // matches the deployed hashed JS/CSS bundle; falls back to SW cache offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(new Request(request.url, { cache: "no-cache" }))
        .then((response) => {
          if (response && response.status === 200 && response.type === "basic") {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./index.html", copy));
          }
          return response;
        })
        .catch(() =>
          caches.match("./index.html").then((cached) => cached || caches.match("./"))
        )
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(request).then((response) => {
        if (response && response.status === 200 && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
