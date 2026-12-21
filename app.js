import { Chip8, WIDTH, MAX_PROGRAM } from "./chip8.js"
import { NOTES } from "./notes.js"
import { disassemble, keysWatched } from "./disassemble.js"
import { History } from "./rewind.js"

// The original keypad was 4x4 hex. This is the layout every emulator settled on.
const KEYMAP = {
  Digit1: 0x1, Digit2: 0x2, Digit3: 0x3, Digit4: 0xc,
  KeyQ: 0x4, KeyW: 0x5, KeyE: 0x6, KeyR: 0xd,
  KeyA: 0x7, KeyS: 0x8, KeyD: 0x9, KeyF: 0xe,
  KeyZ: 0xa, KeyX: 0x0, KeyC: 0xb, KeyV: 0xf,
}

const cpu = new Chip8()
let history = new History(cpu)
// Held down by Backspace or the rewind button.
let rewinding = false
// P or the pause button: nothing runs and the timers stand still, but rewinding still works.
let paused = false
let stepping = false  // set by Step or the full stop key; runs one frame while paused
const canvas = document.getElementById("screen")
const ctx = canvas.getContext("2d")
const statusEl = document.getElementById("status")
// A refused file's message would be overwritten by the next frame, so the loop leaves it for a while.
let noticeUntil = 0
const speedEl = document.getElementById("speed")

let running = false
let audio = null

// Instructions per second. The original had no fixed clock, so this is taste:
// too slow and games crawl, too fast and they become unplayable.
let speed = 700

// One colour per bitplane and a third where they overlap. Programs carry their
// own palettes, but keeping the page's own reads better than honouring them.
const INK = [null, "#e08a3c", "#5aa9c4", "#f4f1ec"]

function paint() {
  // A program can switch to the bigger screen at any moment, so the pixel
  // size is read from the machine each frame rather than fixed once.
  const across = cpu.width
  const down = cpu.height
  const w = canvas.width / across
  const h = canvas.height / down
  ctx.fillStyle = "#0b0f14"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  for (let y = 0; y < down; y++) {
    for (let x = 0; x < across; x++) {
      const ink = INK[cpu.display[y * WIDTH + x]]
      if (!ink) continue
      ctx.fillStyle = ink
      ctx.fillRect(x * w, y * h, w, h)
    }
  }
}

// Built lazily because a browser will not let a page make noise before the
// reader has touched it.
function voice() {
  if (audio) return audio
  const ctxA = new (window.AudioContext || window.webkitAudioContext)()
  const gain = ctxA.createGain()
  gain.gain.value = 0
  gain.connect(ctxA.destination)

  // The beep keeps its own tap so a waveform can silence it without stopping
  // an oscillator that cannot be restarted.
  const beep = ctxA.createGain()
  beep.gain.value = 1
  beep.connect(gain)
  const osc = ctxA.createOscillator()
  osc.type = "square"
  osc.frequency.value = 440
  osc.connect(beep)
  osc.start()

  audio = { ctxA, gain, beep, source: null, playing: "" }
  return audio
}

// The bits are samples: rate is 4000Hz at the default pitch, doubling every
// four octaves, and the buffer loops for as long as the sound timer runs.
function pattern(a) {
  const key = cpu.pattern.join(",") + "@" + cpu.pitch
  if (a.playing === key) return
  a.playing = key

  const buffer = a.ctxA.createBuffer(1, 128, a.ctxA.sampleRate)
  const data = buffer.getChannelData(0)
  for (let bit = 0; bit < 128; bit++) {
    data[bit] = (cpu.pattern[bit >> 3] >> (7 - (bit & 7))) & 1 ? 1 : -1
  }
  a.source?.stop()
  const source = a.ctxA.createBufferSource()
  source.buffer = buffer
  source.loop = true
  source.playbackRate.value = (4000 * 2 ** ((cpu.pitch - 64) / 48)) / a.ctxA.sampleRate
  source.connect(a.gain)
  source.start()
  a.source = source
}

function tone(on) {
  if (!on) {
    if (audio?.gain) audio.gain.gain.value = 0
    return
  }
  const a = voice()
  const custom = cpu.pattern.some((b) => b !== 0)
  if (custom) pattern(a)
  a.beep.gain.value = custom ? 0 : 1
  a.gain.gain.value = 0.04
}

let last = performance.now()
let owed = 0
// Timer ticks are counted against the clock, not against animation frames. A
// 120Hz screen would otherwise run every timer in every program at double speed.
let ticksOwed = 0

// A tap can go down and up in the gap between two frames, and the machine would
// never see it. Releases wait until it has run a frame with the key held.
let frames = 0
const pressedOn = new Map()
const releasing = new Set()

