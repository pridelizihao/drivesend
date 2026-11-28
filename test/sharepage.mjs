import { authHeaders } from "./_auth.mjs"
import { inflateRawSync } from "node:zlib"
import { deflateSync } from "node:zlib"
// sharp is optional everywhere: the thumbnail assertions only run when it exists.
let sharp = null
try { sharp = (await import("sharp")).default } catch { sharp = null }

function makePng(width, height, rgb) {
  const crcTable = (() => {
    const t = new Uint32Array(256)
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0 }
    return t
  })()
  const crc = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8) } return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, "ascii"), data])
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const off = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = rgb[0]
      raw[off + 2 + x * 3] = rgb[1]
      raw[off + 3 + x * 3] = rgb[2]
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}
const BASE = process.env.BASE
const ORIGIN = new URL(BASE).origin
const AUTH = await authHeaders(BASE)
let pass = 0, fail = 0
const check = (n, ok, extra) => { if (ok) { pass++; console.log("PASS", n) } else { fail++; console.log("FAIL", n, JSON.stringify(extra ?? "").slice(0, 200)) } }
const j = async (p, init) => {
  const o = Object.assign({}, init || {}); o.headers = Object.assign({}, AUTH, (init && init.headers) || {})
  const res = await fetch(BASE + p, o); const t = await res.text()
  let d; try { d = JSON.parse(t) } catch { d = t }
  return { status: res.status, data: d }
}
async function upload(name, buf, parentId) {
  const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name, size: buf.length, hash: null, parentId: parentId || null }) })
  await fetch(BASE + "/api/upload/" + init.data.uploadId + "?offset=0", { method: "PUT", body: buf, headers: AUTH })
  const done = await j("/api/upload/" + init.data.uploadId + "/complete", { method: "POST", body: "{}" })
  return done.data.nodeId
}
const tag = Date.now()

// --- file share: image preview ---
const png = sharp
  ? await sharp({ create: { width: 640, height: 480, channels: 3, background: "#357acc" } }).png().toBuffer()
  : makePng(640, 480, [0x35, 0x7a, 0xcc])
if (!sharp) console.log("NOTE sharp is not installed; server thumbnail assertions will be skipped")
const imgId = await upload("预览图-" + tag + ".png", png)
const share = await j("/api/shares", { method: "POST", body: JSON.stringify({ nodeId: imgId, ttlHours: 24 }) })
check("file share created", share.status === 200 && !!share.data.token, share.data)
const token = share.data.token

const page = await fetch(BASE + "/s/" + token)
const html = await page.text()
check("share page renders", page.status === 200, page.status)
check("image preview embedded", html.includes("p=" + imgId) && html.includes("inline=1") && html.includes("<img"), html.slice(0, 120))
check("download button present", html.includes("/download?p=" + imgId), "missing")
check("expiry shown", html.includes("有效期至"), "missing")

const inline = await fetch(BASE + "/s/" + token + "/download?p=" + imgId + "&inline=1")
check("inline serves image", inline.status === 200 && (inline.headers.get("content-disposition") || "").startsWith("inline"), inline.headers.get("content-disposition"))
await inline.arrayBuffer()
const attach = await fetch(BASE + "/s/" + token + "/download?p=" + imgId)
check("plain download is attachment", (attach.headers.get("content-disposition") || "").startsWith("attachment"), attach.headers.get("content-disposition"))
await attach.arrayBuffer()
const shareList = await j("/api/shares")
const listed = shareList.data.items.find((item) => item.token === token)
check("only attachment counts as a download", listed.downloads === 1, listed.downloads)
check("image share metadata includes a versioned thumbnail URL", listed.thumbnail.startsWith(listed.url + "/thumbnail?v=webp-1-"), listed.thumbnail)

// --- html never renders inline (same-origin XSS guard) ---
const evilId = await upload("evil-" + tag + ".html", Buffer.from("<script>alert(1)</script>"))
const evilShare = await j("/api/shares", { method: "POST", body: JSON.stringify({ nodeId: evilId, ttlHours: 1 }) })
const evil = await fetch(BASE + "/s/" + evilShare.data.token + "/download?p=" + evilId + "&inline=1")
check("html forced to download", (evil.headers.get("content-disposition") || "").startsWith("attachment"), evil.headers.get("content-disposition"))
await evil.arrayBuffer()

