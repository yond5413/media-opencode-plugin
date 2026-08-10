/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { ResolvedMedia } from "media-opencode-core"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { MediaController, MediaView } from "../src/controller"
import type { MediaOptions } from "../src/options"
import { MediaPanel } from "../src/panel"

test("keeps a startup error visible after the agent becomes idle", async () => {
  const media: ResolvedMedia = {
    title: "fixture",
    webpageUrl: "https://example.test/watch",
    durationSeconds: 60,
    width: 1280,
    height: 720,
    live: false,
    resolvedAt: 1,
    source: { url: "https://cdn.example.test/video.mp4" },
  }
  const view: MediaView = { setViewport() {}, dispose() {} }
  const controller = {
    url: () => media.webpageUrl,
    enabled: () => true,
    muted: () => true,
    busy: () => false,
    phase: () => "error",
    media: () => media,
    session: () => null,
    error: () => "libmpv is missing",
    warning: () => null,
    attachView: () => view,
  } as unknown as MediaController
  const color = RGBA.fromInts(255, 255, 255, 255)
  const api = {
    theme: {
      current: {
        primary: color,
        textMuted: color,
        error: color,
        backgroundPanel: RGBA.fromInts(0, 0, 0, 255),
      },
    },
  } as unknown as TuiPluginApi
  const options: MediaOptions = {
    url: null,
    muted: true,
    maxRows: 28,
    maxFps: 15,
    graphics: "auto",
  }
  const setup = await testRender(() => (
    <MediaPanel api={api} sessionId="one" controller={controller} options={options} />
  ), { width: 42, height: 20 })
  try {
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("libmpv is missing")
  } finally {
    setup.renderer.destroy()
  }
})
