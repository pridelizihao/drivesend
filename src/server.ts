import http from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createReadStream, existsSync } from "node:fs"
import { mkdir, open as openFd, readFile, rename, stat, writeFile } from "node:fs/promises"
import { extname, join, resolve } from "node:path"
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto"
import { openDb } from "./db.ts"
import { MIME, blobPath, ensureParent, fileExists, hashFile, removeQuiet } from "./storage.ts"
import { previewKind, renderSharePage, renderShareError } from "./sharepage.ts"
import { hasShareThumbnail, shareThumbnail, thumbnailHref, thumbnailVersion } from "./sharethumbnail.ts"
import type { ThumbnailNode } from "./sharethumbnail.ts"
import { streamZip } from "./zip.ts"
import type { ZipEntry } from "./zip.ts"

const ROOT = resolve(import.meta.dirname, "..")
const WEB = join(ROOT, "web")
const DATA = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(ROOT, "data")
const BLOBS = join(DATA, "blobs")
const TMP = join(DATA, "tmp")
const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? "127.0.0.1"
const CHUNK = 4 * 1024 * 1024
const INBOX = "inbox"
const INBOX_TTL_H = Number(process.env.INBOX_TTL_H ?? 24)
const INBOX_TTL = INBOX_TTL_H * 3600 * 1000
const TRASH_TTL_H = Number(process.env.TRASH_TTL_H ?? 720)
const MAX_VERSIONS = Math.max(0, Number(process.env.MAX_VERSIONS ?? 10))
const VERSION = "0.2.0"
const SHARE_RATE_WINDOW = 10 * 60 * 1000
const SHARE_RATE_MAX = Number(process.env.SHARE_RATE_MAX ?? 120)
const shareHits = new Map<string, { count: number; resetAt: number }>()

/** Public download links can be forwarded widely, so cap them per client. */
function shareAllowed(ip: string): boolean {
  if (SHARE_RATE_MAX <= 0) return true
  const now = Date.now()
  const entry = shareHits.get(ip)
  if (!entry || entry.resetAt < now) {
    shareHits.set(ip, { count: 1, resetAt: now + SHARE_RATE_WINDOW })
    return true
  }
  entry.count += 1
  return entry.count <= SHARE_RATE_MAX
}
const TRASH_TTL = TRASH_TTL_H * 3600 * 1000
const TOKEN = process.env.DS_TOKEN ?? ""
const QUOTA_BYTES = Number(process.env.QUOTA_BYTES ?? 15 * 1024 * 1024 * 1024)
const SESSION_DAYS = Number(process.env.SESSION_DAYS ?? 30)
const RAW_BASE = process.env.BASE_PATH ?? ""
const BASE = RAW_BASE.endsWith("/") ? RAW_BASE.slice(0, RAW_BASE.length - 1) : RAW_BASE

await mkdir(BLOBS, { recursive: true })
await mkdir(TMP, { recursive: true })
const db = openDb(join(DATA, "drive.db"))
db.prepare("INSERT INTO nodes (id, parent_id, name, kind, blob_hash, size, mtime, deleted, created_at, expires_at) VALUES (?, NULL, ?, 'folder', NULL, 0, ?, 0, ?, NULL) ON CONFLICT(id) DO NOTHING").run(INBOX, "传输站", Date.now(), Date.now())

type Upload = {
  id: string
  name: string
  parentId: string | null
  size: number
  hash: string | null
  path: string
  received: number
  replaceNode: string | null
}

const subs = new Set<ServerResponse>()

/** Run several statements atomically. A crash halfway through must not leave a
 *  half-applied change, which matters most for replace-version and purge. */
function tx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (err) {
    try { db.exec("ROLLBACK") } catch { /* already rolled back */ }
    throw err
  }
}

// Upload sessions live in the database, not in memory, so a restart does not
// throw away a half-finished upload.
function saveUpload(upload: Upload): void {
  db.prepare(
    "INSERT INTO uploads (id, name, parent_id, size, hash, path, received, replace_node, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET received = excluded.received"
  ).run(upload.id, upload.name, upload.parentId, upload.size, upload.hash, upload.path, upload.received, upload.replaceNode, Date.now())
}

function loadUpload(id: string): Upload | null {
  const row = db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as any
  if (!row) return null
  return {
    id: row.id, name: row.name, parentId: row.parent_id, size: row.size, hash: row.hash,
    path: row.path, received: row.received, replaceNode: row.replace_node,
  }
}

function dropUpload(id: string): void {
  db.prepare("DELETE FROM uploads WHERE id = ?").run(id)
}

function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  res.end(body)
}

function fail(res: ServerResponse, code: number, message: string): void {
  sendJson(res, code, { error: message })
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const parts: Buffer[] = []
    let total = 0
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > limit) {
        rejectPromise(new Error("body too large"))
        req.destroy()
        return
      }
      parts.push(chunk)
    })
    req.on("end", () => resolvePromise(Buffer.concat(parts)))
    req.on("error", rejectPromise)
  })
}

async function readJson(req: IncomingMessage): Promise<any> {
  const buf = await readBody(req, 2 * 1024 * 1024)
  if (buf.length === 0) return {}
  try {
    return JSON.parse(buf.toString("utf8"))
  } catch {
    throw new Error("invalid json")
  }
}

function sanitizeName(raw: unknown): string {
  const name = String(raw ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim()
  return name.slice(0, 200) || "未命名"
}

function uniqueName(parentId: string | null, name: string): string {
  const hit = db.prepare("SELECT 1 FROM nodes WHERE parent_id IS ? AND name = ? AND deleted = 0").get(parentId, name)
  if (!hit) return name
  const dot = name.lastIndexOf(".")
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ""
  for (let i = 1; i < 999; i++) {
    const cand = base + " (" + i + ")" + ext
    const dup = db.prepare("SELECT 1 FROM nodes WHERE parent_id IS ? AND name = ? AND deleted = 0").get(parentId, cand)
    if (!dup) return cand
  }
  return base + " (" + Date.now() + ")" + ext
}

function createNode(kind: string, name: string, parentId: string | null, size: number, hash: string | null, expiresAt: number | null = null): string {
  const id = randomUUID()
  const ts = Date.now()
  db.prepare(
    "INSERT INTO nodes (id, parent_id, name, kind, blob_hash, size, mtime, deleted, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)"
  ).run(id, parentId, uniqueName(parentId, name), kind, hash, size, ts, ts, expiresAt)
  return id
}

function createFileNode(name: string, parentId: string | null, size: number, hash: string, expiresAt: number | null = null): string {
  return tx(() => {
    const id = createNode("file", name, parentId, size, hash, expiresAt)
    db.prepare("INSERT INTO blobs (hash, size, refs, created_at) VALUES (?, ?, 0, ?) ON CONFLICT(hash) DO NOTHING").run(hash, size, Date.now())
    db.prepare("UPDATE blobs SET refs = refs + 1 WHERE hash = ?").run(hash)
    return id
  })
}

/** Soft delete: the subtree moves to the trash, content is retained. */
function deleteTree(id: string): void {
  tx(() => softDeleteTree(id))
}

function softDeleteTree(id: string): void {
  const now = Date.now()
  const stack: string[] = [id]
  const touched: string[] = []
  let guard = 0
  while (stack.length > 0 && guard++ < 100000) {
    const current = stack.pop() as string
    db.prepare("UPDATE nodes SET deleted = 1, deleted_at = ? WHERE id = ? AND deleted = 0").run(now, current)
    touched.push(current)
    const children = db.prepare("SELECT id FROM nodes WHERE parent_id = ? AND deleted = 0").all(current) as any[]
    for (const child of children) stack.push(child.id)
  }
  for (const nodeId of touched) db.prepare("DELETE FROM shares WHERE node_id = ?").run(nodeId)
}

/** Hard delete: rows disappear and blob references are dropped. Used by purge and by 传输站 burn. */
function purgeTree(id: string): string[] {
  return tx(() => {
    const hashes: string[] = []
    const stack: string[] = [id]
    let guard = 0
    while (stack.length > 0 && guard++ < 100000) {
      const current = stack.pop() as string
      const children = db.prepare("SELECT id FROM nodes WHERE parent_id = ?").all(current) as any[]
      for (const child of children) stack.push(child.id)
      const row = db.prepare("SELECT blob_hash FROM nodes WHERE id = ?").get(current) as any
      if (row && row.blob_hash) hashes.push(row.blob_hash)
      db.prepare("DELETE FROM shares WHERE node_id = ?").run(current)
      db.prepare("DELETE FROM nodes WHERE id = ?").run(current)
    }
    for (const hash of hashes) {
      db.prepare("UPDATE blobs SET refs = refs - 1 WHERE hash = ?").run(hash)
    }
    return hashes
  })
}

async function collectGarbage(hashes: string[] | null): Promise<void> {
  try {
    const rows = hashes
      ? hashes.map((hash) => ({ hash }))
      : (db.prepare("SELECT hash FROM blobs WHERE refs <= 0 AND created_at < ?").all(Date.now() - 3600 * 1000) as any[])
    for (const row of rows) {
      const live = db.prepare("SELECT refs FROM blobs WHERE hash = ?").get(row.hash) as any
      if (live && live.refs > 0) continue
      await removeQuiet(blobPath(BLOBS, row.hash))
      db.prepare("DELETE FROM blobs WHERE hash = ?").run(row.hash)
    }
  } catch (err: any) {
    console.error("[gc]", err?.message)
  }
}

/** A share exposes its root and everything below it, and nothing else. */
function resolveShareNode(rootId: string, requested: string | null): any | null {
  const root = db.prepare("SELECT id, name, kind, size, blob_hash FROM nodes WHERE id = ? AND deleted = 0").get(rootId) as any
  if (!root) return null
  if (!requested || requested === rootId) return root
  const node = db.prepare("SELECT id, name, kind, size, blob_hash FROM nodes WHERE id = ? AND deleted = 0").get(requested) as any
  if (!node) return null
  let cur = node.id
  let guard = 0
  while (cur && guard++ < 200) {
    const row = db.prepare("SELECT parent_id FROM nodes WHERE id = ?").get(cur) as any
    if (!row) return null
    cur = row.parent_id
    if (cur === rootId) return node
    if (!cur) return null
  }
  return null
}

function shareCrumbs(rootId: string, nodeId: string): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = []
  let cur = nodeId
  let guard = 0
  while (cur && guard++ < 200) {
    const row = db.prepare("SELECT id, parent_id, name FROM nodes WHERE id = ?").get(cur) as any
    if (!row) break
    out.unshift({ id: row.id, name: row.name })
    if (row.id === rootId) break
    cur = row.parent_id
  }
  return out
}

