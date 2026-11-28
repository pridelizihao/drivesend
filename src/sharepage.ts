import { thumbnailHref } from "./sharethumbnail.ts"
import type { ThumbnailNode } from "./sharethumbnail.ts"

type ShareNode = ThumbnailNode & { id: string }
type Crumb = { id: string; name: string }

function shareUrl(base: string, token: string, suffix = ""): string {
  return base + "/s/" + token + suffix
}

export function previewKind(name: string): "image" | "pdf" | "video" | "audio" | "text" | null {
  const ext = (name.split(".").pop() || "").toLowerCase()
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"].includes(ext)) return "image"
  if (ext === "pdf") return "pdf"
  if (["mp4", "webm", "mov", "m4v"].includes(ext)) return "video"
  if (["mp3", "wav", "flac", "m4a", "ogg", "aac"].includes(ext)) return "audio"
  if (["txt", "md", "json", "log", "csv", "yml", "yaml", "ini", "conf", "sh", "py", "js", "ts", "css", "xml"].includes(ext)) return "text"
  return null
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function human(n: number): string {
  if (!n) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (i === 0 ? String(v) : v.toFixed(1)) + " " + units[i]
}

function icon(name: string, kind: string): string {
  if (kind === "folder") return "📁"
  const ext = (name.split(".").pop() || "").toLowerCase()
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg"].includes(ext)) return "🖼"
  if (["mp4", "webm", "mov", "m4v"].includes(ext)) return "🎬"
  if (["mp3", "wav", "flac", "m4a", "ogg", "aac"].includes(ext)) return "🎵"
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "📦"
  if (ext === "pdf") return "📕"
  if (["doc", "docx"].includes(ext)) return "📘"
  if (["xls", "xlsx", "csv"].includes(ext)) return "📗"
  return "📄"
}

function pageHead(base: string, title: string): string {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<title>' + esc(title) + ' · DriveSend</title>' +
    '<meta name="color-scheme" content="light"><meta name="theme-color" content="#f5f5f7">' +
    '<link rel="stylesheet" href="' + esc(base + '/style.css?v=19') + '">' +
    '<link rel="stylesheet" href="' + esc(base + '/share.css?v=2') + '"></head><body class="share-page">' +
    '<header class="top"><div class="brand"><span class="dot"></span>DriveSend <em>文件分享</em></div></header>'
}

const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v10m0 0l-4-4m4 4l4-4M5 19h14"/></svg>'

function renderPreviewDialog(): string {
  return '<dialog class="share-dialog" id="share-dialog" aria-labelledby="preview-name">' +
    '<div class="dialog-head"><div class="heading"><h2 id="preview-name"></h2><p id="preview-size" class="metadata"></p></div>' +
    '<button class="btn ghost" id="preview-close" type="button" autofocus>返回列表</button></div>' +
    '<div class="preview-area" id="dialog-stage"></div>' +
    '<div class="preview-controls"><nav class="gallery" aria-label="切换文件">' +
    '<button class="btn ghost" id="dialog-prev" type="button">‹ 上一个</button>' +
    '<span id="dialog-position" class="position" aria-live="polite"></span>' +
    '<button class="btn ghost" id="dialog-next" type="button">下一个 ›</button></nav>' +
    '<div class="preview-tools"><button class="btn ghost" id="dialog-zoom" type="button" hidden>实际大小</button>' +
    '<a class="btn ghost" id="dialog-original" target="_blank" rel="noopener" hidden>原图</a>' +
    '<a class="btn" id="dialog-download">下载</a></div></div></dialog>'
}

function previewHtml(src: string, node: ShareNode): string {
  const kind = previewKind(node.name)
  if (kind === "image") {
    return '<div class="preview-area image-stage" id="image-stage">' +
      '<img id="shared-image" src="' + esc(src) + '" alt="' + esc(node.name) + '">' +
      '<p id="image-error" class="preview-message" hidden>图片无法预览，请下载后打开。</p></div>'
  }
  if (kind === "pdf") return '<iframe src="' + esc(src) + '" title="' + esc(node.name) + '"></iframe>'
  if (kind === "video") return '<video controls playsinline preload="metadata" src="' + esc(src) + '"></video>'
  if (kind === "audio") return '<audio controls preload="metadata" src="' + esc(src) + '"></audio>'
  if (kind === "text") {
    if (node.size > 512 * 1024) return '<p class="preview-message">文件较大，请下载后查看。</p>'
    return '<pre id="shared-text" data-src="' + esc(src) + '">加载中…</pre>'
  }
  return '<p class="preview-message">此文件格式可下载后打开。</p>'
}

export function renderSharePage(opts: {
  base: string
  token: string
  expiresAt: number | null
  node: ShareNode
  crumbs: Crumb[]
  children: ShareNode[]
  images: Crumb[]
  totalBytes: number
}): string {
  const { base, token, expiresAt, node, crumbs, children, images, totalBytes } = opts
  const folder = node.kind === "folder"
  const image = !folder && previewKind(node.name) === "image"
  const rootHref = shareUrl(base, token)
  const linkTo = (id: string) => esc(id === crumbs[0]?.id ? rootHref : rootHref + "?p=" + id)
  const download = (id: string) => rootHref + "/download?p=" + id
  const inline = download(node.id) + "&inline=1"
  const expires = expiresAt ? "有效期至 " + new Date(expiresAt).toLocaleString("zh-CN") : "永久有效"

  const parts = [
    pageHead(base, node.name + " · 分享"),
    '<main class="share-main">',
  ]
  if (crumbs.length > 1) {
    const parents = crumbs.slice(0, -1)
    parts.push('<nav class="path" aria-label="分享路径">')
    for (const parent of parents) {
      parts.push('<a href="' + linkTo(parent.id) + '" title="' + esc(parent.name) + '">' + esc(parent.name) + '</a>')
    }
    parts.push('</nav>')
  }
  parts.push(
    '<header class="share-heading"><div class="heading"><h1>' + esc(node.name) + '</h1>',
    '<p class="metadata">' + (folder ? children.length + " 项 · " + human(totalBytes) : human(node.size)) + ' · ' + expires + '</p></div>',
  )
  if (!folder || children.length > 0) {
    parts.push('<div class="share-heading-tools">')
    if (!folder && crumbs.length > 1) {
      parts.push('<a class="btn ghost" href="' + linkTo(crumbs.at(-2)!.id) + '">返回文件列表</a>')
    }
    parts.push('<a class="btn" href="' + esc(download(node.id)) + '">' + (folder ? "打包下载" : "下载文件") + '</a></div>')
  }
  parts.push('</header>')

  if (folder) {
    if (!children.length) parts.push('<div class="list"><p class="empty">这个文件夹是空的</p></div>')
    else parts.push('<ul class="files list" aria-label="文件列表">')
    for (const child of children) {
      const isFolder = child.kind === "folder"
      const thumbUrl = thumbnailHref(rootHref + '/thumbnail?p=' + child.id, child)
      const thumbnail = thumbUrl
        ? '<img class="thumbnail" data-thumbnail="' + esc(thumbUrl) + '" decoding="async" alt="">' +
          '<noscript><img class="thumbnail" src="' + esc(thumbUrl) + '" loading="lazy" alt=""></noscript>'
        : ""
      const label = isFolder ? "文件夹" : human(child.size)
      const kind = previewKind(child.name)
      const preview = isFolder ? '' : ' data-preview="' + (kind === "text" && child.size > 512 * 1024 ? "large-text" : kind || "file") + '"'
      parts.push(
        '<li class="file"><a class="file-link" href="' + linkTo(child.id) + '"' + preview + '>',
        '<span class="file-icon" aria-hidden="true">' + icon(child.name, child.kind) + thumbnail + '</span>',
        '<span class="file-info"><span class="file-name" title="' + esc(child.name) + '">' + esc(child.name) + '</span><span class="file-meta">' + label + '</span></span>',
        isFolder ? '<span class="open-folder" aria-hidden="true">›</span>' : '',
        '</a>',
      )
      if (!isFolder) {
        parts.push('<a class="op row-download" title="下载" aria-label="下载 ' + esc(child.name) + '" href="' + esc(download(child.id)) + '">' + DOWNLOAD_ICON + '</a>')
      }
      parts.push('</li>')
    }
    if (children.length) parts.push('</ul>')
    if (children.some((child) => child.kind === "file")) parts.push(renderPreviewDialog())
  } else if (image) {
    const index = images.findIndex((item) => item.id === node.id)
    const previous = images[index - 1]
    const next = index >= 0 ? images[index + 1] : undefined
    parts.push('<section class="list detail-preview">', previewHtml(inline, node), '<div class="preview-controls">')
    if (index >= 0 && images.length > 1) {
      parts.push('<nav class="gallery" aria-label="切换图片">',
        previous ? '<a class="btn ghost" id="previous-image" href="' + linkTo(previous.id) + '">‹ 上一张</a>' : '<span class="btn ghost unavailable" aria-disabled="true">‹ 上一张</span>',
        '<span class="position">' + (index + 1) + ' / ' + images.length + '</span>',
        next ? '<a class="btn ghost" id="next-image" href="' + linkTo(next.id) + '">下一张 ›</a>' : '<span class="btn ghost unavailable" aria-disabled="true">下一张 ›</span>',
        '</nav>',
      )
    }
    parts.push('<div class="preview-tools"><button class="btn ghost" id="toggle-zoom" type="button" hidden>实际大小</button>',
      '<a class="btn ghost" href="' + esc(inline) + '" target="_blank" rel="noopener">查看原图</a></div></div></section>',
    )
  } else {
    parts.push('<section class="list detail-preview"><div class="preview-area">' + previewHtml(inline, node) + '</div></section>')
  }

  parts.push('</main><script type="module" src="' + esc(base + '/share.js?v=2') + '"></script></body></html>')
  return parts.join("\n")
}

export function renderShareError(base: string, message: string): string {
  return pageHead(base, message) +
    '<main class="list expired"><h1>' + esc(message) + '</h1><p>链接可能已被撤销，或已超过有效期。</p></main></body></html>'
}
