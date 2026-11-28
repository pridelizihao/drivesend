import { authHeaders } from "./_auth.mjs"
const BASE = process.env.BASE
const ROOT = process.env.ROOT || BASE
const AUTH = await authHeaders(BASE)
let pass = 0, fail = 0
const check = (n, ok, extra) => { if (ok) { pass++; console.log("PASS", n) } else { fail++; console.log("FAIL", n, JSON.stringify(extra ?? "").slice(0, 200)) } }
const j = async (p, init) => {
  const o = Object.assign({}, init || {}); o.headers = Object.assign({}, AUTH, (init && init.headers) || {})
  const res = await fetch(BASE + p, o); const t = await res.text()
  let d; try { d = JSON.parse(t) } catch { d = t }
  return { status: res.status, data: d }
}

// health is public
const health = await fetch(ROOT + "/health")
const hd = await health.json()
check("health is public", health.status === 200 && hd.ok === true, hd)
check("health reports version", typeof hd.version === "string", hd.version)

// security headers on ordinary pages
const shell = await fetch(BASE + "/", { headers: AUTH })
check("nosniff header", shell.headers.get("x-content-type-options") === "nosniff", shell.headers.get("x-content-type-options"))
check("referrer policy", shell.headers.get("referrer-policy") === "no-referrer", shell.headers.get("referrer-policy"))
check("frame options", shell.headers.get("x-frame-options") === "SAMEORIGIN", shell.headers.get("x-frame-options"))
await shell.text()

// pwa assets
const manifest = await fetch(BASE + "/manifest.webmanifest", { headers: AUTH })
const mj = await manifest.text()
check("manifest served", manifest.status === 200 && mj.includes("DriveSend"), { status: manifest.status, type: manifest.headers.get("content-type") })
const anon = await fetch(BASE + "/manifest.webmanifest")
check("manifest loads without a session", anon.status === 200, anon.status)
await anon.text()
const sw = await fetch(BASE + "/sw.js", { headers: AUTH })
check("service worker served", sw.status === 200, sw.status)
await sw.text()
const icon = await fetch(BASE + "/icons/icon-192.png", { headers: AUTH })
check("icon served", icon.status === 200 && icon.headers.get("content-type").startsWith("image/png"), icon.headers.get("content-type"))
await icon.arrayBuffer()

// folder zip in the main app
const folder = await j("/api/folders", { method: "POST", body: JSON.stringify({ name: "打包-" + Date.now() }) })
const sub = await j("/api/folders", { method: "POST", body: JSON.stringify({ name: "子", parentId: folder.data.id }) })
async function up(name, buf, parentId) {
  const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name, size: buf.length, hash: null, parentId }) })
  await fetch(BASE + "/api/upload/" + init.data.uploadId + "?offset=0", { method: "PUT", body: buf, headers: AUTH })
  return (await j("/api/upload/" + init.data.uploadId + "/complete", { method: "POST", body: "{}" })).data.nodeId
}
await up("a.txt", Buffer.from("aaa"), folder.data.id)
await up("b.txt", Buffer.from("bbb"), sub.data.id)
const zip = await fetch(BASE + "/api/zip?node=" + folder.data.id, { headers: AUTH })
const zipBuf = Buffer.from(await zip.arrayBuffer())
check("zip built", zip.status === 200 && zipBuf.slice(0, 2).toString() === "PK", zip.status)
check("zip entry count", Number(zip.headers.get("x-entry-count")) === 2, zip.headers.get("x-entry-count"))
const fileForZip = (await j("/api/files?parent=" + folder.data.id)).data.items.find((i) => i.kind === "file")
const zipAsFile = await fetch(BASE + "/api/zip?node=" + fileForZip.id, { headers: AUTH })
check("zip refuses non-folder", zipAsFile.status === 404, zipAsFile.status)
await zipAsFile.arrayBuffer()

// version count surfaces in the listing
const fileRow = (await j("/api/files?parent=" + folder.data.id)).data.items.find((i) => i.kind === "file")
check("listing exposes versions field", fileRow && typeof fileRow.versions === "number", fileRow && fileRow.versions)

await j("/api/nodes/" + folder.data.id + "?purge=1", { method: "DELETE" })
console.log("---")
console.log("pass=" + pass + " fail=" + fail)
process.exit(fail === 0 ? 0 : 1)
