// A file dropped on the page loads, and a too-big one is refused. Run: node scripts/check-drop.mjs [shot.png]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFile, writeFile } from "node:fs/promises"
import { extname, join } from "node:path"

const CHROME = process.env.CHROME ?? "C:/Users/HARIANTH/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe"
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" }
const root = join(import.meta.dirname, "..")
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/\/$/, "/index.html")
  try { res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/plain" }).end(await readFile(join(root, path))) }
  catch { res.writeHead(404).end() }
}).listen(0)
const chrome = spawn(CHROME, ["--headless", "--disable-gpu", "--remote-debugging-port=9342", "about:blank"], { stdio: "ignore" })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let good = true
try {
  let page
  for (let i = 0; i < 40 && !page; i++) { await wait(250); try { page = (await (await fetch("http://127.0.0.1:9342/json")).json()).find((t) => t.type === "page") } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => ws.onopen = r)
  let id = 0; const pending = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d); pending.delete(d.id) }
  const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
  const ev = async (expr) => { const r = (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value }
  await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` }); await wait(2000)
  const drop = (size, name) => ev(`(async () => {
    const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(${size}).fill(0x12)], "${name}"))
    const e = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })
    document.body.dispatchEvent(e); await new Promise(r => setTimeout(r, 800))
    return [e.defaultPrevented, document.getElementById("loaded").textContent, document.getElementById("status").textContent] })()`)
  const [stopped, loaded] = await drop(64, "dropped.ch8")
  if (!stopped || !loaded.includes("dropped.ch8")) { good = false; console.log("drop did not load:", stopped, loaded) }
  const [, , status] = await drop(70000, "huge.ch8")
  if (!status.includes("70000 bytes")) { good = false; console.log("a too-big drop was not refused:", status) }
  if (process.argv[2]) await writeFile(process.argv[2], Buffer.from((await send("Page.captureScreenshot")).result.data, "base64"))
} finally { chrome.kill(); server.close() }
console.log(good ? "a dropped file loads, and one bigger than memory is refused" : "\nSOMETHING IS OFF")
process.exit(good ? 0 : 1)
