import { describe, expect, test } from "bun:test"
import { fitCellSurface, isAgentActive, parseOptions } from "../src/options"

describe("plugin options", () => {
  test("uses safe playback defaults", () => {
    expect(parseOptions(undefined)).toEqual({
      url: null,
      muted: true,
      maxRows: 28,
      maxFps: 15,
      graphics: "auto",
    })
  })

  test("normalizes paths, dimensions, and frame rate", () => {
    expect(parseOptions({
      url: " https://example.test/video ",
      muted: false,
      maxRows: 2,
      maxFps: 60,
      graphics: "pixels",
      ytDlpPath: " C:/yt-dlp.exe ",
      libMpvPath: " C:/libmpv.dll ",
    })).toEqual({
      url: "https://example.test/video",
      muted: false,
      maxRows: 6,
      maxFps: 24,
      graphics: "pixels",
      ytDlpPath: "C:/yt-dlp.exe",
      libMpvPath: "C:/libmpv.dll",
    })
  })
})

describe("agent lifecycle", () => {
  test("treats retry backoff as active work", () => {
    expect(isAgentActive("busy")).toBe(true)
    expect(isAgentActive("retry")).toBe(true)
    expect(isAgentActive("idle")).toBe(false)
    expect(isAgentActive(undefined)).toBe(false)
  })
})

describe("video surface fitting", () => {
  test("preserves landscape media within the sidebar", () => {
    expect(fitCellSurface(1920, 1080, 36, 28)).toEqual({ width: 36, height: 10 })
  })

  test("shrinks portrait media to the row budget", () => {
    expect(fitCellSurface(720, 1280, 36, 28)).toEqual({ width: 31, height: 28 })
  })

  test("uses a landscape fallback for missing metadata", () => {
    expect(fitCellSurface(null, null, 36, 28)).toEqual({ width: 36, height: 10 })
  })
})
