import { encodeSixelImage } from "./sixel-codec.js"
import { quantize as quantizePalette } from "./gifenc.js"
import type { CliRenderer, FrameBufferRenderable, OptimizedBuffer, RGBA } from "@opentui/core"
import type { PlaybackFrame } from "media-opencode-core"
import { execFile } from "node:child_process"
import { appendFileSync } from "node:fs"

export const SIXEL_AUTO_LIMITS = { width: 480, height: 270, maxFps: 6 } as const
export const SIXEL_PIXEL_LIMITS = { width: 640, height: 360, maxFps: 8 } as const

const MAX_SIXEL_PAYLOAD_BYTES = 2_000_000
const ADAPTIVE_PALETTE_COLORS = 256
const MAX_PALETTE_SAMPLE_PIXELS = 1_024
const MIN_PALETTE_HOLD_FRAMES = 8
const MAX_PALETTE_HOLD_FRAMES = 12
const SYNC_START = "\x1b[?2026h"
const SYNC_END = "\x1b[?2026l"
const CURSOR_HIDE = "\x1b[?25l"
const CURSOR_SHOW = "\x1b[?25h"
const DCS_END = "\x1b\\"
const coordinators = new WeakMap<CliRenderer, SixelOverlayCoordinator>()
const directlyDetectedSixel = new WeakSet<CliRenderer>()
let activeWindowsTerminalSupportsSixel: Promise<boolean> | null = null
const INVALIDATION_COLOR = { buffer: new Uint16Array([0, 0, 0, 255]) } as unknown as RGBA

const FIXED_SIXEL_PALETTE: [number, number, number][] = Array.from({ length: 216 }, (_, index) => [
  Math.floor(index / 36) / 5,
  Math.floor(index / 6) % 6 / 5,
  index % 6 / 5,
])
const QUANTIZED_CHANNEL = Uint8Array.from({ length: 256 }, (_, value) => Math.round(value / 51))

type RgbColor = [number, number, number]

export interface IndexedSixelFrame {
  image: Uint8Array
  palette: RgbColor[]
  adaptive: boolean
}

interface AdaptivePalette {
  colors: RgbColor[]
  normalized: RgbColor[]
  lookup: Uint8Array
}

interface OverlayRect {
  x: number
  y: number
  width: number
  height: number
}

interface OverlayGeometry extends OverlayRect {
  frameId: number
  renderableId: number
  pixelWidth: number
  pixelHeight: number
}

export interface EncodedSixelFrame {
  width: number
  height: number
  data: Uint8Array
  byteLength: number
}

export interface SixelOverlayHandle {
  markRendered(surface: FrameBufferRenderable, pixelWidth: number, pixelHeight: number): void
  submit(frame: PlaybackFrame): boolean
  resetPalette(): void
  dispose(): void
}

interface ActiveOverlay {
  id: number
  failed: boolean
  geometry: OverlayGeometry | null
  payload: EncodedSixelFrame | null
  payloadId: number
  quantizer: AdaptiveSixelQuantizer
  onFailure: () => void
}

type OverlayWriter = (data: string | Uint8Array) => void

export function canUseSixelOverlay(
  renderer: CliRenderer,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return hasSixelOverlayRequirements(renderer, environment)
    && Boolean(renderer.capabilities?.sixel || directlyDetectedSixel.has(renderer))
}

export function probeSixelOverlay(
  renderer: CliRenderer,
  onSupport: () => void,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): () => void {
  if (
    canUseSixelOverlay(renderer, environment)
    || !hasSixelOverlayRequirements(renderer, environment)
    || typeof renderer.prependInputHandler !== "function"
    || typeof renderer.removeInputHandler !== "function"
  ) return () => {}

  let active = true
  let timeout: ReturnType<typeof setTimeout> | null = null
  let versionCheck: ReturnType<typeof setTimeout> | null = null
  const acceptSupport = () => {
    if (!active) return
    directlyDetectedSixel.add(renderer)
    cleanup()
    onSupport()
  }
  const inputHandler = (sequence: string) => {
    if (!reportsSixelSupport(sequence)) return false
    acceptSupport()
    return false
  }
  const cleanup = () => {
    if (!active) return
    active = false
    if (timeout) clearTimeout(timeout)
    if (versionCheck) clearTimeout(versionCheck)
    timeout = null
    versionCheck = null
    renderer.removeInputHandler(inputHandler)
    renderer.off("destroy", cleanup)
  }

  renderer.prependInputHandler(inputHandler)
  renderer.on("destroy", cleanup)
  timeout = setTimeout(cleanup, 4_000)
  if (process.platform === "win32") {
    versionCheck = setTimeout(() => {
      versionCheck = null
      const testVersion = environment.MEDIA_TEST_SIXEL === "1"
        ? environment.MEDIA_TEST_WINDOWS_TERMINAL_VERSION
        : undefined
      const support = testVersion
        ? Promise.resolve(isSixelCapableWindowsTerminalVersion(testVersion))
        : detectActiveWindowsTerminalSixelSupport()
      void support.then((supported) => {
        if (supported) acceptSupport()
      })
    }, 50)
  }
  try {
    renderer.currentRenderBuffer.lib.writeOut(renderer.rendererPtr, "\x1b[c")
  } catch {
    cleanup()
  }
  return cleanup
}

