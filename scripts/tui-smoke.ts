import { spawn } from "@lydell/node-pty"
import Headless from "@xterm/headless"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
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
const smokeArguments = process.argv.slice(2)
const useYtDlpFixture = smokeArguments.includes("--yt-dlp")
const workingDirectory = process.env.MEDIA_TEST_CWD
  ?? smokeArguments.find((argument) => argument !== "--yt-dlp")
  ?? projectRoot
const mediaUrl = process.env.MEDIA_TEST_URL
  ?? (useYtDlpFixture
    ? "https://www.youtube.com/watch?v=jNQXAC9IVRw"
    : "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4")
const mediaTitle = process.env.MEDIA_TEST_TITLE ?? (useYtDlpFixture ? "Me at the zoo" : "ForBiggerBlazes.mp4")
const escapeKey = "\x1b[27u"
const controlC = "\x1b[99;5u"
const delayCommand = process.platform === "win32"
  ? "powershell.exe -NoProfile -Command Start-Sleep -Seconds 15"
  : "sleep 15"
const prompt = process.env.MEDIA_TEST_PROMPT
  ?? `Use the Bash tool to run ${delayCommand}. Do not do anything else.`
const expectSixel = process.env.MEDIA_TEST_SIXEL === "1"
const sixelMarkerPath = expectSixel ? resolve(tmpdir(), `media-opencode-sixel-${process.pid}.log`) : null
if (sixelMarkerPath) rmSync(sixelMarkerPath, { force: true })
let output = ""
let exited = false
let exitCode: number | null = null
let lastDataAt = Date.now()
let bytes = 0
let sixelFrames = 0
let pluginLoadingSeen = false
let syncReplySent = false
const { Terminal } = Headless
const screenTerminal = new Terminal({ cols: 140, rows: 45, allowProposedApi: true })
const projectTuiConfig = resolve(projectRoot, ".opencode", "tui.json")
const smokeEnvironment: Record<string, string | undefined> = {
  ...process.env,
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
}
if (process.env.MEDIA_TEST_USE_USER_CONFIG !== "1" && existsSync(projectTuiConfig)) {
  smokeEnvironment.XDG_CONFIG_HOME = resolve(tmpdir(), "media-opencode-smoke-config")
  smokeEnvironment.OPENCODE_TUI_CONFIG = projectTuiConfig
  smokeEnvironment.OPENCODE_DISABLE_PROJECT_CONFIG = "1"
}
if (expectSixel) smokeEnvironment.WT_SESSION ||= "media-opencode-smoke"
else delete smokeEnvironment["WT_SESSION"]
if (sixelMarkerPath) {
  smokeEnvironment.MEDIA_TEST_SIXEL_MARKER = sixelMarkerPath
  smokeEnvironment.MEDIA_TEST_WINDOWS_TERMINAL_VERSION = "1.22.0"
}
const delayedWindowsLaunch = expectSixel && process.platform === "win32"
const spawnExecutable = delayedWindowsLaunch ? "powershell.exe" : executable
const spawnArguments = delayedWindowsLaunch
  ? ["-NoProfile", "-Command", `Start-Sleep -Milliseconds 750; & '${executable.replaceAll("'", "''")}' '.'`]
  : ["."]
let resolveExit: () => void = () => {}
const exitedPromise = new Promise<void>((resolve) => {
  resolveExit = resolve
})
const terminal = spawn(spawnExecutable, spawnArguments, {
  cwd: workingDirectory,
  env: smokeEnvironment,
  name: "xterm-256color",
  cols: 140,
  rows: 45,
})
console.log(`[tui-smoke] OpenCode spawned in ${workingDirectory}`)
terminal.onData((data) => {
  if (data.includes("Loading plugins")) pluginLoadingSeen = true
  if (expectSixel) {
    if (!syncReplySent && data.includes("\x1b[?u")) {
      syncReplySent = true
      terminal.write("\x1b[?2026;2$y")
    }
    if (data.includes("\x1b[c")) {
      terminal.write("\x1b[?1;2;4c")
    }
    if (data.includes("\x1b[14t")) {
      terminal.write(`\x1b[4;${screenTerminal.rows * 16};${screenTerminal.cols * 8}t`)
    }
    sixelFrames += data.split("\x1bP0;1;q").length - 1
  }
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
  await waitForPlugins(120_000)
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
  }, useYtDlpFixture ? 90_000 : 60_000, /yt-dlp|stream URL/i)
  const resolutionMs = Date.now() - resolutionStartedAt
  await waitForFlag("video frame rendered", () => {
    const position = findPositions("media mode").find((item) => item.column >= 90)
    return Boolean(position && (expectSixel ? observedSixelFrames() > 0 : panelFrameVisible(position)))
  }, 30_000)
  const wideSixelFrames = observedSixelFrames()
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
    return Boolean(position && (expectSixel ? observedSixelFrames() > wideSixelFrames : panelFrameVisible(position)))
  }, 30_000, /resolving media/i)
  const resizeFrameMs = Date.now() - resizeStartedAt
  const narrowPosition = findPositions("media mode").find((item) => item.column <= 5)
  if (!narrowPosition || narrowPosition.column > 5) throw new Error(`video did not move to the narrow bottom slot\n${screen()}`)

  terminal.resize(140, 45)
  screenTerminal.resize(140, 45)
  // Stock OpenCode 1.18.16 can crash inside Bun while cancelling an active tool.
  if (process.env.MEDIA_TEST_CANCEL === "1") await interrupt()
  await waitFor("idle playback paused", /waiting for the agent/i, 90_000)
  await sleep(5_000)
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
    rendering: expectSixel ? "sixel-overlay" : "blocks",
    sixelFrames: observedSixelFrames(),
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
  if (sixelMarkerPath) rmSync(sixelMarkerPath, { force: true })
}

if (failure) console.error(failure)
process.exit(failure ? 1 : 0)

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function observedSixelFrames(): number {
  if (!sixelMarkerPath || !existsSync(sixelMarkerPath)) return sixelFrames
  try {
    const markedFrames = readFileSync(sixelMarkerPath, "utf8").split("\n").filter(Boolean).length
    return Math.max(sixelFrames, markedFrames)
  } catch {
    return sixelFrames
  }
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

async function waitForPlugins(timeoutMs: number): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const loading = /Loading plugins/i.test(screen())
    pluginLoadingSeen ||= loading
    if (pluginLoadingSeen && !loading && Date.now() - lastDataAt >= 500) {
      console.log("[tui-smoke] plugins loaded")
      return
    }
    if (!pluginLoadingSeen && Date.now() - started >= 10_000 && Date.now() - lastDataAt >= 1_500) {
      console.log("[tui-smoke] plugin loading settled")
      return
    }
    if (exited) throw new Error(`OpenCode exited with code ${exitCode} while loading plugins`)
    await sleep(100)
  }
  throw new Error(`OpenCode did not finish loading plugins\n${screen()}`)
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
