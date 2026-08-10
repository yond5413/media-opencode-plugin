import {
  LibMpvSession,
  findLibMpv,
  libMpvInstallHint,
  resolveMedia,
  type LibMpvSessionOptions,
  type PlaybackFrame,
  type PlaybackSnapshot,
  type ResolvedMedia,
} from "media-opencode-core"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createSignal, type Accessor } from "./solid"
import { isAgentActive, type MediaOptions } from "./options"

const VOD_CACHE_TTL_MS = 15 * 60_000
const LIVE_CACHE_TTL_MS = 30_000
const MAX_CACHE_ENTRIES = 3

export type MediaPhase = "disabled" | "idle" | "resolving" | "loading" | "playing" | "paused" | "error"

export interface DecoderViewport {
  width: number
  height: number
  maxFps: number
}

export type MediaSession = Pick<
  LibMpvSession,
  "state" | "onFrame" | "onState" | "onEnded" | "onFailure" | "onWarning" | "resize" | "setPaused" | "setMuted" | "stop"
>

export interface MediaControllerDependencies {
  resolve: typeof resolveMedia
  findLibMpv: () => string | null
  createSession: (options: LibMpvSessionOptions) => MediaSession
  now: () => number
}

export interface MediaControllerInitialState {
  url: string | null
  enabled: boolean
  muted: boolean
}

export interface MediaView {
  setViewport(viewport: DecoderViewport | null): void
  dispose(): void
}

export interface MediaController {
  readonly url: Accessor<string | null>
  readonly enabled: Accessor<boolean>
  readonly muted: Accessor<boolean>
  readonly busy: Accessor<boolean>
  readonly phase: Accessor<MediaPhase>
  readonly media: Accessor<ResolvedMedia | null>
  readonly session: Accessor<MediaSession | null>
  readonly error: Accessor<string | null>
  readonly warning: Accessor<string | null>
  setUrl(url: string): void
  stop(): void
  toggleMuted(): boolean
  attachView(sessionId: string): MediaView
  dispose(): Promise<void>
}

interface PreparedMedia {
  url: string
  revision: number
  media: ResolvedMedia
  expiresAt: number
}

interface ActivePlayback extends PreparedMedia {
  session: MediaSession
  viewport: DecoderViewport
  hasFrame: boolean
  retryCount: number
}

interface CachedMedia {
  media: ResolvedMedia
  expiresAt: number
}

const DEFAULT_DEPENDENCIES: MediaControllerDependencies = {
  resolve: resolveMedia,
  findLibMpv,
  createSession: (options) => new LibMpvSession(options),
  now: Date.now,
}

