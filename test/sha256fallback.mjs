import { createHash, randomBytes } from "node:crypto"
import { sha256Bytes } from "../web/sha256.js"

const hex = (buf) => createHash("sha256").update(buf).digest("hex")
const sizes = [0, 1, 55, 56, 63, 64, 65, 127, 128, 1000, 65535, 65536, 100000, 1048576, 4194304, 4194305, 5000001]
let fail = 0
for (const size of sizes) {
  const buf = randomBytes(size)
  const got = sha256Bytes(new Uint8Array(buf))
  const want = hex(buf)
  if (got !== want) {
    fail++
    console.log("FAIL size=" + size, { got: got.slice(0, 16), want: want.slice(0, 16) })
  }
}
console.log(fail === 0 ? "PASS portable sha256 matches node for " + sizes.length + " sizes" : "FAILURES " + fail)
process.exit(fail === 0 ? 0 : 1)
