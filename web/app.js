import { sha256FileHex } from "./sha256.js"
import { attachThumbnail } from "./thumbnail.js?v=1"

const $ = (sel) => document.querySelector(sel)

const state = {
  view: "files",
  parent: null,
  breadcrumb: [],
  items: [],
  inbox: [],
  trash: [],
  selected: null,
  selection: new Set(),
  searching: false,
}

const deviceLabel = (() => {
  const ua = navigator.userAgent
  if (/Windows/.test(ua)) return "Windows"
  if (/Mac OS X/.test(ua)) return "macOS"
  if (/Android/.test(ua)) return "Android"
  if (/iPhone|iPad/.test(ua)) return "iOS"
  if (/Linux/.test(ua)) return "Linux"
  return "网页"
})()

function el(tag, attrs, kids) {
  const node = document.createElement(tag)
  if (attrs) {
    for (const key of Object.keys(attrs)) {
      const value = attrs[key]
      if (value === null || value === undefined) continue
      if (key === "class") node.className = value
      else if (key === "text") node.textContent = value
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value)
      else node.setAttribute(key, value)
    }
  }
  if (kids) for (const kid of kids) node.append(kid)
  return node
}

async function api(path, options) {
  const res = await fetch(path, options)
  let data = {}
  try { data = await res.json() } catch (err) { data = {} }
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status)
  return data
}

function post(path, body) {
  return api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
}

function humanSize(n) {
  if (!n) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (i === 0 ? String(v) : v.toFixed(1)) + " " + units[i]
}

function ago(ts) {
  const d = Date.now() - ts
  if (d < 60000) return "刚刚"
  if (d < 3600000) return Math.floor(d / 60000) + " 分钟前"
  if (d < 86400000) return Math.floor(d / 3600000) + " 小时前"
  return new Date(ts).toLocaleDateString("zh-CN")
}

function icon(name, kind) {
  if (kind === "folder") return "📁"
  const ext = (name.split(".").pop() || "").toLowerCase()
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "🖼"
  if (["mp4", "mov", "mkv", "avi"].includes(ext)) return "🎬"
  if (["mp3", "wav", "flac"].includes(ext)) return "🎵"
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "📦"
  if (ext === "pdf") return "📕"
  if (["doc", "docx"].includes(ext)) return "📘"
  if (["xls", "xlsx", "csv"].includes(ext)) return "📗"
  return "📄"
}

const ICON_PATHS = {
  download: "M12 4v10m0 0l-4-4m4 4l4-4M5 19h14",
  downloadCheck: "M11 4v9m0 0l-3.5-3.5M11 13l3.5-3.5M4 19h6M15.5 18.2l1.9 1.9 3.6-4",
  share: "M12 15.5V4m0 0L7.5 8.5M12 4l4.5 4.5M5 13.5V18a2 2 0 002 2h10a2 2 0 002-2v-4.5",
  trash: "M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0110.7 4h2.6a1.2 1.2 0 011.2 1.2V7M6.5 7l.9 12.1A1.2 1.2 0 008.6 20h6.8a1.2 1.2 0 001.2-1.1L17.5 7",
  move: "M3.2 7.2a1.8 1.8 0 011.8-1.8h3.6l1.8 1.8h8.4a1.8 1.8 0 011.8 1.8v7.2a1.8 1.8 0 01-1.8 1.8H5a1.8 1.8 0 01-1.8-1.8V7.2zM12 10.6v4.6m0 0l-2-2m2 2l2-2",
  rename: "M4 20h4.2L19 9.2a2.1 2.1 0 00-3-3L5.2 17 4 20zM14.5 7.5l3 3",
  restore: "M4 12a8 8 0 108-8M4 12V6m0 6h6",
  open: "M14 4h6m0 0v6m0-6l-8 8M9 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-3",
  versions: "M12 8v4l3 2M4.5 12a7.5 7.5 0 111.9 5M4.5 12V7.5m0 4.5H9",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  sun: "M12 4.2v1.6M12 18.2v1.6M4.2 12h1.6M18.2 12h1.6M6.5 6.5l1.1 1.1M16.4 16.4l1.1 1.1M17.5 6.5l-1.1 1.1M7.6 16.4l-1.1 1.1M12 8.4a3.6 3.6 0 100 7.2 3.6 3.6 0 000-7.2z",
  moon: "M20 14.2A8.2 8.2 0 019.8 4 8.4 8.4 0 1020 14.2z",
}

const THEME_KEY = "ds.theme"
// Auto switches at these hours; the OS preference wins when it asks for dark.
const THEME_NIGHT_START = 19
const THEME_NIGHT_END = 7

function themeMode() {
  const stored = localStorage.getItem(THEME_KEY)
  return stored === "light" || stored === "dark" || stored === "auto" ? stored : "auto"
}

function resolveTheme(mode) {
  if (mode === "light" || mode === "dark") return mode
  const hour = new Date().getHours()
  return hour >= THEME_NIGHT_START || hour < THEME_NIGHT_END ? "dark" : "light"
}

function iconSvg(kind) {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.7")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  const path = document.createElementNS(ns, "path")
  path.setAttribute("d", ICON_PATHS[kind])
  svg.append(path)
  return svg
}

function applyTheme(mode, announce) {
  const resolved = resolveTheme(mode)
  document.documentElement.dataset.theme = resolved
  document.documentElement.style.colorScheme = resolved
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute("content", resolved === "dark" ? "#0b0d12" : "#f5f5f7")
  const button = $("#themeBtn")
  if (button) {
    button.innerHTML = ""
    button.append(iconSvg(mode === "auto" ? "versions" : resolved === "dark" ? "moon" : "sun"))
    const label = mode === "auto"
      ? "主题：自动（" + THEME_NIGHT_START + ":00–" + String(THEME_NIGHT_END).padStart(2, "0") + ":00 深色）"
      : "主题：" + (mode === "dark" ? "深色" : "浅色")
    button.title = label
    button.setAttribute("aria-label", label)
  }
  if (announce) {
    toast(mode === "auto" ? "主题跟随时间切换" : mode === "dark" ? "已切换到深色" : "已切换到浅色")
  }
}

function cycleTheme() {
  const next = { auto: "light", light: "dark", dark: "auto" }[themeMode()] || "auto"
  localStorage.setItem(THEME_KEY, next)
  applyTheme(next, true)
}

function startThemeClock() {
  applyTheme(themeMode(), false)
  // Re-evaluate on the minute so the switch happens near the boundary, and when the
  // tab regains focus after sitting in the background.
  setInterval(() => { if (themeMode() === "auto") applyTheme("auto", false) }, 60000)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && themeMode() === "auto") applyTheme("auto", false)
  })

}

