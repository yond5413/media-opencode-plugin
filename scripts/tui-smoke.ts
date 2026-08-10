import { spawn } from "@lydell/node-pty"
import Headless from "@xterm/headless"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const installedExecutable = resolve(
  dirname(process.execPath),
  "node_modules",
  "opencode-ai",
  "bin",
  process.platform === "win32" ? "opencode.exe" : "opencode",
)
const executable = process.env.OPENCODE_BIN ?? (existsSync(installedExecutable) ? installedExecutable : "opencode")
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workingDirectory = process.env.MEDIA_TEST_CWD ?? process.argv[2] ?? projectRoot
const mediaUrl = process.env.MEDIA_TEST_URL ?? "https://www.youtube.com/watch?v=jNQXAC9IVRw"
const mediaTitle = process.env.MEDIA_TEST_TITLE ?? "Me at the zoo"
const escapeKey = "\x1b[27u"
const controlC = "\x1b[99;5u"
const delayCommand = process.platform === "win32"
  ? "powershell.exe -NoProfile -Command Start-Sleep -Seconds 60"
  : "sleep 60"
const prompt = process.env.MEDIA_TEST_PROMPT
  ?? `Use the Bash tool to run ${delayCommand}. Do not do anything else.`
let output = ""
let exited = false
let exitCode: number | null = null
let lastDataAt = Date.now()
let bytes = 0
const { Terminal } = Headless
const screenTerminal = new Terminal({ cols: 140, rows: 45, allowProposedApi: true })
let resolveExit: () => void = () => {}
const exitedPromise = new Promise<void>((resolve) => {
  resolveExit = resolve
})
const terminal = spawn(executable, ["."], {
  cwd: workingDirectory,
  env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
  name: "xterm-256color",
  cols: 140,
  rows: 45,
})
console.log("[tui-smoke] OpenCode spawned")
terminal.onData((data) => {
  output += data
  bytes += Buffer.byteLength(data)
  lastDataAt = Date.now()
  screenTerminal.write(data)
  if (output.length > 2_000_000) output = output.slice(-1_000_000)
})
terminal.onExit((event) => {
  exited = true
  exitCode = event.exitCode
  resolveExit()
})

