import type { PlaybackFrame, PlaybackSnapshot, PlaybackWorkerEvent, PlaybackWorkerRequest } from "./protocol"
import { validatePlaybackSource, type PlaybackSource } from "./source"

type FrameListener = (frame: PlaybackFrame) => void
type StateListener = (state: PlaybackSnapshot) => void
type EndListener = (natural: boolean, error?: string) => void
type FailureListener = (error: Error) => void
type WarningListener = (message: string) => void

interface WorkerLike {
  onmessage: ((event: MessageEvent<PlaybackWorkerEvent>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: PlaybackWorkerRequest, transfer: ArrayBuffer[]): void
  terminate(): void
}

export type PlaybackWorkerFactory = (url: URL) => WorkerLike

const DEFAULT_WORKER_FACTORY: PlaybackWorkerFactory = (url) => new Worker(url, { name: "media-opencode-libmpv" })

export interface LibMpvSessionOptions {
  dllPath: string
  source: PlaybackSource
  width: number
  height: number
  maxFps?: number
  startSeconds?: number
  muted?: boolean
  volume?: number
  loop?: boolean
  workerFactory?: PlaybackWorkerFactory
}

export class LibMpvSession {
  private readonly worker: WorkerLike
  private readonly frameListeners = new Set<FrameListener>()
  private readonly stateListeners = new Set<StateListener>()
  private readonly endListeners = new Set<EndListener>()
  private readonly failureListeners = new Set<FailureListener>()
  private readonly warningListeners = new Set<WarningListener>()
  private stopPromise: Promise<void> | null = null
  private resolveStop: (() => void) | null = null
  private stopTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private snapshot: PlaybackSnapshot

  constructor(options: LibMpvSessionOptions) {
    validatePlaybackSource(options.source)
    const volume = Math.max(0, Math.min(100, Math.round(options.volume ?? 100)))
    this.snapshot = {
      status: "loading",
      positionSeconds: Math.max(0, options.startSeconds ?? 0),
      durationSeconds: null,
      paused: false,
      buffering: false,
      volume,
      muted: options.muted ?? false,
    }
    this.worker = (options.workerFactory ?? DEFAULT_WORKER_FACTORY)(new URL("./libmpv.worker.ts", import.meta.url))
    this.worker.onmessage = (event) => this.handleEvent(event.data)
    this.worker.onerror = (event) => {
      this.fail(new Error(event.message || "libmpv worker failed"))
      this.finishStop("error")
    }
    this.worker.postMessage(
      {
        type: "start",
        dllPath: options.dllPath,
        source: options.source,
        width: options.width,
        height: options.height,
        maxFps: options.maxFps ?? 15,
        ...(options.startSeconds === undefined ? {} : { startSeconds: options.startSeconds }),
        muted: options.muted ?? false,
        volume,
        loop: options.loop ?? false,
      },
      [],
    )
  }