function opBtn(kind, title, onclick, variant) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "op" + (variant ? " " + variant : "")
  button.title = title
  button.setAttribute("aria-label", title)
  button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICON_PATHS[kind] + '"/></svg>'
  button.addEventListener("click", onclick)
  return button
}

async function copyText(text) {
  try {
    if (window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch (err) {
    // fall through
  }
  try {
    const area = document.createElement("textarea")
    area.value = text
    area.style.position = "fixed"
    area.style.top = "-1000px"
    area.style.opacity = "0"
    document.body.append(area)
    area.select()
    const ok = document.execCommand("copy")
    area.remove()
    return ok
  } catch (err) {
    return false
  }
}

const PDF_THUMB_MAX_BYTES = 40 * 1024 * 1024

// ---------- pdf.js ----------
const pdfjs = window.pdfjsLib || null
if (pdfjs) pdfjs.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js"

const pdfDocs = new Map()     // nodeId -> Promise<PDFDocumentProxy>
const pdfThumbs = new Map()   // nodeId -> data URL

// Thumbnails cost a real render, so keep them across reloads and folder changes.
// IndexedDB is used because localStorage would blow its ~5 MB budget quickly.
const thumbStore = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db)
    if (!window.indexedDB) return Promise.resolve(null)
    return new Promise((resolve) => {
      const req = indexedDB.open("drivesend-thumbs", 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains("thumbs")) db.createObjectStore("thumbs")
      }
      req.onsuccess = () => { this.db = req.result; resolve(this.db) }
      req.onerror = () => resolve(null)
    })
  },
  async get(key) {
    const db = await this.open()
    if (!db) return null
    return new Promise((resolve) => {
      try {
        const req = db.transaction("thumbs", "readonly").objectStore("thumbs").get(key)
        req.onsuccess = () => resolve(req.result || null)
        req.onerror = () => resolve(null)
      } catch (err) { resolve(null) }
    })
  },
  async set(key, value) {
    const db = await this.open()
    if (!db) return
    try {
      db.transaction("thumbs", "readwrite").objectStore("thumbs").put(value, key)
    } catch (err) { /* quota or blocked: thumbnails are optional */ }
  },
}
const pdfRenderQueue = []
let pdfRenderActive = 0
const PDF_RENDER_CONCURRENCY = 2

function loadPdfDoc(id) {
  if (!pdfjs) return Promise.reject(new Error("pdf.js 未加载"))
  if (!pdfDocs.has(id)) {
    pdfDocs.set(id, pdfjs.getDocument({ url: "api/download/" + id + "?inline=1", withCredentials: true }).promise)
  }
  return pdfDocs.get(id)
}

function schedulePdfThumb(id, item) {
  const job = () => renderPdfThumb(id, item)
  const task = { job }
  const index = pdfRenderQueue.findIndex((t) => t.id === id)
  if (index >= 0) return pdfRenderQueue[index].promise
  const promise = new Promise((resolve) => {
    pdfRenderQueue.push({ id, job: async () => { try { resolve(await job()) } catch (e) { resolve(null) } } })
  })
  pdfRenderQueue[pdfRenderQueue.length - 1].promise = promise
  pumpPdfQueue()
  return promise
}

function pumpPdfQueue() {
  while (pdfRenderActive < PDF_RENDER_CONCURRENCY && pdfRenderQueue.length > 0) {
    const task = pdfRenderQueue.shift()
    pdfRenderActive++
    Promise.resolve(task.job()).finally(() => {
      pdfRenderActive--
      pumpPdfQueue()
    })
  }
}

async function renderPdfThumb(id, item) {
  if (pdfThumbs.has(id)) return pdfThumbs.get(id)
  const cached = await thumbStore.get(id)
  if (cached && cached.mtime === item.mtime && cached.url) {
    pdfThumbs.set(id, cached.url)
    return cached.url
  }
  const doc = await loadPdfDoc(id)
  const page = await doc.getPage(1)
  const base = page.getViewport({ scale: 1 })
  const target = 56 * 2
  const scale = Math.min(target / base.width, target / base.height)
  const viewport = page.getViewport({ scale: Math.max(0.1, scale) })
  const canvas = document.createElement("canvas")
  canvas.width = Math.ceil(viewport.width)
  canvas.height = Math.ceil(viewport.height)
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = "#fff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvasContext: ctx, viewport }).promise
  const url = canvas.toDataURL("image/png")
  pdfThumbs.set(id, url)
  thumbStore.set(id, { url, mtime: item.mtime })
  return url
}

function fileGlyph(item) {
  if (item.thumbnail) return rasterGlyph(item, "icon raster-glyph")
  const kind = item.kind === "file" ? previewKind(item.name) : null
  if (kind === "pdf" && pdfjs && item.size <= PDF_THUMB_MAX_BYTES) {
    const holder = el("div", { class: "thumb thumb-pdf" })
    const img = document.createElement("img")
    img.className = "thumb"
    img.alt = ""
    img.addEventListener("error", () => {
      holder.replaceWith(el("div", { class: "icon", text: icon(item.name, item.kind) }))
    })
    holder.append(img)
    // A known thumbnail paints immediately; only an uncached one goes through the queue.
    const known = pdfThumbs.get(item.id)
    if (known) {
      img.src = known
      return holder
    }
    schedulePdfThumb(item.id, item).then((url) => {
      if (url) img.src = url
      else holder.replaceWith(el("div", { class: "icon", text: icon(item.name, item.kind) }))
    })
    return holder
  }
  return el("div", { class: "icon", text: icon(item.name, item.kind) })
}

function rasterGlyph(item, className) {
  const glyph = el("div", { class: className, "aria-hidden": "true", text: icon(item.name, item.kind) })
  if (item.thumbnail) {
    const image = el("img", { class: "thumb", "data-thumbnail": item.thumbnail, decoding: "async", alt: "" })
    glyph.append(image)
    attachThumbnail(image)
  }
  return glyph
}

function toast(text, isError) {
  const node = el("div", { class: "toast" + (isError ? " err" : ""), text })
  $("#toasts").append(node)
  setTimeout(() => node.remove(), 5000)
}

function openModal(titleText, render) {
  const backdrop = el("div", { class: "modal-backdrop" })
  const card = el("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "modal-title" }, [
    el("div", { class: "modal-title", id: "modal-title", text: titleText }),
  ])
  const body = el("div", { class: "modal-body" })
  card.append(body)
  backdrop.append(card)
  document.body.append(backdrop)
  const cleanups = []
  const onKey = (event) => { if (event.key === "Escape") close() }
  function close() {
    for (const fn of cleanups) {
      try { fn() } catch (err) { /* ignore */ }
    }
    backdrop.remove()
    document.removeEventListener("keydown", onKey)
  }
  document.addEventListener("keydown", onKey)
  backdrop.addEventListener("mousedown", (event) => { if (event.target === backdrop) close() })
  render(body, close, card, { onClose: (fn) => cleanups.push(fn) })
  return close
}

