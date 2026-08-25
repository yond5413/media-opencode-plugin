import { CString, ptr, read, type Pointer } from "bun:ffi"
import type { PlaybackWorkerEvent, PlaybackWorkerRequest, StartPlaybackMessage } from "./protocol"
import { mpvNetworkOptions, validatePlaybackSource } from "./source"
import {
  MPV_END_FILE_REASON,
  MPV_EVENT,
  MPV_FORMAT,
  MPV_RENDER_PARAM,
  MPV_RENDER_UPDATE_FRAME,
  assertMpv,
  cString,
  cStringVector,
  loadLibMpv,
  packRenderParams,
  pointerFromWord,
  type LibMpvLibrary,
  type LibMpvSymbols,
} from "./libmpv-ffi"

declare const self: {
  postMessage(message: PlaybackWorkerEvent, transfer?: ArrayBuffer[]): void
  onmessage: ((event: MessageEvent<PlaybackWorkerRequest>) => void) | null
}

interface Surface {
  width: number
  height: number
  stride: number
  bytes: number
  generation: number
  maxFps: number
  allocated: number
  free: ArrayBuffer[]
}

interface RenderTarget {
  storage: ArrayBuffer
  offset: number
  pixels: Uint8Array
}

interface InFlightFrame {
  generation: number
  byteLength: number
}

const RGB0 = cString("rgb0")
const SW_API = cString("sw")
const SKIP_VALUE = new Int32Array([1])
const SKIP_PARAMS = packRenderParams([[MPV_RENDER_PARAM.SKIP_RENDERING, ptr(SKIP_VALUE)]])
const OBSERVED_PROPERTIES: ReadonlyArray<readonly [string, number]> = [
  ["time-pos", MPV_FORMAT.DOUBLE],
  ["duration", MPV_FORMAT.DOUBLE],
  ["pause", MPV_FORMAT.FLAG],
  ["paused-for-cache", MPV_FORMAT.FLAG],
  ["volume", MPV_FORMAT.DOUBLE],
  ["mute", MPV_FORMAT.FLAG],
]

let library: LibMpvLibrary | null = null
let symbols: LibMpvSymbols | null = null
let handle: Pointer | null = null
let renderContext: Pointer | null = null
let surface: Surface | null = null
let pollTimer: ReturnType<typeof setTimeout> | null = null
let stopping = false
let sawShutdown = false
let nextRequestId = 100n
let nextFrameId = 0
let lastRenderAt = 0
let needsRender = false
let pendingAudioUrl: string | null = null
const pendingCommands = new Map<bigint, ReturnType<typeof cStringVector>>()
const inFlight = new Map<number, InFlightFrame>()

function post(message: PlaybackWorkerEvent, transfer?: ArrayBuffer[]): void {
  self.postMessage(message, transfer ?? [])
}

function createSurface(width: number, height: number, generation: number, maxFps: number): Surface {
  width = Math.floor(width)
  height = Math.floor(height)
  if (width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new RangeError(`invalid playback surface: ${width}x${height}`)
  }
  const stride = Math.ceil((width * 4) / 64) * 64
  const bytes = stride * height
  if (!Number.isSafeInteger(bytes) || bytes > 64 * 1024 * 1024) throw new RangeError("playback surface exceeds 64 MiB")
  return { width, height, stride, bytes, generation, maxFps: Math.max(1, Math.min(60, maxFps)), allocated: 0, free: [] }
}

function acquireTarget(current: Surface): RenderTarget | null {
  let storage = current.free.pop()
  if (!storage) {
    if (current.allocated >= 3) return null
    storage = new ArrayBuffer(current.bytes + 63)
    current.allocated++
  }
  const base = ptr(storage)
  const offset = (64 - (base % 64)) % 64
  const pixels = new Uint8Array(storage, offset, current.bytes)
  if (ptr(pixels) % 64 !== 0) throw new Error("could not align playback frame to 64 bytes")
  return { storage, offset, pixels }
}

function setOption(name: string, value: string): void {
  if (!symbols || !handle) throw new Error("libmpv is not initialized")
  const nativeName = cString(name)
  const nativeValue = cString(value)
  assertMpv(symbols, `setting ${name}`, symbols.mpv_set_option_string(handle, ptr(nativeName), ptr(nativeValue)))
}

function command(args: readonly string[]): void {
  if (!symbols || !handle || stopping) return
  const requestId = nextRequestId++
  const vector = cStringVector(args)
  pendingCommands.set(requestId, vector)
  const status = symbols.mpv_command_async(handle, requestId, ptr(vector.pointers))
  if (status < 0) {
    pendingCommands.delete(requestId)
    assertMpv(symbols, `command ${args[0] ?? ""}`, status)
  }
}

function observeProperties(): void {
  if (!symbols || !handle) return
  let id = 1n
  for (const [name, format] of OBSERVED_PROPERTIES) {
    const nativeName = cString(name)
    assertMpv(symbols, `observing ${name}`, symbols.mpv_observe_property(handle, id++, ptr(nativeName), format))
  }
}