function collectZipEntries(rootId: string): { entries: ZipEntry[]; total: number } {
  const entries: ZipEntry[] = []
  let total = 0
  let count = 0
  const walk = (id: string, prefix: string) => {
    const rows = db.prepare("SELECT id, name, kind, size, blob_hash, mtime FROM nodes WHERE parent_id = ? AND deleted = 0 ORDER BY (kind = 'folder') DESC, name COLLATE NOCASE").all(id) as any[]
    for (const row of rows) {
      if (count++ > 5000) return
      const path = prefix ? prefix + "/" + row.name : row.name
      if (row.kind === "folder") {
        walk(row.id, path)
      } else if (row.blob_hash) {
        const file = blobPath(BLOBS, row.blob_hash)
        if (!existsSync(file)) continue
        entries.push({ path, file, size: row.size ?? 0, mtime: row.mtime ?? Date.now() })
        total += row.size ?? 0
      }
    }
  }
  walk(rootId, "")
  return { entries, total }
}

/** Keep only the newest MAX_VERSIONS entries per node and release the rest. */
function pruneVersions(nodeId: string): string[] {
  if (MAX_VERSIONS <= 0) return []
  const rows = db.prepare("SELECT id, blob_hash FROM versions WHERE node_id = ? ORDER BY created_at DESC").all(nodeId) as any[]
  if (rows.length <= MAX_VERSIONS) return []
  const dropped = rows.slice(MAX_VERSIONS)
  const hashes: string[] = []
  tx(() => {
    for (const row of dropped) {
      db.prepare("DELETE FROM versions WHERE id = ?").run(row.id)
      db.prepare("UPDATE blobs SET refs = refs - 1 WHERE hash = ?").run(row.blob_hash)
      hashes.push(row.blob_hash)
    }
  })
  return hashes
}

function subtreeIds(id: string): string[] {
  const out: string[] = []
  const stack: string[] = [id]
  let guard = 0
  while (stack.length > 0 && guard++ < 100000) {
    const current = stack.pop() as string
    out.push(current)
    const children = db.prepare("SELECT id FROM nodes WHERE parent_id = ?").all(current) as any[]
    for (const child of children) stack.push(child.id)
  }
  return out
}

function subscribe(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  res.write(": connected\n\n")
  subs.add(res)
  req.on("close", () => {
    subs.delete(res)
  })
}

function broadcast(event: string, data: unknown): void {
  const payload = "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"
  for (const client of subs) client.write(payload)
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'")
  return "attachment; filename=\"" + ascii + "\"; filename*=UTF-8''" + encodeURIComponent(name)
}

/**
 * Types we are willing to render inline (in the same origin as the app).
 * SVG and HTML are excluded on purpose: they can execute script and would get
 * access to the session cookie. Everything else falls back to a download.
 */
function previewableType(type: string): boolean {
  if (type.startsWith("image/")) return !type.includes("svg")
  if (type === "application/pdf") return true
  if (type.startsWith("video/")) return true
  if (type.startsWith("audio/")) return true
  if (type === "application/json; charset=utf-8") return true
  if (type.startsWith("text/") && !type.includes("html")) return true
  return false
}

async function streamFile(req: IncomingMessage, res: ServerResponse, file: string, name: string, inline = false, version = ""): Promise<void> {
  const info = await stat(file)
  const type = MIME[extname(name).toLowerCase()] ?? "application/octet-stream"
  // Content-addressed blobs never change for a given hash, so a revalidation is enough
  // to make a repeat view free without risking a stale file after a version replace.
  const etag = version ? '"' + version + '"' : ""
  if (etag && req.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag, "cache-control": "private, no-cache" })
    res.end()
    return
  }
  const range = req.headers.range
  const allowInline = inline && previewableType(type)
  const base: Record<string, string | number> = {
    "content-type": type,
    "accept-ranges": "bytes",
    "content-disposition": allowInline ? contentDisposition(name).replace(/^attachment/, "inline") : contentDisposition(name),
    "cache-control": "private, no-cache",
    "x-content-type-options": "nosniff",
  }
  if (etag) base.etag = etag
  if (allowInline && !type.startsWith("text/")) base["content-security-policy"] = "sandbox"
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1
      if (start <= end && start < info.size) {
        res.writeHead(206, { ...base, "content-range": "bytes " + start + "-" + end + "/" + info.size, "content-length": end - start + 1 } as any)
        createReadStream(file, { start, end }).pipe(res)
        return
      }
    }
    res.writeHead(416, { "content-range": "bytes */" + info.size })
    res.end()
    return
  }
  res.writeHead(200, { ...base, "content-length": info.size } as any)
  createReadStream(file).pipe(res)
}

async function serveThumbnail(req: IncomingMessage, res: ServerResponse, node: ThumbnailNode | undefined, version: string | null): Promise<void> {
  if (node?.kind !== "file" || !node.blob_hash || !hasShareThumbnail(node.name, node.size)) {
    return fail(res, 404, "缩略图不可用")
  }
  const current = thumbnailVersion(node.blob_hash)
  if (version !== null && version !== current) return fail(res, 404, "缩略图已更新")
  const file = blobPath(BLOBS, node.blob_hash)
  if (!(await fileExists(file))) return fail(res, 410, "blob missing")
  const headers = { "cache-control": "private, no-cache", etag: '"' + current + '"' }
  if (req.headers["if-none-match"] === headers.etag) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  const image = await shareThumbnail(file, node.blob_hash)
  if (!image) return fail(res, 404, "缩略图不可用")
  res.writeHead(200, { ...headers, "content-type": "image/webp", "content-length": image.length, "x-content-type-options": "nosniff" })
  res.end(image)
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function humanSize(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v = v / 1024
    i++
  }
  return (i === 0 ? String(v) : v.toFixed(1)) + " " + units[i]
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  const file = resolve(WEB, rel)
  if (!file.startsWith(WEB)) {
    fail(res, 403, "forbidden")
    return
  }
  if (!(await fileExists(file))) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    res.end("404")
    return
  }
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream"
  const body = await readFile(file)
  res.writeHead(200, { "content-type": type, "content-length": body.length, "cache-control": "no-cache" })
  res.end(body)
}

