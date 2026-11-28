import { attachThumbnail } from "./thumbnail.js?v=1"

document.querySelectorAll("img[data-thumbnail]").forEach(attachThumbnail)

function previewMessage(text) {
  const message = document.createElement("p")
  message.className = "preview-message"
  message.textContent = text
  return message
}

async function loadText(pre, url, signal) {
  try {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error("HTTP " + response.status)
    const value = await response.text()
    pre.textContent = value.slice(0, 512 * 1024)
  } catch (error) {
    if (error.name !== "AbortError") pre.textContent = "预览加载失败，请下载后查看。"
  }
}

function imageControls(stage, zoom, swipe) {
  function update() {
    const image = stage.querySelector("img")
    zoom.hidden = !image?.naturalWidth || (!stage.classList.contains("is-zoomed") &&
      image.naturalWidth <= image.clientWidth && image.naturalHeight <= image.clientHeight)
  }
  function reset() {
    stage.classList.remove("is-zoomed")
    zoom.textContent = "实际大小"
    zoom.hidden = true
  }
  zoom.addEventListener("click", () => {
    const zoomed = stage.classList.toggle("is-zoomed")
    zoom.textContent = zoomed ? "适应窗口" : "实际大小"
    update()
  })
  stage.addEventListener("load", update, true)
  stage.addEventListener("error", (event) => {
    if (event.target.tagName !== "IMG") return
    stage.replaceChildren(previewMessage("图片无法预览，请下载后打开。"))
    reset()
  }, true)
  new ResizeObserver(update).observe(stage)

  let touch
  stage.addEventListener("touchstart", (event) => {
    touch = event.touches.length === 1 && stage.classList.contains("image-stage") &&
      !stage.classList.contains("is-zoomed") ? event.touches[0] : null
  }, { passive: true })
  stage.addEventListener("touchcancel", () => { touch = null }, { passive: true })
  stage.addEventListener("touchend", (event) => {
    if (!touch || event.touches.length !== 0) return
    const end = event.changedTouches[0]
    const dx = end.clientX - touch.clientX
    const dy = end.clientY - touch.clientY
    touch = null
    if (Math.abs(dx) >= 55 && Math.abs(dx) > Math.abs(dy) * 1.5) swipe(dx < 0 ? 1 : -1)
  }, { passive: true })
  return reset
}

function arrowDirection(event, stage) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      stage.classList.contains("is-zoomed") || event.target.closest?.("audio, video, pre")) return 0
  return event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
}

const dialog = document.querySelector("#share-dialog")
if (dialog && typeof dialog.showModal === "function") {
  const entries = [...document.querySelectorAll(".file-link[data-preview]")]
  const stage = document.querySelector("#dialog-stage")
  const closeButton = document.querySelector("#preview-close")
  const name = document.querySelector("#preview-name")
  const size = document.querySelector("#preview-size")
  const download = document.querySelector("#dialog-download")
  const original = document.querySelector("#dialog-original")
  const zoom = document.querySelector("#dialog-zoom")
  const position = document.querySelector("#dialog-position")
  const prev = document.querySelector("#dialog-prev")
  const next = document.querySelector("#dialog-next")
  const resetZoom = imageControls(stage, zoom, step)
  let current = -1
  let opener
  let textRequest

  function show(index) {
    const link = entries[index]
    if (!link) return
    const title = link.querySelector(".file-name").textContent
    const kind = link.dataset.preview
    const downloadLink = link.closest(".file").querySelector(".row-download").href
    const inline = downloadLink + "&inline=1"
    current = index
    name.textContent = title
    size.textContent = link.querySelector(".file-meta").textContent
    download.href = downloadLink
    original.hidden = kind !== "image"
    original.href = inline
    position.textContent = (index + 1) + " / " + entries.length
    prev.disabled = index === 0
    next.disabled = index === entries.length - 1
    prev.parentElement.hidden = entries.length === 1
    textRequest?.abort()
    resetZoom()
    stage.classList.toggle("image-stage", kind === "image")
    stage.replaceChildren()

    if (kind === "image") {
      const image = new Image()
      image.alt = title
      stage.append(image)
      image.src = inline
    } else if (kind === "pdf") {
      const frame = document.createElement("iframe")
      frame.title = title
      frame.src = inline
      stage.append(frame)
    } else if (kind === "video" || kind === "audio") {
      const media = document.createElement(kind)
      media.controls = true
      media.playsInline = true
      media.preload = "metadata"
      media.src = inline
      stage.append(media)
    } else if (kind === "text") {
      const pre = document.createElement("pre")
      pre.textContent = "加载中…"
      stage.append(pre)
      textRequest = new AbortController()
      void loadText(pre, inline, textRequest.signal)
    } else {
      stage.append(previewMessage(kind === "large-text" ? "文件较大，请下载后查看。" : "此文件格式可下载后打开。"))
    }
    if (!dialog.open) {
      opener = link
      dialog.showModal()
    }
  }

  function step(direction) {
    const index = current + direction
    if (!entries[index]) return
    history.replaceState({ sharePreview: entries[index].href }, "")
    show(index)
  }

  function hide() {
    if (!dialog.open) return
    textRequest?.abort()
    dialog.close()
    stage.replaceChildren()
    opener?.focus({ preventScroll: true })
  }

  function close() {
    if (history.state?.sharePreview) history.back()
    else hide()
  }

  entries.forEach((link, index) => {
    link.setAttribute("aria-haspopup", "dialog")
    link.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      history.pushState({ sharePreview: link.href }, "")
      show(index)
    })
  })
  closeButton.addEventListener("click", close)
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close() })
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return
    const rect = dialog.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close()
  })
  function syncHistory() {
    const index = entries.findIndex((link) => link.href === history.state?.sharePreview)
    if (index >= 0) show(index)
    else hide()
  }
  window.addEventListener("popstate", syncHistory)
  syncHistory()
  dialog.addEventListener("keydown", (event) => {
    const direction = arrowDirection(event, stage)
    if (direction) { event.preventDefault(); step(direction) }
  })
  prev.addEventListener("click", () => step(-1))
  next.addEventListener("click", () => step(1))
}

const text = document.querySelector("#shared-text")
if (text) void loadText(text, text.dataset.src)

const detailImage = document.querySelector("#shared-image")
if (detailImage) {
  const stage = document.querySelector("#image-stage")
  const previous = document.querySelector("#previous-image")
  const next = document.querySelector("#next-image")
  function move(direction) {
    const target = direction < 0 ? previous : next
    if (target) target.click()
  }
  imageControls(stage, document.querySelector("#toggle-zoom"), move)
  if (detailImage.complete && !detailImage.naturalWidth) {
    stage.replaceChildren(previewMessage("图片无法预览，请下载后打开。"))
  }
  document.addEventListener("keydown", (event) => {
    const direction = arrowDirection(event, stage)
    if (direction) { event.preventDefault(); move(direction) }
  })
}