export function createMediaController(
  api: TuiPluginApi,
  options: MediaOptions,
  initial: MediaControllerInitialState,
  dependencies: MediaControllerDependencies = DEFAULT_DEPENDENCIES,
): MediaController {
  const [url, setUrlSignal] = createSignal(initial.url)
  const [enabled, setEnabled] = createSignal(initial.enabled)
  const [muted, setMuted] = createSignal(initial.muted)
  const [busy, setBusy] = createSignal(false)
  const [phase, setPhase] = createSignal<MediaPhase>(initial.enabled && initial.url ? "idle" : "disabled")
  const [media, setMedia] = createSignal<ResolvedMedia | null>(null)
  const [session, setSession] = createSignal<MediaSession | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [warning, setWarning] = createSignal<string | null>(null)
  const cache = new Map<string, CachedMedia>()
  const sessions = new Set<MediaSession>()
  let revision = 0
  let prepared: PreparedMedia | null = null
  let playback: ActivePlayback | null = null
  let viewport: DecoderViewport | null = null
  let activeView: symbol | null = null
  let activeSessionId: string | null = null
  let resolution: AbortController | null = null
  let resolutionOperation = 0
  let pendingRetryCount = 0
  let reconcileQueued = false
  let disposed = false

  const desired = (candidate: { url: string; revision: number } | null): boolean => (
    candidate !== null && candidate.url === url() && candidate.revision === revision
  )

  const stopSession = (value: MediaSession) => {
    void value.stop().finally(() => sessions.delete(value))
  }

  const detachPlayback = () => {
    const current = playback
    playback = null
    setSession(null)
    if (current) stopSession(current.session)
  }

  const scheduleReconcile = () => {
    if (reconcileQueued || disposed) return
    reconcileQueued = true
    queueMicrotask(() => {
      reconcileQueued = false
      reconcile()
    })
  }

  const cacheMedia = (requestedUrl: string, value: ResolvedMedia): CachedMedia => {
    const cached = {
      media: value,
      expiresAt: dependencies.now() + (value.live ? LIVE_CACHE_TTL_MS : VOD_CACHE_TTL_MS),
    }
    cache.delete(requestedUrl)
    cache.set(requestedUrl, cached)
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
    return cached
  }

  const cachedMedia = (requestedUrl: string): CachedMedia | null => {
    const cached = cache.get(requestedUrl)
    if (!cached) return null
    if (cached.expiresAt <= dependencies.now()) {
      cache.delete(requestedUrl)
      return null
    }
    cache.delete(requestedUrl)
    cache.set(requestedUrl, cached)
    return cached
  }

  const currentPrepared = (): PreparedMedia | null => {
    if (!desired(prepared)) return null
    if (prepared!.expiresAt > dependencies.now()) return prepared
    cache.delete(prepared!.url)
    prepared = null
    return null
  }

  const acceptPrepared = (next: PreparedMedia) => {
    if (!desired(next) || disposed) return
    prepared = next
    setError(null)
    if (!playback || !busy()) setMedia(next.media)
    scheduleReconcile()
  }

  const prepare = async (force: boolean) => {
    const requestedUrl = url()
    const requestedRevision = revision
    if (!enabled() || !requestedUrl || disposed) return
    resolution?.abort()
    resolution = null
    const operation = ++resolutionOperation

    const cached = force ? null : cachedMedia(requestedUrl)
    if (cached) {
      acceptPrepared({ url: requestedUrl, revision: requestedRevision, ...cached })
      return
    }

    const controller = new AbortController()
    resolution = controller
    if (!playback) setPhase("resolving")
    try {
      const value = await dependencies.resolve(requestedUrl, {
        ...(options.ytDlpPath ? { ytDlpPath: options.ytDlpPath } : {}),
        signal: controller.signal,
      })
      if (operation !== resolutionOperation || controller.signal.aborted || disposed) return
      const cachedValue = cacheMedia(requestedUrl, value)
      acceptPrepared({ url: requestedUrl, revision: requestedRevision, ...cachedValue })
    } catch (cause) {
      if (
        operation !== resolutionOperation
        || controller.signal.aborted
        || isAbortError(cause)
        || disposed
        || requestedUrl !== url()
        || requestedRevision !== revision
      ) return
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      if (!playback) setPhase("error")
    } finally {
      if (resolution === controller) resolution = null
    }
  }

  const retryResolution = (current: ActivePlayback) => {
    if (!desired(current) || current.hasFrame || current.retryCount > 0) return false
    playback = null
    setSession(null)
    stopSession(current.session)
    prepared = null
    cache.delete(current.url)
    pendingRetryCount = 1
    setPhase("resolving")
    void prepare(true)
    return true
  }

  const wireSession = (current: ActivePlayback) => {
    const value = current.session
    value.onFrame((_frame: PlaybackFrame) => {
      if (playback !== current) return
      current.hasFrame = true
      if (!desired(current)) return
      setError(null)
      setPhase("playing")
    })
    value.onWarning((message) => {
      if (playback === current && desired(current)) setWarning(message)
    })
    value.onFailure((cause) => {
      if (playback !== current || !desired(current) || retryResolution(current)) return
      setError(cause.message)
      setPhase("error")
    })
    value.onEnded((_natural, message) => {
      if (playback !== current || !desired(current) || retryResolution(current)) return
      setError(message ?? "playback ended unexpectedly")
      setPhase("error")
    })
    value.onState((state: PlaybackSnapshot) => {
      if (playback !== current || !desired(current)) return
      if (state.status === "loading") setPhase("loading")
      if (state.status === "playing") setPhase("playing")
      if (state.status === "paused" && busy()) setPhase("paused")
      if (state.status === "error") setPhase("error")
    })
  }

  const startPlayback = (next: PreparedMedia, target: DecoderViewport) => {
    const dllPath = options.libMpvPath ?? dependencies.findLibMpv()
    if (!dllPath) throw new Error(libMpvInstallHint())
    const nextSession = dependencies.createSession({
      dllPath,
      source: next.media.source,
      width: target.width,
      height: target.height,
      maxFps: target.maxFps,
      muted: muted(),
      loop: !next.media.live,
    })
    sessions.add(nextSession)
    const previous = playback
    const current: ActivePlayback = {
      ...next,
      session: nextSession,
      viewport: target,
      hasFrame: false,
      retryCount: pendingRetryCount,
    }
    pendingRetryCount = 0
    playback = current
    setMedia(next.media)
    setWarning(null)
    setError(null)
    setPhase("loading")
    setSession(nextSession)
    wireSession(current)
    if (previous) stopSession(previous.session)
  }

  const reconcile = () => {
    if (disposed) return
    const requestedUrl = url()
    if (!enabled() || !requestedUrl) {
      resolution?.abort()
      prepared = null
      detachPlayback()
      setMedia(null)
      setError(null)
      setPhase("disabled")
      return
    }

    const ready = currentPrepared()

    if (!busy()) {
      if (playback?.media.live) {
        cache.delete(playback.url)
        prepared = null
        detachPlayback()
      } else if (playback && !desired(playback)) {
        detachPlayback()
      } else {
        playback?.session.setPaused(true)
      }
      if (ready) setMedia(ready.media)
      setPhase(error() ? "error" : "idle")
      return
    }

    if (desired(playback)) {
      playback!.session.setMuted(muted())
      playback!.session.setPaused(false)
      setPhase(playback!.session.state.status === "loading" ? "loading" : "playing")
      return
    }

    if (!ready) {
      if (!resolution) void prepare(false)
      if (!playback) setPhase("resolving")
      return
    }

    if (!viewport) {
      setPhase("loading")
      return
    }

    try {
      startPlayback(ready, viewport)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setPhase("error")
    }
  }

  const unsubscribe = api.event.on("session.status", (event) => {
    if (event.properties.sessionID !== activeSessionId) return
    setBusy(isAgentActive(event.properties.status.type))
    scheduleReconcile()
  })

  const controller: MediaController = {
    url,
    enabled,
    muted,
    busy,
    phase,
    media,
    session,
    error,
    warning,
    setUrl(nextUrl) {
      const force = nextUrl === url()
      if (force && resolution && !resolution.signal.aborted) {
        setEnabled(true)
        setError(null)
        scheduleReconcile()
        return
      }
      revision++
      pendingRetryCount = 0
      setUrlSignal(nextUrl)
      setEnabled(true)
      prepared = null
      setError(null)
      if (!busy()) {
        detachPlayback()
        setMedia(null)
      }
      void prepare(force)
      scheduleReconcile()
    },
    stop() {
      setEnabled(false)
      pendingRetryCount = 0
      resolution?.abort()
      scheduleReconcile()
    },
    toggleMuted() {
      const value = !muted()
      setMuted(value)
      playback?.session.setMuted(value)
      return value
    },
    attachView(sessionId) {
      const token = Symbol(sessionId)
      activeView = token
      activeSessionId = sessionId
      setBusy(isAgentActive(api.state.session.status(sessionId)?.type))
      scheduleReconcile()
      return {
        setViewport(next) {
          if (activeView !== token) return
          viewport = next
          if (next && playback && !sameViewport(playback.viewport, next)) {
            playback.viewport = next
            playback.session.resize(next.width, next.height, next.maxFps)
          }
          scheduleReconcile()
        },
        dispose() {
          if (activeView !== token) return
          activeView = null
          activeSessionId = null
          viewport = null
          setBusy(false)
          scheduleReconcile()
        },
      }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      resolution?.abort()
      unsubscribe()
      playback = null
      setSession(null)
      await Promise.all(Array.from(sessions, (value) => value.stop()))
      sessions.clear()
    },
  }

  if (initial.enabled && initial.url) queueMicrotask(() => void prepare(false))
  return controller
}

function sameViewport(left: DecoderViewport, right: DecoderViewport): boolean {
  return left.width === right.width && left.height === right.height && left.maxFps === right.maxFps
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError"
}
