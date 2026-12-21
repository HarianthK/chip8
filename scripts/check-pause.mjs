// P pauses: the screen and timers stand still until P again, Step runs one frame, and loading resumes. Run: node scripts/check-pause.mjs
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { extname, join } from "node:path"

const CHROME = process.env.CHROME ?? "C:/Users/HARIANTH/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe"
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" }
const root = join(import.meta.dirname, "..")
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/\/$/, "/index.html")
  try { res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/plain" }).end(await readFile(join(root, path))) }
  catch { res.writeHead(404).end() }
}).listen(0)
const chrome = spawn(CHROME, ["--headless", "--disable-gpu", "--remote-debugging-port=9343", "about:blank"], { stdio: "ignore" })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let good = true
const fail = (...why) => { good = false; console.log(...why) }
try {
  let page
  for (let i = 0; i < 40 && !page; i++) { await wait(250); try { page = (await (await fetch("http://127.0.0.1:9343/json")).json()).find((t) => t.type === "page") } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => ws.onopen = r)
  let id = 0; const pending = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d); pending.delete(d.id) }
  const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
  const ev = async (expr) => { const r = (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value }
  await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` }); await wait(2000)
  // A2 00 D0 15 12 02: draw five rows at 0,0 and jump back, so the screen flips on every draw.
  const drop = (bytes = [0xa2, 0, 0xd0, 0x15, 0x12, 0x02]) => ev(`(async () => {
    const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(${JSON.stringify(bytes)})], "flip.ch8"))
    document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }))
    await new Promise(r => setTimeout(r, 500)) })()`)
  // How many different screens ten looks over a second see.
  const screens = () => ev(`(async () => {
    const seen = new Set()
    for (let i = 0; i < 10; i++) { seen.add(document.getElementById("screen").toDataURL()); await new Promise(r => setTimeout(r, 100)) }
    return [seen.size, document.getElementById("status").textContent, document.getElementById("pause").textContent] })()`)
  const key = () => ev(`dispatchEvent(new KeyboardEvent("keydown", { code: "KeyP" })); dispatchEvent(new KeyboardEvent("keyup", { code: "KeyP" }))`)
  await drop()
  let [n, status, label] = await screens()
  if (n < 2 || status !== "running" || label !== "Pause") fail("before pausing:", n, status, label)
  await key()
  ;[n, status, label] = await screens()
  if (n !== 1 || status !== "paused" || label !== "Resume") fail("paused with P:", n, status, label)
  await key()
  ;[n, status, label] = await screens()
  if (n < 2 || status !== "running") fail("resumed with P:", n, status, label)
  await ev(`document.getElementById("pause").click()`)
  ;[n, status] = await screens()
  if (n !== 1 || status !== "paused") fail("paused with the button:", n, status)
  await drop()
  ;[n, status, label] = await screens()
  if (n < 2 || status !== "running" || label !== "Pause") fail("loading a program did not resume:", n, status, label)
  if (!await ev(`document.getElementById("step").disabled`)) fail("Step is enabled while running")
  // F029 D015 7001 1200: draw V0's digit at x = V0, add one, again; the drawings pile up, so each frame differs.
  await drop([0xf0, 0x29, 0xd0, 0x15, 0x70, 0x01, 0x12, 0x00])
  await key()
  const shot = () => ev(`document.getElementById("screen").toDataURL()`)
  const looks = new Set([await shot()])
  for (const how of ["button", "key", "button"]) {
    await ev(how === "key" ? `dispatchEvent(new KeyboardEvent("keydown", { code: "Period" }))` : `document.getElementById("step").click()`)
    await wait(200)
    looks.add(await shot())
  }
  ;[n, status] = await screens()
  if (looks.size !== 4 || n !== 1 || status !== "paused") fail("stepping:", looks.size, "screens after three steps,", n, status)
} finally { chrome.kill(); server.close() }
console.log(good ? "P and the button pause and resume, Step runs one frame at a time, and loading a program resumes" : "\nSOMETHING IS OFF")
process.exit(good ? 0 : 1)
