import { existsSync } from "node:fs"
import { chmod, mkdir, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const YT_DLP_RELEASE_URL = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 30_000
const downloads = new Map<string, Promise<string>>()

export interface BinaryLookupOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  cacheDir?: string
  which?: (name: string) => string | null
}

export interface EnsureYtDlpOptions extends BinaryLookupOptions {
  fetcher?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}

export function findYtDlp(options: BinaryLookupOptions = {}): string | null {
  return findYtDlpCandidate(options, true)
}

function findYtDlpCandidate(options: BinaryLookupOptions, includeLegacyCache: boolean): string | null {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const which = options.which ?? Bun.which
  const candidates = [
    env.MEDIA_OPENCODE_YTDLP,
    env.CHAD_OPENCODE_YTDLP,
    which(platform === "win32" ? "yt-dlp.exe" : "yt-dlp"),
    ytDlpCachePath(options),
    includeLegacyCache && options.cacheDir === undefined ? legacyYtDlpCachePath(options) : undefined,
  ]
  return candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate))) ?? null
}

export async function ensureYtDlp(options: EnsureYtDlpOptions = {}): Promise<string> {
  // Explicit legacy overrides remain supported, but a legacy managed cache must
  // not prevent this package from bootstrapping a current verified release.
  const existing = findYtDlpCandidate(options, false)
  if (existing) return existing

  const target = ytDlpCachePath(options)
  const active = downloads.get(target)
  if (active) return waitForActiveDownload(active, options)

  const download = downloadYtDlp(target, options).finally(() => downloads.delete(target))
  downloads.set(target, download)
  return download
}

async function waitForActiveDownload(active: Promise<string>, options: EnsureYtDlpOptions): Promise<string> {
  try {
    if (!options.signal) return await active
    if (options.signal.aborted) throw abortError()
    let rejectAbort: (cause: DOMException) => void = () => {}
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject
    })
    const abort = () => rejectAbort(abortError())
    options.signal.addEventListener("abort", abort, { once: true })
    try {
      return await Promise.race([active, aborted])
    } finally {
      options.signal.removeEventListener("abort", abort)
    }
  } catch (cause) {
    if (options.signal?.aborted || !isAbortError(cause)) throw cause
    return ensureYtDlp(options)
  }
}

export function findLibMpv(options: BinaryLookupOptions = {}): string | null {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const which = options.which ?? Bun.which
  const mpv = which(platform === "win32" ? "mpv.exe" : "mpv")
  const local = env.LOCALAPPDATA ?? ""
  const candidates = [
    env.MEDIA_OPENCODE_LIBMPV,
    env.CHAD_OPENCODE_LIBMPV,
    platform === "win32" ? join(local, "Programs", "media-opencode", "mpv", "libmpv-2.dll") : undefined,
    platform === "win32" ? join(local, "Programs", "chad-opencode", "mpv", "libmpv-2.dll") : undefined,
    platform === "win32" ? join(local, "Programs", "mpv", "libmpv-2.dll") : undefined,
    platform === "win32" ? join(local, "Programs", "anime-cli", "mpv", "libmpv-2.dll") : undefined,
    platform === "win32" && mpv ? join(dirname(mpv), "libmpv-2.dll") : undefined,
    platform === "darwin" ? "/opt/homebrew/lib/libmpv.dylib" : undefined,
    platform === "darwin" ? "/usr/local/lib/libmpv.dylib" : undefined,
    platform === "linux" && arch === "x64" ? "/usr/lib/x86_64-linux-gnu/libmpv.so.2" : undefined,
    platform === "linux" && arch === "arm64" ? "/usr/lib/aarch64-linux-gnu/libmpv.so.2" : undefined,
    platform === "linux" ? "/usr/lib/libmpv.so.2" : undefined,
    platform === "linux" ? "/usr/local/lib/libmpv.so.2" : undefined,
  ]
  return candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate))) ?? null
}

export function libMpvInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return "libmpv-2.dll not found. Install an mpv dev build or set MEDIA_OPENCODE_LIBMPV."
  }
  if (platform === "darwin") {
    return "libmpv not found. Run `brew install mpv` or set MEDIA_OPENCODE_LIBMPV."
  }
  return "libmpv not found. Install your distribution's libmpv runtime or set MEDIA_OPENCODE_LIBMPV."
}

