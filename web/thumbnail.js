const MAX_ENTRIES = 256
const MAX_BYTES = 128 * 1024
const MAX_AGE = 7 * 24 * 60 * 60 * 1000
let database

function openCache() {
  database ??= new Promise((resolve) => {
    const request = indexedDB.open("drivesend-raster-thumbnails", 1)
    request.onupgradeneeded = () => {
      const images = request.result.createObjectStore("images", { keyPath: "url" })
      images.createIndex("saved", "saved")
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = request.onblocked = () => resolve(null)
  }).catch(() => null)
  return database
}

async function readCache(url) {
  const db = await openCache()
  if (!db) return null
  return new Promise((resolve) => {
    const request = db.transaction("images").objectStore("images").get(url)
    request.onsuccess = () => {
      const entry = request.result
      resolve(entry && Date.now() - entry.saved < MAX_AGE ? entry.blob : null)
    }
    request.onerror = () => resolve(null)
  }).catch(() => null)
}

async function writeCache(url, blob) {
  const db = await openCache()
  if (!db || blob.size > MAX_BYTES) return
  try {
    const images = db.transaction("images", "readwrite").objectStore("images")
    images.put({ url, blob, saved: Date.now() })
    const count = images.count()
    count.onsuccess = () => {
      let excess = count.result - MAX_ENTRIES
      if (excess <= 0) return
      const oldest = images.index("saved").openCursor()
      oldest.onsuccess = () => {
        const cursor = oldest.result
        if (!cursor || excess <= 0) return
        cursor.delete()
        excess--
        cursor.continue()
      }
    }
  } catch { /* The thumbnail can still be displayed when storage is unavailable. */ }
}

async function load(img) {
  const url = new URL(img.dataset.thumbnail, location.href).href
  try {
    // The listing supplies a versioned URL only after the server authorizes access.
    let blob = await readCache(url)
    if (!blob) {
      const response = await fetch(url)
      if (!response.ok || response.headers.get("content-type") !== "image/webp") throw new Error("缩略图不可用")
      blob = await response.blob()
      void writeCache(url, blob)
    }
    if (!img.isConnected) return
    const objectUrl = URL.createObjectURL(blob)
    const release = () => URL.revokeObjectURL(objectUrl)
    img.addEventListener("load", release, { once: true })
    img.addEventListener("error", release, { once: true })
    img.src = objectUrl
  } catch {
    img.hidden = true
  }
}

const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue
    observer.unobserve(entry.target)
    void load(entry.target)
  }
}, { rootMargin: "160px" })

export function attachThumbnail(img) {
  img.addEventListener("error", () => { img.hidden = true }, { once: true })
  if (observer) observer.observe(img)
  else void load(img)
}