function stats() {
  const physical = (db.prepare("SELECT COALESCE(SUM(size),0) AS s FROM blobs WHERE refs > 0").get() as any).s as number
  const logical = (db.prepare("SELECT COALESCE(SUM(size),0) AS s FROM nodes WHERE deleted = 0 AND kind = 'file'").get() as any).s as number
  const files = (db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE deleted = 0 AND kind = 'file'").get() as any).c as number
  const blobs = (db.prepare("SELECT COUNT(*) AS c FROM blobs WHERE refs > 0").get() as any).c as number
  const trashBytes = (db.prepare("SELECT COALESCE(SUM(size),0) AS s FROM nodes WHERE deleted = 1 AND kind = 'file'").get() as any).s as number
  const trashFiles = (db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE deleted = 1 AND kind = 'file'").get() as any).c as number
  return { physicalBytes: physical, logicalBytes: logical, files, blobs, trashBytes, trashFiles, savedBytes: Math.max(0, logical - physical) }
}

function inboxSummary() {
  const row = db.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS s FROM nodes WHERE parent_id = ? AND deleted = 0 AND kind = 'file'").get(INBOX) as any
  return { count: row.c as number, bytes: row.s as number }
}

function viewerPage(node: any): string {
  const title = escapeHtml(node.name)
  return [
    "<!doctype html>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>" + title + "</title>",
    "<style>",
    "html,body{margin:0;height:100%;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif;-webkit-font-smoothing:antialiased}",
    ".bar{display:flex;align-items:center;gap:10px;padding:8px 14px;background:rgba(255,255,255,.86);backdrop-filter:saturate(180%) blur(20px);border-bottom:1px solid rgba(0,0,0,.07);font-size:13px;color:#1d1d1f}",
    ".name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}",
    ".meta{color:#86868b;font-size:12px;flex:0 0 auto}",
    ".spacer{flex:1}",
    ".tip{color:#86868b;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:38vw}",
    "@media (max-width:1100px){.tip{display:none}}",
    "button,a.btn{border:1px solid rgba(0,0,0,.07);background:#fff;border-radius:980px;padding:6px 14px;font:inherit;font-size:12px;color:#1d1d1f;cursor:pointer;text-decoration:none;white-space:nowrap}",
    "button:hover,a.btn:hover{background:#f2f2f5}",
    ".primary{background:linear-gradient(180deg,#0a84ff,#0071e3);color:#fff;border:0}",
    ".primary:hover{filter:brightness(1.06);background:linear-gradient(180deg,#0a84ff,#0071e3)}",
    "iframe{display:block;width:100%;height:calc(100vh - 49px);border:0;background:#525659}",
    ".toast{position:fixed;left:50%;top:56px;transform:translateX(-50%);background:rgba(255,255,255,.96);border:1px solid rgba(0,0,0,.08);border-radius:12px;padding:9px 16px;font-size:13px;box-shadow:0 10px 30px rgba(0,0,0,.12);display:none;max-width:80vw}",
    ".drop-hint{position:fixed;inset:49px 0 0 0;display:none;place-items:center;background:rgba(245,245,247,.86);backdrop-filter:blur(14px);z-index:9;font-size:16px;color:#0071e3;box-shadow:inset 0 0 0 3px rgba(0,113,227,.45)}",
    "body.dragging .drop-hint{display:grid}",
    "</style>",
    "<div class=\"bar\">",
    "<button class=\"btn\" id=\"backBtn\">‹ 返回</button>",
    "<span class=\"name\">" + title + "</span>",
    "<span class=\"meta\">" + humanSize(node.size) + "</span>",
    "<span class=\"spacer\"></span>",
    "<span class=\"tip\" title=\"浏览器的 PDF 阅读器只能把标注保存到本地文件，无法写回服务器\">标注后点阅读器右上角的 ⬇ 保存，再把文件拖入或粘贴到此页</span>",
    "<button id=\"verBtn\">历史版本</button>",
    "<button class=\"primary\" id=\"uploadBtn\" title=\"选择本地改好的文件，替换当前版本\">替换为新版本</button>",
    "<input id=\"file\" type=\"file\" style=\"position:fixed;left:-9999px;width:1px;height:1px;opacity:0\">",
    "<a class=\"btn\" href=\"" + BASE + "/api/download/" + node.id + "\">下载</a>",
    "</div>",
    "<iframe id=\"frame\" src=\"" + BASE + "/api/download/" + node.id + "?inline=1\" title=\"" + title + "\"></iframe>",
    "<div class=\"drop-hint\">松开即可用这个文件替换当前版本</div>",
    "<div class=\"toast\" id=\"toast\"></div>",
    "<script>",
    "const BASE=" + JSON.stringify(BASE) + ";",
    "const NODE_ID=" + JSON.stringify(node.id) + ";",
    "const toastEl=document.getElementById('toast');",
    "function toast(t){toastEl.textContent=t;toastEl.style.display='block';clearTimeout(window.__tt);window.__tt=setTimeout(()=>toastEl.style.display='none',4200)}",
    "const upBtn=document.getElementById('uploadBtn');",
    "const fileInput=document.getElementById('file');",
    "document.getElementById('backBtn').addEventListener('click',()=>{",
    "  window.close();",
    "  setTimeout(()=>{ if(!window.closed) location.href=BASE+'/'; },120);",
    "});",
    "upBtn.addEventListener('click',()=>{fileInput.click();});",
    "async function replaceWith(f){",
    "  if(!f) return;",
    "  try{",
    "    upBtn.disabled=true;upBtn.textContent='上传中 0%';",
    "    const total=f.size||1;let shown=0;",
    "    const init=await (await fetch(BASE+'/api/upload/init',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({name:f.name,size:f.size,replaceNodeId:NODE_ID})})).json();",
    "    if(!init.uploadId) throw new Error(init.error||'初始化失败');",
    "    let off=0;",
    "    while(off<f.size){",
    "      const part=f.slice(off,Math.min(off+init.chunkSize,f.size));",
    "      const buf=await part.arrayBuffer();",
    "      const res=await fetch(BASE+'/api/upload/'+init.uploadId+'?offset='+off,{method:'PUT',body:buf,credentials:'same-origin'});",
    "      if(!res.ok) throw new Error('分片失败 '+res.status);",
    "      off+=buf.byteLength;",
    "      const pct=Math.min(99,Math.round(off/total*100));",
    "      if(pct>shown){shown=pct;upBtn.textContent='上传中 '+pct+'%';}",
    "    }",
    "    const done=await (await fetch(BASE+'/api/upload/'+init.uploadId+'/complete',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:'{}'})).json();",
    "    if(done.error) throw new Error(done.error);",
    "    upBtn.textContent='已更新';",
    "    toast('已替换为新版本，旧版本保留在历史里');",
    "    document.getElementById('frame').src=BASE+'/api/download/'+NODE_ID+'?inline=1&t='+Date.now();",
    "    setTimeout(()=>{upBtn.disabled=false;upBtn.textContent='替换为新版本';},2400);",
    "  }catch(err){",
    "    toast('失败：'+err.message);",
    "    upBtn.disabled=false;upBtn.textContent='替换为新版本';",
    "  }",
    "}",
    "fileInput.addEventListener('change',(e)=>{const f=e.target.files[0];e.target.value='';replaceWith(f);});",
    "let depth=0;",
    "window.addEventListener('dragenter',(e)=>{e.preventDefault();depth++;document.body.classList.add('dragging');});",
    "window.addEventListener('dragover',(e)=>{e.preventDefault();});",
    "window.addEventListener('dragleave',(e)=>{depth=Math.max(0,depth-1);if(depth===0)document.body.classList.remove('dragging');});",
    "window.addEventListener('drop',(e)=>{e.preventDefault();depth=0;document.body.classList.remove('dragging');const f=e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files[0];replaceWith(f);});",
    "window.addEventListener('paste',(e)=>{",
    "  const items=(e.clipboardData&&e.clipboardData.files)||[];",
    "  if(items.length>0){e.preventDefault();replaceWith(items[0]);}",
    "});",
    "document.getElementById('verBtn').addEventListener('click',async()=>{",
    "  const d=await (await fetch(BASE+'/api/nodes/'+NODE_ID+'/versions',{credentials:'same-origin'})).json();",
    "  const n=d.items?d.items.length:0;",
    "  toast(n?('共有 '+n+' 个历史版本，旧内容仍保留在服务器上'):'还没有历史版本');",
    "});",
    "</script>",
  ].join("\n")
}

function loginPage(): string {
  const lines = [
    "<!doctype html>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>DriveSend · 登录</title>",
    "<style>",
    "html,body{height:100%}",
    "body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f5f7;color:#1d1d1f;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased}",
    "body::before{content:'';position:fixed;inset:-25vmax;z-index:-1;background:radial-gradient(38vmax 38vmax at 10% 8%,rgba(122,178,255,.55),transparent 62%),radial-gradient(32vmax 32vmax at 88% 2%,rgba(255,176,212,.5),transparent 60%),radial-gradient(40vmax 40vmax at 78% 88%,rgba(150,226,208,.5),transparent 62%);filter:blur(40px) saturate(120%)}",
    ".card{width:min(380px,90vw);background:rgba(255,255,255,.72);-webkit-backdrop-filter:saturate(180%) blur(22px);backdrop-filter:saturate(180%) blur(22px);border:1px solid rgba(255,255,255,.9);border-radius:22px;padding:28px;box-shadow:0 18px 50px rgba(0,0,0,.1)}",
    "h1{font-size:19px;margin:0 0 6px;letter-spacing:-.015em}",
    "p{color:#6e6e73;font-size:13px;margin:0 0 18px}",
    "input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid rgba(0,0,0,.1);background:rgba(255,255,255,.9);color:#1d1d1f;font-size:14px;outline:none}",
    "input:focus{border-color:rgba(0,113,227,.6);box-shadow:0 0 0 4px rgba(0,113,227,.12)}",
    "input+input{margin-top:10px}",
    ".err{color:#d70015;font-size:12px;min-height:16px;margin-top:8px}",
    "button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:980px;background:linear-gradient(180deg,#0a84ff,#0071e3);color:#fff;font-weight:600;font-size:14px;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.12),inset 0 1px 0 rgba(255,255,255,.24)}",
    "</style>",
    "<form class=\"card\" id=\"f\">",
    "<h1>DriveSend</h1>",
    "<p id=\"hint\">登录以继续</p>",
    "<input id=\"u\" name=\"username\" placeholder=\"用户名\" autocomplete=\"username\" autofocus>",
    "<input id=\"p\" name=\"password\" type=\"password\" placeholder=\"密码\" autocomplete=\"current-password\">",
    "<input id=\"p2\" type=\"password\" placeholder=\"再输入一次密码\" hidden>",
    "<div id=\"err\" class=\"err\"></div>",
    "<button id=\"go\">登录</button>",
    "</form>",
    "<script>",
    "const BASE=" + JSON.stringify(BASE) + ";",
    "let setup=false;",
    "fetch(BASE+'/api/auth/me',{credentials:'same-origin'}).then(r=>r.json()).then(d=>{",
    "  if(d.setupRequired){setup=true;document.getElementById('hint').textContent='第一次使用，创建一个账户';document.getElementById('go').textContent='创建账户';document.getElementById('p').setAttribute('autocomplete','new-password');document.getElementById('p2').hidden=false;}",
    "}).catch(()=>{});",
    "document.getElementById('f').addEventListener('submit',async(e)=>{",
    "  e.preventDefault();",
    "  const u=document.getElementById('u').value.trim();",
    "  const p=document.getElementById('p').value;",
    "  const p2=document.getElementById('p2').value;",
    "  const err=document.getElementById('err');",
    "  err.textContent='';",
    "  if(setup&&p!==p2){err.textContent='两次输入的密码不一致';return;}",
    "  const url=BASE+(setup?'/api/auth/setup':'/api/auth/login');",
    "  const res=await fetch(url,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:u,password:p})});",
    "  if(res.ok){location.href=BASE+'/';return;}",
    "  let msg='登录失败';try{const d=await res.json();if(d.error)msg=d.error;}catch(_){}err.textContent=msg;",
    "});",
    "</script>",
  ]
  return lines.join("\n")
}

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString("hex")
}

function verifyPassword(password: string, salt: string, expected: string): boolean {
  const actual = Buffer.from(hashPassword(password, salt), "hex")
  const target = Buffer.from(expected, "hex")
  if (actual.length !== target.length) return false
  return timingSafeEqual(actual, target)
}

function userCount(): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM users").get() as any).c as number
}

