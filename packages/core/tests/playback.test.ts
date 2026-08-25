import { describe, expect, test } from "bun:test"
import { frameToHalfBlocks } from "../src/frame"
import { cString, cStringVector, packRenderParams } from "../src/playback/libmpv-ffi"
import type { PlaybackWorkerEvent, PlaybackWorkerRequest } from "../src/playback/protocol"
import { LibMpvSession, type PlaybackWorkerFactory } from "../src/playback/session"
import { mpvNetworkOptions, validatePlaybackSource } from "../src/playback/source"

describe("libmpv ABI helpers", () => {
  test("encodes NUL-terminated strings and vectors", () => {
    expect(Array.from(cString("sw"))).toEqual([115, 119, 0])
    expect(() => cString("bad\0value")).toThrow("contains NUL")

    const vector = cStringVector(["loadfile", "https://example.test/video.mp4"])
    expect(vector.strings).toHaveLength(2)
    expect(vector.pointers).toHaveLength(3)
    expect(vector.pointers[0]).not.toBe(0n)
    expect(vector.pointers[2]).toBe(0n)
  })

  test("packs native render parameters and their terminator", () => {
    const params = packRenderParams([[17, 1234 as never]])
    const view = new DataView(params.buffer)
    expect(params.byteLength).toBe(32)
    expect(view.getInt32(0, true)).toBe(17)
    expect(view.getBigUint64(8, true)).toBe(1234n)
    expect(view.getInt32(16, true)).toBe(0)
  })
})

class FakeWorker {
  onmessage: ((event: MessageEvent<PlaybackWorkerEvent>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  messages: PlaybackWorkerRequest[] = []
  terminated = false

  postMessage(message: PlaybackWorkerRequest, transfer: ArrayBuffer[]): void {
    this.messages.push(structuredClone(message, { transfer }))
    if (message.type === "stop") queueMicrotask(() => this.emit({ type: "stopped", clean: true }))
  }

  emit(message: PlaybackWorkerEvent): void {
    this.onmessage?.({ data: message } as MessageEvent<PlaybackWorkerEvent>)
  }

  terminate(): void {
    this.terminated = true
  }
}

describe("LibMpvSession", () => {
  test("maps state, controls, frame ownership, and graceful stop", async () => {
    const worker = new FakeWorker()
    const factory: PlaybackWorkerFactory = () => worker
    const session = new LibMpvSession({
      dllPath: "C:/libmpv-2.dll",
      source: {
        url: "https://example.test/video.mp4",
        audioUrl: "https://example.test/audio.m4a",
      },
      width: 32,
      height: 18,
      muted: true,
      volume: 40,
      loop: true,
      workerFactory: factory,
    })

    expect(worker.messages[0]).toMatchObject({
      type: "start",
      width: 32,
      height: 18,
      maxFps: 15,
      muted: true,
      volume: 40,
      loop: true,
      source: {
        url: "https://example.test/video.mp4",
        audioUrl: "https://example.test/audio.m4a",
      },
    })
    worker.emit({ type: "ready" })
    worker.emit({ type: "property", name: "duration", value: 120 })
    worker.emit({ type: "property", name: "time-pos", value: 43.5 })
    expect(session.state).toMatchObject({ status: "playing", durationSeconds: 120, positionSeconds: 43.5 })

    session.setPaused(true)
    session.setMuted(false)
    session.resize(36, 24, 10)
    expect(worker.messages).toContainEqual({ type: "command", args: ["set", "pause", "yes"] })
    expect(worker.messages).toContainEqual({ type: "command", args: ["set", "mute", "no"] })
    expect(worker.messages).toContainEqual({ type: "resize", width: 36, height: 24, maxFps: 10 })

    let received = 0
    session.onFrame(() => received++)
    const frameBuffer = new ArrayBuffer(64)
    worker.emit({
      type: "frame",
      id: 1,
      generation: 1,
      width: 4,
      height: 4,
      stride: 16,
      offset: 0,
      format: "rgb0",
      buffer: frameBuffer,
    })
    expect(received).toBe(1)
    expect(frameBuffer.byteLength).toBe(0)
    expect(worker.messages.at(-1)).toMatchObject({ type: "release", id: 1, generation: 1 })

    await session.stop()
    expect(worker.terminated).toBe(true)
    expect(session.state.status).toBe("stopped")
  })

  test("settles cleanup when the worker crashes", async () => {
    const worker = new FakeWorker()
    const session = new LibMpvSession({
      dllPath: "C:/libmpv-2.dll",
      source: { url: "https://example.test/video.mp4" },
      width: 32,
      height: 18,
      workerFactory: () => worker,
    })
    worker.onerror?.({ message: "worker crashed" } as ErrorEvent)
    expect(session.state.status).toBe("error")
    await session.stop()
    expect(worker.terminated).toBe(true)
  })
})

describe("terminal frames", () => {
  test("combines two RGB rows into true-color half blocks", () => {
    const buffer = new Uint8Array([
      255, 0, 0, 0, 0, 255, 0, 0,
      0, 0, 255, 0, 255, 255, 255, 0,
    ]).buffer
    const output = frameToHalfBlocks({
      id: 1,
      generation: 1,
      width: 2,
      height: 2,
      stride: 8,
      offset: 0,
      format: "rgb0",
      buffer,
    })
    expect(output).toEqual({
      width: 2,
      height: 1,
      foreground: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
      background: new Uint8Array([0, 0, 255, 255, 255, 255, 255, 255]),
    })
  })
})

describe("playback source validation", () => {
  test("maps safe network headers to isolated mpv options", () => {
    expect(mpvNetworkOptions({
      referer: "https://watch.test/event",
      origin: "https://watch.test",
      userAgent: "media-agent",
    })).toEqual([
      ["user-agent", "media-agent"],
      ["referrer", "https://watch.test/event"],
      ["http-header-fields", "Origin: https://watch.test"],
    ])
  })

  test("rejects local protocols and header injection", () => {
    expect(() => validatePlaybackSource({ url: "file:///secret" })).toThrow("must use HTTP or HTTPS")
    expect(() => validatePlaybackSource({
      url: "https://cdn.test/video.mp4",
      httpHeaders: { referer: "https://watch.test/\r\nX-Bad: yes" },
    })).toThrow("invalid characters")
    expect(() => validatePlaybackSource({
      url: "https://cdn.test/video.mp4",
      audioUrl: "file:///secret.m4a",
    })).toThrow("audio stream URL must use HTTP or HTTPS")
  })
})