function press(key) {
  releasing.delete(key)
  pressedOn.set(key, frames)
  cpu.keyDown(key)
}

function release(key) {
  releasing.add(key)
}

// The pad shows which keys the program is watching, which is the only record
// of a game's controls that exists anywhere.
const cells = new Map()
let lit = ""
// Keys found by the scan below, before the reader has touched anything.
let hinted = new Uint8Array(16)
// Keys named by reading the program, which is ready before it has run a step.
let read = new Uint8Array(16)

// Nothing records a game's controls, so a throwaway machine plays the program
// in the background, pressing everything, and reports what it was asked about.
let scan = null

function startScan(bytes, perFrame) {
  const probe = new Chip8()
  // The probe has to run the program the same way the machine will.
  probe.quirks = { ...cpu.quirks }
  probe.load(bytes)
  const script = [{ frames: 180 }]
  for (let k = 0; k < 16; k++) script.push({ down: k, frames: 6 }, { up: k, frames: 6 })
  script.push({ frames: 120 })
  // Capped, because a program asking for ten thousand a frame would spend the
  // whole budget before the scan reached anything worth seeing.
  scan = { probe, perFrame: Math.min(perFrame, 1200), script, at: 0, frame: 0, left: 0, spent: 0 }
  hinted = new Uint8Array(16)
  read = new Uint8Array(16)
  // Reading names every key a program asks about by a constant, at once. The
  // scan still runs, for the ones it works out while going.
  try { for (const k of keysWatched(bytes).asked) read[k] = 1 } catch {}
}

// Sliced against the clock so the page never stalls while it runs.
function stepScan(ms) {
  if (!scan) return
  const until = performance.now() + ms
  while (scan.at < scan.script.length && scan.spent < 3000000) {
    const act = scan.script[scan.at]
    if (scan.left === 0) {
      if (act.down !== undefined) scan.probe.keyDown(act.down)
      if (act.up !== undefined) scan.probe.keyUp(act.up)
      scan.left = scan.perFrame
    }
    const chunk = Math.min(scan.left, 512)
    for (let i = 0; i < chunk && !scan.probe.halted; i++) { scan.probe.step(); scan.spent++ }
    scan.left -= chunk
    if (scan.left <= 0) {
      scan.probe.tickTimers()
      scan.left = 0
      if (++scan.frame >= act.frames) { scan.at++; scan.frame = 0 }
    }
    if (performance.now() >= until) break
  }
  hinted = scan.probe.used
  if (scan.at >= scan.script.length || scan.spent >= 3000000) scan = null
}

function showUsedKeys() {
  const now = cpu.used.join("") + hinted.join("") + read.join("")
  if (now === lit) return
  lit = now
  let any = false
  for (const [key, cell] of cells) {
    const on = cpu.used[key] === 1 || hinted[key] === 1 || read[key] === 1
    cell.classList.toggle("used", on)
    if (on) any = true
  }
  padnote.textContent = any ? "Keys this game uses" : "Keypad"
}

function settleKeys() {
  for (const key of [...releasing]) {
    if (frames > (pressedOn.get(key) ?? 0)) {
      cpu.keyUp(key)
      releasing.delete(key)
    }
  }
  frames++
}

function frame(now) {
  if (!running) return
  const elapsed = Math.min(now - last, 100)
  last = now

  if (rewinding) {
    statusEl.textContent = history.back() ? "rewinding" : "rewound as far as it goes"
    owed = 0
    ticksOwed = 0
    tone(false)
    paint()
    cpu.drawn = false
    requestAnimationFrame(frame)
    return
  }

  if (paused) {
    owed = 0
    ticksOwed = 0
    tone(false)
    if (stepping) {
      // One frame's share of instructions at the chosen speed, then one tick of the timers.
      stepping = false
      for (let i = Math.round(speed / 60); i > 0 && !cpu.halted; i--) cpu.step()
      settleKeys()
      cpu.tickTimers()
      history.record()
      if (cpu.drawn) { paint(); cpu.drawn = false }
    }
    if (performance.now() > noticeUntil) statusEl.textContent = "paused"
    requestAnimationFrame(frame)
    return
  }

  // Instructions are paced by real time rather than per frame, so the speed
  // control means the same thing on any display.
  owed += (elapsed / 1000) * speed

  // Time boxed, so a program asking for ten thousand instructions a frame
  // cannot block the page while it runs them.
  const started = performance.now()
  let ran = 0
  while (owed >= 1 && !cpu.halted) {
    cpu.step()
    owed--
    if ((++ran & 0x3ff) === 0 && performance.now() - started > 8) {
      owed = 0
      break
    }
  }

  settleKeys()
  stepScan(3)
  showUsedKeys()

  // Timers run at 60Hz whatever the screen or the processor is doing.
  ticksOwed += elapsed / (1000 / 60)
  for (let t = 0; t < 4 && ticksOwed >= 1; t++) { cpu.tickTimers(); ticksOwed-- }
  if (ticksOwed > 4) ticksOwed = 0
  tone(cpu.sound > 0)
  history.record()

  if (cpu.drawn) {
    paint()
    cpu.drawn = false
  }
  // Nothing in the archive needs an instruction this machine lacks, but a file
  // of your own might, and a named opcode beats a black screen.
  if (cpu.unsupported) {
    const op = cpu.unsupported.toString(16).toUpperCase().padStart(4, "0")
    statusEl.textContent = `stopped, needs ${op}`
  } else if (performance.now() > noticeUntil) {
    statusEl.textContent = cpu.halted ? "halted" : "running"
  }
  requestAnimationFrame(frame)
}