function sessionUser(req: IncomingMessage): any | null {
  const token = readCookie(req, "ds_session")
  if (!token) return null
  const row = db.prepare(
    "SELECT s.token, s.expires_at, u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?"
  ).get(token) as any
  if (!row) return null
  if (row.expires_at < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token)
    return null
  }
  return row
}

function createSession(userId: string): string {
  const token = randomBytes(24).toString("base64url")
  const now = Date.now()
  db.prepare("INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    token, userId, now, now + SESSION_DAYS * 86400000
  )
  return token
}

function authEnabled(): boolean {
  return TOKEN !== "" || userCount() > 0
}

const loginAttempts = new Map<string, { count: number; resetAt: number }>()

function throttled(key: string): boolean {
  const now = Date.now()
  const entry = loginAttempts.get(key)
  if (!entry || entry.resetAt < now) {
    loginAttempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 })
    return false
  }
  entry.count += 1
  return entry.count > 10
}

function usedBytes(): number {
  return (db.prepare("SELECT COALESCE(SUM(size),0) AS s FROM nodes WHERE kind = 'file'").get() as any).s as number
}

function readCookie(req: IncomingMessage, key: string): string | null {
  const raw = String(req.headers.cookie ?? "")
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=")
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === key) return part.slice(idx + 1).trim()
  }
  return null
}

