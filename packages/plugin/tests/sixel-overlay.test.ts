import { describe, expect, spyOn, test } from "bun:test"
import { EventEmitter } from "node:events"
import {
  OptimizedBuffer,
  RGBA,
  type CliRenderer,
  type FrameBufferRenderable,
} from "@opentui/core"
import type { PlaybackFrame } from "media-opencode-core"
import {
  SixelOverlayCoordinator,
  canUseSixelOverlay,
  encodeRgb0Sixel,
  isSixelCapableWindowsTerminalVersion,
  probeSixelOverlay,
} from "../src/sixel-overlay"

const BLACK = RGBA.fromInts(0, 0, 0, 255)
const WINDOWS_TERMINAL = { WT_SESSION: "test-session" }

describe("Sixel encoding", () => {
  test("encodes a strided RGB0 frame without changing the source", () => {
    const frame = playbackFrame(2, 2, 4, 64)
    const pixels = new Uint8Array(frame.buffer, frame.offset, frame.stride * frame.height)
    pixels.set([255, 0, 0, 7, 0, 0, 255, 11])
    pixels.set([0, 255, 0, 13, 255, 255, 255, 17], frame.stride)
    const before = pixels.slice()

    const encoded = encodeRgb0Sixel(frame)
    const payload = encoded.data

    expect(encoded.width).toBe(2)
    expect(encoded.height).toBe(2)
    expect(encoded.byteLength).toBe(payload.byteLength)
    expect(new TextDecoder().decode(payload).startsWith("\x1bP0;1;q\"1;1;2;2")).toBe(true)
    expect(Array.from(payload.slice(-2))).toEqual([0x1b, 0x5c])
    expect(pixels).toEqual(before)
  })

  test("rejects malformed frame geometry", () => {
    expect(() => encodeRgb0Sixel({
      ...playbackFrame(2, 2),
      stride: 4,
    })).toThrow("Invalid RGB0 frame")
  })
})

