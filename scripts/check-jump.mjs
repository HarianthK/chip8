// BNNN must land on NNN + V0 even past 0xFFF, since XO-CHIP has 64K, as Octo does.
// Run: node scripts/check-jump.mjs
import { Chip8 } from "../chip8.js"

let good = true
for (const nnn of [0x200, 0xf00, 0xfff]) {
  for (const quirk of [false, true]) {
    for (let v = 0; v < 256; v++) {
      const cpu = new Chip8()
      cpu.quirks.jump = quirk
      const reg = quirk ? (nnn >> 8) & 0xf : 0
      cpu.load(new Uint8Array([0x60 | reg, v, 0xb0 | (nnn >> 8), nnn & 0xff]))
      cpu.step()
      cpu.step()
      if (cpu.pc !== nnn + v) {
        good = false
        if (v % 64 === 1) console.log(`B${nnn.toString(16)} with V${reg.toString(16)}=${v}: pc is 0x${cpu.pc.toString(16)}, wanted 0x${(nnn + v).toString(16)}`)
      }
    }
  }
}
console.log(good ? "BNNN lands on NNN + V0 (or VX with the jump quirk), past 0xFFF too" : "\nSOMETHING IS OFF")
process.exit(good ? 0 : 1)
