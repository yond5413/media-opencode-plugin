import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ensureYtDlp, findLibMpv, findYtDlp, libMpvInstallHint, ytDlpCachePath } from "../src/binary"

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe("binary discovery", () => {
  test("prefers MEDIA_OPENCODE variables and supports legacy variables", async () => {
    const directory = await temporaryDirectory()
    const ytDlp = join(directory, "media-yt-dlp.exe")
    const legacyYtDlp = join(directory, "legacy-yt-dlp.exe")
    const libmpv = join(directory, "media-libmpv.dll")
    const legacyLibmpv = join(directory, "legacy-libmpv.dll")
    await Promise.all([
      Bun.write(ytDlp, "yt-dlp"),
      Bun.write(legacyYtDlp, "yt-dlp"),
      Bun.write(libmpv, "libmpv"),
      Bun.write(legacyLibmpv, "libmpv"),
    ])

    const env = {
      MEDIA_OPENCODE_YTDLP: ytDlp,
      CHAD_OPENCODE_YTDLP: legacyYtDlp,
      MEDIA_OPENCODE_LIBMPV: libmpv,
      CHAD_OPENCODE_LIBMPV: legacyLibmpv,
    }
    expect(findYtDlp({ env, platform: "win32", which: () => null })).toBe(ytDlp)
    expect(findLibMpv({ env, platform: "win32", which: () => null })).toBe(libmpv)
    expect(findYtDlp({ env: { CHAD_OPENCODE_YTDLP: legacyYtDlp }, platform: "win32", which: () => null })).toBe(legacyYtDlp)
    expect(findLibMpv({ env: { CHAD_OPENCODE_LIBMPV: legacyLibmpv }, platform: "win32", which: () => null })).toBe(legacyLibmpv)
  })

  test("uses the media-opencode cache and reuses the legacy cache", async () => {
    const directory = await temporaryDirectory()
    const legacy = join(directory, "chad-opencode", "bin", "yt-dlp.exe")
    await mkdir(dirname(legacy), { recursive: true })
    await Bun.write(legacy, "yt-dlp")

    const options = { env: { LOCALAPPDATA: directory }, platform: "win32" as const, which: () => null }
    expect(ytDlpCachePath(options)).toBe(join(directory, "media-opencode", "bin", "yt-dlp.exe"))
    expect(findYtDlp(options)).toBe(legacy)
    expect(ytDlpCachePath({ cacheDir: "C:/cache", platform: "win32" })).toBe("C:\\cache\\yt-dlp.exe")
  })

  test("checks the legacy libmpv install only after the media-opencode install", async () => {
    const directory = await temporaryDirectory()
    const current = join(directory, "Programs", "media-opencode", "mpv", "libmpv-2.dll")
    const legacy = join(directory, "Programs", "chad-opencode", "mpv", "libmpv-2.dll")
    await Promise.all([mkdir(dirname(current), { recursive: true }), mkdir(dirname(legacy), { recursive: true })])
    await Promise.all([Bun.write(current, "libmpv"), Bun.write(legacy, "libmpv")])

    const options = { env: { LOCALAPPDATA: directory }, platform: "win32" as const, which: () => null }
    expect(findLibMpv(options)).toBe(current)
    await rm(current)
    expect(findLibMpv(options)).toBe(legacy)
  })

  test("advertises only the MEDIA_OPENCODE libmpv variable", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(libMpvInstallHint(platform)).toContain("MEDIA_OPENCODE_LIBMPV")
      expect(libMpvInstallHint(platform)).not.toContain("CHAD_OPENCODE_LIBMPV")
    }
  })
})