function promptModal(titleText, defaultValue, placeholder, onOk) {
  openModal(titleText, (body, close) => {
    const input = el("input", { class: "field", value: defaultValue, placeholder })
    const submit = () => {
      const text = input.value.trim()
      if (!text) return
      close()
      onOk(text)
    }
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") submit() })
    body.append(input)
    body.append(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn ghost", text: "取消", onclick: close }),
      el("button", { class: "btn", text: "确定", onclick: submit }),
    ]))
    setTimeout(() => { input.focus(); input.select() }, 40)
  })
}

function confirmModal(titleText, message, onOk, action = "删除") {
  openModal(titleText, (body, close) => {
    body.append(el("div", { class: "modal-text", text: message }))
    body.append(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn ghost", text: "取消", onclick: close }),
      el("button", { class: "btn danger", text: action, onclick: () => { close(); onOk() } }),
    ]))
  })
}

const PREVIEW_LIMITS = { text: 512 * 1024 }

function previewKind(name) {
  const ext = (name.split(".").pop() || "").toLowerCase()
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"].includes(ext)) return "image"
  if (ext === "pdf") return "pdf"
  if (["mp4", "webm", "mov", "m4v"].includes(ext)) return "video"
  if (["mp3", "wav", "flac", "m4a", "ogg", "aac"].includes(ext)) return "audio"
  if (["txt", "md", "json", "log", "csv", "js", "ts", "css", "html", "xml", "yml", "yaml", "ini", "sh"].includes(ext)) return "text"
  return null
}

function openPreview(item, siblings) {
  const files = (siblings || []).filter((entry) => entry.kind === "file")
  let index = files.findIndex((entry) => entry.id === item.id)
  if (index < 0) { files.unshift(item); index = 0 }

  openModal(item.name, (body, close, modal, api) => {
    modal.classList.add("preview")
    const stage = el("div", { class: "preview-stage" })
    const meta = el("div", { class: "hint preview-meta" })
    const prev = el("button", { class: "preview-nav prev", text: "‹", title: "上一个", "aria-label": "上一个" })
    const next = el("button", { class: "preview-nav next", text: "›", title: "下一个", "aria-label": "下一个" })

    function show(i) {
      index = (i + files.length) % files.length
      const current = files[index]
      const kind = previewKind(current.name)
      stage.innerHTML = ""
      stage.classList.toggle("is-plain", kind === null)
      const url = "api/download/" + current.id + "?inline=1"
      if (kind === "image") {
        stage.append(el("img", { src: url, alt: current.name }))
      } else if (kind === "pdf") {
        window.open("view/" + current.id, "_blank", "noopener")
        close()
        return
      } else if (kind === "video") {
        const video = document.createElement("video")
        video.src = url
        video.controls = true
        video.playsInline = true
        stage.append(video)
      } else if (kind === "audio") {
        const audio = document.createElement("audio")
        audio.src = url
        audio.controls = true
        stage.append(audio)
      } else if (kind === "text") {
        if (current.size > PREVIEW_LIMITS.text) {
          stage.append(el("div", { class: "preview-empty" }, [
            el("div", { class: "preview-big", text: "📄" }),
            el("div", { text: "文件太大，暂不预览（" + humanSize(current.size) + "）" }),
          ]))
        } else {
          const pre = el("pre", { class: "preview-text", text: "加载中…" })
          stage.append(pre)
          fetch(url)
            .then((res) => res.text())
            .then((text) => { pre.textContent = text.slice(0, PREVIEW_LIMITS.text) })
            .catch(() => { pre.textContent = "加载失败" })
        }
      } else {
        stage.append(el("div", { class: "preview-empty" }, [
          el("div", { class: "preview-big", text: icon(current.name) }),
          el("div", { text: "这种格式不支持预览" }),
          el("button", {
            class: "btn small", text: "下载",
            onclick: () => { window.location.href = "api/download/" + current.id },
          }),
        ]))
      }
      meta.textContent = (index + 1) + " / " + files.length + " · " + humanSize(current.size)
      modal.querySelector(".modal-title").textContent = current.name
      const multiple = files.length > 1
      prev.hidden = !multiple
      next.hidden = !multiple
    }

    prev.addEventListener("click", () => show(index - 1))
    next.addEventListener("click", () => show(index + 1))
    const onKey = (event) => {
      if (event.key === "ArrowLeft") { event.preventDefault(); show(index - 1) }
      if (event.key === "ArrowRight") { event.preventDefault(); show(index + 1) }
    }
    document.addEventListener("keydown", onKey)
    api.onClose(() => document.removeEventListener("keydown", onKey))

    body.append(stage, el("div", { class: "preview-pagination" }, [prev, meta, next]), el("div", { class: "modal-actions" }, [
      el("button", { class: "btn ghost", text: "下载", onclick: () => { window.location.href = "api/download/" + files[index].id } }),
      el("button", { class: "btn", text: "关闭", onclick: close }),
    ]))
    show(index)
  })
}

function openShare(item) {
  openModal("分享「" + item.name + "」", (body, close) => {
    const choices = [["1 小时", 1], ["24 小时", 24], ["7 天", 168], ["永久", 0]]
    const remembered = Number(localStorage.getItem("ds.shareTtl"))
    let selected = choices.some((c) => c[1] === remembered) ? remembered : 24
    const seg = el("div", { class: "seg" })
    for (const [label, hours] of choices) {
      const button = el("button", {
        class: "seg-item" + (hours === selected ? " is-on" : ""),
        text: label,
        onclick: () => {
          selected = hours
          for (const other of seg.children) other.classList.toggle("is-on", other === button)
        },
      })
      seg.append(button)
    }
    const result = el("div", { class: "share-result" })
    const primary = el("button", { class: "btn", text: "创建链接" })
    // One handler, three states. Assigning a second onclick on top of the listener
    // used to fire the create path again, which produced two links per share.
    let phase = "idle"
    primary.addEventListener("click", async () => {
      if (phase === "done") { close(); return }
      if (phase === "busy") return
      phase = "busy"
      primary.disabled = true
      primary.textContent = "创建中…"
      try {
        localStorage.setItem("ds.shareTtl", String(selected))
        const data = await post("api/shares", { nodeId: item.id, ttlHours: selected })
        const url = location.origin + data.url
        const copied = await copyText(url)
        result.append(el("div", { class: "share-url", text: url }))
        result.append(el("div", { class: "hint", text: copied ? "已复制到剪贴板" : "复制失败，可以手动选中上方的链接" }))
        phase = "done"
        primary.disabled = false
        primary.textContent = "完成"
        toast("分享链接已生成")
        refreshState()
      } catch (err) {
        phase = "idle"
        primary.disabled = false
        primary.textContent = "重试"
        toast(err.message, true)
      }
    })
    body.append(el("div", { class: "hint", text: "链接有效期" }))
    body.append(seg)
    body.append(result)
    body.append(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn ghost", text: "取消", onclick: close }),
      primary,
    ]))
  })
}