// --- folder share ---
const folder = await j("/api/folders", { method: "POST", body: JSON.stringify({ name: "资料-" + tag }) })
const sub = await j("/api/folders", { method: "POST", body: JSON.stringify({ name: "子目录", parentId: folder.data.id }) })
const innerId = await upload("内部.txt", Buffer.from("hello inner"), sub.data.id)
const topId = await upload("顶层.txt", Buffer.from("hello top"), folder.data.id)
const firstImage = await upload("01-photo.png", png, folder.data.id)
const secondImage = await upload("02-photo.png", png, folder.data.id)

const folderShare = await j("/api/shares", { method: "POST", body: JSON.stringify({ nodeId: folder.data.id, ttlHours: 24 }) })
check("folder share created", folderShare.status === 200 && !!folderShare.data.token, folderShare.data)
const ftoken = folderShare.data.token

const folderPage = await (await fetch(BASE + "/s/" + ftoken)).text()
check("folder page lists children", folderPage.includes("顶层.txt") && folderPage.includes("子目录"), folderPage.slice(0, 200))
check("folder page offers zip", folderPage.includes("打包下载"), "missing")
check("folder page has a folder label", folderPage.includes('class="file-meta">文件夹'), "missing")
check("folder lists lazy, versioned image thumbnails", folderPage.includes("/thumbnail?p=" + firstImage + "&amp;v=webp-1-") && folderPage.includes('data-thumbnail='), "missing")
check("folder lists a direct attachment link", folderPage.includes("/download?p=" + topId), "missing")
check("folder has one dialog for mixed file previews", folderPage.includes("<dialog") && folderPage.includes('data-preview="image"') && folderPage.includes('data-preview="text"'), "missing")
const css = await fetch(BASE + "/share.css")
check("share assets work without sign-in", css.ok && css.headers.get("content-type")?.startsWith("text/css"), css.status)
await css.arrayBuffer()

// Declared outside the guard: block-scoped consts would not be visible below.
let thumbnailUrl = null
let etag = null
if (sharp) {
thumbnailUrl = BASE + "/s/" + ftoken + "/thumbnail?p=" + firstImage
const thumbnail = await fetch(thumbnailUrl)
const thumbnailBytes = Buffer.from(await thumbnail.arrayBuffer())
check("shared thumbnail is a smaller WebP", thumbnail.ok && thumbnail.headers.get("content-type") === "image/webp" && thumbnailBytes.length < png.length, thumbnail.status)
if (thumbnail.ok) {
  const dimensions = await sharp(thumbnailBytes).metadata()
  check("thumbnail fits 192 px", dimensions.width === 192 && dimensions.height === 144, dimensions)
}
etag = thumbnail.headers.get("etag")
const notModified = await fetch(thumbnailUrl, { headers: { "if-none-match": etag || "" } })
check("thumbnail can be revalidated", notModified.status === 304, notModified.status)
}
const imagePage = await (await fetch(BASE + "/s/" + ftoken + "?p=" + firstImage)).text()
check("image gallery links to the next image", imagePage.includes('id="next-image"') && imagePage.includes("?p=" + secondImage) && imagePage.includes("1 / 2"), "missing")
check("direct file page links back to folder", imagePage.includes("返回文件列表"), "missing")
const privateFiles = await j("/api/files?parent=" + folder.data.id)
const privateThumbPath = privateFiles.data.items.find((item) => item.id === firstImage).thumbnail
if (privateThumbPath) {
const privateThumb = await fetch(ORIGIN + privateThumbPath, { headers: AUTH })
check("private list uses a versioned WebP endpoint", !sharp || (privateThumb.ok && privateThumb.headers.get("content-type") === "image/webp"), privateThumb.status)
await privateThumb.arrayBuffer()
const privateAnonymous = await fetch(ORIGIN + privateThumbPath)
check("private thumbnail requires sign-in", privateAnonymous.status === 401, privateAnonymous.status)
await privateAnonymous.arrayBuffer()
}
if (sharp && thumbnailUrl) {
  const outdated = await fetch(thumbnailUrl + "&v=old-version")
  check("stale version cannot seed the cache with a replacement", outdated.status === 404, outdated.status)
  await outdated.arrayBuffer()
}

