import { authHeaders } from "./_auth.mjs"
import { createHash } from "node:crypto"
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
const sha = (buf) => createHash("sha256").update(buf).digest("hex")

// chunks are addressed by offset, and the browser sends three at a time, so they can
// arrive in any order. The stored bytes must still equal the original file.
const CHUNK = 4 * 1024 * 1024
const body = Buffer.alloc(CHUNK * 3)
for (let i = 0; i < body.length; i++) body[i] = (i * 7) & 0xff
const tag = Date.now()

const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name: "乱序-" + tag + ".bin", size: body.length, hash: sha(body) }) })
check("init accepts", init.status === 200 && !init.data.instant, init.data)
const id = init.data.uploadId

// deliberately wrong order: last chunk first, then the middle, then the head
const order = [CHUNK * 2, CHUNK, 0]
for (const offset of order) {
  const res = await fetch(BASE + "/api/upload/" + id + "?offset=" + offset, {
    method: "PUT", body: body.subarray(offset, offset + CHUNK), headers: AUTH,
  })
  check("chunk at " + offset + " accepted", res.ok, res.status)
}

const done = await j("/api/upload/" + id + "/complete", { method: "POST", body: "{}" })
check("complete succeeds with out-of-order chunks", done.status === 200, done.data)

if (done.status === 200) {
  const back = await fetch(BASE + "/api/download/" + done.data.nodeId, { headers: AUTH })
  const got = Buffer.from(await back.arrayBuffer())
  check("stored bytes match the original", got.equals(body), { got: got.length, want: body.length, gotHash: sha(got).slice(0, 12), wantHash: sha(body).slice(0, 12) })
  await j("/api/nodes/" + done.data.nodeId + "?purge=1", { method: "DELETE" })
}

console.log("---")
console.log("pass=" + pass + " fail=" + fail)
process.exit(fail === 0 ? 0 : 1)
