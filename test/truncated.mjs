import { authHeaders } from "./_auth.mjs"
import { createHash } from "node:crypto"
const BASE = process.env.BASE
const AUTH = await authHeaders(BASE)
let pass = 0, fail = 0
const check = (n, ok, extra) => { if (ok) { pass++; console.log("PASS", n) } else { fail++; console.log("FAIL", n, JSON.stringify(extra ?? "").slice(0, 240)) } }
const j = async (p, init) => {
  const o = Object.assign({}, init || {}); o.headers = Object.assign({}, AUTH, (init && init.headers) || {})
  const res = await fetch(BASE + p, o); const t = await res.text()
  let d; try { d = JSON.parse(t) } catch { d = t }
  return { status: res.status, data: d }
}
const sha = (buf) => createHash("sha256").update(buf).digest("hex")
const CHUNK = 4 * 1024 * 1024
const body = Buffer.alloc(CHUNK * 3)
for (let i = 0; i < body.length; i++) body[i] = (i * 13) & 0xff
const tag = Date.now()

// A dropped connection can truncate one chunk. Later chunks extend the file to the
// declared size, so the size check passes and only the hash notices.
const init = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name: "截断-" + tag + ".bin", size: body.length, hash: sha(body) }) })
const id = init.data.uploadId
await fetch(BASE + "/api/upload/" + id + "?offset=0", { method: "PUT", body: body.subarray(0, CHUNK), headers: AUTH })
await fetch(BASE + "/api/upload/" + id + "?offset=" + CHUNK, { method: "PUT", body: body.subarray(CHUNK, CHUNK + CHUNK / 2), headers: AUTH })
await fetch(BASE + "/api/upload/" + id + "?offset=" + CHUNK * 2, { method: "PUT", body: body.subarray(CHUNK * 2), headers: AUTH })
const done = await j("/api/upload/" + id + "/complete", { method: "POST", body: "{}" })
check("truncated middle chunk reports hash mismatch", done.status === 400 && JSON.stringify(done.data).includes("hash"), done.data)

// and the retry of a complete upload succeeds
const init2 = await j("/api/upload/init", { method: "POST", body: JSON.stringify({ name: "重传-" + tag + ".bin", size: body.length, hash: sha(body) }) })
const id2 = init2.data.uploadId
for (const off of [0, CHUNK, CHUNK * 2]) {
  await fetch(BASE + "/api/upload/" + id2 + "?offset=" + off, { method: "PUT", body: body.subarray(off, Math.min(off + CHUNK, body.length)), headers: AUTH })
}
const done2 = await j("/api/upload/" + id2 + "/complete", { method: "POST", body: "{}" })
check("a correct retry succeeds", done2.status === 200, done2.data)
if (done2.status === 200) await j("/api/nodes/" + done2.data.nodeId + "?purge=1", { method: "DELETE" })

console.log("---")
console.log("pass=" + pass + " fail=" + fail)
process.exit(fail === 0 ? 0 : 1)