describe("Sixel overlay lifecycle", () => {
  test("requires Windows Terminal 1.22 or newer for the host fallback", () => {
    expect(isSixelCapableWindowsTerminalVersion("1.21.3231.0")).toBe(false)
    expect(isSixelCapableWindowsTerminalVersion("1.22.10352.0")).toBe(true)
    expect(isSixelCapableWindowsTerminalVersion(" 1.24.11911.0\r")).toBe(true)
    expect(isSixelCapableWindowsTerminalVersion("unknown")).toBe(false)
  })

  test("requires the complete guarded capability set", () => {
    const harness = createHarness()
    try {
      expect(canUseSixelOverlay(harness.renderer, WINDOWS_TERMINAL)).toBe(true)
      expect(canUseSixelOverlay(harness.renderer, {})).toBe(false)
      harness.fake.screenMode = "split-footer"
      expect(canUseSixelOverlay(harness.renderer, WINDOWS_TERMINAL)).toBe(false)
      harness.fake.screenMode = "alternate-screen"
      harness.fake.capabilities = { ...harness.fake.capabilities, sync: false }
      expect(canUseSixelOverlay(harness.renderer, WINDOWS_TERMINAL)).toBe(false)
      for (const multiplexer of ["tmux", "zellij", "screen"] as const) {
        harness.fake.capabilities = { ...harness.fake.capabilities, sync: true, multiplexer }
        expect(canUseSixelOverlay(harness.renderer, WINDOWS_TERMINAL)).toBe(false)
      }
      harness.fake.capabilities = { ...harness.fake.capabilities, multiplexer: "none" }
      expect(canUseSixelOverlay(harness.renderer, {
        ...WINDOWS_TERMINAL,
        OPENTUI_IMAGE_PROTOCOL: "blocks",
      })).toBe(false)
      expect(canUseSixelOverlay(harness.renderer, {
        ...WINDOWS_TERMINAL,
        OPENTUI_GRAPHICS: "false",
      })).toBe(false)
      expect(canUseSixelOverlay(harness.renderer, {
        ...WINDOWS_TERMINAL,
        OPENTUI_GRAPHICS: "0",
      })).toBe(false)
    } finally {
      harness.destroy()
    }
  })

  test("directly probes Sixel when the host capability parser misses DA1", () => {
    const handlers = new Set<(sequence: string) => boolean>()
    const writes: string[] = []
    const fake = Object.assign(new EventEmitter(), {
      capabilities: { sixel: false, sync: true, image_protocol: "auto", multiplexer: "none" },
      resolution: { width: 80, height: 96 },
      terminalWidth: 10,
      terminalHeight: 6,
      screenMode: "alternate-screen",
      useMouse: true,
      rendererPtr: 1,
      currentRenderBuffer: {
        buffers: { char: new Uint8Array(1) },
        lib: { writeOut: (_renderer: number, data: string) => writes.push(data) },
      },
      nextRenderBuffer: { buffers: { char: new Uint8Array(1) } },
      addPostProcessFn() {},
      removePostProcessFn() {},
      hitTest() {},
      getCursorState() {},
      prependInputHandler(handler: (sequence: string) => boolean) {
        handlers.add(handler)
      },
      removeInputHandler(handler: (sequence: string) => boolean) {
        handlers.delete(handler)
      },
    })
    const renderer = fake as unknown as CliRenderer
    let detected = 0

    const dispose = probeSixelOverlay(renderer, () => detected++, WINDOWS_TERMINAL)
    expect(writes).toEqual(["\x1b[c"])
    expect(canUseSixelOverlay(renderer, WINDOWS_TERMINAL)).toBe(false)
    for (const handler of handlers) handler("\x1b[?1;2;14;40c")
    expect(detected).toBe(0)
    for (const handler of handlers) handler("\x1b[?1;2;4c")
    expect(detected).toBe(1)
    expect(handlers.size).toBe(0)
    expect(canUseSixelOverlay(renderer, WINDOWS_TERMINAL)).toBe(true)
    dispose()
  })

  test("writes a prepared image after the matching renderer frame", () => {
    const harness = createHarness()
    const writes: Array<string | Uint8Array> = []
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      (data) => writes.push(typeof data === "string" ? data : data.slice()),
      () => {},
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => {})
    try {
      expect(handle.submit(playbackFrame(2, 2))).toBe(true)
      handle.markRendered(harness.surface, 2, 2)
      expect(writes).toHaveLength(0)

      harness.fake.runPostProcess()
      harness.fake.emitFrame()

      expect(writes).toHaveLength(3)
      expect(writes[0]).toBe("\x1b[?2026h\x1b[?25l\x1b[2;3H")
      expect(writes.at(-1)).toBe("\x1b[4;5H\x1b[?25h\x1b[?2026l")
      expect(writes[1]).toBeInstanceOf(Uint8Array)
      expect((writes[1] as Uint8Array)[0]).toBe(0x1b)
    } finally {
      handle.dispose()
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("does not resend an unchanged image after an unrelated frame", () => {
    const harness = createHarness()
    const writes: Array<string | Uint8Array> = []
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      (data) => writes.push(data),
      () => {},
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => {})
    try {
      handle.submit(playbackFrame(2, 2))
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()
      const firstWriteCount = writes.length

      harness.fake.frameId++
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()

      expect(writes).toHaveLength(firstWriteCount)
    } finally {
      handle.dispose()
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("waits for a resized frame instead of permanently failing the overlay", () => {
    const harness = createHarness()
    const writes: Array<string | Uint8Array> = []
    let failures = 0
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      (data) => writes.push(data),
      () => {},
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => failures++)
    try {
      handle.submit(playbackFrame(2, 2))
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()
      const initialWrites = writes.length

      harness.fake.frameId++
      handle.markRendered(harness.surface, 3, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()
      expect(failures).toBe(0)
      expect(writes).toHaveLength(initialWrites)

      expect(handle.submit(playbackFrame(3, 2))).toBe(true)
      harness.fake.frameId++
      handle.markRendered(harness.surface, 3, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()
      expect(writes.length).toBeGreaterThan(initialWrites)
      expect(failures).toBe(0)
    } finally {
      handle.dispose()
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("clears the prior rectangle before releasing renderer hooks", () => {
    const harness = createHarness()
    let emptied = false
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      () => {},
      () => {
        emptied = true
      },
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => {})
    try {
      handle.submit(playbackFrame(2, 2))
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()

      harness.fake.currentRenderBuffer.setCell(1, harness.surface.screenY, "界", BLACK, BLACK)
      harness.fake.nextRenderBuffer.setCell(1, harness.surface.screenY, "界", BLACK, BLACK)
      const managedInvalidation = spyOn(harness.fake.currentRenderBuffer, "setCell")
      handle.dispose()
      harness.fake.frameId++
      harness.fake.runPostProcess()
      const index = harness.surface.screenY * harness.fake.currentRenderBuffer.width + harness.surface.screenX
      const leadingWideCell = harness.surface.screenY * harness.fake.currentRenderBuffer.width + 1
      expect(harness.fake.currentRenderBuffer.buffers.char[index]).not.toBe(
        harness.fake.nextRenderBuffer.buffers.char[index],
      )
      expect(harness.fake.currentRenderBuffer.buffers.char[leadingWideCell]).not.toBe(
        harness.fake.nextRenderBuffer.buffers.char[leadingWideCell],
      )
      expect(managedInvalidation).toHaveBeenCalled()
      expect(harness.fake.currentRenderBuffer.getRealCharBytes().byteLength).toBeLessThan(1_000)
      managedInvalidation.mockRestore()
      harness.fake.emitFrame()

      expect(emptied).toBe(true)
      expect(harness.fake.postProcessors.size).toBe(0)
      expect(harness.fake.listenerCount("frame")).toBe(0)
    } finally {
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("suppresses an image that no longer owns its cells", () => {
    const harness = createHarness()
    const writes: Array<string | Uint8Array> = []
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      (data) => writes.push(data),
      () => {},
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => {})
    try {
      handle.submit(playbackFrame(2, 2))
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()
      const firstWriteCount = writes.length

      harness.fake.hitId = 99
      harness.fake.frameId++
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      harness.fake.emitFrame()

      expect(writes).toHaveLength(firstWriteCount)
      expect(harness.fake.renderRequests).toBeGreaterThan(0)
    } finally {
      handle.dispose()
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("suppresses an image while a host overlay is visible", () => {
    const harness = createHarness()
    const writes: Array<string | Uint8Array> = []
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      (data) => writes.push(data),
      () => {},
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => {})
    try {
      handle.submit(playbackFrame(2, 2))
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.console.visible = true
      harness.fake.runPostProcess()
      harness.fake.emitFrame()

      expect(writes).toHaveLength(0)
    } finally {
      handle.dispose()
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("drops renderer hooks immediately when the host is destroyed", () => {
    const harness = createHarness()
    let emptied = false
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      () => {},
      () => {
        emptied = true
      },
      WINDOWS_TERMINAL,
    )
    coordinator.acquire(() => {})
    try {
      harness.fake.emit("destroy")
      expect(emptied).toBe(true)
      expect(harness.fake.postProcessors.size).toBe(0)
      expect(harness.fake.listenerCount("frame")).toBe(0)
      expect(harness.fake.listenerCount("destroy")).toBe(0)
    } finally {
      coordinator.destroy()
      harness.destroy()
    }
  })

  test("contains writer failures and notifies the surface once", () => {
    const harness = createHarness()
    let failures = 0
    const coordinator = new SixelOverlayCoordinator(
      harness.renderer,
      () => {
        throw new Error("write failed")
      },
      () => {},
      WINDOWS_TERMINAL,
    )
    const handle = coordinator.acquire(() => failures++)
    try {
      handle.submit(playbackFrame(2, 2))
      handle.markRendered(harness.surface, 2, 2)
      harness.fake.runPostProcess()
      expect(() => harness.fake.emitFrame()).not.toThrow()
      expect(failures).toBe(1)
    } finally {
      handle.dispose()
      coordinator.destroy()
      harness.destroy()
    }
  })
})

class FakeRenderer extends EventEmitter {
  capabilities = { sixel: true, sync: true, image_protocol: "sixel", multiplexer: "none" }
  resolution = { width: 80, height: 96 }
  terminalWidth = 10
  terminalHeight = 6
  width = 10
  height = 6
  screenMode: "alternate-screen" | "split-footer" = "alternate-screen"
  useMouse = true
  rendererPtr = 1
  frameId = 1
  hitId = 7
  renderRequests = 0
  console = { visible: false }
  debugOverlay = { enabled: false }
  currentRenderBuffer = OptimizedBuffer.create(10, 6, "unicode")
  nextRenderBuffer = OptimizedBuffer.create(10, 6, "unicode")
  postProcessors = new Set<(buffer: OptimizedBuffer, deltaTime: number) => void>()

  constructor() {
    super()
    this.currentRenderBuffer.clear(BLACK)
    this.nextRenderBuffer.clear(BLACK)
  }

  addPostProcessFn(callback: (buffer: OptimizedBuffer, deltaTime: number) => void): void {
    this.postProcessors.add(callback)
  }

  removePostProcessFn(callback: (buffer: OptimizedBuffer, deltaTime: number) => void): void {
    this.postProcessors.delete(callback)
  }

  hitTest(): number {
    return this.hitId
  }

  getCursorState() {
    return { x: 5, y: 4, visible: true }
  }

  requestRender(): void {
    this.renderRequests++
  }

  runPostProcess(): void {
    for (const callback of this.postProcessors) callback(this.nextRenderBuffer, 0)
  }

  emitFrame(): void {
    this.emit("frame", { frameId: this.frameId })
  }

  destroy(): void {
    this.currentRenderBuffer.destroy()
    this.nextRenderBuffer.destroy()
  }
}

function createHarness() {
  const fake = new FakeRenderer()
  const renderer = fake as unknown as CliRenderer
  const surface = {
    isDestroyed: false,
    num: 7,
    screenX: 2,
    screenY: 1,
    frameBuffer: { width: 3, height: 2 },
  } as unknown as FrameBufferRenderable
  return { fake, renderer, surface, destroy: () => fake.destroy() }
}

function playbackFrame(width: number, height: number, offset = 0, requestedStride?: number): PlaybackFrame {
  const stride = requestedStride ?? Math.ceil((width * 4) / 64) * 64
  const buffer = new ArrayBuffer(offset + stride * height)
  const pixels = new Uint8Array(buffer, offset, stride * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * stride + x * 4
      pixels[index] = x % 2 === 0 ? 255 : 0
      pixels[index + 1] = y % 2 === 0 ? 128 : 255
      pixels[index + 2] = x % 2 === 0 ? 0 : 255
    }
  }
  return { id: 1, generation: 1, width, height, stride, offset, format: "rgb0", buffer }
}