export function isSixelCapableWindowsTerminalVersion(version: string): boolean {
  const match = /^\s*(\d+)\.(\d+)(?:\.|\s|$)/.exec(version)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 1 || (major === 1 && minor >= 22)
}

function detectActiveWindowsTerminalSixelSupport(): Promise<boolean> {
  activeWindowsTerminalSupportsSixel ??= new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$current = ${process.pid}; for ($i = 0; $i -lt 4 -and $current; $i++) { `
          + "$item = Get-CimInstance Win32_Process -Filter \"ProcessId=$current\" -ErrorAction SilentlyContinue; "
          + "if (-not $item) { break }; if ($item.Name -ieq 'WindowsTerminal.exe') { "
          + "(Get-Item -LiteralPath $item.ExecutablePath).VersionInfo.ProductVersion; break }; "
          + "$current = $item.ParentProcessId }",
      ],
      { encoding: "utf8", timeout: 3_000, windowsHide: true },
      (error, stdout) => {
        resolve(!error && isSixelCapableWindowsTerminalVersion(stdout))
      },
    )
  })
  return activeWindowsTerminalSupportsSixel
}

function hasSixelOverlayRequirements(
  renderer: CliRenderer,
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  const capabilities = renderer.capabilities
  const resolution = renderer.resolution
  const forcedProtocol = environment.OPENTUI_IMAGE_PROTOCOL?.trim().toLowerCase()
  const graphics = environment.OPENTUI_GRAPHICS?.trim().toLowerCase()
  let buffersAvailable = false
  try {
    buffersAvailable = renderer.currentRenderBuffer.buffers.char.length > 0
      && renderer.nextRenderBuffer.buffers.char.length > 0
  } catch {}
  const methodsAvailable = (
    typeof renderer.addPostProcessFn !== "function"
    || typeof renderer.removePostProcessFn !== "function"
    || typeof renderer.hitTest !== "function"
    || typeof renderer.getCursorState !== "function"
  ) === false
  return Boolean(
    environment.WT_SESSION
    && renderer.screenMode === "alternate-screen"
    && renderer.useMouse
    && capabilities?.sync
    && graphics !== "false"
    && graphics !== "0"
    && capabilities.image_protocol !== "blocks"
    && capabilities.multiplexer === "none"
    && (!forcedProtocol || forcedProtocol === "auto" || forcedProtocol === "sixel")
    && resolution
    && resolution.width > 0
    && resolution.height > 0
    && renderer.terminalWidth > 0
    && renderer.terminalHeight > 0
    && renderer.rendererPtr
    && methodsAvailable
    && buffersAvailable
  )
}

function reportsSixelSupport(sequence: string): boolean {
  for (const match of sequence.matchAll(/\x1b\[\?([0-9;]*)c/g)) {
    if (match[1]?.split(";").includes("4")) return true
  }
  return false
}

function framePixels(frame: PlaybackFrame): Uint8Array {
  if (
    frame.format !== "rgb0"
    || frame.width < 1
    || frame.height < 1
    || frame.stride < frame.width * 4
    || frame.offset < 0
    || frame.offset + frame.stride * frame.height > frame.buffer.byteLength
  ) throw new RangeError("Invalid RGB0 frame")

  return new Uint8Array(frame.buffer, frame.offset, frame.stride * frame.height)
}

export function quantizeRgb0Sixel(frame: PlaybackFrame): Uint8Array {
  const source = framePixels(frame)
  const indexed = new Uint8Array(frame.width * frame.height)
  let output = 0
  for (let y = 0; y < frame.height; y++) {
    let input = y * frame.stride
    const end = input + frame.width * 4
    while (input < end) {
      indexed[output++] = QUANTIZED_CHANNEL[source[input]!]! * 36
        + QUANTIZED_CHANNEL[source[input + 1]!]! * 6
        + QUANTIZED_CHANNEL[source[input + 2]!]!
      input += 4
    }
  }
  return indexed
}

export class AdaptiveSixelQuantizer {
  private palette: AdaptivePalette | null = null
  private generation = -1
  private width = 0
  private height = 0
  private heldFrames = 0
  private referenceError: number | null = null
  private refreshPending = false
  private fallbackOnly = false

  quantize(frame: PlaybackFrame): IndexedSixelFrame {
    const source = framePixels(frame)
    if (this.fallbackOnly) return fixedIndexedFrame(frame)
    if (
      !this.palette
      || this.refreshPending
      || this.generation !== frame.generation
      || this.width !== frame.width
      || this.height !== frame.height
    ) {
      this.palette = buildAdaptivePalette(frame, source)
      this.generation = frame.generation
      this.width = frame.width
      this.height = frame.height
      this.heldFrames = 0
      this.referenceError = null
      this.refreshPending = false
    }

    const result = applyAdaptivePalette(frame, source, this.palette)
    this.heldFrames++
    if (this.referenceError === null) this.referenceError = result.meanError
    const severeError = Math.max(400, this.referenceError * 4)
    const elevatedError = Math.max(144, this.referenceError * 2.25)
    const staleError = Math.max(100, this.referenceError * 1.5)
    if (
      result.meanError > severeError
      || (this.heldFrames >= MIN_PALETTE_HOLD_FRAMES && result.meanError > elevatedError)
      || (this.heldFrames >= MAX_PALETTE_HOLD_FRAMES && result.meanError > staleError)
    ) this.refreshPending = true

    return { image: result.image, palette: this.palette.normalized, adaptive: true }
  }

  useFixedFallback(): void {
    this.palette = null
    this.refreshPending = false
    this.fallbackOnly = true
  }

  reset(): void {
    this.palette = null
    this.generation = -1
    this.width = 0
    this.height = 0
    this.heldFrames = 0
    this.referenceError = null
    this.refreshPending = false
    this.fallbackOnly = false
  }
}

function buildAdaptivePalette(frame: PlaybackFrame, source: Uint8Array): AdaptivePalette {
  const pixelCount = frame.width * frame.height
  const step = Math.max(1, Math.ceil(Math.sqrt(pixelCount / MAX_PALETTE_SAMPLE_PIXELS)))
  const sampledWidth = Math.ceil(frame.width / step)
  const sampledHeight = Math.ceil(frame.height / step)
  const sampled = new Uint8Array(sampledWidth * sampledHeight * 4)
  let output = 0
  for (let y = 0; y < frame.height; y += step) {
    for (let x = 0; x < frame.width; x += step) {
      const input = y * frame.stride + x * 4
      sampled[output++] = source[input]!
      sampled[output++] = source[input + 1]!
      sampled[output++] = source[input + 2]!
      sampled[output++] = 255
    }
  }
  const colors = quantizePalette(sampled, ADAPTIVE_PALETTE_COLORS, { format: "rgb565" })
    .map((color): RgbColor => [color[0] ?? 0, color[1] ?? 0, color[2] ?? 0])
  if (colors.length === 0 || colors.length > ADAPTIVE_PALETTE_COLORS) {
    throw new RangeError("Adaptive Sixel palette is invalid")
  }
  return {
    colors,
    normalized: colors.map((color) => [color[0] / 255, color[1] / 255, color[2] / 255]),
    lookup: buildColorLookup(colors),
  }
}

function buildColorLookup(palette: readonly RgbColor[]): Uint8Array {
  const lookup = new Uint8Array(16 * 16 * 16)
  for (let red = 0; red < 16; red++) {
    const r = red * 16 + 7.5
    for (let green = 0; green < 16; green++) {
      const g = green * 16 + 7.5
      for (let blue = 0; blue < 16; blue++) {
        const b = blue * 16 + 7.5
        let nearest = 0
        let nearestDistance = Number.POSITIVE_INFINITY
        for (let index = 0; index < palette.length; index++) {
          const color = palette[index]!
          const dr = r - color[0]
          const dg = g - color[1]
          const db = b - color[2]
          const distance = dr * dr * 0.2126 + dg * dg * 0.7152 + db * db * 0.0722
          if (distance >= nearestDistance) continue
          nearestDistance = distance
          nearest = index
        }
        lookup[(red << 8) | (green << 4) | blue] = nearest
      }
    }
  }
  return lookup
}

function applyAdaptivePalette(
  frame: PlaybackFrame,
  source: Uint8Array,
  palette: AdaptivePalette,
): { image: Uint8Array; meanError: number } {
  const image = new Uint8Array(frame.width * frame.height)
  let error = 0
  let output = 0
  for (let y = 0; y < frame.height; y++) {
    let input = y * frame.stride
    const end = input + frame.width * 4
    while (input < end) {
      const index = palette.lookup[
        (source[input]! >> 4) << 8
        | (source[input + 1]! >> 4) << 4
        | (source[input + 2]! >> 4)
      ]!
      image[output++] = index
      const color = palette.colors[index]!
      const red = source[input]! - color[0]
      const green = source[input + 1]! - color[1]
      const blue = source[input + 2]! - color[2]
      error += red * red * 0.2126 + green * green * 0.7152 + blue * blue * 0.0722
      input += 4
    }
  }
  return { image, meanError: error / image.length }
}

function fixedIndexedFrame(frame: PlaybackFrame): IndexedSixelFrame {
  return { image: quantizeRgb0Sixel(frame), palette: FIXED_SIXEL_PALETTE, adaptive: false }
}

export function encodeRgb0Sixel(
  frame: PlaybackFrame,
  quantizer = new AdaptiveSixelQuantizer(),
): EncodedSixelFrame {
  let indexed: IndexedSixelFrame
  try {
    indexed = quantizer.quantize(frame)
  } catch {
    quantizer.useFixedFallback()
    indexed = fixedIndexedFrame(frame)
  }
  try {
    return encodeIndexedSixel(frame, indexed)
  } catch (error) {
    if (!indexed.adaptive) throw error
    quantizer.useFixedFallback()
    return encodeIndexedSixel(frame, fixedIndexedFrame(frame))
  }
}

function encodeIndexedSixel(frame: PlaybackFrame, indexed: IndexedSixelFrame): EncodedSixelFrame {
  const chunks: Uint8Array[] = []
  let byteLength = 0
  encodeSixelImage({
    image: indexed.image,
    width: frame.width,
    height: frame.height,
    palette: indexed.palette,
    write(chunk) {
      byteLength += chunk.byteLength
      if (byteLength > MAX_SIXEL_PAYLOAD_BYTES) throw new RangeError("Sixel frame exceeds the output limit")
      chunks.push(chunk)
    },
  })
  const data = new Uint8Array(byteLength)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { width: frame.width, height: frame.height, data, byteLength }
}

export function acquireSixelOverlay(
  renderer: CliRenderer,
  onFailure: () => void,
): SixelOverlayHandle | null {
  if (!canUseSixelOverlay(renderer)) return null
  let coordinator = coordinators.get(renderer)
  if (!coordinator) {
    try {
      const lib = renderer.currentRenderBuffer.lib
      coordinator = new SixelOverlayCoordinator(
        renderer,
        (data) => lib.writeOut(renderer.rendererPtr, data),
        () => coordinators.delete(renderer),
      )
      coordinators.set(renderer, coordinator)
    } catch {
      return null
    }
  }
  return coordinator.acquire(onFailure)
}

export class SixelOverlayCoordinator {
  private active: ActiveOverlay | null = null
  private activeId = 0
  private nextPayloadId = 0
  private lastDrawnRect: OverlayRect | null = null
  private lastDrawnPayloadId = 0
  private pendingClear: OverlayRect | null = null
  private clearApplied = false
  private regionChanged = false
  private destroyed = false

  private readonly postProcess = (nextBuffer: OptimizedBuffer) => {
    this.onPostProcess(nextBuffer)
  }

  private readonly onFrame = (event: { frameId: number }) => {
    this.onRendererFrame(event.frameId)
  }

  private readonly onRendererDestroy = () => {
    this.destroy()
  }

  constructor(
    private readonly renderer: CliRenderer,
    private readonly write: OverlayWriter,
    private readonly onEmpty: () => void = () => {},
    private readonly environment: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    renderer.addPostProcessFn(this.postProcess)
    renderer.on("frame", this.onFrame)
    renderer.on("destroy", this.onRendererDestroy)
  }

  acquire(onFailure: () => void): SixelOverlayHandle {
    const id = ++this.activeId
    if (this.lastDrawnRect) this.pendingClear = this.lastDrawnRect
    this.active = {
      id,
      failed: false,
      geometry: null,
      payload: null,
      payloadId: 0,
      quantizer: new AdaptiveSixelQuantizer(),
      onFailure,
    }
    if (this.pendingClear) this.renderer.requestRender()

    return {
      markRendered: (surface, pixelWidth, pixelHeight) => {
        const active = this.active
        if (!active || active.id !== id || active.failed || surface.isDestroyed) return
        active.geometry = {
          frameId: this.renderer.frameId,
          renderableId: surface.num,
          x: surface.screenX,
          y: surface.screenY,
          width: surface.frameBuffer.width,
          height: surface.frameBuffer.height,
          pixelWidth,
          pixelHeight,
        }
      },
      submit: (frame) => {
        const active = this.active
        if (!active || active.id !== id || active.failed) return false
        try {
          active.payload = encodeRgb0Sixel(frame, active.quantizer)
          active.payloadId = ++this.nextPayloadId
          return true
        } catch {
          this.fail(id)
          return false
        }
      },
      resetPalette: () => {
        const active = this.active
        if (active?.id === id && !active.failed) active.quantizer.reset()
      },
      dispose: () => this.release(id),
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.renderer.removePostProcessFn(this.postProcess)
    this.renderer.off("frame", this.onFrame)
    this.renderer.off("destroy", this.onRendererDestroy)
    this.active = null
    this.lastDrawnRect = null
    this.pendingClear = null
    this.onEmpty()
  }

  private release(id: number): void {
    if (!this.active || this.active.id !== id) return
    this.active = null
    if (this.lastDrawnRect) {
      this.pendingClear = this.lastDrawnRect
      this.renderer.requestRender()
      return
    }
    this.destroy()
  }

  private fail(id: number): void {
    const active = this.active
    if (!active || active.id !== id || active.failed) return
    active.failed = true
    active.payload = null
    if (this.lastDrawnRect) this.pendingClear = this.lastDrawnRect
    this.renderer.requestRender()
    active.onFailure()
  }

  private onPostProcess(nextBuffer: OptimizedBuffer): void {
    if (this.destroyed) return
    const active = this.active
    const geometry = active?.geometry
    const currentFrameGeometry = geometry?.frameId === this.renderer.frameId ? geometry : null
    this.regionChanged = this.lastDrawnRect
      ? bufferRegionChanged(this.renderer.currentRenderBuffer, nextBuffer, this.lastDrawnRect)
      : false

    if (
      this.lastDrawnRect
      && (!currentFrameGeometry || !sameRect(this.lastDrawnRect, currentFrameGeometry))
    ) this.pendingClear = this.lastDrawnRect

    this.clearApplied = false
    if (this.pendingClear) {
      invalidateBufferRect(this.renderer.currentRenderBuffer, nextBuffer, this.pendingClear)
      this.clearApplied = true
    }
  }

  private onRendererFrame(frameId: number): void {
    if (this.destroyed) return
    if (this.clearApplied) {
      this.lastDrawnRect = null
      this.lastDrawnPayloadId = 0
      this.pendingClear = null
      this.clearApplied = false
    }

    const active = this.active
    const geometry = active?.geometry
    const payload = active?.payload
    if (!active || active.failed || !geometry || geometry.frameId !== frameId || !payload) {
      this.regionChanged = false
      this.maybeDestroy()
      return
    }
    if (!canUseSixelOverlay(this.renderer, this.environment)) {
      this.fail(active.id)
      this.regionChanged = false
      return
    }
    if (payload.width !== geometry.pixelWidth || payload.height !== geometry.pixelHeight) {
      active.payload = null
      if (this.lastDrawnRect) {
        this.pendingClear = this.lastDrawnRect
        this.renderer.requestRender()
      }
      this.regionChanged = false
      return
    }
    if (
      hostOverlayVisible(this.renderer)
      || !rectInBounds(geometry, this.renderer.width, this.renderer.height)
      || !ownsRect(this.renderer, geometry)
    ) {
      if (this.lastDrawnRect) {
        this.pendingClear = this.lastDrawnRect
        this.renderer.requestRender()
      }
      this.regionChanged = false
      return
    }

    const placementChanged = !this.lastDrawnRect || !sameRect(this.lastDrawnRect, geometry)
    const needsDraw = active.payloadId !== this.lastDrawnPayloadId
      || placementChanged
      || this.regionChanged
    this.regionChanged = false
    if (!needsDraw) return

    try {
      this.writePayload(geometry, payload)
      const marker = this.environment.MEDIA_TEST_SIXEL === "1"
        ? this.environment.MEDIA_TEST_SIXEL_MARKER
        : undefined
      if (marker && placementChanged) {
        try {
          appendFileSync(marker, `${active.payloadId},${payload.byteLength}\n`)
        } catch {}
      }
      this.lastDrawnRect = rectFromGeometry(geometry)
      this.lastDrawnPayloadId = active.payloadId
    } catch {
      this.fail(active.id)
    }
  }

  private writePayload(geometry: OverlayGeometry, payload: EncodedSixelFrame): void {
    const cursor = this.renderer.getCursorState()
    const visibility = cursor.visible ? CURSOR_SHOW : CURSOR_HIDE
    const cleanup = `${DCS_END}\x1b[${Math.max(1, cursor.y)};${Math.max(1, cursor.x)}H${visibility}${SYNC_END}`
    try {
      this.write(`${SYNC_START}${CURSOR_HIDE}\x1b[${geometry.y + 1};${geometry.x + 1}H`)
      this.write(payload.data)
      this.write(cleanup)
    } catch (error) {
      try {
        this.write(cleanup)
      } catch {}
      throw error
    }
  }

  private maybeDestroy(): void {
    if (!this.active && !this.lastDrawnRect && !this.pendingClear) this.destroy()
  }
}

function ownsRect(renderer: CliRenderer, geometry: OverlayGeometry): boolean {
  for (let y = geometry.y; y < geometry.y + geometry.height; y++) {
    for (let x = geometry.x; x < geometry.x + geometry.width; x++) {
      if (renderer.hitTest(x, y) !== geometry.renderableId) return false
    }
  }
  return true
}

function hostOverlayVisible(renderer: CliRenderer): boolean {
  try {
    return renderer.console.visible || Boolean(renderer.debugOverlay.enabled)
  } catch {
    return true
  }
}

function rectInBounds(rect: OverlayRect, width: number, height: number): boolean {
  return rect.width > 0
    && rect.height > 0
    && rect.x >= 0
    && rect.y >= 0
    && rect.x + rect.width <= width
    && rect.y + rect.height <= height
}

function sameRect(left: OverlayRect, right: OverlayRect): boolean {
  return left.x === right.x
    && left.y === right.y
    && left.width === right.width
    && left.height === right.height
}

function rectFromGeometry(geometry: OverlayGeometry): OverlayRect {
  return { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height }
}

function invalidateBufferRect(current: OptimizedBuffer, next: OptimizedBuffer, rect: OverlayRect): void {
  const width = Math.min(current.width, next.width)
  const clipped = clipRect({ ...rect, x: 0, width }, width, Math.min(current.height, next.height))
  if (!clipped) return
  const nextChars = next.buffers.char
  for (let y = clipped.y; y < clipped.y + clipped.height; y++) {
    for (let x = clipped.x; x < clipped.x + clipped.width; x++) {
      const nextIndex = y * next.width + x
      const invalidationChar = nextChars[nextIndex] === 32 ? "." : " "
      current.setCell(x, y, invalidationChar, INVALIDATION_COLOR, INVALIDATION_COLOR)
    }
  }
}

function bufferRegionChanged(current: OptimizedBuffer, next: OptimizedBuffer, rect: OverlayRect): boolean {
  const clipped = clipRect(rect, Math.min(current.width, next.width), Math.min(current.height, next.height))
  if (!clipped) return true
  const left = current.buffers
  const right = next.buffers
  for (let y = clipped.y; y < clipped.y + clipped.height; y++) {
    for (let x = clipped.x; x < clipped.x + clipped.width; x++) {
      const leftIndex = y * current.width + x
      const rightIndex = y * next.width + x
      if (
        left.char[leftIndex] !== right.char[rightIndex]
        || left.attributes[leftIndex] !== right.attributes[rightIndex]
      ) return true
      const leftColor = leftIndex * 4
      const rightColor = rightIndex * 4
      for (let channel = 0; channel < 4; channel++) {
        if (left.fg[leftColor + channel] !== right.fg[rightColor + channel]) return true
        if (left.bg[leftColor + channel] !== right.bg[rightColor + channel]) return true
      }
    }
  }
  return false
}

function clipRect(rect: OverlayRect, width: number, height: number): OverlayRect | null {
  const left = Math.max(0, rect.x)
  const top = Math.max(0, rect.y)
  const right = Math.min(width, rect.x + rect.width)
  const bottom = Math.min(height, rect.y + rect.height)
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
}