function initialize(message: StartPlaybackMessage): void {
  if (library) throw new Error("playback worker already started")
  library = loadLibMpv(message.dllPath)
  symbols = library.symbols
  const version = Number(symbols.mpv_client_api_version())
  const major = version >>> 16
  if (major !== 2) throw new Error(`unsupported libmpv client API ${major}.${version & 0xffff}`)

  handle = symbols.mpv_create()
  if (!handle) throw new Error("mpv_create returned NULL")
  setOption("config", "no")
  setOption("vo", "libmpv")
  setOption("hwdec", "no")
  setOption("osc", "no")
  setOption("terminal", "no")
  setOption("input-default-bindings", "no")
  setOption("input-vo-keyboard", "no")
  setOption("audio-display", "no")
  setOption("idle", "yes")
  setOption("mute", message.muted ? "yes" : "no")
  setOption("volume", String(message.volume))
  if (message.loop) setOption("loop-file", "inf")
  validatePlaybackSource(message.source)
  for (const [name, value] of mpvNetworkOptions(message.source.httpHeaders)) setOption(name, value)
  pendingAudioUrl = message.source.audioUrl ?? null
  if (Number.isFinite(message.startSeconds) && (message.startSeconds ?? 0) > 0) setOption("start", `+${message.startSeconds}`)
  assertMpv(symbols, "initializing libmpv", symbols.mpv_initialize(handle))
  const logLevel = cString("warn")
  assertMpv(symbols, "enabling libmpv logs", symbols.mpv_request_log_messages(handle, ptr(logLevel)))

  const contextOutput = new BigUint64Array(1)
  const createParams = packRenderParams([[MPV_RENDER_PARAM.API_TYPE, ptr(SW_API)]])
  assertMpv(
    symbols,
    "creating software render context",
    symbols.mpv_render_context_create(ptr(contextOutput), handle, ptr(createParams)),
  )
  renderContext = pointerFromWord(contextOutput[0]!)
  surface = createSurface(message.width, message.height, 1, message.maxFps)
  observeProperties()
  command(["loadfile", message.source.url])
  pollTimer = setTimeout(poll, 0)
}

function decodeProperty(data: Pointer): { name: string; value: string | number | boolean | null } {
  const namePointer = read.ptr(data, 0)
  const format = read.i32(data, 8)
  const valuePointer = read.ptr(data, 16)
  const name = namePointer ? String(new CString(namePointer as Pointer)) : ""
  if (format === MPV_FORMAT.NONE || !valuePointer) return { name, value: null }
  const nativeValue = valuePointer as Pointer
  if (format === MPV_FORMAT.FLAG) return { name, value: read.i32(nativeValue, 0) !== 0 }
  if (format === MPV_FORMAT.INT64) return { name, value: Number(read.i64(nativeValue, 0)) }
  if (format === MPV_FORMAT.DOUBLE) return { name, value: read.f64(nativeValue, 0) }
  if (format === MPV_FORMAT.STRING || format === MPV_FORMAT.OSD_STRING) {
    const stringPointer = read.ptr(nativeValue, 0)
    return { name, value: stringPointer ? String(new CString(stringPointer as Pointer)) : null }
  }
  return { name, value: null }
}

function drainEvents(): void {
  if (!symbols || !handle) return
  while (true) {
    const eventPointer = symbols.mpv_wait_event(handle, 0)
    if (!eventPointer) throw new Error("mpv_wait_event returned NULL")
    const eventId = read.i32(eventPointer, 0)
    if (eventId === MPV_EVENT.NONE) return
    const error = read.i32(eventPointer, 4)
    const replyId = read.u64(eventPointer, 8)
    const data = read.ptr(eventPointer, 16)

    if (eventId === MPV_EVENT.COMMAND_REPLY) pendingCommands.delete(replyId)
    if (eventId === MPV_EVENT.LOG_MESSAGE && data) {
      const prefixPointer = read.ptr(data as Pointer, 0)
      const levelPointer = read.ptr(data as Pointer, 8)
      const textPointer = read.ptr(data as Pointer, 16)
      const prefix = prefixPointer ? String(new CString(prefixPointer as Pointer)) : "libmpv"
      const level = levelPointer ? String(new CString(levelPointer as Pointer)) : "warning"
      const text = textPointer ? String(new CString(textPointer as Pointer)).trim() : "unknown libmpv message"
      post({ type: "warning", message: `[${prefix}:${level}] ${text}` })
    }
    if (eventId === MPV_EVENT.FILE_LOADED) {
      const audioUrl = pendingAudioUrl
      pendingAudioUrl = null
      if (audioUrl) command(["audio-add", audioUrl, "select"])
      post({ type: "ready" })
    }
    if (eventId === MPV_EVENT.PROPERTY_CHANGE && data) post({ type: "property", ...decodeProperty(data as Pointer) })
    if (eventId === MPV_EVENT.END_FILE && data) {
      const reason = read.i32(data as Pointer, 0)
      const endError = read.i32(data as Pointer, 4)
      if (reason === MPV_END_FILE_REASON.EOF) post({ type: "ended", natural: true })
      if (reason === MPV_END_FILE_REASON.ERROR) {
        post({ type: "ended", natural: false, error: `mpv playback error ${endError}` })
      }
    }
    if (eventId === MPV_EVENT.QUEUE_OVERFLOW) throw new Error("libmpv event queue overflow")
    if (eventId === MPV_EVENT.SHUTDOWN) {
      sawShutdown = true
      return
    }
    if (error < 0 && eventId === MPV_EVENT.COMMAND_REPLY) {
      post({ type: "warning", message: `mpv command failed with error ${error}` })
    }
  }
}