let sharesRenderId = 0
async function loadShares() {
  const renderId = ++sharesRenderId
  let data
  try {
    data = await api("api/shares")
  } catch (err) {
    toast(err.message, true)
    return
  }
  if (renderId !== sharesRenderId || state.view !== "shares" || state.searching) return
  const box = $("#crumbs")
  box.innerHTML = ""
  box.append(el("span", { text: "分享链接" }))
  const list = $("#list")
  list.innerHTML = ""
  if (!data.items.length) {
    list.append(el("div", { class: "empty" }, [
      el("div", { text: "还没有分享链接。" }),
      el("div", { class: "rail-hint", text: "在文件行上点分享按钮即可生成，链接可以设有效期或永久。" }),
    ]))
    return
  }
  for (const share of data.items) {
    const glyph = rasterGlyph(share, "share-glyph icon")
    const name = share.expired
      ? el("span", { class: "name", text: share.name, title: share.name })
      : el("a", { class: "name", href: share.url, target: "_blank", rel: "noopener", text: share.name, title: share.name })
    const info = el("div", { class: "share-info" }, [
      name,
      el("div", { class: "share-details", text: (share.kind === "folder" ? "文件夹" : humanSize(share.size)) + " · 下载 " + share.downloads + " 次" }),
    ])
    const validity = share.expired ? "已过期" : share.expiresAt
      ? "有效期至 " + new Date(share.expiresAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
      : "永久有效"
    const status = el("div", { class: "share-status" + (share.expired ? " is-expired" : ""), text: validity })
    const ops = el("div", { class: "ops" })
    if (!share.expired) {
      ops.append(el("button", { class: "btn ghost small", text: "复制链接", onclick: async () => {
        const ok = await copyText(location.origin + share.url)
        toast(ok ? "已复制" : "复制失败，可在分享页复制地址栏链接")
      } }))
    }
    ops.append(opBtn("trash", "撤销链接", () => {
      confirmModal("撤销分享", "撤销后，原链接将无法访问「" + share.name + "」。", async () => {
        try {
          await api("api/shares/" + share.token, { method: "DELETE" })
          await loadShares()
          toast("已撤销分享")
        } catch (err) {
          toast(err.message, true)
        }
      }, "撤销")
    }, "danger"))
    list.append(el("div", { class: "row share-row" }, [
      glyph, info, status, ops,
    ]))
  }
}

let draggedNode = null

async function moveNode(nodeId, targetId, nodeName) {
  try {
    const res = await post("api/nodes/" + nodeId + "/move", { parentId: targetId })
    toast(res.unchanged ? "已经在这里了" : ("已移动「" + nodeName + "」" + (res.name && res.name !== nodeName ? "，重命名为 " + res.name : "")))
    loadFiles(state.parent)
  } catch (err) {
    toast(err.message, true)
  }
}

async function openVersions(item) {
  let data
  try {
    data = await api("api/nodes/" + item.id + "/versions")
  } catch (err) {
    toast(err.message, true)
    return
  }
  openModal("「" + item.name + "」的历史版本", (body, close) => {
    const list = el("div", { class: "ver-list" })
    list.append(el("div", { class: "ver-row current" }, [
      el("div", { class: "ver-main" }, [
        el("div", { class: "ver-when", text: "当前版本" }),
        el("div", { class: "ver-size", text: humanSize(data.current.size) }),
      ]),
    ]))
    if (!data.items.length) {
      list.append(el("div", { class: "hint", text: "还没有历史版本。每次「替换为新版本」都会把旧内容存到这里。" }))
    }
    for (const version of data.items) {
      list.append(el("div", { class: "ver-row" }, [
        el("div", { class: "ver-main" }, [
          el("div", { class: "ver-when", text: new Date(version.at).toLocaleString("zh-CN") }),
          el("div", { class: "ver-size", text: humanSize(version.size) }),
        ]),
        el("div", { class: "ver-ops" }, [
          el("button", {
            class: "btn ghost small", text: "下载",
            onclick: () => { window.location.href = "api/nodes/" + item.id + "/versions/" + version.id + "/download" },
          }),
          el("button", {
            class: "btn ghost small", text: "恢复",
            onclick: async () => {
              try {
                await post("api/nodes/" + item.id + "/versions/" + version.id + "/restore", {})
                toast("已恢复到该版本")
                close()
                loadFiles(state.parent)
                refreshState()
              } catch (err) {
                toast(err.message, true)
              }
            },
          }),
        ]),
      ]))
    }
    body.append(list)
    body.append(el("div", { class: "hint", text: "最多保留最近 " + (data.maxVersions || 10) + " 个版本，更早的会自动清理。" }))
    body.append(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn", text: "关闭", onclick: close }),
    ]))
  })
}

function openRename(item) {
  promptModal("重命名", item.name, "新名称", async (name) => {
    try {
      const res = await post("api/nodes/" + item.id + "/rename", { name })
      toast(res.name === name ? "已重命名" : "已重命名为 " + res.name)
      if (state.view === "files") loadFiles(state.parent)
      else if (state.view === "inbox") loadInbox()
    } catch (err) {
      toast(err.message, true)
    }
  })
}

async function openPair() {
  let data
  try {
    data = await api("api/pair-url")
  } catch (err) {
    toast(err.message, true)
    return
  }
  openModal("手机扫码打开", (body, close) => {
    if (!window.qrcode) {
      body.append(el("div", { class: "hint", text: "二维码组件没有加载，请刷新页面重试" }))
      return
    }
    const generator = window.qrcode(0, "M")
    generator.addData(data.url)
    generator.make()
    const box = el("div", { class: "qr" })
    box.innerHTML = generator.createSvgTag({ cellSize: 8, margin: 16 })
    body.append(box)
    body.append(el("div", { class: "share-url", text: data.url }))
    body.append(el("div", { class: "hint", text: "用手机相机或微信扫一下，会自动登录并进入传输站。" }))
    body.append(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn", text: "完成", onclick: close }),
    ]))
  })
}

function openMove(item, currentParent) {
  openMoveFor([item.id], item.name, currentParent, () => loadFiles(state.parent))
}