function start() {
  if (running) return
  running = true
  last = performance.now()
  requestAnimationFrame(frame)
}

// Kept so Reset can start the same program again rather than empty the machine.
let current = null

const listing = document.getElementById("listing")
// Worked out when the panel is opened, and again only if the program changed.
listing.addEventListener("toggle", () => {
  if (!listing.open || !current || listing.dataset.for === current.name) return
  listing.querySelector("pre").textContent = disassemble(current.bytes)
  listing.dataset.for = current.name
})

function begin(bytes, name) {
  current = { bytes, name }
  listing.hidden = false
  listing.open = false
  startScan(bytes, Math.max(1, Math.round(speed / 60)))
  cpu.load(bytes)
  history = new History(cpu)
  setPaused(false)
  saveEl.disabled = false
  loadEl.disabled = !localStorage.getItem(saveKey())
  paint()
  document.getElementById("loaded").textContent = name
  start()
}

async function loadUrl(url, name) {
  const res = await fetch(url)
  if (!res.ok) {
    statusEl.textContent = `could not load ${name}`
    return
  }
  begin(new Uint8Array(await res.arrayBuffer()), name)
}

document.querySelectorAll("[data-rom]").forEach((button) => {
  button.addEventListener("click", () => {
    // The picker and blurb would otherwise keep describing a game that is no
    // longer running.
    games.value = ""
    about.textContent = ""
    // A test ROM is written for one platform, and the button says which.
    const wanted = (button.dataset.quirks ?? "").split(" ").filter(Boolean)
    setQuirks(Object.fromEntries(wanted.map((q) => [`${q}Quirks`, true])))
    plainMarquee(button.textContent.trim())
    if (button.dataset.note) { howto.innerHTML = button.dataset.note; howto.hidden = false }
    loadUrl(button.dataset.rom, button.textContent.trim())
  })
})

async function loadFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length > MAX_PROGRAM) {
    statusEl.textContent = `${file.name} is ${bytes.length} bytes, more than the ${MAX_PROGRAM} that fit in memory`
    noticeUntil = performance.now() + 5000
    return
  }
  games.value = ""
  about.textContent = ""
  setQuirks()
  plainMarquee(file.name)
  begin(bytes, file.name)
}
document.getElementById("file").addEventListener("change", (e) => { if (e.target.files?.[0]) loadFile(e.target.files[0]) })
// A file dropped anywhere on the page loads as if picked; without preventDefault the browser opens it.
addEventListener("dragover", (e) => e.preventDefault())
addEventListener("drop", (e) => {
  e.preventDefault()
  if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0])
})

// Reset restarts what is loaded. Emptying the machine instead would leave the
// loop running over blank memory, which reported itself as running.
document.getElementById("reset").addEventListener("click", () => {
  if (current) {
    begin(current.bytes, current.name)
    return
  }
  running = false
  cpu.reset()
  paint()
  document.getElementById("loaded").textContent = "nothing"
  statusEl.textContent = "idle"
})

speedEl.addEventListener("input", () => {
  speed = Number(speedEl.value)
  document.getElementById("speedLabel").textContent = `${speed}/sec`
})

const pauseEl = document.getElementById("pause")
const stepEl = document.getElementById("step")
function setPaused(on) {
  paused = on
  pauseEl.textContent = on ? "Resume" : "Pause"
  pauseEl.setAttribute("aria-pressed", String(on))
  stepEl.disabled = !on
}
pauseEl.addEventListener("click", () => setPaused(!paused))
stepEl.addEventListener("click", () => { stepping = true })

