import { createHash, randomBytes } from "node:crypto"
import { sha256FileHex } from "../web/sha256.js"

const hex = (buf) => createHash("sha256").update(buf).digest("hex")
// a minimal File stand-in: what the browser gives us
function fakeFile(buf) {
  return {
    size: buf.length,
    slice: (start, end) => ({ arrayBuffer: async () => buf.subarray(start, end) }),
  }
}
const sizes = [0, 1, 55, 64, 65, 1000, 65535, 65536, 1048575, 1048576, 1048577, 4194304, 4194305, 8388609, 12582913]
let fail = 0
for (const chunk of [4 * 1024 * 1024, 65536, 1024]) {
  for (const size of sizes) {
    const buf = randomBytes(size)
    const got = await sha256FileHex(fakeFile(buf), chunk)
    const want = hex(buf)
    if (got !== want) {
      fail++
      console.log("FAIL chunk=" + chunk + " size=" + size, { got: got.slice(0, 16), want: want.slice(0, 16) })
    }
  }
}
console.log(fail === 0 ? "PASS chunked hashing matches for " + sizes.length * 3 + " cases" : "FAILURES " + fail)
process.exit(fail === 0 ? 0 : 1)