const subPage = await (await fetch(BASE + "/s/" + ftoken + "?p=" + sub.data.id)).text()
check("navigates into subfolder", subPage.includes("内部.txt"), subPage.slice(0, 200))
check("breadcrumb shows parent", subPage.includes("资料-" + tag), "missing")

// --- zip download ---
const zipRes = await fetch(BASE + "/s/" + ftoken + "/download?p=" + folder.data.id)
const zipBuf = Buffer.from(await zipRes.arrayBuffer())
check("zip content-type", zipRes.headers.get("content-type") === "application/zip", zipRes.headers.get("content-type"))
check("zip magic bytes", zipBuf.slice(0, 2).toString() === "PK", zipBuf.slice(0, 4).toString("hex"))
check("zip has entry count header", Number(zipRes.headers.get("x-entry-count")) === 4, zipRes.headers.get("x-entry-count"))

// parse the zip central directory to confirm names and that content inflates
function readZip(buf) {
  const out = []
  let i = 0
  while (i < buf.length - 4) {
    if (buf.readUInt32LE(i) !== 0x04034b50) { i++; continue }
    const method = buf.readUInt16LE(i + 8)
    const csize = buf.readUInt32LE(i + 18)
    const nameLen = buf.readUInt16LE(i + 26)
    const extraLen = buf.readUInt16LE(i + 28)
    const name = buf.slice(i + 30, i + 30 + nameLen).toString("utf8")
    const dataStart = i + 30 + nameLen + extraLen
    const data = buf.slice(dataStart, dataStart + csize)
    out.push({ name, content: method === 8 ? inflateRawSync(data).toString("utf8") : data.toString("utf8") })
    i = dataStart + csize
  }
  return out
}
const entries = readZip(zipBuf)
check("zip contains nested path", entries.some((e) => e.name === "子目录/内部.txt"), entries.map((e) => e.name))
check("zip content is correct", entries.find((e) => e.name === "顶层.txt")?.content === "hello top", entries.find((e) => e.name === "顶层.txt"))

// --- access control: nodes outside the shared tree must not leak ---
const outside = await upload("外部秘密-" + tag + ".txt", Buffer.from("secret"))
const leakPage = await fetch(BASE + "/s/" + ftoken + "?p=" + outside)
check("outside node refused on page", leakPage.status === 404, leakPage.status)
const leakDl = await fetch(BASE + "/s/" + ftoken + "/download?p=" + outside)
check("outside node refused on download", leakDl.status === 404, leakDl.status)
await leakDl.arrayBuffer()
const leakThumbnail = await fetch(BASE + "/s/" + ftoken + "/thumbnail?p=" + imgId)
check("outside image refused on thumbnail", leakThumbnail.status === 404, leakThumbnail.status)
await leakThumbnail.arrayBuffer()
const sibling = await fetch(BASE + "/s/" + token + "/download?p=" + folder.data.id)
check("other share cannot reach this folder", sibling.status === 404, sibling.status)
await sibling.arrayBuffer()

// --- revoked link ---
await j("/api/shares/" + ftoken, { method: "DELETE" })
if (sharp && thumbnailUrl) {
  const revokedThumbnail = await fetch(thumbnailUrl, { headers: { "if-none-match": etag || "" } })
  check("revoked thumbnail cannot be revalidated", revokedThumbnail.status === 404, revokedThumbnail.status)
  await revokedThumbnail.arrayBuffer()
}
const revoked = await fetch(BASE + "/s/" + ftoken)
const revokedBody = await revoked.text()
check("revoked link 404 page", revoked.status === 404 && revokedBody.includes("不存在"), revoked.status)

// cleanup
await j("/api/nodes/" + folder.data.id + "?purge=1", { method: "DELETE" })
await j("/api/nodes/" + imgId + "?purge=1", { method: "DELETE" })
await j("/api/nodes/" + evilId + "?purge=1", { method: "DELETE" })
await j("/api/nodes/" + outside + "?purge=1", { method: "DELETE" })

console.log("---")
console.log("pass=" + pass + " fail=" + fail)
process.exitCode = fail === 0 ? 0 : 1