export function ytDlpCachePath(options: BinaryLookupOptions = {}): string {
  const platform = options.platform ?? process.platform
  return join(options.cacheDir ?? defaultCacheDir(options.env ?? process.env, platform), platform === "win32" ? "yt-dlp.exe" : "yt-dlp")
}

async function downloadYtDlp(target: string, options: EnsureYtDlpOptions): Promise<string> {
  const fetcher = options.fetcher ?? fetch
  const platform = options.platform ?? process.platform
  const assetName = ytDlpAssetName(platform, options.arch ?? process.arch)
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "media-opencode" }
  const abort = bootstrapAbort(options.signal, options.timeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS)
  try {
    abort.signal.throwIfAborted()
    const releaseResponse = await fetcher(YT_DLP_RELEASE_URL, { headers, signal: abort.signal })
    if (!releaseResponse.ok) throw new Error(`could not inspect the latest yt-dlp release: HTTP ${releaseResponse.status}`)

    const release = requireRecord(await releaseResponse.json(), "yt-dlp release metadata")
    abort.signal.throwIfAborted()
    if (!Array.isArray(release.assets)) throw new Error("yt-dlp release metadata has no assets")
    const asset = release.assets
      .map((value) => requireRecord(value, "yt-dlp release asset"))
      .find((value) => value.name === assetName)
    if (!asset || typeof asset.browser_download_url !== "string") {
      throw new Error(`yt-dlp does not publish a standalone binary for ${platform}/${options.arch ?? process.arch}`)
    }
    if (typeof asset.digest !== "string" || !/^sha256:[a-f\d]{64}$/i.test(asset.digest)) {
      throw new Error(`yt-dlp release asset ${assetName} has no trusted SHA-256 digest`)
    }

    const binaryResponse = await fetcher(asset.browser_download_url, { headers, signal: abort.signal })
    if (!binaryResponse.ok) throw new Error(`could not download yt-dlp: HTTP ${binaryResponse.status}`)
    const bytes = await binaryResponse.arrayBuffer()
    abort.signal.throwIfAborted()
    const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    const expected = asset.digest.slice("sha256:".length).toLowerCase()
    if (actual !== expected) throw new Error(`yt-dlp checksum mismatch: expected ${expected}, received ${actual}`)

    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      await Bun.write(temporary, bytes)
      if (platform !== "win32") await chmod(temporary, 0o755)
      await rename(temporary, target)
    } catch (error) {
      if (!existsSync(target)) throw error
    } finally {
      await rm(temporary, { force: true })
    }
    return target
  } finally {
    abort.dispose()
  }
}

function defaultCacheDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, application = "media-opencode"): string {
  if (platform === "win32") return join(env.LOCALAPPDATA ?? homedir(), application, "bin")
  if (platform === "darwin") return join(homedir(), "Library", "Caches", application, "bin")
  return join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), application, "bin")
}

function legacyYtDlpCachePath(options: BinaryLookupOptions): string {
  const platform = options.platform ?? process.platform
  const directory = defaultCacheDir(options.env ?? process.env, platform, "chad-opencode")
  return join(directory, platform === "win32" ? "yt-dlp.exe" : "yt-dlp")
}

function bootstrapAbort(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  dispose: () => void
} {
  const controller = new AbortController()
  const abort = () => controller.abort(parent?.reason)
  if (parent?.aborted) abort()
  else parent?.addEventListener("abort", abort, { once: true })
  const timer = controller.signal.aborted
    ? undefined
    : setTimeout(() => controller.abort(new Error(`yt-dlp bootstrap timed out after ${timeoutMs}ms`)), timeoutMs)
  return {
    signal: controller.signal,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      parent?.removeEventListener("abort", abort)
    },
  }
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError")
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError"
}

function ytDlpAssetName(platform: NodeJS.Platform, arch: string): string {
  if (platform === "win32" && arch === "x64") return "yt-dlp.exe"
  if (platform === "win32" && arch === "arm64") return "yt-dlp_arm64.exe"
  if (platform === "linux" && arch === "x64") return "yt-dlp_linux"
  if (platform === "linux" && arch === "arm64") return "yt-dlp_linux_aarch64"
  if (platform === "darwin" && (arch === "x64" || arch === "arm64")) return "yt-dlp_macos"
  throw new Error(`unsupported yt-dlp platform: ${platform}/${arch}`)
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} is invalid`)
  return value as Record<string, unknown>
}
