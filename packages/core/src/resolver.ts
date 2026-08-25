import { ensureYtDlp } from "./binary"
import { validateMediaUrl, type ResolvedMedia } from "./media"
import { validatePlaybackSource, type PlaybackHttpHeaders } from "./playback/source"

const DEFAULT_FORMAT = "best[height<=720][vcodec!=none][acodec!=none]/bestvideo[height<=720]+bestaudio/bestvideo[height<=720]"
const DEFAULT_RESOLVE_TIMEOUT_MS = 60_000
const PRINT_FIELDS = "%(.{id,title,webpage_url,extractor,is_live,live_status,duration,width,height,url,http_headers,requested_formats})#j"
const DIRECT_MEDIA_PATH = /\.(mp4|webm|mov|mkv|m4v|flv|m3u8|mpd)$/i

export interface YtDlpCommand {
  executable: string
  args: string[]
  signal?: AbortSignal
  timeoutMs: number
}

export interface YtDlpCommandResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type YtDlpRunner = (command: YtDlpCommand) => Promise<YtDlpCommandResult>

export interface ResolveMediaOptions {
  ytDlpPath?: string
  format?: string
  signal?: AbortSignal
  timeoutMs?: number
  runner?: YtDlpRunner
}

export async function resolveMedia(input: string, options: ResolveMediaOptions = {}): Promise<ResolvedMedia> {
  const webpageUrl = validateMediaUrl(input)
  const direct = directMedia(webpageUrl)
  if (direct) return direct

  const executable = options.ytDlpPath ?? await ensureYtDlp({
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
  const result = await (options.runner ?? runYtDlp)({
    executable,
    args: [
      "--no-config",
      "--no-playlist",
      "--no-warnings",
      "--no-progress",
      // Python can wait on an unusable IPv6 route instead of falling back on Windows.
      ...(process.platform === "win32" ? ["--force-ipv4"] : []),
      "--format",
      options.format ?? DEFAULT_FORMAT,
      "--print",
      PRINT_FIELDS,
      "--",
      webpageUrl,
    ],
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS,
  })
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split(/\r?\n/).at(-1)
    throw new Error(detail ? `yt-dlp could not resolve media: ${detail}` : `yt-dlp exited with code ${result.exitCode}`)
  }

  const output = result.stdout.trim()
  if (!output) throw new Error("yt-dlp returned no media information")
  const data = parseJsonRecord(output)
  const requested = parseRequestedFormats(data.requested_formats)
  const video = typeof data.url === "string" ? data : requested.video
  if (!video || typeof video.url !== "string") throw new Error("yt-dlp did not return a playable video stream URL")

  const httpHeaders = parseHttpHeaders(video.http_headers ?? data.http_headers)
  const audioUrl = typeof data.url === "string" ? undefined : optionalString(requested.audio?.url)
  const source = validatePlaybackSource({
    url: video.url,
    ...(audioUrl ? { audioUrl } : {}),
    ...(httpHeaders ? { httpHeaders } : {}),
  })
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : new URL(webpageUrl).hostname
  const id = optionalString(data.id)
  const extractor = optionalString(data.extractor)
  return {
    ...(id ? { id } : {}),
    title,
    webpageUrl: optionalString(data.webpage_url) ?? webpageUrl,
    ...(extractor ? { extractor } : {}),
    durationSeconds: optionalNonNegativeNumber(data.duration),
    width: optionalPositiveInteger(data.width),
    height: optionalPositiveInteger(data.height),
    live: data.is_live === true || data.live_status === "is_live",
    resolvedAt: Date.now(),
    source,
  }
}

function directMedia(webpageUrl: string): ResolvedMedia | null {
  const url = new URL(webpageUrl)
  const extension = url.pathname.match(DIRECT_MEDIA_PATH)?.[1]?.toLowerCase()
  if (!extension) return null

  const encodedTitle = url.pathname.split("/").at(-1) ?? ""
  let title = encodedTitle
  try {
    title = decodeURIComponent(encodedTitle)
  } catch {
    // Keep the encoded filename when the path contains malformed escapes.
  }
  return {
    title: title || url.hostname,
    webpageUrl,
    durationSeconds: null,
    width: null,
    height: null,
    live: extension === "m3u8" || extension === "mpd",
    resolvedAt: Date.now(),
    source: validatePlaybackSource({ url: webpageUrl }),
  }
}

export const runYtDlp: YtDlpRunner = async (command) => {
  if (command.signal?.aborted) throw abortError()
  const subprocess = Bun.spawn([command.executable, ...command.args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  let cancellation: Error | null = null
  let cancelReject: (error: Error) => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancelReject = reject
  })
  const cancel = (error: Error) => {
    if (cancellation) return
    cancellation = error
    void terminateProcessTree(subprocess).finally(() => cancelReject(error))
  }
  const abort = () => cancel(abortError())
  const timer = setTimeout(() => cancel(new Error(
    `yt-dlp timed out after ${command.timeoutMs}ms; retry the media URL or use a direct media URL`,
  )), command.timeoutMs)
  command.signal?.addEventListener("abort", abort, { once: true })
  try {
    const [stdout, stderr, exitCode] = await Promise.race([
      Promise.all([
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
        subprocess.exited,
      ]),
      cancelled,
    ])
    if (cancellation) throw cancellation
    return { stdout, stderr, exitCode }
  } finally {
    clearTimeout(timer)
    command.signal?.removeEventListener("abort", abort)
  }
}

async function terminateProcessTree(subprocess: Bun.Subprocess): Promise<void> {
  if (process.platform !== "win32") {
    subprocess.kill("SIGKILL")
    await subprocess.exited.catch(() => {})
    return
  }
  const taskkill = Bun.spawn(["taskkill.exe", "/PID", String(subprocess.pid), "/T", "/F"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  })
  const taskkillExited = await Promise.race([
    taskkill.exited.then(() => true, () => true),
    Bun.sleep(2_000).then(() => false),
  ])
  if (!taskkillExited) {
    try {
      taskkill.kill()
    } catch {
      // Best-effort cleanup after the grace period.
    }
    taskkill.unref()
  }
  try {
    subprocess.kill()
  } catch {
    // taskkill already reaped the process tree.
  }
  const subprocessExited = await Promise.race([
    subprocess.exited.then(() => true, () => true),
    Bun.sleep(2_000).then(() => false),
  ])
  if (!subprocessExited) subprocess.unref()
}

function parseJsonRecord(value: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch (cause) {
    throw new Error("yt-dlp returned invalid JSON", { cause })
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("yt-dlp returned invalid media information")
  return parsed as Record<string, unknown>
}

function parseHttpHeaders(value: unknown): PlaybackHttpHeaders | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const headers = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .reduce<Record<string, string>>((output, [name, header]) => {
      output[name.toLowerCase()] = header
      return output
    }, {})
  const result: PlaybackHttpHeaders = {
    ...(headers["user-agent"] ? { userAgent: headers["user-agent"] } : {}),
    ...(headers.referer ? { referer: headers.referer } : {}),
    ...(headers.origin ? { origin: headers.origin } : {}),
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function parseRequestedFormats(value: unknown): {
  video: Record<string, unknown> | undefined
  audio: Record<string, unknown> | undefined
} {
  if (!Array.isArray(value)) return { video: undefined, audio: undefined }
  const formats = value.filter((entry): entry is Record<string, unknown> => (
    Boolean(entry) && typeof entry === "object" && !Array.isArray(entry) && typeof entry.url === "string"
  ))
  return {
    video: formats.find((entry) => typeof entry.vcodec === "string" && entry.vcodec !== "none"),
    audio: formats.find((entry) => entry.vcodec === "none" && typeof entry.acodec === "string" && entry.acodec !== "none"),
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function optionalNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function optionalPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError")
}