function openMoveFor(ids, displayName, currentParent, onDone) {
  const blocked = new Set(ids)
  openModal("移动「" + displayName + "」" + (ids.length > 1 ? " 等 " + ids.length + " 项" : ""), (body, close) => {
    let target = currentParent
    const crumbs = el("div", { class: "crumbs" })
    const picker = el("div", { class: "picker" })
    const confirm = el("button", { class: "btn", text: "移到这里" })
    confirm.addEventListener("click", async () => {
      close()
      let moved = 0
      for (const id of ids) {
        try {
          await post("api/nodes/" + id + "/move", { parentId: target })
          moved++
        } catch (err) {
          toast(err.message, true)
        }
      }
      if (moved > 0) toast("已移动 " + moved + " 项")
      if (onDone) onDone()
      else loadFiles(state.parent)
    })
    async function render() {
      let data
      try {
        data = await api("api/files" + (target ? "?parent=" + encodeURIComponent(target) : ""))
      } catch (err) {
        toast(err.message, true)
        return
      }
      crumbs.innerHTML = ""
      crumbs.append(el("button", { text: "全部文件", onclick: () => { target = null; render() } }))
      for (const crumb of data.breadcrumb) {
        crumbs.append(el("span", { class: "sep", text: "/" }))
        crumbs.append(el("button", { text: crumb.name, onclick: () => { target = crumb.id; render() } }))
      }
      picker.innerHTML = ""
      const folders = data.items.filter((entry) => entry.kind === "folder" && !blocked.has(entry.id))
      if (!folders.length) picker.append(el("div", { class: "hint", text: "这里没有子文件夹" }))
      for (const folder of folders) {
        picker.append(el("button", {
          class: "picker-item",
          text: "📁  " + folder.name,
          onclick: () => { target = folder.id; render() },
        }))
      }
      confirm.disabled = (data.parent ?? null) === (currentParent ?? null)
    }
    body.append(crumbs, picker, el("div", { class: "modal-actions" }, [
      el("button", { class: "btn ghost", text: "取消", onclick: close }),
      confirm,
    ]))
    render()
  })
}

function updateBatchBar() {
  const bar = $("#batchBar")
  const count = state.selection.size
  bar.hidden = count === 0
  $("#batchCount").textContent = "已选 " + count + " 项"
  for (const row of document.querySelectorAll(".row")) {
    const box = row.querySelector(".pick")
    if (box) box.checked = state.selection.has(row.dataset.id)
    row.classList.toggle("is-selected", state.selection.has(row.dataset.id))
  }
}

function clearSelection() {
  state.selection.clear()
  updateBatchBar()
}

function makeCheckbox(item) {
  const wrap = el("label", { class: "pick-wrap" })
  const box = el("input", { type: "checkbox", class: "pick", "aria-label": "选择 " + item.name })
  box.addEventListener("change", () => {
    if (box.checked) state.selection.add(item.id)
    else state.selection.delete(item.id)
    updateBatchBar()
  })
  wrap.append(box)
  return wrap
}

async function batchDelete() {
  const ids = Array.from(state.selection)
  if (!ids.length) return
  confirmModal("删除 " + ids.length + " 项", "这些内容会进入回收站，可以恢复。", async () => {
    let ok = 0
    for (const id of ids) {
      try { await api("api/nodes/" + id, { method: "DELETE" }); ok++ } catch (err) { /* keep going */ }
    }
    clearSelection()
    toast("已移入回收站 " + ok + " 项")
    loadFiles(state.parent)
    refreshState()
  })
}

async function batchMove() {
  const ids = Array.from(state.selection)
  if (!ids.length) return
  const first = state.items.find((i) => i.id === ids[0]) || { id: ids[0], name: ids.length + " 项" }
  openMoveFor(ids, first.name, state.parent, () => {
    clearSelection()
    loadFiles(state.parent)
  })
}

async function loadTrash() {
  const renderId = ++trashRenderId
  let data
  try {
    data = await api("api/trash")
  } catch (err) {
    toast(err.message, true)
    return
  }
  if (renderId !== trashRenderId) return
  const box = $("#crumbs")
  box.innerHTML = ""
  box.append(el("span", { text: "回收站" }))
  const list = $("#list")
  list.innerHTML = ""
  state.trash = data.items
  if (!data.items.length) {
    list.append(el("div", { class: "empty", text: "回收站是空的。" }))
    return
  }
  for (const item of data.items) {
    const row = el("div", { class: "row" }, [
      el("div", { class: "icon", text: icon(item.name, item.kind) }),
      el("div", { class: "name", text: item.name }),
      el("div", { class: "size", text: item.kind === "folder" ? "" : humanSize(item.size) }),
      el("div", { class: "time", text: ago(item.deletedAt) + "删除" }),
      el("div", { class: "ops" }),
    ])
    const ops = row.querySelector(".ops")
    ops.append(opBtn("restore", "恢复", () => restoreNode(item)))
    ops.append(opBtn("trash", "彻底删除", () => purgeNode(item), "danger"))
    list.append(row)
  }
  list.append(el("div", { class: "trash-foot" }, [
    el("span", { class: "hint", text: "回收站中的内容保留 " + data.purgeInDays + " 天后自动清除" }),
    el("button", {
      class: "btn ghost small danger-text", text: "清空回收站",
      onclick: () => confirmModal("清空回收站", "所有内容将被永久删除，无法恢复。", async () => {
        try {
          const res = await api("api/trash", { method: "DELETE" })
          toast("已永久删除 " + res.removed + " 项")
          loadTrash()
          refreshState()
        } catch (err) { toast(err.message, true) }
      }),
    }),
  ]))
}

async function restoreNode(item) {
  try {
    const res = await post("api/nodes/" + item.id + "/restore", {})
    toast(res.movedToRoot ? "已恢复到根目录（原位置已不存在）" : "已恢复")
    loadTrash()
    refreshState()
  } catch (err) {
    toast(err.message, true)
  }
}

async function purgeNode(item) {
  confirmModal("彻底删除", "「" + item.name + "」将被永久删除，无法恢复。", async () => {
    try {
      await api("api/nodes/" + item.id + "?purge=1", { method: "DELETE" })
      loadTrash()
      refreshState()
    } catch (err) { toast(err.message, true) }
  })
}

