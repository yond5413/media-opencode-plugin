import { describe, expect, test } from "bun:test"
import type {
  LibMpvSessionOptions,
  PlaybackFrame,
  PlaybackSnapshot,
  ResolvedMedia,
} from "media-opencode-core"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import {
  createMediaController,
  type MediaControllerDependencies,
} from "../src/controller"
import type { MediaOptions } from "../src/options"

const OPTIONS: MediaOptions = {
  url: null,
  muted: true,
  maxRows: 28,
  maxFps: 15,
  graphics: "auto",
}

class FakeSession {
  state: PlaybackSnapshot = {
    status: "loading",
    positionSeconds: 0,
    durationSeconds: null,
    paused: false,
    buffering: false,
    volume: 100,
    muted: true,
  }
  resizeCalls: Array<[number, number, number]> = []
  pausedCalls: boolean[] = []
  mutedCalls: boolean[] = []
  stopCalls = 0
  private readonly frameListeners = new Set<(frame: PlaybackFrame) => void>()
  private readonly stateListeners = new Set<(state: PlaybackSnapshot) => void>()
  private readonly endedListeners = new Set<(natural: boolean, error?: string) => void>()
  private readonly failureListeners = new Set<(error: Error) => void>()
  private readonly warningListeners = new Set<(message: string) => void>()

