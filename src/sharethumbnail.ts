import sharp from "sharp"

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

// Only these raster loaders are needed, even if a file has a misleading extension.
sharp.block({ operation: ["VipsForeignLoad"] })
sharp.unblock({
  operation: ["VipsForeignLoadHeifFile", "VipsForeignLoadNsgifFile", "VipsForeignLoadGifFile",
    "VipsForeignLoadJpegFile", "VipsForeignLoadPngFile", "VipsForeignLoadWebpFile"],
})
sharp.cache(false)
sharp.concurrency(1)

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