let trashRenderId = 0
let searchRenderId = 0
async function loadSearch(query) {
  const renderId = ++searchRenderId
  let data
  try {
    data = await api("api/search?q=" + encodeURIComponent(query))
  } catch (err) {
    toast(err.message, true)
    return
  }
  if (renderId !== searchRenderId) return
  const box = $("#crumbs")
  box.innerHTML = ""
  box.append(el("span", { text: "搜索「" + data.query + "」 · " + data.items.length + " 个结果" }))
  const list = $("#list")
  list.innerHTML = ""
  if (!data.items.length) {
    list.append(el("div", { class: "empty", text: "没有找到匹配的文件。" }))
    return
  }
  for (const item of data.items) {
    const isFolder = item.kind === "folder"
    const row = el("div", { class: "row" }, [
      fileGlyph(item),
      el("button", {
        type: "button",
        class: "name" + (isFolder ? " folder" : ""),
        title: item.name,
        text: item.name,
        onclick: () => {
        if (isFolder) { $("#searchInput").value = ""; exitSearch(); loadFiles(item.id) }
        else openPreview(item, data.items)
      },
      }),
      el("div", { class: "size", text: isFolder ? "" : humanSize(item.size) }),
      el("div", { class: "time", text: item.path || "根目录" }),
      el("div", { class: "ops" }),
    ])
    const ops = row.querySelector(".ops")
    if (!isFolder) ops.append(opBtn("download", "下载", () => { window.location.href = "api/download/" + item.id }))
    ops.append(opBtn("move", "所在位置", () => { $("#searchInput").value = ""; exitSearch(); loadFiles(item.parentId) }))
    list.append(row)
  }
}

function exitSearch() {
  state.searching = false
  $("#searchInput").blur()
}

// Depends on state.parent, which changes on every folder navigation, so it cannot
// live in setView alone: entering a folder goes through loadFiles.
function syncToolbar() {
  const view = state.view
  $("#qrBtn").hidden = view !== "inbox"
  $("#zipBtn").hidden = view !== "files" || !state.parent
  $("#pickFolder").style.display = view === "trash" || view === "shares" ? "none" : ""
}

function setView(view) {
  state.view = view
  for (const btn of document.querySelectorAll(".nav-item")) {
    btn.classList.toggle("is-active", btn.dataset.view === view)
  }
  $("#newFolder").style.display = view === "inbox" || view === "trash" || view === "shares" ? "none" : ""
  syncToolbar()
  $("#pick").style.display = view === "trash" || view === "shares" ? "none" : ""
  clearSelection()
  if (view === "files") loadFiles(state.parent)
  if (view === "inbox") loadInbox()
  if (view === "shares") loadShares()
  if (view === "trash") loadTrash()
}

let filesRenderId = 0
let filesOffset = 0
const FILES_PAGE = 200

async function loadFiles(parent, append) {
  const renderId = ++filesRenderId
  const offset = append ? filesOffset : 0
  try {
    const query = []
    if (parent) query.push("parent=" + encodeURIComponent(parent))
    query.push("limit=" + FILES_PAGE)
    if (offset) query.push("offset=" + offset)
    const data = await api("api/files?" + query.join("&"))
    if (renderId !== filesRenderId) return
    filesOffset = offset + data.items.length
    state.total = data.total
    state.hasMore = data.hasMore
    state.parent = data.parent
    state.breadcrumb = data.breadcrumb
    state.items = append ? state.items.concat(data.items) : data.items
    state.selected = null
    state.searching = false
    renderCrumbs()
    renderFiles()
    updateBatchBar()
    syncToolbar()
  } catch (err) {
    toast(err.message, true)
  }
}

function renderCrumbs() {
  const box = $("#crumbs")
  box.innerHTML = ""
  box.append(el("button", { text: "全部文件", onclick: () => loadFiles(null) }))
  for (const crumb of state.breadcrumb) {
    box.append(el("span", { class: "sep", text: "/" }))
    box.append(el("button", { text: crumb.name, title: crumb.name, onclick: () => loadFiles(crumb.id) }))
  }
  box.scrollLeft = box.scrollWidth
}

function addFileMenu(ops, name) {
  const actions = [...ops.children]
  const more = opBtn("more", "文件操作", () => {
    openModal(name, (body, close, card, modal) => {
      card.classList.add("file-menu")
      for (const action of actions) {
        body.append(el("button", {
          type: "button",
          class: "file-menu-action" + (action.classList.contains("danger") ? " danger-text" : ""),
          text: action.title,
          onclick: () => { close(); action.click() },
        }))
      }
      body.append(el("button", { type: "button", class: "btn ghost", text: "取消", onclick: close }))
      body.querySelector("button").focus()
      modal.onClose(() => more.focus())
    })
  }, "row-more")
  more.setAttribute("aria-haspopup", "dialog")
  ops.append(more)
}

function renderFiles() {
  const list = $("#list")
  list.innerHTML = ""
  if (!state.items.length) {
    list.append(el("div", { class: "empty", text: "这里还是空的 —— 拖进来，或点「上传文件」添加" }))
    return
  }
  for (const item of state.items) {
    const isFolder = item.kind === "folder"
    const row = el("div", { class: "row row-file", "data-id": item.id }, [
      makeCheckbox(item),
      fileGlyph(item),
      el("button", {
        type: "button",
        class: "name" + (isFolder ? " folder" : ""),
        title: item.name,
        text: item.name,
        onclick: () => {
          if (isFolder) loadFiles(item.id)
          else openPreview(item, state.items)
        },
      }),
      el("div", { class: "meta" }, [
        el("span", { class: "size", text: isFolder ? "" : humanSize(item.size) }),
        el("span", { class: "time", text: ago(item.mtime) }),
      ]),
      el("div", { class: "ops" }),
    ])
    const ops = row.querySelector(".ops")
    if (!isFolder) {
      ops.append(opBtn("download", "下载", () => { window.location.href = "api/download/" + item.id }))
    }
    ops.append(opBtn("share", "分享链接", () => openShare(item)))
    if (!isFolder && item.versions > 0) ops.append(opBtn("versions", "历史版本", () => openVersions(item)))
    ops.append(opBtn("move", "移动到…", () => openMove(item, state.parent)))
    ops.append(opBtn("rename", "重命名", () => openRename(item)))

    row.draggable = true
    row.addEventListener("dragstart", (event) => {
      draggedNode = item
      if (event.dataTransfer) {
        event.dataTransfer.setData("text/plain", item.id)
        event.dataTransfer.effectAllowed = "move"
      }
    })
    row.addEventListener("dragend", () => { draggedNode = null })
    if (isFolder) {
      row.addEventListener("dragover", (event) => {
        if (!draggedNode || draggedNode.id === item.id) return
        event.preventDefault()
        event.stopPropagation()
        row.classList.add("drop-target")
      })
      row.addEventListener("dragleave", () => row.classList.remove("drop-target"))
      row.addEventListener("drop", (event) => {
        if (!draggedNode) return
        event.preventDefault()
        event.stopPropagation()
        row.classList.remove("drop-target")
        const source = draggedNode
        draggedNode = null
        moveNode(source.id, item.id, source.name)
      })
    }
    ops.append(opBtn("trash", "删除", () => {
      confirmModal("删除文件", "「" + item.name + "」将被删除，无法恢复。", async () => {
        try {
          await api("api/nodes/" + item.id, { method: "DELETE" })
          loadFiles(state.parent)
          refreshState()
        } catch (err) {
          toast(err.message, true)
        }
      })
    }, "danger"))
    addFileMenu(ops, item.name)
    list.append(row)
  }
  if (state.hasMore) {
    const shown = state.items.length
    const total = state.total || shown
    list.append(el("div", { class: "list-more" }, [
      el("span", { class: "hint", text: "已显示 " + shown + " / " + total + " 项" }),
      el("button", {
        class: "btn ghost small", text: "加载更多",
        onclick: (event) => {
          event.target.disabled = true
          event.target.textContent = "加载中…"
          loadFiles(state.parent, true)
        },
      }),
    ]))
  }
}