const waitFor = async (label: string, match: RegExp, timeoutMs: number) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (match.test(screen())) {
      console.log(`[tui-smoke] ${label}`)
      return
    }
    if (exited) throw new Error(`OpenCode exited with code ${exitCode} before ${label}\n${screen()}`)
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}\n${screen()}`)
}

const waitForQuiet = async (timeoutMs: number) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (Date.now() - lastDataAt >= 1_500) {
      console.log("[tui-smoke] startup completed")
      return
    }
    if (exited) throw new Error(`OpenCode exited with code ${exitCode} during startup`)
    await sleep(100)
  }
  throw new Error(`OpenCode did not finish startup\n${screen()}`)
}

let failure: unknown
try {
  await waitFor("home screen rendered", /Ask anything/i, 60_000)
  await waitForQuiet(120_000)
  terminal.write("/media")
  await waitFor("slash command suggested", /Play a video while the agent works/i, 10_000)
  terminal.write("\r")
  await waitFor("URL dialog opened", /Media mode video/i, 20_000)
  terminal.write("\x15")
  terminal.write(mediaUrl)
  terminal.write("\r")
  const resolutionStartedAt = Date.now()
  await waitFor("URL accepted", /Video will play while the agent works/i, 20_000)
  terminal.write(prompt)
  terminal.write("\r")
  const playbackStartedAt = Date.now()
  await waitForFlag("sidebar mounted", () => findPositions("media mode").some((item) => item.column >= 90), 30_000)
  await waitForFlag("background media resolved", () => {
    const position = findPositions("media mode").find((item) => item.column >= 90)
    return Boolean(position && panelContains(position, mediaTitle))
  }, 60_000)
  const resolutionMs = Date.now() - resolutionStartedAt
  await waitForFlag("video frame rendered", () => {
    const position = findPositions("media mode").find((item) => item.column >= 90)
    return Boolean(position && panelFrameVisible(position))
  }, 30_000)
  const firstFrameMs = Date.now() - playbackStartedAt
  const widePosition = findPositions("media mode").find((item) => item.column >= 90)
  if (!widePosition || widePosition.column < 90) throw new Error(`video did not render in the wide sidebar\n${screen()}`)

  const resizeStartedAt = Date.now()
  terminal.resize(100, 45)
  screenTerminal.resize(100, 45)
  await sleep(1_000)
  await waitForFlag("narrow fallback mounted", () => findPositions("media mode").some((item) => item.column <= 5), 30_000, /resolving media/i)
  await waitForFlag("narrow media retained", () => {
    const position = findPositions("media mode").find((item) => item.column <= 5)
    return Boolean(position && panelContains(position, mediaTitle))
  }, 30_000, /resolving media/i)
  await waitForFlag("narrow video frame rendered", () => {
    const position = findPositions("media mode").find((item) => item.column <= 5)
    return Boolean(position && panelFrameVisible(position))
  }, 30_000, /resolving media/i)
  const resizeFrameMs = Date.now() - resizeStartedAt
  const narrowPosition = findPositions("media mode").find((item) => item.column <= 5)
  if (!narrowPosition || narrowPosition.column > 5) throw new Error(`video did not move to the narrow bottom slot\n${screen()}`)

  terminal.resize(140, 45)
  screenTerminal.resize(140, 45)
  await interrupt()
  await waitFor("idle playback paused", /waiting for the agent/i, 60_000)
  await sleep(1_000)
  await runSlash("/media-mute", /Mute or unmute embedded video/i, /Video audio enabled/i)
  await sleep(1_000)
  await runSlash("/media-mute", /Mute or unmute embedded video/i, /Video muted/i)
  await sleep(1_000)
  await runSlash("/media-stop", /Stop embedded video playback/i, /Playback stopped/i)
  await waitFor("playback disabled", /run \/media to choose a video/i, 20_000)
  console.log(JSON.stringify({
    pluginLoaded: true,
    mediaResolved: true,
    frameRendered: true,
    narrowFallback: true,
    commands: ["media", "media-mute", "media-stop"],
    resolutionMs,
    firstFrameMs,
    resizeFrameMs,
    capturedBytes: bytes,
  }))
} catch (cause) {
  failure = cause
} finally {
  await interrupt()
  await sleep(500)
  if (!exited) terminal.write(controlC)
  await sleep(500)
  if (!exited) terminal.write(controlC)
  await sleep(500)
  if (!exited) terminal.write(controlC)
  await Promise.race([exitedPromise, sleep(5_000)])
  if (!exited) terminal.kill()
  await Promise.race([exitedPromise, sleep(5_000)])
}

if (failure) console.error(failure)
process.exit(failure ? 1 : 0)

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function waitForFlag(label: string, value: () => boolean, timeoutMs: number, forbidden?: RegExp): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (forbidden?.test(screen())) throw new Error(`unexpected ${forbidden} while waiting for ${label}\n${screen()}`)
    if (value()) {
      console.log(`[tui-smoke] ${label}`)
      return
    }
    if (exited) throw new Error(`OpenCode exited with code ${exitCode} before ${label}`)
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}\n${screen()}`)
}

function screen(): string {
  const buffer = screenTerminal.buffer.active
  return Array.from({ length: screenTerminal.rows }, (_, index) => buffer.getLine(index)?.translateToString(true) ?? "").join("\n")
}

function findPositions(value: string): Array<{ row: number; column: number }> {
  const lines = screen().split("\n")
  const positions: Array<{ row: number; column: number }> = []
  for (let row = 0; row < lines.length; row++) {
    const column = lines[row]!.toLowerCase().indexOf(value.toLowerCase())
    if (column >= 0) positions.push({ row, column })
  }
  return positions
}

function panelContains(position: { row: number; column: number }, value: string): boolean {
  return screen().split("\n")
    .slice(position.row, Math.min(screenTerminal.rows, position.row + 35))
    .map((line) => line.slice(position.column, position.column + 38))
    .join("\n")
    .includes(value)
}

function panelFrameVisible(position: { row: number; column: number }): boolean {
  const panel = screen().split("\n")
    .slice(position.row + 1, Math.min(screenTerminal.rows, position.row + 35))
    .map((line) => line.slice(position.column, position.column + 38))
    .join("\n")
  const pixels = panel.match(/[▀▄█▌▐▖▗▘▙▚▛▜▝▞▟]/g)?.length ?? 0
  return !/resolving media|starting video/i.test(panel) && pixels > 20
}

async function runSlash(command: string, suggestion: RegExp, result: RegExp): Promise<void> {
  terminal.write(command)
  await waitFor(`${command} suggested`, suggestion, 10_000)
  terminal.write("\r")
  await waitFor(`${command} completed`, result, 20_000)
}

async function interrupt(): Promise<void> {
  if (exited) return
  terminal.write(escapeKey)
  await sleep(100)
  terminal.write(escapeKey)
}
