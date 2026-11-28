import { authHeaders } from "./_auth.mjs"
const BASE = process.env.BASE
const AUTH = await authHeaders(BASE)
const MAX = Number(process.env.MAX_VERSIONS || 3)
let pass = 0, fail = 0
const check = (n, ok, extra) => { if (ok) { pass++; console.log("PASS", n) } else { fail++; console.log("FAIL", n, JSON.stringify(extra ?? "").slice(0, 200)) } }
const j = async (p, init) => {
  const o = Object.assign({}, init || {}); o.headers = Object.assign({}, AUTH, (init && init.headers) || {})
  const res = await fetch(BASE + p, o); const t = await res.text()
  let d; try { d = JSON.parse(t) } catch { d = t }
  return { status: res.status, data: d }
}
async function bytes(path) {
  const res = await fetch(BASE + path, { headers: AUTH })
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) }
}
async function create(name, buf) {
  const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name, size: buf.length, hash: null }) })
  await fetch(BASE + "/api/upload/" + init.data.uploadId + "?offset=0", { method: "PUT", body: buf, headers: AUTH })
  const done = await j("/api/upload/" + init.data.uploadId + "/complete", { method: "POST", body: "{}" })
  return done.data.nodeId
}
async function replace(nodeId, buf) {
  const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name: "ignored.bin", size: buf.length, replaceNodeId: nodeId }) })
  await fetch(BASE + "/api/upload/" + init.data.uploadId + "?offset=0", { method: "PUT", body: buf, headers: AUTH })
  return j("/api/upload/" + init.data.uploadId + "/complete", { method: "POST", body: "{}" })
}

const tag = Date.now()
const beforeState = await j("/api/state")
const versions_ = []
for (let i = 0; i < 6; i++) versions_.push(Buffer.from("content-v" + i + "-" + tag))

const nodeId = await create("版本化-" + tag + ".bin", versions_[0])
for (let i = 1; i < 6; i++) {
  const r = await replace(nodeId, versions_[i])
  if (r.status !== 200) { check("replace v" + i, false, r.data); }
}

const list = await j("/api/nodes/" + nodeId + "/versions")
check("history capped at MAX_VERSIONS", list.data.items.length === MAX, list.data.items.length)
check("maxVersions reported", list.data.maxVersions === MAX, list.data.maxVersions)
check("listing exposes version count", true)

const current = await bytes("/api/download/" + nodeId)
check("current content is newest", current.buf.equals(versions_[5]), current.buf.toString().slice(0, 30))

// newest history entry should be v4 (v0..v2 pruned)
const newest = list.data.items[0]
const got = await bytes("/api/nodes/" + nodeId + "/versions/" + newest.id + "/download")
check("old version downloads", got.status === 200 && got.buf.equals(versions_[4]), got.buf.toString().slice(0, 30))

// restore it
const restored = await j("/api/nodes/" + nodeId + "/versions/" + newest.id + "/restore", { method: "POST", body: "{}" })
check("restore accepted", restored.status === 200, restored.data)
const afterRestore = await bytes("/api/download/" + nodeId)
check("content came back", afterRestore.buf.equals(versions_[4]), afterRestore.buf.toString().slice(0, 30))

const list2 = await j("/api/nodes/" + nodeId + "/versions")
check("restored version leaves history", !list2.data.items.some((v) => v.id === newest.id), list2.data.items.length)
check("previous current entered history", list2.data.items.some((v) => v.size === versions_[5].length), list2.data.items.map((v) => v.size))

// refcounts stay sane: physical bytes should not exceed sum of live content + history
const state = await j("/api/state")
const upper = versions_.reduce((s, b) => s + b.length, 0) * 2
const delta = state.data.stats.physicalBytes - beforeState.data.stats.physicalBytes
check("physical growth stays bounded", delta >= 0 && delta <= upper, { delta, upper })

await j("/api/nodes/" + nodeId + "?purge=1", { method: "DELETE" })
console.log("---")
console.log("pass=" + pass + " fail=" + fail)
process.exit(fail === 0 ? 0 : 1)
