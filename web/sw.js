// Only static assets are cached. Anything under /api, share links and the viewer are
// always fetched from the network, so a cached shell can never show stale data.
const CACHE = "drivesend-static-v1"
const STATIC = /\.(css|js|png|svg|webmanifest|woff2?)$/i

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener("fetch", (event) => {
  const request = event.request
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return

  // Navigation: prefer the network so a deploy is picked up, fall back to the shell.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() => caches.match(self.registration.scope).then((hit) => hit || caches.match(request)))
    )
    return
  }

  if (!STATIC.test(url.pathname)) return
  event.respondWith(
    caches.match(request).then((hit) => {
      if (hit) return hit
      return fetch(request).then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put(request, copy))
        }
        return response
      })
    })
  )
})
