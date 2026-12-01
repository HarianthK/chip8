// A program bigger than memory is refused, not cut short and run. Run: node scripts/check-size.mjs
import { spawnSync } from "node:child_process"
import { writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Chip8, MAX_PROGRAM } from "../chip8.js"

let good = true
const fail = (why) => { good = false; console.log(why) }
const cpu = new Chip8()
cpu.load(new Uint8Array(MAX_PROGRAM).fill(0x12))
if (cpu.memory[0xffff] !== 0x12) fail("a program exactly the size of memory did not fill it")
try { cpu.load(new Uint8Array(MAX_PROGRAM + 1)); fail("load took a program one byte too big") } catch (e) {
  if (!(e instanceof RangeError)) fail(`load threw ${e}`)
}
const big = join(tmpdir(), "chip8-too-big.ch8")
writeFileSync(big, new Uint8Array(70000))
const ran = spawnSync(process.execPath, ["run.mjs", big], { encoding: "utf8" })
rmSync(big)
if (ran.status !== 1 || !ran.stderr.includes("70000 bytes")) fail(`run.mjs on 70000 bytes: ${ran.status} ${ran.stderr}`)
for (const args of [[], ["no-such.ch8"]]) {
  const r = spawnSync(process.execPath, ["run.mjs", ...args], { encoding: "utf8" })
  if (r.status !== 1 || r.stderr.split("\n").length > 2) fail(`run.mjs ${args}: ${r.status} ${r.stderr}`)
}
console.log(good ? "programs bigger than memory are refused, and run.mjs says why in one line" : "\nSOMETHING IS OFF")
process.exit(good ? 0 : 1)