function selectRow(item, row) {
  state.selected = item
  for (const other of document.querySelectorAll(".row")) other.classList.remove("is-selected")
  row.classList.add("is-selected")
}

let inboxRenderId = 0
async function loadInbox() {
  const renderId = ++inboxRenderId
  let data
  try {
    data = await api("api/inbox")
  } catch (err) {
    toast(err.message, true)
    return
  }
  if (renderId !== inboxRenderId) return
  const box = $("#crumbs")
  box.innerHTML = ""
  box.append(el("span", { text: "传输站" }))
  const list = $("#list")
  list.innerHTML = ""
  state.inbox = data.items
  if (!data.items.length) {
    list.append(el("div", { class: "empty" }, [
      el("div", { text: "这里空着。手机上打开这个页面，选个文件传上来。" }),
      el("div", { class: "rail-hint", text: "其他设备会立刻收到通知；超过 " + data.ttlHours + " 小时自动清理。" }),
    ]))
    return
  }
  for (const item of data.items) {
    const left = item.expiresAt ? Math.max(0, Math.round((item.expiresAt - Date.now()) / 3600000)) : null
    const row = el("div", { class: "row" }, [
      el("div", { class: "icon", text: icon(item.name) }),
      el("div", { class: "name", text: item.name }),
      el("div", { class: "size", text: humanSize(item.size) }),
      el("div", { class: "time", text: left === null ? ago(item.at) : "剩 " + left + " 小时" }),
      el("div", { class: "ops" }),
    ])
    const ops = row.querySelector(".ops")
    ops.style.opacity = "1"
    ops.append(opBtn("download", "保存", () => { window.location.href = "api/download/" + item.id }))
    ops.append(opBtn("downloadCheck", "保存并删除", () => {
      window.location.href = "api/download/" + item.id + "?burn=1"
      setTimeout(() => { if (state.view === "inbox") loadInbox() }, 2000)
    }))
    ops.append(opBtn("trash", "删除", () => {
      confirmModal("丢弃这个文件", "「" + item.name + "」将从传输站移除。", async () => {
        try {
          await api("api/nodes/" + item.id, { method: "DELETE" })
          loadInbox()
          refreshState()
        } catch (err) {
          toast(err.message, true)
        }
      })
    }, "danger"))
    list.append(row)
  }
}

async function sha256Of(file) {
  if (file.size > 256 * 1024 * 1024) return null
  if (window.isSecureContext && window.crypto && window.crypto.subtle) {
    try {
      const buf = await file.arrayBuffer()
      const digest = await crypto.subtle.digest("SHA-256", buf)
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("")
    } catch (err) {
      // fall through to the portable implementation
    }
  }
  return sha256FileHex(file)
}

function jobCard(name) {
  const bar = el("i", {})
  const label = el("span", { text: "0%" })
  const card = el("div", { class: "job" }, [
    el("div", { class: "t" }, [el("span", { text: name }), label]),
    el("div", { class: "bar" }, [bar]),
  ])
  $("#queue").append(card)
  return {
    progress(ratio) {
      bar.style.width = Math.round(ratio * 100) + "%"
      label.textContent = Math.round(ratio * 100) + "%"
    },
    done(text) {
      label.textContent = text || "完成"
      setTimeout(() => card.remove(), 1600)
    },
    fail(text) {
      label.textContent = text || "失败"
      card.style.borderColor = "rgba(255,59,48,.4)"
      setTimeout(() => card.remove(), 5000)
    },
  }
}

const UPLOAD_CONCURRENCY = 3

async function uploadFile(file, parentId) {
  const card = jobCard(file.name)
  const hash = await sha256Of(file)
  // A dropped connection can leave a chunk short; the assembled file then fails the
  // server's hash check. Sending it once more is cheaper than making the user retry.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await sendFile(file, parentId, hash, card, attempt > 0)
    } catch (err) {
      const retryable = /hash mismatch|size mismatch|chunk failed/.test(err.message || "")
      if (attempt === 0 && retryable) {
        card.progress(0)
        continue
      }
      card.fail("失败")
      toast(file.name + "：" + err.message, true)
      throw err
    }
  }
}

async function sendFile(file, parentId, hash, card, isRetry) {
  {
    const init = await post("api/upload/init", { name: file.name, size: file.size, hash, parentId })
    if (init.instant) {
      card.progress(1)
      card.done(init.duplicated ? "已在传输站" : "秒传")
      return
    }
    const chunkSize = init.chunkSize || 4194304
    // Chunks are addressed by offset, so several can be in flight at once. On a
    // high-latency link that is the difference between one round trip per chunk
    // and three of them at a time.
    const offsets = []
    for (let offset = 0; offset < file.size; offset += chunkSize) offsets.push(offset)
    let uploaded = 0
    let cursor = 0
    const worker = async () => {
      while (cursor < offsets.length) {
        const index = cursor++
        const start = offsets[index]
        const part = file.slice(start, Math.min(start + chunkSize, file.size))
        const buf = await part.arrayBuffer()
        const res = await fetch("api/upload/" + init.uploadId + "?offset=" + start, { method: "PUT", body: buf })
        if (!res.ok) throw new Error("chunk failed: HTTP " + res.status)
        uploaded += buf.byteLength
        card.progress(uploaded / file.size)
      }
    }
    const lanes = Math.min(UPLOAD_CONCURRENCY, offsets.length || 1)
    await Promise.all(Array.from({ length: lanes }, worker))
    const done = await post("api/upload/" + init.uploadId + "/complete", {})
    card.done(isRetry ? "重传成功" : undefined)
    return done
  }
}

