import { authHeaders } from "./_auth.mjs"
import { readFileSync } from "node:fs"
const BASE = process.env.BASE
const AUTH = await authHeaders(BASE)
let pass = 0, fail = 0
const check = (n, ok, extra) => { if (ok) { pass++; console.log("PASS", n) } else { fail++; console.log("FAIL", n, JSON.stringify(extra ?? "").slice(0, 200)) } }
const j = async (p, init) => {
  const o = Object.assign({}, init || {}); o.headers = Object.assign({}, AUTH, (init && init.headers) || {})
  const res = await fetch(BASE + p, o); const t = await res.text()
  let d; try { d = JSON.parse(t) } catch { d = t }
  return { status: res.status, data: d }
}
const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8")
const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8")

// --- wiring: the button exists and is kept in sync on every folder navigation ---
check("toolbar has a zip button", /id="zipBtn"[^>]*>打包下载</.test(html), html.match(/id="zipBtn"[^>]*/))
check("zip button starts hidden", /id="zipBtn"[^>]*hidden/.test(html), "not hidden")
check("visibility depends on the current folder", /syncToolbar/.test(app) && /#zipBtn"\)\.hidden = view !== "files" \|\| !state\.parent/.test(app), "rule missing")
const loadFilesBody = app.slice(app.indexOf("async function loadFiles"), app.indexOf("async function loadFiles") + 1600)
check("navigation refreshes the toolbar", loadFilesBody.includes("syncToolbar()"), "loadFiles does not call syncToolbar")
check("zip click hits the api", /#zipBtn"\)\.addEventListener[\s\S]{0,220}api\/zip\?node=/.test(app), "handler missing")
check("folder upload input exists", /id="folderInput"[^>]*webkitdirectory/.test(html), "missing")

// --- theme controller ---
check("header has a theme button", /id="themeBtn"/.test(html), "missing")
check("theme resolved before first paint", /documentElement.dataset.theme/.test(html) && /localStorage.getItem\("ds\.theme"\)/.test(html), "missing")
check("auto mode is time based", /THEME_NIGHT_START/.test(app) && /hour >= THEME_NIGHT_START \|\| hour < THEME_NIGHT_END/.test(app), "missing")
check("clicking the button cycles the mode", /cycleTheme/.test(app) && /auto: "light", light: "dark", dark: "auto"/.test(app), "missing")
check("theme is persisted", /localStorage.setItem\(THEME_KEY, next\)/.test(app), "missing")

// --- behaviour: the endpoint the button calls ---
const stamp = Date.now()
const folder = await j("/api/folders", { method: "POST", body: JSON.stringify({ name: "UI打包-" + stamp }) })
const sub = await j("/api/folders", { method: "POST", body: JSON.stringify({ name: "子层", parentId: folder.data.id }) })
async function up(name, buf, parentId) {
  const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name, size: buf.length, hash: null, parentId }) })
  await fetch(BASE + "/api/upload/" + init.data.uploadId + "?offset=0", { method: "PUT", body: buf, headers: AUTH })
  return (await j("/api/upload/" + init.data.uploadId + "/complete", { method: "POST", body: "{}" })).data.nodeId
}
await up("根.txt", Buffer.from("root"), folder.data.id)
await up("深.txt", Buffer.from("deep"), sub.data.id)
const zip = await fetch(BASE + "/api/zip?node=" + folder.data.id, { headers: AUTH })
const buf = Buffer.from(await zip.arrayBuffer())
check("api/zip returns a zip", zip.status === 200 && buf.slice(0, 2).toString() === "PK", zip.status)
check("zip is named after the folder", (zip.headers.get("content-disposition") || "").includes(".zip"), zip.headers.get("content-disposition"))
check("zip includes nested files", Number(zip.headers.get("x-entry-count")) === 2, zip.headers.get("x-entry-count"))
const anon = await fetch(BASE + "/api/zip?node=" + folder.data.id)
check("zip requires sign-in", anon.status === 401, anon.status)
await anon.arrayBuffer()
await j("/api/nodes/" + folder.data.id + "?purge=1", { method: "DELETE" })

console.log("---")
console.log("pass=" + pass + " fail=" + fail)
process.exit(fail === 0 ? 0 : 1)