  get state(): PlaybackSnapshot {
    return { ...this.snapshot }
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener)
    return () => this.frameListeners.delete(listener)
  }

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener)
    this.callListener(() => listener(this.state))
    return () => this.stateListeners.delete(listener)
  }

  onEnded(listener: EndListener): () => void {
    this.endListeners.add(listener)
    return () => this.endListeners.delete(listener)
  }

  onFailure(listener: FailureListener): () => void {
    this.failureListeners.add(listener)
    return () => this.failureListeners.delete(listener)
  }

  onWarning(listener: WarningListener): () => void {
    this.warningListeners.add(listener)
    return () => this.warningListeners.delete(listener)
  }

  resize(width: number, height: number, maxFps = 15): void {
    if (this.stopped || width < 1 || height < 1) return
    this.worker.postMessage({ type: "resize", width: Math.floor(width), height: Math.floor(height), maxFps }, [])
  }

  setPaused(paused: boolean): void {
    this.command(["set", "pause", paused ? "yes" : "no"])
  }

  togglePause(): void {
    this.command(["cycle", "pause"])
  }

  seekRelative(seconds: number): void {
    this.command(["seek", String(seconds), "relative+exact"])
  }

  seekAbsolute(seconds: number): void {
    this.command(["seek", String(Math.max(0, seconds)), "absolute+exact"])
  }

  setVolume(volume: number): void {
    this.command(["set", "volume", String(Math.max(0, Math.min(100, Math.round(volume))))])
  }

  setMuted(muted: boolean): void {
    this.command(["set", "mute", muted ? "yes" : "no"])
  }

  toggleMute(): void {
    this.command(["cycle", "mute"])
  }

  stop(timeoutMs = 2_000): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    if (this.stopped) return Promise.resolve()
    this.patchState({ status: "stopping" })
    this.stopPromise = new Promise<void>((resolve) => {
      this.resolveStop = resolve
      this.stopTimer = setTimeout(() => {
        for (const listener of this.warningListeners) this.callListener(() => listener("libmpv cleanup timed out; worker terminated"))
        this.finishStop("error")
      }, timeoutMs)
      this.worker.postMessage({ type: "stop" }, [])
    })
    return this.stopPromise
  }

  private command(args: string[]): void {
    if (this.stopped || this.snapshot.status === "stopping") return
    this.worker.postMessage({ type: "command", args }, [])
  }

  private handleEvent(message: PlaybackWorkerEvent): void {
    if (this.stopped) return
    if (message.type === "frame") {
      try {
        for (const listener of this.frameListeners) listener(message)
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
        void this.stop()
      } finally {
        this.worker.postMessage(
          { type: "release", id: message.id, generation: message.generation, buffer: message.buffer },
          [message.buffer],
        )
      }
      return
    }
    if (message.type === "ready") {
      if (this.snapshot.status === "loading") this.patchState({ status: this.snapshot.paused ? "paused" : "playing" })
      return
    }
    if (message.type === "property") {
      this.handleProperty(message.name, message.value)
      return
    }
    if (message.type === "ended") {
      this.patchState({ status: "ended" })
      for (const listener of this.endListeners) this.callListener(() => listener(message.natural, message.error))
      return
    }
    if (message.type === "warning") {
      for (const listener of this.warningListeners) this.callListener(() => listener(message.message))
      return
    }
    if (message.type === "failure") {
      this.fail(new Error(message.message))
      return
    }
    if (message.type === "stopped") {
      if (!message.clean) this.fail(new Error(message.error ?? "libmpv cleanup did not complete"))
      this.finishStop(message.clean ? "stopped" : "error")
    }
  }

  private handleProperty(name: string, value: string | number | boolean | null): void {
    if (name === "time-pos" && typeof value === "number") this.patchState({ positionSeconds: Math.max(0, value) })
    if (name === "duration" && typeof value === "number") this.patchState({ durationSeconds: Math.max(0, value) })
    if (name === "pause" && typeof value === "boolean") {
      const active = this.snapshot.status === "loading" || this.snapshot.status === "playing" || this.snapshot.status === "paused"
      this.patchState({
        paused: value,
        status: active ? (value ? "paused" : this.snapshot.status === "loading" ? "loading" : "playing") : this.snapshot.status,
      })
    }
    if (name === "paused-for-cache" && typeof value === "boolean") this.patchState({ buffering: value })
    if (name === "volume" && typeof value === "number") this.patchState({ volume: value })
    if (name === "mute" && typeof value === "boolean") this.patchState({ muted: value })
  }

  private patchState(patch: Partial<PlaybackSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    const current = this.state
    for (const listener of this.stateListeners) this.callListener(() => listener(current))
  }

  private fail(error: Error): void {
    this.patchState({ status: "error" })
    for (const listener of this.failureListeners) this.callListener(() => listener(error))
  }

  private finishStop(status: "stopped" | "error"): void {
    if (this.stopped) return
    this.stopped = true
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = null
    this.worker.onmessage = null
    this.worker.onerror = null
    this.worker.terminate()
    this.snapshot = { ...this.snapshot, status }
    const current = this.state
    for (const listener of this.stateListeners) this.callListener(() => listener(current))
    this.resolveStop?.()
    this.resolveStop = null
  }

  private callListener(callback: () => void): void {
    try {
      callback()
    } catch {
      // Consumer callbacks cannot be allowed to strand native playback cleanup.
    }
  }
}