  onFrame(listener: (frame: PlaybackFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => void this.frameListeners.delete(listener)
  }

  onState(listener: (state: PlaybackSnapshot) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => void this.stateListeners.delete(listener)
  }

  onEnded(listener: (natural: boolean, error?: string) => void): () => void {
    this.endedListeners.add(listener)
    return () => void this.endedListeners.delete(listener)
  }

  onFailure(listener: (error: Error) => void): () => void {
    this.failureListeners.add(listener)
    return () => void this.failureListeners.delete(listener)
  }

  onWarning(listener: (message: string) => void): () => void {
    this.warningListeners.add(listener)
    return () => void this.warningListeners.delete(listener)
  }

  resize(width: number, height: number, maxFps: number): void {
    this.resizeCalls.push([width, height, maxFps])
  }

  setPaused(value: boolean): void {
    this.pausedCalls.push(value)
  }

  setMuted(value: boolean): void {
    this.mutedCalls.push(value)
  }

  async stop(): Promise<void> {
    this.stopCalls++
  }

  emitFrame(): void {
    const frame: PlaybackFrame = {
      id: 1,
      generation: 1,
      width: 72,
      height: 20,
      stride: 288,
      offset: 0,
      format: "rgb0",
      buffer: new ArrayBuffer(288 * 20),
    }
    for (const listener of this.frameListeners) listener(frame)
  }

  fail(message = "stream failed"): void {
    for (const listener of this.failureListeners) listener(new Error(message))
  }
}

function fakeApi(initialStatus: string = "idle") {
  const statuses = new Map<string, string>([["one", initialStatus]])
  const listeners = new Set<(event: { properties: { sessionID: string; status: { type: string } } }) => void>()
  const api = {
    state: {
      session: {
        status: (sessionId: string) => {
          const type = statuses.get(sessionId)
          return type ? { type } : undefined
        },
      },
    },
    event: {
      on: (_name: string, listener: (event: { properties: { sessionID: string; status: { type: string } } }) => void) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
    },
  } as unknown as TuiPluginApi
  return {
    api,
    setStatus(sessionId: string, type: string) {
      statuses.set(sessionId, type)
      for (const listener of listeners) listener({ properties: { sessionID: sessionId, status: { type } } })
    },
  }
}

function harness(resolve: (url: string) => Promise<ResolvedMedia>, status = "idle") {
  const events = fakeApi(status)
  const sessions: FakeSession[] = []
  const requests: string[] = []
  let now = 1_000
  const dependencies: MediaControllerDependencies = {
    resolve: async (url) => {
      requests.push(url)
      return resolve(url)
    },
    findLibMpv: () => "C:/libmpv.dll",
    createSession: (_options: LibMpvSessionOptions) => {
      const session = new FakeSession()
      sessions.push(session)
      return session
    },
    now: () => now,
  }
  const controller = createMediaController(events.api, OPTIONS, {
    url: "https://example.test/one",
    enabled: true,
    muted: true,
  }, dependencies)
  return {
    ...events,
    controller,
    sessions,
    requests,
    advance(milliseconds: number) {
      now += milliseconds
    },
  }
}

describe("media controller", () => {
  test("pre-resolves while idle and starts only when the active agent is busy", async () => {
    const test = harness(async (url) => resolved(url))
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()

    expect(test.requests).toEqual(["https://example.test/one"])
    expect(test.sessions).toHaveLength(0)
    expect(test.controller.phase()).toBe("idle")

    test.setStatus("one", "busy")
    await settle()
    expect(test.sessions).toHaveLength(1)
    expect(test.requests).toHaveLength(1)
    await test.controller.dispose()
  })

  test("reuses an in-flight resolution when the same URL is submitted again", async () => {
    let finish: ((media: ResolvedMedia) => void) | null = null
    const test = harness((url) => new Promise((resolve) => {
      finish = resolve
    }))
    await settle()

    test.controller.setUrl("https://example.test/one")
    await settle()
    expect(test.requests).toEqual(["https://example.test/one"])

    finish!(resolved("https://example.test/one"))
    await settle()
    expect(test.controller.media()?.title).toBe("one")
    await test.controller.dispose()
  })

  test("restarts a same-URL resolution after stop aborts it", async () => {
    const test = harness(() => new Promise(() => {}))
    await settle()
    expect(test.requests).toEqual(["https://example.test/one"])

    test.controller.stop()
    test.controller.setUrl("https://example.test/one")
    await settle()
    expect(test.requests).toEqual([
      "https://example.test/one",
      "https://example.test/one",
    ])
    await test.controller.dispose()
  })

  test("reuses one decoder across resize, breakpoint remount, and session navigation", async () => {
    const test = harness(async (url) => resolved(url), "busy")
    const wide = test.controller.attachView("one")
    wide.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()
    const session = test.sessions[0]!

    wide.setViewport({ width: 112, height: 32, maxFps: 15 })
    expect(session.resizeCalls).toEqual([[112, 32, 15]])

    const narrow = test.controller.attachView("one")
    narrow.setViewport({ width: 120, height: 32, maxFps: 15 })
    wide.dispose()
    await settle()
    expect(test.sessions).toHaveLength(1)
    expect(test.requests).toHaveLength(1)

    test.setStatus("two", "busy")
    const nextSessionView = test.controller.attachView("two")
    nextSessionView.setViewport({ width: 72, height: 20, maxFps: 15 })
    narrow.dispose()
    await settle()
    expect(test.sessions).toHaveLength(1)
    expect(test.requests).toHaveLength(1)
    expect(session.pausedCalls.at(-1)).toBe(false)
    await test.controller.dispose()
  })

  test("pauses VOD while idle without resolving it again", async () => {
    const test = harness(async (url) => resolved(url), "busy")
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()
    const session = test.sessions[0]!

    test.setStatus("one", "idle")
    await settle()
    expect(session.pausedCalls.at(-1)).toBe(true)

    test.setStatus("one", "busy")
    await settle()
    expect(session.pausedCalls.at(-1)).toBe(false)
    expect(test.requests).toHaveLength(1)
    expect(test.sessions).toHaveLength(1)
    await test.controller.dispose()
  })

  test("discards a live resolution at idle and resolves the live edge again", async () => {
    const test = harness(async (url) => resolved(url, true), "busy")
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()
    expect(test.sessions).toHaveLength(1)

    test.setStatus("one", "idle")
    await settle()
    expect(test.sessions[0]!.stopCalls).toBe(1)

    test.setStatus("one", "busy")
    await settle()
    expect(test.requests).toHaveLength(2)
    expect(test.sessions).toHaveLength(2)
    await test.controller.dispose()
  })

  test("keeps the old player until a changed URL finishes resolving", async () => {
    let finish: ((media: ResolvedMedia) => void) | null = null
    const test = harness((url) => url.endsWith("/one")
      ? Promise.resolve(resolved(url))
      : new Promise((resolve) => (finish = resolve)), "busy")
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()
    const oldSession = test.sessions[0]!

    test.controller.setUrl("https://example.test/two")
    await settle()
    expect(test.controller.session()).toBe(oldSession)
    expect(oldSession.stopCalls).toBe(0)

    finish!(resolved("https://example.test/two"))
    await settle()
    expect(test.sessions).toHaveLength(2)
    expect(oldSession.stopCalls).toBe(1)
    expect(test.controller.media()?.webpageUrl).toBe("https://example.test/two")
    await test.controller.dispose()
  })

  test("keeps a replacement error visible while the old player continues drawing", async () => {
    let fail: ((cause: Error) => void) | null = null
    const test = harness((url) => url.endsWith("/one")
      ? Promise.resolve(resolved(url))
      : new Promise((_resolve, reject) => (fail = reject)), "busy")
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()
    const oldSession = test.sessions[0]!

    test.controller.setUrl("https://example.test/two")
    await settle()
    fail!(new Error("replacement unavailable"))
    await settle()
    expect(test.controller.error()).toBe("replacement unavailable")

    oldSession.emitFrame()
    expect(test.controller.error()).toBe("replacement unavailable")
    expect(test.controller.session()).toBe(oldSession)
    await test.controller.dispose()
  })

  test("does not let an obsolete resolver overwrite a cached URL switch", async () => {
    let failObsolete: ((cause: Error) => void) | null = null
    const test = harness((url) => {
      if (url.endsWith("/one")) return Promise.resolve(resolved(url))
      return new Promise((_resolve, reject) => (failObsolete = reject))
    }, "busy")
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()

    test.controller.setUrl("https://example.test/two")
    await settle()
    test.controller.setUrl("https://example.test/one")
    await settle()
    failObsolete!(new Error("obsolete failure"))
    await settle()

    expect(test.controller.url()).toBe("https://example.test/one")
    expect(test.controller.error()).toBeNull()
    expect(test.requests).toEqual(["https://example.test/one", "https://example.test/two"])
    await test.controller.dispose()
  })

  test("refreshes prepared live media that expires before the agent becomes busy", async () => {
    const test = harness(async (url) => resolved(url, true))
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()
    expect(test.requests).toHaveLength(1)

    test.advance(30_001)
    test.setStatus("one", "busy")
    await settle()
    expect(test.requests).toHaveLength(2)
    expect(test.sessions).toHaveLength(1)
    await test.controller.dispose()
  })

  test("invalidates and resolves once when a fresh stream fails before its first frame", async () => {
    const test = harness(async (url) => resolved(url), "busy")
    const view = test.controller.attachView("one")
    view.setViewport({ width: 72, height: 20, maxFps: 15 })
    await settle()

    test.sessions[0]!.fail()
    await settle()
    expect(test.requests).toHaveLength(2)
    expect(test.sessions).toHaveLength(2)

    test.sessions[1]!.fail("still broken")
    await settle()
    expect(test.requests).toHaveLength(2)
    expect(test.controller.error()).toBe("still broken")
    await test.controller.dispose()
  })
})

function resolved(url: string, live = false): ResolvedMedia {
  return {
    title: url.split("/").at(-1)!,
    webpageUrl: url,
    durationSeconds: live ? null : 60,
    width: 1280,
    height: 720,
    live,
    resolvedAt: 1_000,
    source: { url: `${url}.mp4` },
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}