function renderFrame(): void {
  if (!symbols || !renderContext || !surface) return
  const current = surface
  const target = acquireTarget(current)
  if (!target) {
    assertMpv(symbols, "dropping video frame", symbols.mpv_render_context_render(renderContext, ptr(SKIP_PARAMS)))
    return
  }

  const size = new Int32Array([current.width, current.height])
  const stride = new BigUint64Array([BigInt(current.stride)])
  const params = packRenderParams([
    [MPV_RENDER_PARAM.SW_SIZE, ptr(size)],
    [MPV_RENDER_PARAM.SW_FORMAT, ptr(RGB0)],
    [MPV_RENDER_PARAM.SW_STRIDE, ptr(stride)],
    [MPV_RENDER_PARAM.SW_POINTER, ptr(target.pixels)],
  ])
  const status = symbols.mpv_render_context_render(renderContext, ptr(params))
  if (status < 0) {
    current.free.push(target.storage)
    assertMpv(symbols, "rendering video frame", status)
  }

  const id = ++nextFrameId
  inFlight.set(id, { generation: current.generation, byteLength: target.storage.byteLength })
  post(
    {
      type: "frame",
      id,
      generation: current.generation,
      width: current.width,
      height: current.height,
      stride: current.stride,
      offset: target.offset,
      format: "rgb0",
      buffer: target.storage,
    },
    [target.storage],
  )
}

function poll(): void {
  pollTimer = null
  if (stopping) return
  try {
    drainEvents()
    if (sawShutdown) {
      shutdown()
      return
    }
    if (symbols && renderContext) {
      const flags = symbols.mpv_render_context_update(renderContext)
      const hasFrame = (flags & MPV_RENDER_UPDATE_FRAME) !== 0n
      if (hasFrame || needsRender) {
        const now = performance.now()
        const frameInterval = 1000 / (surface?.maxFps ?? 15)
        if (needsRender || now - lastRenderAt >= frameInterval) {
          renderFrame()
          lastRenderAt = now
          needsRender = false
        } else if (hasFrame) {
          assertMpv(symbols, "dropping rate-limited frame", symbols.mpv_render_context_render(renderContext, ptr(SKIP_PARAMS)))
        }
      }
    }
    pollTimer = setTimeout(poll, 10)
  } catch (error) {
    post({ type: "failure", message: error instanceof Error ? error.message : String(error) })
    shutdown()
  }
}

function releaseFrame(message: Extract<PlaybackWorkerRequest, { type: "release" }>): void {
  const expected = inFlight.get(message.id)
  if (!expected) return
  inFlight.delete(message.id)
  if (
    !surface ||
    expected.generation !== message.generation ||
    surface.generation !== message.generation ||
    expected.byteLength !== message.buffer.byteLength
  ) return
  surface.free.push(message.buffer)
}

function resize(width: number, height: number, maxFps: number): void {
  const generation = (surface?.generation ?? 0) + 1
  surface = createSurface(width, height, generation, maxFps)
  needsRender = true
}

function shutdown(): void {
  if (stopping) return
  stopping = true
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  const errors: string[] = []
  try {
    if (symbols && renderContext) symbols.mpv_render_context_free(renderContext)
  } catch (error) {
    errors.push(`render context: ${error instanceof Error ? error.message : String(error)}`)
  }
  renderContext = null
  try {
    if (symbols && handle) {
      if (sawShutdown) symbols.mpv_destroy(handle)
      else symbols.mpv_terminate_destroy(handle)
    }
  } catch (error) {
    errors.push(`mpv handle: ${error instanceof Error ? error.message : String(error)}`)
  }
  handle = null
  pendingCommands.clear()
  pendingAudioUrl = null
  inFlight.clear()
  try {
    library?.close()
  } catch (error) {
    errors.push(`library: ${error instanceof Error ? error.message : String(error)}`)
  }
  library = null
  symbols = null
  if (errors.length === 0) post({ type: "stopped", clean: true })
  else post({ type: "stopped", clean: false, error: errors.join("; ") })
}

self.onmessage = (event: MessageEvent<PlaybackWorkerRequest>) => {
  const message = event.data
  try {
    if (message.type === "start") initialize(message)
    if (message.type === "command") command(message.args)
    if (message.type === "resize") resize(message.width, message.height, message.maxFps)
    if (message.type === "release") releaseFrame(message)
    if (message.type === "stop") shutdown()
  } catch (error) {
    post({ type: "failure", message: error instanceof Error ? error.message : String(error) })
    shutdown()
  }
}
