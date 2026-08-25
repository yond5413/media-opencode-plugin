import { describe, expect, test } from "bun:test"
import { resolveMedia, runYtDlp, type YtDlpCommand } from "../src/resolver"

describe("resolveMedia", () => {
  test("returns direct media without invoking yt-dlp", async () => {
    let called = false
    const media = await resolveMedia("https://cdn.example/video/My%20Clip.MP4?token=a=b#preview", {
      ytDlpPath: "unused",
      runner: async () => {
        called = true
        return { exitCode: 0, stdout: "{}", stderr: "" }
      },
    })

    expect(called).toBe(false)
    expect(media).toMatchObject({
      title: "My Clip.MP4",
      webpageUrl: "https://cdn.example/video/My%20Clip.MP4?token=a=b#preview",
      durationSeconds: null,
      width: null,
      height: null,
      live: false,
      source: { url: "https://cdn.example/video/My%20Clip.MP4?token=a=b#preview" },
    })
  })

  test("marks direct HLS and DASH manifests as live", async () => {
    for (const url of ["https://cdn.example/live/index.m3u8?token=one", "https://cdn.example/live/index.mpd#period-1"]) {
      const media = await resolveMedia(url, {
        ytDlpPath: "unused",
        runner: async () => {
          throw new Error("yt-dlp should not run for a direct manifest")
        },
      })
      expect(media.live).toBe(true)
      expect(media.durationSeconds).toBeNull()
      expect(media.source.url).toBe(url)
    }
  })

  test("returns a typed playable source from yt-dlp", async () => {
    let command: YtDlpCommand | undefined
    const controller = new AbortController()
    const media = await resolveMedia("https://video.example/watch?v=1", {
      ytDlpPath: "C:/tools/yt-dlp.exe",
      signal: controller.signal,
      runner: async (input) => {
        command = input
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            id: "clip-1",
            title: "Subway Surfers",
            webpage_url: "https://video.example/watch?v=1",
            extractor: "example",
            is_live: false,
            duration: 12.5,
            width: 720,
            height: 1280,
            url: "https://cdn.example/stream.mp4?token=a=b",
            http_headers: {
              "User-Agent": "media-agent",
              Referer: "https://video.example/watch?v=1",
              Origin: "https://video.example",
            },
          }, null, 2),
        }
      },
    })

    expect(command?.executable).toBe("C:/tools/yt-dlp.exe")
    expect(command?.signal).toBe(controller.signal)
    expect(command?.timeoutMs).toBe(60_000)
    expect(command?.args.slice(-2)).toEqual(["--", "https://video.example/watch?v=1"])
    expect(command?.args).toContain("--no-config")
    expect(command?.args[command.args.indexOf("--format") + 1]).toContain("+bestaudio")
    if (process.platform === "win32") expect(command?.args).toContain("--force-ipv4")
    else expect(command?.args).not.toContain("--force-ipv4")
    expect(media).toMatchObject({
      id: "clip-1",
      title: "Subway Surfers",
      extractor: "example",
      live: false,
      durationSeconds: 12.5,
      width: 720,
      height: 1280,
      source: {
        url: "https://cdn.example/stream.mp4?token=a=b",
        httpHeaders: {
          userAgent: "media-agent",
          referer: "https://video.example/watch?v=1",
          origin: "https://video.example",
        },
      },
    })
  })

  test("returns separate video and audio sources selected by yt-dlp", async () => {
    const media = await resolveMedia("https://video.example/watch?v=separate", {
      ytDlpPath: "yt-dlp",
      runner: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          title: "Separate streams",
          requested_formats: [
            {
              url: "https://cdn.example/video.mp4",
              vcodec: "avc1.64001f",
              acodec: "none",
              http_headers: { "User-Agent": "video-agent" },
            },
            {
              url: "https://cdn.example/audio.webm",
              vcodec: "none",
              acodec: "opus",
              http_headers: { "User-Agent": "video-agent" },
            },
          ],
        }),
      }),
    })

    expect(media.source).toEqual({
      url: "https://cdn.example/video.mp4",
      audioUrl: "https://cdn.example/audio.webm",
      httpHeaders: { userAgent: "video-agent" },
    })
  })

  test("recognizes live media and tolerates absent optional metadata", async () => {
    const media = await resolveMedia("https://live.example/channel", {
      ytDlpPath: "yt-dlp",
      runner: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          title: "Live channel",
          live_status: "is_live",
          url: "https://cdn.example/live.m3u8",
        }),
      }),
    })
    expect(media.live).toBe(true)
    expect(media.durationSeconds).toBeNull()
    expect(media.source).toEqual({ url: "https://cdn.example/live.m3u8" })
  })

  test("reports the final yt-dlp error without invoking a shell", async () => {
    await expect(resolveMedia("https://video.example/missing", {
      ytDlpPath: "yt-dlp",
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "warning\nERROR: unavailable\n" }),
    })).rejects.toThrow("yt-dlp could not resolve media: ERROR: unavailable")
  })

  test("rejects non-HTTP input before starting yt-dlp", async () => {
    let called = false
    await expect(resolveMedia("file:///secret", {
      ytDlpPath: "yt-dlp",
      runner: async () => {
        called = true
        return { exitCode: 0, stdout: "{}", stderr: "" }
      },
    })).rejects.toThrow("must use HTTP or HTTPS")
    expect(called).toBe(false)
  })
})

describe("runYtDlp", () => {
  test("terminates a hung process tree at the deadline", async () => {
    const started = Date.now()
    await expect(runYtDlp({
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      timeoutMs: 100,
    })).rejects.toThrow(
      "yt-dlp timed out after 100ms; retry the media URL or use a direct media URL",
    )
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test("terminates a hung process tree when aborted", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    await expect(runYtDlp({
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      signal: controller.signal,
      timeoutMs: 10_000,
    })).rejects.toMatchObject({ name: "AbortError" })
  })
})