describe("yt-dlp bootstrap", () => {
  test("bootstraps the current cache instead of reusing a legacy managed binary", async () => {
    const directory = await temporaryDirectory()
    const legacy = join(directory, "chad-opencode", "bin", "yt-dlp.exe")
    await mkdir(dirname(legacy), { recursive: true })
    await Bun.write(legacy, "stale yt-dlp")
    const bytes = new TextEncoder().encode("current yt-dlp")
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    const fetcher = async (input: string | URL | Request) => {
      if (String(input).includes("releases/latest")) {
        return Response.json({
          assets: [{
            name: "yt-dlp.exe",
            browser_download_url: "https://downloads.example/yt-dlp.exe",
            digest: `sha256:${digest}`,
          }],
        })
      }
      return new Response(bytes)
    }

    const result = await ensureYtDlp({
      env: { LOCALAPPDATA: directory },
      platform: "win32",
      arch: "x64",
      which: () => null,
      fetcher: fetcher as typeof fetch,
    })

    expect(result).toBe(join(directory, "media-opencode", "bin", "yt-dlp.exe"))
    expect(await Bun.file(result).text()).toBe("current yt-dlp")
    expect(await Bun.file(legacy).text()).toBe("stale yt-dlp")
  })

  test("downloads and verifies the official release asset", async () => {
    const directory = await temporaryDirectory()
    const bytes = new TextEncoder().encode("standalone yt-dlp")
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    const requests: string[] = []
    const signals: (AbortSignal | null | undefined)[] = []
    const userAgents: (string | null)[] = []
    const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      requests.push(url)
      signals.push(init?.signal)
      userAgents.push(new Headers(init?.headers).get("user-agent"))
      if (url.includes("releases/latest")) {
        return Response.json({
          assets: [{
            name: "yt-dlp.exe",
            browser_download_url: "https://downloads.example/yt-dlp.exe",
            digest: `sha256:${digest}`,
          }],
        })
      }
      return new Response(bytes)
    }

    const options = {
      cacheDir: directory,
      env: {},
      platform: "win32" as const,
      arch: "x64",
      which: () => null,
      fetcher: fetcher as typeof fetch,
    }
    const [result, duplicate] = await Promise.all([ensureYtDlp(options), ensureYtDlp(options)])

    expect(result).toBe(join(directory, "yt-dlp.exe"))
    expect(duplicate).toBe(result)
    expect(await Bun.file(result).text()).toBe("standalone yt-dlp")
    expect(requests).toHaveLength(2)
    expect(signals[0]).toBeInstanceOf(AbortSignal)
    expect(signals[1]).toBe(signals[0])
    expect(userAgents).toEqual(["media-opencode", "media-opencode"])
  })

  test("rejects a binary whose digest does not match", async () => {
    const directory = await temporaryDirectory()
    const fetcher = async (input: string | URL | Request) => {
      if (String(input).includes("releases/latest")) {
        return Response.json({
          assets: [{
            name: "yt-dlp.exe",
            browser_download_url: "https://downloads.example/yt-dlp.exe",
            digest: `sha256:${"0".repeat(64)}`,
          }],
        })
      }
      return new Response("tampered")
    }

    await expect(ensureYtDlp({
      cacheDir: directory,
      env: {},
      platform: "win32",
      arch: "x64",
      which: () => null,
      fetcher: fetcher as typeof fetch,
    })).rejects.toThrow("checksum mismatch")
    expect(await Bun.file(join(directory, "yt-dlp.exe")).exists()).toBe(false)
  })

  test("forwards cancellation to an active GitHub fetch", async () => {
    const directory = await temporaryDirectory()
    const controller = new AbortController()
    let fetchSignal: AbortSignal | null | undefined
    const fetcher = ((_input: string | URL | Request, init?: RequestInit) => {
      fetchSignal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        if (!fetchSignal) return reject(new Error("bootstrap fetch received no signal"))
        const abort = () => reject(fetchSignal?.reason)
        if (fetchSignal.aborted) abort()
        else fetchSignal.addEventListener("abort", abort, { once: true })
      })
    }) as typeof fetch

    const pending = ensureYtDlp({
      cacheDir: directory,
      env: {},
      platform: "win32",
      arch: "x64",
      which: () => null,
      fetcher,
      signal: controller.signal,
      timeoutMs: 10_000,
    })
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchSignal?.aborted).toBe(true)
  })

  test("restarts an aborted shared bootstrap for a newer caller", async () => {
    const directory = await temporaryDirectory()
    const controller = new AbortController()
    const bytes = new TextEncoder().encode("standalone yt-dlp")
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    let requests = 0
    const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
      requests++
      if (requests === 1) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (!signal) return reject(new Error("bootstrap fetch received no signal"))
          const abort = () => reject(signal.reason)
          if (signal.aborted) abort()
          else signal.addEventListener("abort", abort, { once: true })
        })
      }
      if (String(input).includes("releases/latest")) {
        return Promise.resolve(Response.json({
          assets: [{
            name: "yt-dlp.exe",
            browser_download_url: "https://downloads.example/yt-dlp.exe",
            digest: `sha256:${digest}`,
          }],
        }))
      }
      return Promise.resolve(new Response(bytes))
    }) as typeof fetch
    const options = {
      cacheDir: directory,
      env: {},
      platform: "win32" as const,
      arch: "x64",
      which: () => null,
      fetcher,
    }
    const first = ensureYtDlp({ ...options, signal: controller.signal })
    controller.abort()
    const replacement = ensureYtDlp(options)

    await expect(first).rejects.toMatchObject({ name: "AbortError" })
    expect(await replacement).toBe(join(directory, "yt-dlp.exe"))
    expect(requests).toBe(3)
  })

  test("times out an active GitHub fetch", async () => {
    const directory = await temporaryDirectory()
    const fetcher = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (!signal) return reject(new Error("bootstrap fetch received no signal"))
      const abort = () => reject(signal.reason)
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
    })) as typeof fetch

    await expect(ensureYtDlp({
      cacheDir: directory,
      env: {},
      platform: "win32",
      arch: "x64",
      which: () => null,
      fetcher,
      timeoutMs: 10,
    })).rejects.toThrow("yt-dlp bootstrap timed out after 10ms")
  })
})

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "media-opencode-"))
  directories.push(directory)
  return directory
}