// One saved state per program, the whole machine with its memory, kept in localStorage.
// The key holds a hash of the bytes, so another file with the same name does not pick it up.
const saveEl = document.getElementById("save"), loadEl = document.getElementById("load")
const saveKey = () => current && `chip8-save:${current.name}:${current.bytes.reduce((h, b) => Math.imul(h ^ b, 16777619) >>> 0, 2166136261)}`
const pack = (v) => ArrayBuffer.isView(v) ? { type: v.constructor.name, data: btoa(Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), (b) => String.fromCharCode(b)).join("")) } : v
const unpack = (v) => v?.type ? new globalThis[v.type](Uint8Array.from(atob(v.data), (c) => c.charCodeAt(0)).buffer) : v
const flash = (button, text, back) => { button.textContent = text; setTimeout(() => { button.textContent = back }, 1500) }
saveEl.addEventListener("click", () => {
  if (!current) return
  const state = Object.fromEntries(Object.entries(cpu.save()).map(([k, v]) => [k, pack(v)]))
  try {
    localStorage.setItem(saveKey(), JSON.stringify({ state, memory: pack(cpu.memory) }))
    loadEl.disabled = false
    flash(saveEl, "Saved", "Save state")
  } catch { flash(saveEl, "No room to save", "Save state") }
})
loadEl.addEventListener("click", () => {
  const saved = current && JSON.parse(localStorage.getItem(saveKey()) ?? "null")
  if (!saved) return
  cpu.memory.set(unpack(saved.memory))
  cpu.restore(Object.fromEntries(Object.entries(saved.state).map(([k, v]) => [k, unpack(v)])))
  // Rewinding starts again from here, since its log of memory changes no longer matches.
  history = new History(cpu)
  paint()
  flash(loadEl, "Loaded", "Load state")
})

addEventListener("keydown", (e) => {
  if (e.code === "Backspace") { e.preventDefault(); rewinding = true; return }
  if (e.code === "KeyP" && !e.repeat) { e.preventDefault(); setPaused(!paused); return }
  if (e.code === "Period" && paused) { e.preventDefault(); stepping = true; return }
  const key = KEYMAP[e.code]
  if (key === undefined) return
  e.preventDefault()
  press(key)
})
addEventListener("keyup", (e) => {
  if (e.code === "Backspace") rewinding = false
  const key = KEYMAP[e.code]
  if (key !== undefined) release(key)
})

const rewindEl = document.getElementById("rewind")
rewindEl.addEventListener("pointerdown", (e) => { rewindEl.setPointerCapture?.(e.pointerId); rewinding = true })
for (const ev of ["pointerup", "pointercancel"]) rewindEl.addEventListener(ev, () => { rewinding = false })

// The same sixteen keys by touch. Pointer events cover mouse and finger alike,
// and capture keeps the release on the cell even if the finger slides off it.
const pad = document.getElementById("pad")
for (const cell of pad.querySelectorAll("td[data-code]")) {
  const key = KEYMAP[cell.dataset.code]
  cells.set(key, cell)
  const onPointer = (on) => (e) => {
    e.preventDefault()
    if (on) cell.setPointerCapture?.(e.pointerId)
    cell.classList.toggle("down", on)
    on ? press(key) : release(key)
  }
  cell.addEventListener("pointerdown", onPointer(true))
  cell.addEventListener("pointerup", onPointer(false))
  cell.addEventListener("pointercancel", onPointer(false))
}

paint()

// The manifest carries each program's author, description and tick rate. That
// rate is instructions per frame, so sixty of them make a second.
const ARCHIVE = "https://raw.githubusercontent.com/JohnEarnest/chip8Archive/master"
// Games written in Nibble, the language that compiles for this machine. They
// live in that project and are fetched from it, the way the archive's are.
const NIBBLE = "https://raw.githubusercontent.com/HarianthK/nibble/main/games"
const NIBBLE_GAMES = {
  "nibble-meteors": { title: "Meteors", desc: "Dodge the falling rocks. Three lives, then it tells you the score." },
  "nibble-snake": { title: "Snake", desc: "Eat the food, do not eat yourself. The body is two arrays used as a ring." },
  "nibble-pong": { title: "Pong", desc: "Two players, first to nine." },
  "nibble-breakout": { title: "Breakout", desc: "Clear all twenty four bricks. Three lives." },
}
for (const [id, meta] of Object.entries(NIBBLE_GAMES)) {
  Object.assign(meta, { authors: ["HarianthK"], platform: "chip8", nibble: true, options: { tickrate: "100" }, rom: `${NIBBLE}/${id.slice(7)}.ch8` })
}
const games = document.getElementById("games")
const about = document.getElementById("about")
const titleEl = document.getElementById("title")
const creditsEl = document.getElementById("credits")
const howto = document.getElementById("howto")
const padnote = document.getElementById("padnote")