function authed(req: IncomingMessage, url: URL): boolean {
  if (sessionUser(req)) return true
  if (!TOKEN) return false
  if (String(req.headers.authorization ?? "") === "Bearer " + TOKEN) return true
  if (readCookie(req, "ds_token") === TOKEN) return true
  if (url.searchParams.get("token") === TOKEN) return true
  return false
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost")
  let path = url.pathname
  // A reverse proxy normally strips BASE_PATH before forwarding. Doing it here too
  // means the app also works when the proxy forwards the prefix untouched.
  if (BASE && (path === BASE || path.startsWith(BASE + "/"))) {
    path = path.slice(BASE.length) || "/"
  }
  const method = req.method ?? "GET"

  // Defaults for every response; individual handlers may override.
  if (!res.headersSent) {
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader("referrer-policy", "no-referrer")
    res.setHeader("x-frame-options", "SAMEORIGIN")
  }

  if (method === "GET" && path === "/health") {
    return sendJson(res, 200, {
      ok: true,
      uptime: Math.round(process.uptime()),
      version: VERSION,
      storage: { usedBytes: usedBytes(), quotaBytes: QUOTA_BYTES },
    })
  }

  if (method === "GET" && ["/style.css", "/share.css", "/share.js", "/thumbnail.js"].includes(path)) {
    return serveStatic(req, res, path)
  }

  if (method === "POST" && path === "/api/auth/setup") {
    if (userCount() > 0) return fail(res, 400, "账户已存在")
    const body = await readJson(req)
    const username = String(body.username ?? "").trim()
    const password = String(body.password ?? "")
    if (username.length < 2) return fail(res, 400, "用户名至少 2 个字符")
    if (password.length < 6) return fail(res, 400, "密码至少 6 位")
    const salt = randomBytes(16).toString("hex")
    const id = randomUUID()
    db.prepare("INSERT INTO users (id, username, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)").run(
      id, username, hashPassword(password, salt), salt, Date.now()
    )
    const session = createSession(id)
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": "ds_session=" + session + "; Path=" + (BASE === "" ? "/" : BASE + "/") + "; HttpOnly; SameSite=Lax; Max-Age=" + SESSION_DAYS * 86400,
    })
    res.end(JSON.stringify({ ok: true, user: { id, username } }))
    return
  }

  if (method === "POST" && path === "/api/auth/login") {
    const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "local").split(",")[0].trim()
    if (throttled(ip)) return fail(res, 429, "尝试次数过多，请稍后再试")
    const body = await readJson(req)
    const username = String(body.username ?? "").trim()
    const password = String(body.password ?? "")
    const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as any
    if (!user || !verifyPassword(password, user.salt, user.password_hash)) {
      return fail(res, 401, "用户名或密码不正确")
    }
    db.prepare("UPDATE users SET last_login = ? WHERE id = ?").run(Date.now(), user.id)
    const session = createSession(user.id)
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": "ds_session=" + session + "; Path=" + (BASE === "" ? "/" : BASE + "/") + "; HttpOnly; SameSite=Lax; Max-Age=" + SESSION_DAYS * 86400,
    })
    res.end(JSON.stringify({ ok: true, user: { id: user.id, username: user.username } }))
    return
  }

  if (method === "POST" && path === "/api/auth/logout") {
    const token = readCookie(req, "ds_session")
    if (token) db.prepare("DELETE FROM sessions WHERE token = ?").run(token)
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": "ds_session=; Path=" + (BASE === "" ? "/" : BASE + "/") + "; HttpOnly; SameSite=Lax; Max-Age=0",
    })
    res.end(JSON.stringify({ ok: true }))
    return
  }

  if (method === "GET" && path === "/api/auth/me") {
    const user = sessionUser(req)
    return sendJson(res, 200, {
      user: user ? { id: user.id, username: user.username } : null,
      setupRequired: userCount() === 0,
      authEnabled: authEnabled(),
    })
  }

  if (authEnabled()) {
    const supplied = url.searchParams.get("token")
    if (supplied && TOKEN && supplied === TOKEN) {
      res.writeHead(302, {
        "set-cookie": "ds_token=" + TOKEN + "; Path=" + (BASE === "" ? "/" : BASE + "/") + "; HttpOnly; SameSite=Lax; Max-Age=2592000",
        location: BASE + "/",
      })
      res.end()
      return
    }
    // The bearer/cookie token is the break-glass key: it works even before the
    // first account exists, so locking yourself out is recoverable.
    const tokenOk = TOKEN !== "" && (
      String(req.headers.authorization ?? "") === "Bearer " + TOKEN || readCookie(req, "ds_token") === TOKEN
    )
    if (!tokenOk && userCount() === 0 && !path.startsWith("/s/")) {
      if (path.startsWith("/api/")) return fail(res, 401, "请先创建账户")
      res.writeHead(401, { "content-type": "text/html; charset=utf-8" })
      res.end(loginPage())
      return
    }
    // The shell stays behind auth, but static assets must load for the service
    // worker and the install prompt, which the browser fetches without our help.
    const isPublicAsset = method === "GET" && (
      path === "/sw.js" || path === "/manifest.webmanifest" || path === "/app.js" ||
      path === "/style.css" || path === "/sha256.js" || path === "/qrcode.js" ||
      path.startsWith("/icons/") || path.startsWith("/vendor/")
    )
    if (!path.startsWith("/s/") && !isPublicAsset && !authed(req, url)) {
      if (path.startsWith("/api/")) return fail(res, 401, "unauthorized")
      res.writeHead(401, { "content-type": "text/html; charset=utf-8" })
      res.end(loginPage())
      return
    }
  }

  if (method === "GET" && path.startsWith("/api/events")) {
    subscribe(req, res)
    return
  }

  if (method === "GET" && path === "/api/state") {
    const user = sessionUser(req)
    return sendJson(res, 200, {
      stats: stats(),
      inbox: inboxSummary(),
      storage: { usedBytes: usedBytes(), quotaBytes: QUOTA_BYTES },
      user: user ? { username: user.username } : null,
    })
  }

  if (method === "GET" && path === "/api/files") {
    const parent = url.searchParams.get("parent") || null
    if (parent) {
      const exists = db.prepare("SELECT 1 FROM nodes WHERE id = ? AND deleted = 0").get(parent)
      if (!exists) return fail(res, 404, "folder not found")
    }
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 200)))
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0))
    const total = (db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE parent_id IS ? AND deleted = 0 AND id <> 'inbox'").get(parent) as any).c as number
    const rows = db.prepare(
      "SELECT n.id, n.name, n.kind, n.size, n.blob_hash, n.mtime, " +
      "(SELECT COUNT(*) FROM versions v WHERE v.node_id = n.id) AS version_count " +
      "FROM nodes n WHERE n.parent_id IS ? AND n.deleted = 0 AND n.id <> 'inbox' " +
      "ORDER BY (n.kind = 'folder') DESC, n.name COLLATE NOCASE ASC LIMIT ? OFFSET ?"
    ).all(parent, limit, offset) as any[]
    const crumbs: Array<{ id: string; name: string }> = []
    let cur = parent
    let guard = 0
    while (cur && guard++ < 64) {
      const row = db.prepare("SELECT id, parent_id, name FROM nodes WHERE id = ?").get(cur) as any
      if (!row) break
      crumbs.unshift({ id: row.id, name: row.name })
      cur = row.parent_id
    }
    return sendJson(res, 200, {
      parent,
      breadcrumb: crumbs,
      total,
      offset,
      limit,
      hasMore: offset + rows.length < total,
      items: rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, size: r.size, hash: r.blob_hash, mtime: r.mtime, versions: r.version_count, thumbnail: thumbnailHref(BASE + "/api/thumbnail/" + r.id, r) })),
    })
  }

  if (method === "POST" && path === "/api/folders") {
    const body = await readJson(req)
    const id = createNode("folder", sanitizeName(body.name), body.parentId || null, 0, null)
    return sendJson(res, 200, { id })
  }

  if (method === "POST" && path === "/api/upload/init") {
    const body = await readJson(req)
    const name = sanitizeName(body.name)
    const size = Number(body.size ?? 0)
    const hash = typeof body.hash === "string" && /^[a-f0-9]{64}$/.test(body.hash) ? body.hash : null
    const parentId = body.parentId || null
    const expiresAt = parentId === INBOX ? Date.now() + INBOX_TTL : null
    // Replace mode: overwrite the content of an existing file, keeping its id and moving
    // the previous blob into versions. This is how "edit locally, upload back" works.
    let replaceNode: string | null = null
    if (typeof body.replaceNodeId === "string") {
      const existing = db.prepare("SELECT id, kind, blob_hash, size FROM nodes WHERE id = ? AND deleted = 0").get(body.replaceNodeId) as any
      if (!existing) return fail(res, 404, "file not found")
      if (existing.kind !== "file") return fail(res, 400, "只能替换文件")
      replaceNode = existing.id
      const delta = size - (existing.size ?? 0)
      if (delta > 0 && usedBytes() + delta > QUOTA_BYTES) {
        return fail(res, 413, "空间不足，仅剩 " + humanSize(Math.max(0, QUOTA_BYTES - usedBytes())))
      }
      const id = randomUUID()
      const session: Upload = { id, name: existing.id, parentId, size, hash, path: join(TMP, id + ".part"), received: 0, replaceNode }
      saveUpload(session)
      return sendJson(res, 200, { instant: false, uploadId: id, chunkSize: CHUNK, replace: true })
    }
    const alreadyStored = hash ? (db.prepare("SELECT 1 FROM blobs WHERE hash = ?").get(hash) !== undefined && await fileExists(blobPath(BLOBS, hash as string))) : false
    if (!alreadyStored && usedBytes() + size > QUOTA_BYTES) {
      return fail(res, 413, "空间不足，仅剩 " + humanSize(Math.max(0, QUOTA_BYTES - usedBytes())))
    }
    if (hash) {
      const blob = db.prepare("SELECT 1 FROM blobs WHERE hash = ?").get(hash)
      if (blob && (await fileExists(blobPath(BLOBS, hash)))) {
        if (parentId === INBOX) {
          const existing = db.prepare("SELECT id FROM nodes WHERE parent_id = ? AND blob_hash = ? AND deleted = 0 AND kind = 'file'").get(INBOX, hash) as any
          if (existing) {
            db.prepare("UPDATE nodes SET mtime = ?, expires_at = ? WHERE id = ?").run(Date.now(), Date.now() + INBOX_TTL, existing.id)
            broadcast("inbox", { name, size })
            return sendJson(res, 200, { instant: true, nodeId: existing.id, duplicated: true })
          }
        }
        const nodeId = createFileNode(name, parentId, size, hash, expiresAt)
        if (parentId === INBOX) broadcast("inbox", { name, size })
        else broadcast("files", { nodeId })
        return sendJson(res, 200, { instant: true, nodeId })
      }
    }
    const id = randomUUID()
    const upload: Upload = { id, name, parentId, size, hash, path: join(TMP, id + ".part"), received: 0, replaceNode: replaceNode }
    saveUpload(upload)
    return sendJson(res, 200, { instant: false, uploadId: id, chunkSize: CHUNK })
  }

  const chunkMatch = /^\/api\/upload\/([0-9a-f-]+)$/.exec(path)
  if (chunkMatch && (method === "PUT" || method === "GET")) {
    const upload = loadUpload(chunkMatch[1])
    if (!upload) return fail(res, 404, "upload not found")
    if (method === "GET") return sendJson(res, 200, { received: upload.received, size: upload.size })
    const offset = Number(url.searchParams.get("offset") ?? 0)
    const buf = await readBody(req, CHUNK + 1024)
    if (buf.length === 0) return sendJson(res, 200, { received: upload.received })
    if (offset + buf.length > upload.size + 1024) return fail(res, 400, "chunk exceeds declared size")
    // "a+" is append mode: with O_APPEND the kernel ignores the position and writes at
    // EOF, which corrupts the file whenever chunks arrive out of order (parallel
    // uploads) or a chunk spans past the current end. Open for random access instead.
    let fh
    try {
      fh = await openFd(upload.path, "r+")
    } catch {
      fh = await openFd(upload.path, "w+")
    }
    try {
      await fh.write(buf, 0, buf.length, offset)
    } finally {
      await fh.close()
    }
    upload.received = Math.max(upload.received, offset + buf.length)
    saveUpload(upload)
    return sendJson(res, 200, { received: upload.received })
  }

  const completeMatch = /^\/api\/upload\/([0-9a-f-]+)\/complete$/.exec(path)
  if (completeMatch && method === "POST") {
    const upload = loadUpload(completeMatch[1])
    if (!upload) return fail(res, 404, "upload not found")
    dropUpload(upload.id)
    if (upload.size === 0 && !(await fileExists(upload.path))) await writeFile(upload.path, Buffer.alloc(0))
    const info = await stat(upload.path)
    if (upload.size > 0 && info.size !== upload.size) {
      await removeQuiet(upload.path)
      return fail(res, 400, "size mismatch: sent " + info.size + " expected " + upload.size)
    }
    const actual = await hashFile(upload.path)
    if (upload.hash && upload.hash !== actual) {
      console.warn("[upload] hash mismatch name=" + upload.name + " size=" + info.size +
        " expected=" + upload.hash.slice(0, 12) + " actual=" + actual.slice(0, 12) +
        " received=" + upload.received)
      await removeQuiet(upload.path)
      return fail(res, 400, "hash mismatch")
    }
    const target = blobPath(BLOBS, actual)
    await ensureParent(target)
    if (await fileExists(target)) {
      await removeQuiet(upload.path)
    } else {
      await rename(upload.path, target)
    }
    if (usedBytes() + info.size > QUOTA_BYTES) {
      await removeQuiet(upload.path)
      return fail(res, 413, "空间不足")
    }
    if (upload.replaceNode) {
      const node = db.prepare("SELECT id, blob_hash, size FROM nodes WHERE id = ?").get(upload.replaceNode) as any
      if (!node) return fail(res, 404, "file not found")
      tx(() => {
        if (node.blob_hash) {
          db.prepare("INSERT INTO versions (id, node_id, blob_hash, size, created_at) VALUES (?, ?, ?, ?, ?)").run(
            randomUUID(), node.id, node.blob_hash, node.size ?? 0, Date.now()
          )
          db.prepare("UPDATE blobs SET refs = refs - 1 WHERE hash = ?").run(node.blob_hash)
        }
        db.prepare("INSERT INTO blobs (hash, size, refs, created_at) VALUES (?, ?, 1, ?) ON CONFLICT(hash) DO UPDATE SET refs = refs + 1").run(actual, info.size, Date.now())
        db.prepare("UPDATE nodes SET blob_hash = ?, size = ?, mtime = ? WHERE id = ?").run(actual, info.size, Date.now(), node.id)
      })
      const pruned = pruneVersions(node.id)
      if (pruned.length > 0) collectGarbage(pruned)
      broadcast("files", { replaced: node.id })
      return sendJson(res, 200, { nodeId: node.id, hash: actual, size: info.size, replaced: true })
    }
    const toInbox = upload.parentId === INBOX
    if (toInbox) {
      const existing = db.prepare("SELECT id FROM nodes WHERE parent_id = ? AND blob_hash = ? AND deleted = 0 AND kind = 'file'").get(INBOX, actual) as any
      if (existing) {
        db.prepare("UPDATE nodes SET mtime = ?, expires_at = ? WHERE id = ?").run(Date.now(), Date.now() + INBOX_TTL, existing.id)
        broadcast("inbox", { name: upload.name, size: info.size })
        return sendJson(res, 200, { nodeId: existing.id, hash: actual, size: info.size, instant: false, duplicated: true })
      }
    }
    const nodeId = createFileNode(upload.name, upload.parentId, info.size, actual, toInbox ? Date.now() + INBOX_TTL : null)
    if (toInbox) broadcast("inbox", { name: upload.name, size: info.size })
    else broadcast("files", { nodeId })
    return sendJson(res, 200, { nodeId, hash: actual, size: info.size, instant: false })
  }

  const viewMatch = /^\/view\/([0-9a-f-]+)$/.exec(path)
  if (viewMatch && method === "GET") {
    const node = db.prepare("SELECT id, name, size, mtime FROM nodes WHERE id = ? AND deleted = 0 AND kind = 'file'").get(viewMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    const html = viewerPage(node)
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) })
    res.end(html)
    return
  }

  const versionsMatch = /^\/api\/nodes\/([0-9a-f-]+)\/versions$/.exec(path)
  if (versionsMatch && method === "GET") {
    const node = db.prepare("SELECT id, name, size, blob_hash FROM nodes WHERE id = ? AND deleted = 0").get(versionsMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    const rows = db.prepare("SELECT id, blob_hash, size, created_at FROM versions WHERE node_id = ? ORDER BY created_at DESC LIMIT 50").all(node.id) as any[]
    return sendJson(res, 200, {
      current: { size: node.size, hash: node.blob_hash, at: null },
      maxVersions: MAX_VERSIONS,
      items: rows.map((r) => ({ id: r.id, size: r.size, at: r.created_at, hash: r.blob_hash })),
    })
  }

  const versionFileMatch = /^\/api\/nodes\/([0-9a-f-]+)\/versions\/([0-9a-f-]+)\/download$/.exec(path)
  if (versionFileMatch && method === "GET") {
    const node = db.prepare("SELECT id, name FROM nodes WHERE id = ? AND deleted = 0").get(versionFileMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    const version = db.prepare("SELECT blob_hash FROM versions WHERE id = ? AND node_id = ?").get(versionFileMatch[2], node.id) as any
    if (!version) return fail(res, 404, "version not found")
    const file = blobPath(BLOBS, version.blob_hash)
    if (!(await fileExists(file))) return fail(res, 410, "blob missing")
    return streamFile(req, res, file, node.name)
  }

  const versionRestoreMatch = /^\/api\/nodes\/([0-9a-f-]+)\/versions\/([0-9a-f-]+)\/restore$/.exec(path)
  if (versionRestoreMatch && method === "POST") {
    const node = db.prepare("SELECT id, blob_hash, size FROM nodes WHERE id = ? AND deleted = 0").get(versionRestoreMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    const version = db.prepare("SELECT id, blob_hash, size FROM versions WHERE id = ? AND node_id = ?").get(versionRestoreMatch[2], node.id) as any
    if (!version) return fail(res, 404, "version not found")
    if (!(await fileExists(blobPath(BLOBS, version.blob_hash)))) return fail(res, 410, "blob missing")
    tx(() => {
      // The current content becomes the newest history entry, the chosen one goes live.
      db.prepare("DELETE FROM versions WHERE id = ?").run(version.id)
      if (node.blob_hash) {
        db.prepare("INSERT INTO versions (id, node_id, blob_hash, size, created_at) VALUES (?, ?, ?, ?, ?)").run(
          randomUUID(), node.id, node.blob_hash, node.size ?? 0, Date.now()
        )
        db.prepare("UPDATE blobs SET refs = refs - 1 WHERE hash = ?").run(node.blob_hash)
      }
      db.prepare("UPDATE blobs SET refs = refs + 1 WHERE hash = ?").run(version.blob_hash)
      db.prepare("UPDATE nodes SET blob_hash = ?, size = ?, mtime = ? WHERE id = ?").run(version.blob_hash, version.size, Date.now(), node.id)
    })
    broadcast("files", { replaced: node.id })
    return sendJson(res, 200, { ok: true, nodeId: node.id, size: version.size })
  }

  if (method === "GET" && path === "/api/zip") {
    const nodeId = url.searchParams.get("node")
    const node = nodeId
      ? (db.prepare("SELECT id, name, kind FROM nodes WHERE id = ? AND deleted = 0").get(nodeId) as any)
      : null
    if (!node || node.kind !== "folder") return fail(res, 404, "folder not found")
    const { entries } = collectZipEntries(node.id)
    if (entries.length === 0) return fail(res, 404, "空文件夹")
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-disposition": contentDisposition(node.name + ".zip"),
      "cache-control": "no-store",
      "x-entry-count": String(entries.length),
    })
    await streamZip(res, entries)
    return
  }

  if (method === "GET" && path === "/api/pair-url") {
    const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim() || "http"
    const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost").split(",")[0].trim()
    const suffix = TOKEN ? "/?token=" + encodeURIComponent(TOKEN) : "/"
    return sendJson(res, 200, { url: proto + "://" + host + BASE + suffix })
  }

  const renameMatch = /^\/api\/nodes\/([0-9a-f-]+)\/rename$/.exec(path)
  if (renameMatch && method === "POST") {
    const body = await readJson(req)
    const node = db.prepare("SELECT id, name, parent_id FROM nodes WHERE id = ? AND deleted = 0").get(renameMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    if (node.id === INBOX) return fail(res, 400, "传输站不能改名")
    const name = sanitizeName(body.name)
    if (name === node.name) return sendJson(res, 200, { ok: true, name })
    const finalName = uniqueName(node.parent_id, name)
    db.prepare("UPDATE nodes SET name = ?, mtime = ? WHERE id = ?").run(finalName, Date.now(), node.id)
    broadcast("files", { renamed: node.id })
    return sendJson(res, 200, { ok: true, name: finalName })
  }

  const moveMatch = /^\/api\/nodes\/([0-9a-f-]+)\/move$/.exec(path)
  if (moveMatch && method === "POST") {
    const body = await readJson(req)
    const target = body.parentId || null
    const node = db.prepare("SELECT id, name, parent_id FROM nodes WHERE id = ? AND deleted = 0").get(moveMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    if (target === INBOX) return fail(res, 400, "不能移动到传输站")
    if (target) {
      const parent = db.prepare("SELECT id, kind FROM nodes WHERE id = ? AND deleted = 0").get(target) as any
      if (!parent || parent.kind !== "folder") return fail(res, 400, "目标不是文件夹")
      let cursor: string | null = target
      let guard = 0
      while (cursor && guard++ < 200) {
        if (cursor === node.id) return fail(res, 400, "不能移动到自己或自己的子文件夹")
        const row = db.prepare("SELECT parent_id FROM nodes WHERE id = ?").get(cursor) as any
        cursor = row ? row.parent_id : null
      }
    }
    if ((node.parent_id ?? null) === target) return sendJson(res, 200, { ok: true, name: node.name, unchanged: true })
    const name = uniqueName(target, node.name)
    db.prepare("UPDATE nodes SET parent_id = ?, name = ?, mtime = ? WHERE id = ?").run(target, name, Date.now(), node.id)
    broadcast("files", { moved: node.id })
    return sendJson(res, 200, { ok: true, name })
  }

  const deleteMatch = /^\/api\/nodes\/([0-9a-f-]+)$/.exec(path)
  if (deleteMatch && method === "DELETE") {
    if (deleteMatch[1] === INBOX) return fail(res, 400, "不能删除传输站")
    if (url.searchParams.get("purge") === "1") {
      const node = db.prepare("SELECT id FROM nodes WHERE id = ?").get(deleteMatch[1]) as any
      if (!node) return fail(res, 404, "not found")
      const hashes = purgeTree(node.id)
      await collectGarbage(hashes)
      broadcast("files", { deleted: node.id })
      return sendJson(res, 200, { ok: true, purged: true })
    }
    const node = db.prepare("SELECT 1 FROM nodes WHERE id = ? AND deleted = 0").get(deleteMatch[1])
    if (!node) return fail(res, 404, "not found")
    deleteTree(deleteMatch[1])
    broadcast("files", { deleted: deleteMatch[1] })
    return sendJson(res, 200, { ok: true })
  }

  const restoreMatch = /^\/api\/nodes\/([0-9a-f-]+)\/restore$/.exec(path)
  if (restoreMatch && method === "POST") {
    const node = db.prepare("SELECT id, name, parent_id, deleted FROM nodes WHERE id = ?").get(restoreMatch[1]) as any
    if (!node) return fail(res, 404, "not found")
    if (node.id === INBOX) return fail(res, 400, "传输站不能恢复")
    let parent = node.parent_id ?? null
    if (parent) {
      const row = db.prepare("SELECT id, deleted FROM nodes WHERE id = ?").get(parent) as any
      if (!row || row.deleted === 1) parent = null
    }
    const name = uniqueName(parent, node.name)
    const ids = subtreeIds(node.id)
    const stamp = Date.now()
    for (const id of ids) {
      db.prepare("UPDATE nodes SET deleted = 0, deleted_at = NULL WHERE id = ?").run(id)
    }
    db.prepare("UPDATE nodes SET parent_id = ?, name = ?, mtime = ? WHERE id = ?").run(parent, name, stamp, node.id)
    broadcast("files", { restored: node.id })
    return sendJson(res, 200, { ok: true, name, movedToRoot: (node.parent_id ?? null) !== parent })
  }

  if (method === "GET" && path === "/api/trash") {
    const rows = db.prepare(
      "SELECT n.id, n.name, n.kind, n.size, n.deleted_at, n.parent_id FROM nodes n WHERE n.deleted = 1 AND n.id <> ? " +
      "AND (n.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.deleted = 1)) " +
      "ORDER BY n.deleted_at DESC LIMIT 200"
    ).all(INBOX) as any[]
    const now = Date.now()
    return sendJson(res, 200, {
      items: rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, size: r.size, deletedAt: r.deleted_at, purgeAt: r.deleted_at + TRASH_TTL })),
      purgeInDays: Math.round(TRASH_TTL / 86400000),
      now,
    })
  }

  if (method === "DELETE" && path === "/api/trash") {
    const rows = db.prepare(
      "SELECT n.id FROM nodes n WHERE n.deleted = 1 AND n.id <> ? " +
      "AND (n.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.deleted = 1))"
    ).all(INBOX) as any[]
    const hashes: string[] = []
    for (const row of rows) hashes.push(...purgeTree(row.id))
    await collectGarbage(hashes)
    broadcast("files", { emptied: true })
    return sendJson(res, 200, { ok: true, removed: rows.length })
  }

  if (method === "GET" && path === "/api/search") {
    const raw = (url.searchParams.get("q") ?? "").trim()
    if (!raw) return sendJson(res, 200, { items: [], query: "" })
    // Trigram FTS needs at least three characters; shorter queries stay on LIKE.
    // Either way the row set is small, so both paths share the same shaping code.
    let rows: any[] = []
    if (raw.length >= 3) {
      try {
        const match = '"' + raw.replace(/"/g, '""') + '"'
        rows = db.prepare(
          "SELECT n.id, n.name, n.kind, n.size, n.parent_id, n.mtime, n.blob_hash FROM nodes_fts f JOIN nodes n ON n.rowid = f.rowid " +
          "WHERE nodes_fts MATCH ? AND n.deleted = 0 AND n.id <> ? ORDER BY n.mtime DESC LIMIT 100"
        ).all(match, INBOX) as any[]
      } catch (err: any) {
        console.error("[search] fts failed, using LIKE:", err?.message)
        rows = []
      }
    }
    if (rows.length === 0) {
      const like = "%" + raw.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%"
      rows = db.prepare(
        "SELECT id, name, kind, size, parent_id, mtime, blob_hash FROM nodes WHERE deleted = 0 AND id <> ? AND name LIKE ? ESCAPE '\\' ORDER BY mtime DESC LIMIT 100"
      ).all(INBOX, like) as any[]
    }
    const items = rows.map((r) => {
      const path: string[] = []
      let cur = r.parent_id
      let guard = 0
      while (cur && guard++ < 64) {
        const row = db.prepare("SELECT id, name, parent_id FROM nodes WHERE id = ?").get(cur) as any
        if (!row) break
        path.unshift(row.name)
        cur = row.parent_id
      }
      return { id: r.id, name: r.name, kind: r.kind, size: r.size, parentId: r.parent_id, mtime: r.mtime, path: path.join(" / "), thumbnail: thumbnailHref(BASE + "/api/thumbnail/" + r.id, r) }
    })
    return sendJson(res, 200, { items, query: raw })
  }

  if (method === "GET" && path === "/api/inbox") {
    const rows = db.prepare("SELECT id, name, size, mtime, expires_at FROM nodes WHERE parent_id = ? AND deleted = 0 AND kind = 'file' ORDER BY mtime DESC LIMIT 100").all(INBOX) as any[]
    return sendJson(res, 200, {
      items: rows.map((r) => ({ id: r.id, name: r.name, size: r.size, at: r.mtime, expiresAt: r.expires_at })),
      ttlHours: INBOX_TTL_H,
    })
  }

  const thumbnailMatch = /^\/api\/thumbnail\/([0-9a-f-]+)$/.exec(path)
  if (thumbnailMatch && method === "GET") {
    const node = db.prepare("SELECT name, kind, size, blob_hash FROM nodes WHERE id = ? AND deleted = 0").get(thumbnailMatch[1]) as ThumbnailNode | undefined
    return serveThumbnail(req, res, node, url.searchParams.get("v"))
  }

  const downloadMatch = /^\/api\/download\/([0-9a-f-]+)$/.exec(path)
  if (downloadMatch && method === "GET") {
    const row = db.prepare("SELECT id, name, blob_hash FROM nodes WHERE id = ? AND deleted = 0 AND kind = 'file'").get(downloadMatch[1]) as any
    if (!row || !row.blob_hash) return fail(res, 404, "not found")
    const file = blobPath(BLOBS, row.blob_hash)
    if (!(await fileExists(file))) return fail(res, 410, "blob missing")
    if (url.searchParams.get("burn") === "1") {
      res.on("finish", () => {
        const hashes = purgeTree(row.id)
        collectGarbage(hashes)
        broadcast("files", { deleted: row.id })
      })
    }
    const inline = url.searchParams.get("inline") === "1"
    return streamFile(req, res, file, row.name, inline, row.blob_hash)
  }

  if (method === "POST" && path === "/api/shares") {
    const body = await readJson(req)
    const node = db.prepare("SELECT id, kind FROM nodes WHERE id = ? AND deleted = 0").get(body.nodeId) as any
    if (!node) return fail(res, 404, "not found")
    if (node.id === INBOX) return fail(res, 400, "传输站不能分享")
    const hours = Number(body.ttlHours ?? 0)
    const expiresAt = hours > 0 ? Date.now() + hours * 3600 * 1000 : null
    // Reuse an existing link for the same file and the same lifetime instead of
    // stacking duplicates when the button is clicked twice.
    const existing = db.prepare(
      "SELECT token, expires_at FROM shares WHERE node_id = ? AND ttl_hours = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 1"
    ).get(node.id, hours, Date.now()) as any
    if (existing) return sendJson(res, 200, { token: existing.token, expiresAt: existing.expires_at, url: BASE + "/s/" + existing.token, reused: true })
    const token = randomBytes(12).toString("base64url")
    db.prepare("INSERT INTO shares (token, node_id, expires_at, created_at, downloads, ttl_hours) VALUES (?, ?, ?, ?, 0, ?)").run(token, node.id, expiresAt, Date.now(), hours)
    return sendJson(res, 200, { token, expiresAt, url: BASE + "/s/" + token })
  }

  if (method === "GET" && path === "/api/shares") {
    const rows = db.prepare("SELECT s.token, s.expires_at, s.created_at, s.downloads, n.name, n.kind, n.size, n.blob_hash FROM shares s JOIN nodes n ON n.id = s.node_id WHERE n.deleted = 0 ORDER BY s.created_at DESC LIMIT 100").all() as any[]
    const now = Date.now()
    return sendJson(res, 200, {
      items: rows.map((r) => {
        const url = BASE + "/s/" + r.token
        const expired = r.expires_at !== null && r.expires_at <= now
        const thumbnail = expired ? null : thumbnailHref(url + "/thumbnail", r)
        return { token: r.token, name: r.name, kind: r.kind, size: r.size, expiresAt: r.expires_at, createdAt: r.created_at, downloads: r.downloads, url, expired, thumbnail }
      }),
    })
  }

  const shareDel = /^\/api\/shares\/([A-Za-z0-9_-]+)$/.exec(path)
  if (shareDel && method === "DELETE") {
    db.prepare("DELETE FROM shares WHERE token = ?").run(shareDel[1])
    return sendJson(res, 200, { ok: true })
  }

  const pubMatch = /^\/s\/([A-Za-z0-9_-]+)(?:\/(download|thumbnail))?$/.exec(path)
  if (pubMatch && method === "GET") {
    const row = db.prepare("SELECT s.token, s.expires_at, s.node_id, n.name, n.kind, n.size, n.blob_hash FROM shares s JOIN nodes n ON n.id = s.node_id WHERE s.token = ? AND n.deleted = 0").get(pubMatch[1]) as any
    const action = pubMatch[2]
    if (!row || (row.expires_at !== null && row.expires_at <= Date.now())) {
      const message = row ? "链接已过期" : "链接不存在或已被删除"
      if (action === "thumbnail") return fail(res, row ? 410 : 404, message)
      const html = renderShareError(BASE, message)
      res.writeHead(row ? 410 : 404, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store" })
      res.end(html)
      return
    }
    const requested = url.searchParams.get("p")
    const node = resolveShareNode(row.node_id, requested)
    if (!node) {
      if (action === "thumbnail") return fail(res, 404, "内容不存在")
      const html = renderShareError(BASE, "内容不存在")
      res.writeHead(404, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store" })
      res.end(html)
      return
    }

    if (action === "thumbnail") {
      return serveThumbnail(req, res, node, url.searchParams.get("v"))
    }

    if (action === "download") {
      if (node.kind === "file") {
        if (!node.blob_hash) return fail(res, 404, "not found")
        const file = blobPath(BLOBS, node.blob_hash)
        if (!(await fileExists(file))) return fail(res, 410, "blob missing")
        const inline = url.searchParams.get("inline") === "1"
        if (!inline) db.prepare("UPDATE shares SET downloads = downloads + 1 WHERE token = ?").run(row.token)
        return streamFile(req, res, file, node.name, inline, node.blob_hash)
      }
      const { entries, total } = collectZipEntries(node.id)
      if (entries.length === 0) return fail(res, 404, "空文件夹")
      db.prepare("UPDATE shares SET downloads = downloads + 1 WHERE token = ?").run(row.token)
      const size = entries.reduce((sum, entry) => sum + entry.size, 0)
      console.log("[zip]", node.name, entries.length + " entries", Math.round(size / 1024) + "KB")
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-disposition": contentDisposition(node.name + ".zip"),
        "cache-control": "no-store",
        "x-entry-count": String(entries.length),
        "x-total-bytes": String(total),
      })
      await streamZip(res, entries)
      return
    }

    const crumbs = shareCrumbs(row.node_id, node.id)
    const parent = crumbs.at(-2)
    const images = parent && node.kind === "file" && previewKind(node.name) === "image"
      ? (db.prepare("SELECT id, name FROM nodes WHERE parent_id = ? AND kind = 'file' AND deleted = 0 ORDER BY name COLLATE NOCASE, id").all(parent.id) as { id: string; name: string }[])
        .filter((entry) => previewKind(entry.name) === "image")
      : []
    const children = node.kind === "folder"
      ? (db.prepare("SELECT id, name, kind, size, blob_hash FROM nodes WHERE parent_id = ? AND deleted = 0 ORDER BY (kind = 'folder') DESC, name COLLATE NOCASE, id").all(node.id) as { id: string; name: string; kind: string; size: number; blob_hash: string | null }[])
      : []
    const totalBytes = children.reduce((sum: number, child: any) => sum + (child.size || 0), 0)
    const html = renderSharePage({
      base: BASE,
      token: row.token,
      expiresAt: row.expires_at,
      node,
      crumbs,
      children,
      images,
      totalBytes,
    })
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store", "referrer-policy": "no-referrer" })
    res.end(html)
    return
  }

  if (method === "GET") return serveStatic(req, res, path)
  return fail(res, 404, "not found")
}

