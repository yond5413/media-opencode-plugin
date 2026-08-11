/** @jsxImportSource @opentui/solid */
import { describe, expect, spyOn, test } from "bun:test"
import type { PlaybackFrame, ResolvedMedia } from "media-opencode-core"
import { NativeImage, OptimizedBuffer } from "@opentui/core"
import { setRendererCapabilities } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import type { MediaSession } from "../src/controller"
import {
  calculateBlockViewport,
  calculatePixelViewport,
  calculateSixelOverlayViewport,
  MediaSurface,
  resolveMediaRenderProtocol,
} from "../src/video-frame"

class FrameSource {
  listener: ((frame: PlaybackFrame) => void) | null = null

  onFrame(listener: (frame: PlaybackFrame) => void): () => void {
    this.listener = listener
    return () => {
      if (this.listener === listener) this.listener = null
    }
  }

  emit(frame: PlaybackFrame): void {
    this.listener?.(frame)
  }
}

const MEDIA: ResolvedMedia = {
  title: "fixture",
  webpageUrl: "https://example.test/watch",
  durationSeconds: 60,
  width: 1280,
  height: 720,
  live: false,
  resolvedAt: 1,
  source: { url: "https://cdn.example.test/video.mp4" },
}

describe("media video surface", () => {
  test("maps a sidebar footprint to physical terminal pixels", () => {
    expect(calculatePixelViewport(
      36,
      10,
      140,
      45,
      { width: 1120, height: 720 },
      "auto",
      "sixel",
      15,
    )).toEqual({
      width: 288,
      height: 160,
      drawWidth: 288,
      drawHeight: 160,
      maxFps: 15,
      output: "pixels",
      protocol: "sixel",
    })
  })

  test("caps decoding while retaining the full pixel draw footprint", () => {
    const viewport = calculatePixelViewport(
      240,
      54,
      240,
      60,
      { width: 1920, height: 960 },
      "auto",
      "kitty",
      15,
    )
    expect([viewport.width, viewport.height]).toEqual([960, 432])
    expect([viewport.drawWidth, viewport.drawHeight]).toEqual([1920, 864])
  })

  test("decodes the block fallback at the terminal's physical aspect", () => {
    expect(calculateBlockViewport(36, 10, 0.5, 15)).toEqual({
      width: 72,
      height: 40,
      drawWidth: 72,
      drawHeight: 20,
      maxFps: 15,
      output: "blocks",
      protocol: "blocks",
    })
  })

  test("uses exact physical dimensions for the guarded Sixel overlay", () => {
    expect(calculateSixelOverlayViewport(
      36,
      10,
      140,
      45,
      { width: 1120, height: 720 },
      "auto",
      15,
    )).toEqual({
      width: 288,
      height: 160,
      drawWidth: 288,
      drawHeight: 160,
      maxFps: 12,
      output: "pixels",
      protocol: "sixel-overlay",
    })
  })

  test("falls back to blocks when the OpenCode host lacks native image APIs", () => {
    expect(resolveMediaRenderProtocol({}, null, true, true)).toBe("blocks")
    expect(resolveMediaRenderProtocol({ NativeImage }, null, true, true)).toBe("blocks")
    expect(resolveMediaRenderProtocol({}, null, true, true, true)).toBe("sixel-overlay")
  })

  test("draws horizontal detail through the safe quadrant fallback", async () => {
    const source = new FrameSource()
    let decoder = { width: 0, height: 0, maxFps: 0 }
    const setup = await testRender(() => (
      <MediaSurface
        media={MEDIA}
        session={() => source as unknown as MediaSession}
        graphics="blocks"
        maxRows={16}
        maxFps={15}
        onViewport={(next) => {
          if (next) decoder = next
        }}
      />
    ), { width: 40, height: 20 })
    await settle(setup)
    expect(decoder.width).toBeGreaterThan(2)

    const draw = spyOn(OptimizedBuffer.prototype, "setCell")
    try {
      source.emit(stripedPlaybackFrame(decoder.width, decoder.height))
      expect(draw).toHaveBeenCalledTimes((decoder.width / 2) * (decoder.height / 4))
      expect(draw.mock.calls[0]?.[2]).toBe("▐")
    } finally {
      draw.mockRestore()
      setup.renderer.destroy()
    }
  })

  test("upgrades from blocks to Sixel when capabilities arrive", async () => {
    const source = new FrameSource()
    let decoder = { width: 0, height: 0, maxFps: 0 }
    const setup = await testRender(() => (
      <MediaSurface
        media={MEDIA}
        session={() => source as unknown as MediaSession}
        graphics="auto"
        maxRows={16}
        maxFps={15}
        onViewport={(next) => {
          if (next) decoder = next
        }}
      />
    ), { width: 40, height: 20 })
    await settle(setup)
    const blockWidth = decoder.width

    setRendererCapabilities(setup.renderer, { sixel: true })
    ;(setup.renderer as unknown as { _resolution: { width: number; height: number } })._resolution = { width: 400, height: 320 }
    setup.renderer.emit("frame", { frameId: 1 })
    await settle(setup)
    expect(decoder.width).toBeGreaterThan(blockWidth)

    const native = { width: decoder.width, height: decoder.height, dispose() {} } as unknown as NativeImage
    const image = spyOn(NativeImage, "fromRgba").mockReturnValue(native)
    const draw = spyOn(OptimizedBuffer.prototype, "drawImage").mockReturnValue(true)
    try {
      source.emit(playbackFrame(decoder.width, decoder.height))
      expect(image).toHaveBeenCalledTimes(1)
      expect(draw.mock.calls.at(-1)?.[11]).toBe("sixel")
    } finally {
      draw.mockRestore()
      image.mockRestore()
      setup.renderer.destroy()
    }
  })

  test("does not postpone a pixel upgrade while renderer frames keep arriving", async () => {
    const source = new FrameSource()
    let decoder = { width: 0, height: 0, maxFps: 0 }
    const setup = await testRender(() => (
      <MediaSurface
        media={MEDIA}
        session={() => source as unknown as MediaSession}
        graphics="auto"
        maxRows={16}
        maxFps={15}
        onViewport={(next) => {
          if (next) decoder = next
        }}
      />
    ), { width: 40, height: 20 })
    await settle(setup)
    const blockWidth = decoder.width

    setRendererCapabilities(setup.renderer, { sixel: true })
    ;(setup.renderer as unknown as { _resolution: { width: number; height: number } })._resolution = { width: 400, height: 320 }
    for (let frameId = 1; frameId <= 10; frameId++) {
      setup.renderer.emit("frame", { frameId })
      await Bun.sleep(25)
    }
    await setup.renderOnce()
    await setup.flush()

    expect(decoder.width).toBeGreaterThan(blockWidth)
    setup.renderer.destroy()
  })

  test("honors an OpenTUI block protocol override", async () => {
    const source = new FrameSource()
    let decoder = { width: 0, height: 0, maxFps: 0 }
    const setup = await testRender(() => (
      <MediaSurface
        media={MEDIA}
        session={() => source as unknown as MediaSession}
        graphics="auto"
        maxRows={16}
        maxFps={15}
        onViewport={(next) => {
          if (next) decoder = next
        }}
      />
    ), { width: 40, height: 20 })
    setRendererCapabilities(setup.renderer, { kitty_graphics: true, image_protocol: "blocks" })
    ;(setup.renderer as unknown as { _resolution: { width: number; height: number } })._resolution = { width: 400, height: 320 }
    setup.renderer.emit("frame", { frameId: 1 })
    await settle(setup)

    const image = spyOn(NativeImage, "fromRgba")
    const blocks = spyOn(OptimizedBuffer.prototype, "setCell")
    try {
      source.emit(playbackFrame(decoder.width, decoder.height))
      expect(blocks).toHaveBeenCalled()
      expect(image).not.toHaveBeenCalled()
    } finally {
      blocks.mockRestore()
      image.mockRestore()
      setup.renderer.destroy()
    }
  })
})

function playbackFrame(width: number, height: number): PlaybackFrame {
  const stride = Math.ceil((width * 4) / 64) * 64
  return {
    id: 1,
    generation: 1,
    width,
    height,
    stride,
    offset: 0,
    format: "rgb0",
    buffer: new ArrayBuffer(stride * height),
  }
}

function stripedPlaybackFrame(width: number, height: number): PlaybackFrame {
  const frame = playbackFrame(width, height)
  const pixels = new Uint8Array(frame.buffer)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * frame.stride + x * 4
      pixels[offset] = x % 2 === 0 ? 255 : 0
      pixels[offset + 2] = x % 2 === 0 ? 0 : 255
    }
  }
  return frame
}

async function settle(setup: { renderOnce: () => Promise<void>; flush: () => Promise<void> }): Promise<void> {
  await setup.renderOnce()
  await setup.flush()
  await Bun.sleep(120)
  await setup.renderOnce()
  await setup.flush()
  await Bun.sleep(120)
  await setup.renderOnce()
  await setup.flush()
}
