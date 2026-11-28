const MAX_BYTES = 32 * 1024 * 1024
const MAX_PIXELS = 40_000_000
const CACHE_SIZE = 256
const MAX_PENDING = 48
const IMAGE_EXTENSION = /\.(?:avif|gif|jpe?g|png|webp)$/i

export function hasShareThumbnail(name: string, size: number): boolean {
  return size > 0 && size <= MAX_BYTES && IMAGE_EXTENSION.test(name)
}

export function thumbnailVersion(hash: string): string {
  return "webp-1-" + hash
}

export type ThumbnailNode = { kind: string; name: string; size: number; blob_hash: string | null }

export function thumbnailHref(url: string, node: ThumbnailNode): string | null {
  if (node.kind !== "file" || !node.blob_hash || !hasShareThumbnail(node.name, node.size)) return null
  return url + (url.includes("?") ? "&" : "?") + "v=" + thumbnailVersion(node.blob_hash)
}

// sharp is a native dependency. It is optional on purpose: the app must boot from a
// bare checkout (and in CI) without it, in which case share links simply fall back
// to the client-side thumbnails the main app already uses.
type SharpFactory = (input: string, options?: any) => any
let sharpFactory: SharpFactory | null = null
let sharpState: "unknown" | "ready" | "missing" = "unknown"

async function loadSharp(): Promise<SharpFactory | null> {
  if (sharpState === "ready") return sharpFactory
  if (sharpState === "missing") return null
  try {
    const mod: any = await import("sharp")
    const factory = (mod?.default ?? mod) as any
    // Only raster loaders are needed, even if a file has a misleading extension.
    factory.block({ operation: ["VipsForeignLoad"] })
    factory.unblock({
      operation: ["VipsForeignLoadHeifFile", "VipsForeignLoadNsgifFile", "VipsForeignLoadGifFile",
        "VipsForeignLoadJpegFile", "VipsForeignLoadPngFile", "VipsForeignLoadWebpFile"],
    })
    factory.cache(false)
    factory.concurrency(1)
    sharpFactory = factory
    sharpState = "ready"
    return factory
  } catch (err: any) {
    sharpState = "missing"
    console.warn("[thumbnail] sharp unavailable, share thumbnails disabled:", err?.message)
    return null
  }
}

const cache = new Map<string, Buffer | null>()
const pending = new Map<string, Promise<Buffer | null>>()
let queue: Promise<unknown> = Promise.resolve()

export async function shareThumbnail(file: string, hash: string): Promise<Buffer | null> {
  const cached = cache.get(hash)
  if (cached !== undefined) {
    cache.delete(hash)
    cache.set(hash, cached)
    return cached
  }
  const existing = pending.get(hash)
  if (existing) return existing
  if (pending.size >= MAX_PENDING) return null

  const job = queue.then(async () => {
    try {
      const sharp = await loadSharp()
      if (!sharp) return null
      const image = await sharp(file, { autoOrient: true, limitInputPixels: MAX_PIXELS })
        .resize(192, 192, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 76 })
        .timeout({ seconds: 5 })
        .toBuffer()
      cache.set(hash, image)
      return image
    } catch {
      cache.set(hash, null)
      return null
    } finally {
      pending.delete(hash)
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
    }
  })
  pending.set(hash, job)
  queue = job
  return job
}