const server = http.createServer((req, res) => {
  const started = Date.now()
  handle(req, res)
    .catch((err: any) => {
      if (!res.headersSent) fail(res, 500, err?.message ?? "internal error")
      else res.end()
      console.error("[error]", req.method, req.url, err?.message)
    })
    .finally(() => {
      const status = res.statusCode
      console.log(req.method, req.url, status, Date.now() - started + "ms")
    })
})

setInterval(async () => {
  for (const res of subs) res.write(": ping\n\n")
  const now = Date.now()
    await collectGarbage(null)
  db.prepare("DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at < ?").run(now)
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now)
  const expired = db.prepare("SELECT id FROM nodes WHERE expires_at IS NOT NULL AND expires_at < ? AND deleted = 0").all(now) as any[]
  const expiredHashes: string[] = []
  for (const row of expired) expiredHashes.push(...purgeTree(row.id))
  if (expiredHashes.length > 0) await collectGarbage(expiredHashes)
  const stale = db.prepare("SELECT id FROM nodes WHERE deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ? AND id <> ?").all(now - TRASH_TTL, INBOX) as any[]
  const staleHashes: string[] = []
  for (const row of stale) staleHashes.push(...purgeTree(row.id))
  if (staleHashes.length > 0) await collectGarbage(staleHashes)
  // Abandoned upload sessions hold a .part file each; drop them after a day.
  try {
    const staleUploads = db.prepare("SELECT id, path FROM uploads WHERE created_at < ?").all(now - 24 * 3600 * 1000) as any[]
    for (const row of staleUploads) {
      await removeQuiet(row.path)
      db.prepare("DELETE FROM uploads WHERE id = ?").run(row.id)
    }
    if (staleUploads.length > 0) console.log("[reaper] dropped " + staleUploads.length + " stale upload(s)")
  } catch (err: any) {
    console.error("[reaper] upload sweep", err?.message)
  }
}, 30000).unref()

server.listen(PORT, HOST, () => {
  console.log("DriveSend " + VERSION + " listening on http://" + HOST + ":" + PORT)
  console.log("data dir: " + DATA)
})

// Finish in-flight responses instead of cutting a transfer mid-stream on restart.
let shuttingDown = false
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return
    shuttingDown = true
    console.log("[" + signal + "] draining connections")
    server.close(() => {
      try { db.close() } catch { /* already closed */ }
      process.exit(0)
    })
    setTimeout(() => process.exit(0), 15000).unref()
  })
}