const PLATFORM = { chip8: "CHIP-8", schip: "SUPER-CHIP", xochip: "XO-CHIP" }

// A handful of instructions have two accepted behaviours, and the archive
// records which one each program was written against.
function setQuirks(options = {}) {
  cpu.quirks = {
    shift: !!options.shiftQuirks,
    loadStore: !!options.loadStoreQuirks,
    logic: !!options.logicQuirks,
    clip: !!options.clipQuirks,
    jump: !!options.jumpQuirks,
    vfOrder: !!options.vfOrderQuirks,
    vBlank: !!options.vBlankQuirks,
  }
}

// Worked out offline by scripts/find-start-keys.mjs, which tries every key on a
// fresh machine and keeps the one that clears the title when nothing else does.
let starts = {}
fetch("start-keys.json").then((r) => (r.ok ? r.json() : {})).then((d) => { starts = d }).catch(() => {})

function marquee(id, meta) {
  titleEl.textContent = meta.title || id
  // One entry in the archive spells the field "athors", which used to leave
  // that author uncredited.
  const who = meta.authors ?? meta.athors ?? []
  const bits = []
  if (who.length) bits.push(`<span>${who.join(", ")}</span>`)
  if (meta.event) bits.push(`<span>${meta.event}</span>`)
  if (meta.release) bits.push(`<span>${String(meta.release).slice(0, 4)}</span>`)
  const badge = PLATFORM[meta.platform]
  if (badge) bits.push(`<span class="badge">${badge}</span>`)
  if (meta.nibble) bits.push(`<a href="https://nibble-lang.vercel.app/?example=${meta.title}">written in Nibble</a>`)
  creditsEl.innerHTML = bits.join("")

  // A written note where one was checked, otherwise the start key if it is known.
  const note = NOTES[id]
  const start = starts[id]
  const line = note ?? (start ? `Press <b>${start}</b> to start.` : "")
  howto.innerHTML = line
  howto.hidden = !line
}

function plainMarquee(name) {
  titleEl.textContent = name
  creditsEl.innerHTML = ""
  howto.hidden = true
}
let manifest = {}

fetch(`${ARCHIVE}/programs.json`)
  .then((r) => (r.ok ? r.json() : {}))
  .then((data) => {
    manifest = { ...data, ...NIBBLE_GAMES }
    const playable = Object.entries(data).sort((a, b) => a[0].localeCompare(b[0]))

    games.innerHTML = `<option value="">Pick a program (${playable.length + Object.keys(NIBBLE_GAMES).length})</option>`
    const group = (label) => { const g = document.createElement("optgroup"); g.label = label; games.append(g); return g }
    const mine = group("Written in Nibble, for this machine")
    for (const [id, meta] of Object.entries(NIBBLE_GAMES)) {
      const option = document.createElement("option")
      option.value = id
      option.textContent = meta.title
      mine.append(option)
    }
    const theirs = group("From the community archive")
    for (const [id, meta] of playable) {
      const option = document.createElement("option")
      option.value = id
      option.textContent = `${id}${meta.authors?.length ? ` by ${meta.authors[0]}` : ""}`
      theirs.append(option)
    }
    // A link can name a program, so one can be shared as an address.
    const wanted = new URLSearchParams(location.search).get("p")
    if (wanted && manifest[wanted]) { games.value = wanted; games.dispatchEvent(new Event("change")) }
  })
  .catch(() => {
    games.innerHTML = '<option value="">Could not reach the archive</option>'
  })

games.addEventListener("change", async () => {
  const id = games.value
  if (!id) return
  const meta = manifest[id] ?? {}
  history.replaceState(null, "", `?p=${encodeURIComponent(id)}`)

  const perFrame = Number(meta.options?.tickrate)
  if (Number.isFinite(perFrame) && perFrame > 0) {
    speed = perFrame * 60
    // The slider spans what is comfortable to drag; programs asking for more
    // park the handle at the end while the label shows the real figure.
    speedEl.value = String(Math.min(Math.max(speed, 100), Number(speedEl.max)))
    document.getElementById("speedLabel").textContent = `${speed.toLocaleString()}/sec`
  }

  about.textContent = meta.desc ?? ""
  setQuirks(meta.options)
  marquee(id, meta)
  await loadUrl(meta.rom ?? `${ARCHIVE}/roms/${id}.ch8`, meta.title || id)
})