async function uploadMany(files) {
  const target = state.view === "inbox" ? "inbox" : state.parent
  // Files from a folder picker carry a relative path; keep the tree by creating
  // the missing folders first, reusing any that already exist.
  const madeDirs = new Map()
  async function ensureDir(relPath) {
    if (!relPath) return target
    if (madeDirs.has(relPath)) return madeDirs.get(relPath)
    const parts = relPath.split("/")
    let parentId = target
    let acc = ""
    for (const part of parts) {
      acc = acc ? acc + "/" + part : part
      if (madeDirs.has(acc)) { parentId = madeDirs.get(acc); continue }
      try {
        const res = await post("api/folders", { name: part, parentId })
        madeDirs.set(acc, res.id)
        parentId = res.id
      } catch (err) {
        return parentId
      }
    }
    return parentId
  }
  for (const file of files) {
    const rel = file.webkitRelativePath || ""
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""
    if (dir) {
      const parentId = await ensureDir(dir)
      try { await uploadFile(file, parentId) } catch (err) { /* reported by uploadFile */ }
      continue
    }
    try { await uploadFile(file, target) } catch (err) { /* reported by uploadFile */ }
  }
  if (state.view === "inbox") loadInbox()
  else if (state.view === "files") loadFiles(state.parent)
  refreshState()
  return
}

async function refreshState() {
  try {
    const data = await api("api/state")
    const badge = $("#inboxBadge")
    badge.hidden = data.inbox.count === 0
    badge.textContent = String(data.inbox.count)
    const storage = data.storage || { usedBytes: data.stats.logicalBytes, quotaBytes: 0 }
    const quota = storage.quotaBytes || 0
    $("#usage").textContent = humanSize(storage.usedBytes) + (quota > 0 ? " / " + humanSize(quota) : "")
    const fill = $("#quotaFill")
    const ratio = quota > 0 ? Math.min(1, storage.usedBytes / quota) : 0
    fill.style.width = (ratio * 100).toFixed(1) + "%"
    fill.style.background = ratio > 0.92 ? "linear-gradient(90deg,#ff9f0a,#ff3b30)"
      : ratio > 0.75 ? "linear-gradient(90deg,#ffd60a,#ff9f0a)"
      : "linear-gradient(90deg,#0a84ff,#64d2ff)"
    $("#saved").textContent = storage.usedBytes > data.stats.physicalBytes
      ? "其中去重省下 " + humanSize(Math.max(0, storage.usedBytes - data.stats.physicalBytes))
      : "实际占用 " + humanSize(data.stats.physicalBytes)
    if (data.user) {
      $("#userBtn").hidden = false
      $("#userName").textContent = data.user.username
    }
    const conn = $("#conn")
    conn.textContent = "已连接"
    conn.className = "pill on"
  } catch (err) {
    const conn = $("#conn")
    conn.textContent = "离线"
    conn.className = "pill off"
  }
}

function connectEvents() {
  const es = new EventSource("api/events")
  es.onopen = () => {
    const conn = $("#conn")
    conn.textContent = "已连接"
    conn.className = "pill on"
  }
  es.onerror = () => {
    const conn = $("#conn")
    conn.textContent = "重连中"
    conn.className = "pill off"
  }
  es.addEventListener("inbox", (event) => {
    const data = JSON.parse(event.data)
    toast("传输站收到：" + data.name)
    if (state.view === "inbox") loadInbox()
    refreshState()
  })
  es.addEventListener("files", () => {
    if (state.view === "files") loadFiles(state.parent)
    refreshState()
  })
}

$("#deviceName").textContent = deviceLabel
$("#pick").addEventListener("click", () => $("#fileInput").click())
$("#fileInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || [])
  event.target.value = ""
  if (files.length) uploadMany(files)
})
$("#zipBtn").addEventListener("click", () => {
  if (!state.parent) return
  window.location.href = "api/zip?node=" + encodeURIComponent(state.parent)
})
$("#pickFolder").addEventListener("click", () => $("#folderInput").click())
$("#folderInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || [])
  event.target.value = ""
  if (files.length) uploadMany(files)
})
$("#qrBtn").addEventListener("click", () => openPair())
$("#userBtn").addEventListener("click", (event) => {
  event.stopPropagation()
  const menu = $("#userMenu")
  menu.hidden = !menu.hidden
})
document.addEventListener("click", () => { $("#userMenu").hidden = true })
$("#logoutBtn").addEventListener("click", async () => {
  try {
    await post("api/auth/logout", {})
  } catch (err) { /* ignore */ }
  location.reload()
})
$("#newFolder").addEventListener("click", () => {
  promptModal("新建文件夹", "新建文件夹", "文件夹名称", async (name) => {
    try {
      await post("api/folders", { name, parentId: state.parent })
      loadFiles(state.parent)
    } catch (err) {
      toast(err.message, true)
    }
  })
})
for (const btn of document.querySelectorAll(".nav-item")) {
  btn.addEventListener("click", () => setView(btn.dataset.view))
}

let searchTimer = 0
$("#searchInput").addEventListener("input", (event) => {
  const value = event.target.value.trim()
  clearTimeout(searchTimer)
  if (!value) {
    exitSearch()
    setView(state.view === "trash" ? "trash" : "files")
    return
  }
  searchTimer = setTimeout(() => {
    state.searching = true
    $("#newFolder").style.display = "none"
    loadSearch(value)
  }, 220)
})
$("#searchInput").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.target.value = ""
    exitSearch()
    setView("files")
  }
})

$("#batchDelete").addEventListener("click", () => batchDelete())
$("#batchMove").addEventListener("click", () => batchMove())
$("#batchClear").addEventListener("click", () => clearSelection())

let dragDepth = 0
window.addEventListener("dragenter", (event) => {
  if (!event.dataTransfer) return
  if (draggedNode) return
  dragDepth++
  document.body.classList.add("dragging")
})
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) document.body.classList.remove("dragging")
})
window.addEventListener("dragover", (event) => event.preventDefault())
window.addEventListener("drop", (event) => {
  event.preventDefault()
  dragDepth = 0
  document.body.classList.remove("dragging")
  if (draggedNode) { draggedNode = null; return }
  const files = Array.from(event.dataTransfer?.files || [])
  if (files.length) uploadMany(files)
})

if ("serviceWorker" in navigator) {
  // Registered relative to the page so it works under a sub-path deployment.
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => { /* offline shell is optional */ })
  })
}

// noevents is for headless screenshots: an open EventSource keeps the page from
// ever reporting "finished loading", so a capture would hang.
$("#themeBtn").addEventListener("click", cycleTheme)
startThemeClock()

if (!location.search.includes("noevents=1")) connectEvents()
refreshState()
loadFiles(null)
setInterval(refreshState, 20000)
