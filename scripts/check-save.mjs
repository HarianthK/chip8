// Save state and Load state: a load brings back the saved screen, after a reload too, and only for the same program. Run: node scripts/check-save.mjs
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
const chrome = spawn(CHROME, ["--headless", "--disable-gpu", "--remote-debugging-port=9344", "about:blank"], { stdio: "ignore" })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let good = true
const fail = (...why) => { good = false; console.log(...why) }
try {
  let page
  for (let i = 0; i < 40 && !page; i++) { await wait(250); try { page = (await (await fetch("http://127.0.0.1:9344/json")).json()).find((t) => t.type === "page") } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => ws.onopen = r)
  let id = 0; const pending = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d); pending.delete(d.id) }
  const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
  const ev = async (expr) => { const r = (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value }
  const open = async () => { await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` }); await wait(2000) }
  // A2 0A D0 11 70 01 12 02, then one sprite row: draw a dot at V0,V1, move right, repeat,
  // so the screen keeps changing and its memory and registers say how far it got.
  const drop = (bytes, name = "walk.ch8") => ev(`(async () => {
    const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(${JSON.stringify(bytes)})], ${JSON.stringify(name)}))
    document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }))
    await new Promise(r => setTimeout(r, 300)) })()`)
  const walk = [0xa2, 0x0a, 0xd0, 0x11, 0x70, 0x01, 0x12, 0x02, 0, 0, 0x80]
  const screen = () => ev(`document.getElementById("screen").toDataURL()`)
  const click = (b) => ev(`document.getElementById(${JSON.stringify(b)}).click(); new Promise(r => setTimeout(r, 200))`)
  const loadOff = () => ev(`document.getElementById("load").disabled`)
  const saveOff = () => ev(`document.getElementById("save").disabled`)

  await open()
  await ev(`localStorage.clear()`)
  if (!(await saveOff())) fail("Save state is enabled before any program is loaded")
  await drop(walk)
  if (!(await loadOff())) fail("Load state is enabled with nothing saved")
  await click("pause")
  const saved = await screen()
  await click("save")
  if (await loadOff()) fail("Load state is still disabled after a save")
  await click("pause"); await wait(400); await click("pause")
  if ((await screen()) === saved) fail("the screen did not change after resuming, so the check proves nothing")
  await click("load")
  if ((await screen()) !== saved) fail("Load state did not bring back the saved screen")
  await open()
  await drop(walk)
  if (await loadOff()) fail("the save was not there after a reload")
  await click("pause"); await click("load")
  if ((await screen()) !== saved) fail("Load state after a reload did not bring back the saved screen")
  await drop([...walk.slice(0, -1), 0xc0], "walk.ch8")
  if (!(await loadOff())) fail("a different program with the same name can load the save")
} finally { chrome.kill(); server.close() }
console.log(good ? "Save state and Load state bring back the screen, after a reload too, for that program only" : "\nSOMETHING IS OFF")
process.exit(good ? 0 : 1)
