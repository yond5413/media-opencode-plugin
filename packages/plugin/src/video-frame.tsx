/** @jsxImportSource @opentui/solid */
import type { PlaybackFrame, ResolvedMedia } from "media-opencode-core"
import * as OpenTUI from "@opentui/core"
import { extend, useRenderer } from "@opentui/solid"
import { createEffect, onCleanup, onMount } from "./solid"
import type { DecoderViewport, MediaController } from "./controller"
import { fitCellSurface, type GraphicsMode } from "./options"
import {
  SIXEL_AUTO_LIMITS,
  SIXEL_PIXEL_LIMITS,
  acquireSixelOverlay,
  canUseSixelOverlay,
  probeSixelOverlay,
  type SixelOverlayHandle,
} from "./sixel-overlay"

export type MediaRenderProtocol = Exclude<OpenTUI.ImageRenderProtocol, "auto"> | "sixel-overlay"

export interface MediaViewport extends DecoderViewport {
  drawWidth: number
  drawHeight: number
  output: "pixels" | "blocks"
  protocol: MediaRenderProtocol
}

interface MediaSurfaceProps {
  media: ResolvedMedia
  session: MediaController["session"]
  graphics: GraphicsMode
  maxRows: number
  maxFps: number
  onViewport: (viewport: DecoderViewport | null) => void
}

const BLACK = OpenTUI.RGBA.fromInts(0, 0, 0, 255)
const QUADRANT_CHARACTERS = [
  " ", "▗", "▖", "▄", "▝", "▐", "▞", "▟",
  "▘", "▚", "▌", "▙", "▀", "▜", "▛", "█",
] as const
const QUADRANT_BITS = [8, 4, 2, 1] as const

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    media_video_surface: typeof MediaVideoSurfaceRenderable
  }
}

type MediaVideoSurfaceOptions = Omit<OpenTUI.FrameBufferOptions, "width" | "height"> & {
  width?: number | "100%"
  height?: number
}

class MediaVideoSurfaceRenderable extends OpenTUI.FrameBufferRenderable {
  constructor(context: OpenTUI.RenderContext, options: MediaVideoSurfaceOptions = {}) {
    const { width, height, ...layout } = options
    super(context, {
      ...layout,
      width: typeof width === "number" ? Math.max(1, width) : 1,
      height: Math.max(1, height ?? 1),
      respectAlpha: false,
    })
    if (width !== undefined && typeof width !== "number") this.width = width
  }
}

extend({ media_video_surface: MediaVideoSurfaceRenderable })

export function calculatePixelViewport(
  cellsWide: number,
  cellsHigh: number,
  terminalWidth: number,
  terminalHeight: number,
  resolution: OpenTUI.PixelResolution,
  mode: "auto" | "pixels",
  protocol: "kitty" | "sixel",
  maxFps: number,
): MediaViewport {
  const cellWidth = resolution.width / Math.max(1, terminalWidth)
  const cellHeight = resolution.height / Math.max(1, terminalHeight)
  const drawWidth = Math.max(2, Math.round(cellsWide * cellWidth))
  const drawHeight = Math.max(2, Math.round(cellsHigh * cellHeight))
  const maximumWidth = mode === "pixels" ? 1280 : 960
  const maximumHeight = mode === "pixels" ? 720 : 540
  const scale = Math.min(1, maximumWidth / drawWidth, maximumHeight / drawHeight)
  return {
    width: Math.max(2, Math.floor(drawWidth * scale)),
    height: Math.max(2, Math.floor(drawHeight * scale)),
    drawWidth,
    drawHeight,
    maxFps,
    output: "pixels",
    protocol,
  }
}

export function calculateBlockViewport(
  cellsWide: number,
  cellsHigh: number,
  cellAspect: number,
  maxFps: number,
): MediaViewport {
  const drawWidth = Math.max(2, cellsWide * 2)
  const drawHeight = Math.max(2, cellsHigh * 2)
  const normalizedCellAspect = Math.max(0.1, Math.min(2, cellAspect))
  return {
    width: drawWidth,
    height: Math.max(2, Math.round(drawHeight / normalizedCellAspect)),
    drawWidth,
    drawHeight,
    maxFps,
    output: "blocks",
    protocol: "blocks",
  }
}

export function calculateSixelOverlayViewport(
  cellsWide: number,
  cellsHigh: number,
  terminalWidth: number,
  terminalHeight: number,
  resolution: OpenTUI.PixelResolution,
  mode: "auto" | "pixels",
  maxFps: number,
): MediaViewport {
  const limits = mode === "pixels" ? SIXEL_PIXEL_LIMITS : SIXEL_AUTO_LIMITS
  const cellWidth = resolution.width / Math.max(1, terminalWidth)
  const cellHeight = resolution.height / Math.max(1, terminalHeight)
  const pixelWidth = Math.max(2, Math.round(cellsWide * cellWidth))
  const pixelHeight = Math.max(2, Math.round(cellsHigh * cellHeight))
  const scale = Math.min(1, limits.width / pixelWidth, limits.height / pixelHeight)
  const drawWidth = Math.max(2, Math.floor(pixelWidth * scale))
  const drawHeight = Math.max(2, Math.floor(pixelHeight * scale))
  return {
    width: drawWidth,
    height: drawHeight,
    drawWidth,
    drawHeight,
    maxFps: Math.min(maxFps, limits.maxFps),
    output: "pixels",
    protocol: "sixel-overlay",
  }
}

export function resolveMediaRenderProtocol(
  runtime: {
    NativeImage?: typeof OpenTUI.NativeImage
    resolveImageRenderProtocol?: typeof OpenTUI.resolveImageRenderProtocol
  },
  capabilities: Parameters<typeof OpenTUI.resolveImageRenderProtocol>[1],
  hasResolution: boolean,
  hasDrawImage: boolean,
  hasSixelOverlay = false,
): MediaRenderProtocol {
  if (!runtime.NativeImage || !runtime.resolveImageRenderProtocol || !hasDrawImage) {
    return hasSixelOverlay ? "sixel-overlay" : "blocks"
  }
  return runtime.resolveImageRenderProtocol("auto", capabilities, hasResolution)
}

export function MediaSurface(props: MediaSurfaceProps) {
  const renderer = useRenderer()
  let surface: OpenTUI.FrameBufferRenderable | null = null
  let viewport: MediaViewport | null = null
  let image: OpenTUI.NativeImage | null = null
  let overlay: SixelOverlayHandle | null = null
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  let resolutionKey: string | null = null
  let pixelOutputFailed = false
  let overlayUnderlayReady = false
  let disposed = false

  const releaseImage = () => {
    image?.dispose()
    image = null
  }

  const releaseOverlay = () => {
    overlay?.dispose()
    overlay = null
    overlayUnderlayReady = false
  }

  const terminalCellAspect = () => {
    const resolution = renderer.resolution
    if (!resolution) return 0.5
    const cellWidth = resolution.width / Math.max(1, renderer.terminalWidth)
    const cellHeight = resolution.height / Math.max(1, renderer.terminalHeight)
    return cellWidth / Math.max(1, cellHeight)
  }

  const computeViewport = (): MediaViewport | null => {
    if (!surface || surface.isDestroyed) return null
    const cellsWide = surface.frameBuffer.width
    const cellsHigh = surface.frameBuffer.height
    if (cellsWide < 1 || cellsHigh < 1) return null
    const resolution = renderer.resolution
    const protocol = resolveMediaRenderProtocol(
      OpenTUI,
      renderer.capabilities,
      resolution !== null,
      typeof surface.frameBuffer.drawImage === "function",
      canUseSixelOverlay(renderer),
    )
    if (props.graphics === "blocks" || pixelOutputFailed || protocol === "blocks" || !resolution) {
      return calculateBlockViewport(cellsWide, cellsHigh, terminalCellAspect(), props.maxFps)
    }
    if (protocol === "sixel-overlay") {
      return calculateSixelOverlayViewport(
        cellsWide,
        cellsHigh,
        renderer.terminalWidth,
        renderer.terminalHeight,
        resolution,
        props.graphics,
        props.maxFps,
      )
    }
    return calculatePixelViewport(
      cellsWide,
      cellsHigh,
      renderer.terminalWidth,
      renderer.terminalHeight,
      resolution,
      props.graphics,
      protocol,
      props.maxFps,
    )
  }

  const redrawImage = (next: MediaViewport) => {
    if (
      !surface
      || surface.isDestroyed
      || !image
      || next.output !== "pixels"
      || next.protocol === "sixel-overlay"
    ) return
    surface.frameBuffer.clear(BLACK)
    const drawn = surface.frameBuffer.drawImage(
      image,
      0,
      0,
      surface.frameBuffer.width,
      surface.frameBuffer.height,
      next.drawWidth,
      next.drawHeight,
      0,
      0,
      image.width,
      image.height,
      next.protocol,
    )
    if (drawn) surface.requestRender()
  }

  const publishViewport = () => {
    if (disposed) return
    resolutionKey = pixelResolutionKey(renderer.resolution)
    let next = computeViewport()
    if (next?.protocol === "sixel-overlay" && !overlay) {
      overlay = acquireSixelOverlay(renderer, fallbackToBlocks)
      if (!overlay) {
        fallbackToBlocks()
        return
      }
    }
    if (next?.protocol !== "sixel-overlay") releaseOverlay()
    if (!next || (viewport && sameViewport(viewport, next))) return
    viewport = next
    if (next.output === "blocks") releaseImage()
    else redrawImage(next)
    props.onViewport({ width: next.width, height: next.height, maxFps: next.maxFps })
  }

  const reconcileLayout = () => {
    if (!surface || surface.isDestroyed) return
    let availableWidth = Math.max(surface.frameBuffer.width, surface.parent?.width ?? 0)
    if (availableWidth < 1) return
    let maxRows = props.maxRows
    const protocol = resolveMediaRenderProtocol(
      OpenTUI,
      renderer.capabilities,
      renderer.resolution !== null,
      typeof surface.frameBuffer.drawImage === "function",
      canUseSixelOverlay(renderer),
    )
    if (props.graphics !== "blocks" && !pixelOutputFailed && protocol === "sixel-overlay" && renderer.resolution) {
      const limits = props.graphics === "pixels" ? SIXEL_PIXEL_LIMITS : SIXEL_AUTO_LIMITS
      const cellWidth = renderer.resolution.width / Math.max(1, renderer.terminalWidth)
      const cellHeight = renderer.resolution.height / Math.max(1, renderer.terminalHeight)
      availableWidth = Math.min(availableWidth, Math.max(2, Math.floor(limits.width / Math.max(1, cellWidth))))
      maxRows = Math.min(maxRows, Math.max(1, Math.floor(limits.height / Math.max(1, cellHeight))))
    }
    const target = fitCellSurface(
      props.media.width,
      props.media.height,
      availableWidth,
      maxRows,
      terminalCellAspect(),
    )
    if (surface.frameBuffer.width !== target.width || surface.frameBuffer.height !== target.height) {
      overlayUnderlayReady = false
      surface.width = target.width
      surface.height = target.height
      return
    }
    publishViewport()
  }

  const scheduleLayout = () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      resizeTimer = null
      reconcileLayout()
    }, 100)
  }

  const resetLayout = () => {
    viewport = null
    overlayUnderlayReady = false
    if (surface && !surface.isDestroyed) surface.width = "100%"
    scheduleLayout()
  }

  function fallbackToBlocks() {
    if (disposed) return
    pixelOutputFailed = true
    releaseImage()
    releaseOverlay()
    resetLayout()
  }

  const drawFrame = (frame: PlaybackFrame) => {
    const currentSurface = surface
    const currentViewport = viewport
    const computed = computeViewport()
    if (
      !currentSurface
      || currentSurface.isDestroyed
      || !currentViewport
      || !computed
      || !sameViewport(currentViewport, computed)
      || frame.width !== currentViewport.width
      || frame.height !== currentViewport.height
    ) return

    const pixels = new Uint8Array(frame.buffer, frame.offset, frame.stride * frame.height)

    if (currentViewport.output === "blocks") {
      currentSurface.frameBuffer.clear(BLACK)
      drawQuadrantFrame(currentSurface.frameBuffer, pixels, frame)
      currentSurface.requestRender()
      return
    }

    if (currentViewport.protocol === "sixel-overlay") {
      if (!overlayUnderlayReady) {
        currentSurface.frameBuffer.clear(BLACK)
        drawQuadrantFrame(currentSurface.frameBuffer, pixels, frame)
        overlayUnderlayReady = true
      }
      if (!overlay?.submit(frame)) fallbackToBlocks()
      else currentSurface.requestRender()
      return
    }

    currentSurface.frameBuffer.clear(BLACK)
    const NativeImage = OpenTUI.NativeImage as typeof OpenTUI.NativeImage | undefined
    if (!NativeImage || typeof currentSurface.frameBuffer.drawImage !== "function") {
      fallbackToBlocks()
      return
    }

    for (let row = 0; row < frame.height; row++) {
      const end = row * frame.stride + frame.width * 4
      for (let index = row * frame.stride + 3; index < end; index += 4) pixels[index] = 255
    }

    let nextImage: OpenTUI.NativeImage | null = null
    try {
      nextImage = NativeImage.fromRgba(pixels, frame.width, frame.height, frame.stride)
      const drawn = currentSurface.frameBuffer.drawImage(
        nextImage,
        0,
        0,
        currentSurface.frameBuffer.width,
        currentSurface.frameBuffer.height,
        currentViewport.drawWidth,
        currentViewport.drawHeight,
        0,
        0,
        frame.width,
        frame.height,
        currentViewport.protocol,
      )
      if (!drawn) {
        nextImage.dispose()
        nextImage = null
        fallbackToBlocks()
        return
      }
      const previous = image
      image = nextImage
      nextImage = null
      previous?.dispose()
      currentSurface.requestRender()
    } catch {
      nextImage?.dispose()
      fallbackToBlocks()
    }
  }

  createEffect(() => {
    const active = props.session()
    overlay?.resetPalette()
    if (!active) return
    const unsubscribe = active.onFrame(drawFrame)
    onCleanup(unsubscribe)
  })

  createEffect(() => {
    props.media.width
    props.media.height
    props.graphics
    props.maxRows
    props.maxFps
    pixelOutputFailed = false
    resetLayout()
  })

  onMount(() => {
    let stopSixelProbe = () => {}
    const refreshCapabilities = () => {
      pixelOutputFailed = false
      resetLayout()
    }
    const restartSixelProbe = () => {
      stopSixelProbe()
      stopSixelProbe = probeSixelOverlay(renderer, refreshCapabilities)
    }
    const refreshResolution = () => {
      const next = pixelResolutionKey(renderer.resolution)
      if (resolutionKey === next) return
      resolutionKey = next
      resetLayout()
      restartSixelProbe()
    }
    const refreshSize = () => resetLayout()
    const onCapabilities = () => {
      refreshCapabilities()
      restartSixelProbe()
    }
    renderer.on("capabilities", onCapabilities)
    renderer.on("resize", refreshSize)
    renderer.on("frame", refreshResolution)
    reconcileLayout()
    restartSixelProbe()
    onCleanup(() => {
      stopSixelProbe()
      renderer.off("capabilities", onCapabilities)
      renderer.off("resize", refreshSize)
      renderer.off("frame", refreshResolution)
    })
  })

  onCleanup(() => {
    disposed = true
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = null
    releaseImage()
    releaseOverlay()
    props.onViewport(null)
  })

  return (
    <media_video_surface
      ref={(value: OpenTUI.FrameBufferRenderable) => (surface = value)}
      width="100%"
      height={1}
      respectAlpha={false}
      flexShrink={0}
      onSizeChange={reconcileLayout}
      renderAfter={() => {
        const current = viewport
        if (surface && current?.protocol === "sixel-overlay") {
          overlay?.markRendered(surface, current.width, current.height)
        }
      }}
    />
  )
}

function pixelResolutionKey(resolution: OpenTUI.PixelResolution | null): string | null {
  return resolution ? `${resolution.width}x${resolution.height}` : null
}

export function drawQuadrantFrame(
  buffer: OpenTUI.OptimizedBuffer,
  pixels: Uint8Array,
  frame: PlaybackFrame,
): void {
  const samples = new Uint8Array(12)
  const drawWidth = buffer.width * 2
  const drawHeight = buffer.height * 2
  for (let y = 0; y < buffer.height; y++) {
    for (let x = 0; x < buffer.width; x++) {
      sampleScaledColor(pixels, frame, drawWidth, drawHeight, x * 2, y * 2, samples, 0)
      sampleScaledColor(pixels, frame, drawWidth, drawHeight, x * 2 + 1, y * 2, samples, 3)
      sampleScaledColor(pixels, frame, drawWidth, drawHeight, x * 2, y * 2 + 1, samples, 6)
      sampleScaledColor(pixels, frame, drawWidth, drawHeight, x * 2 + 1, y * 2 + 1, samples, 9)
      setQuadrantCell(buffer, x, y, samples)
    }
  }
}

function sampleScaledColor(
  pixels: Uint8Array,
  frame: PlaybackFrame,
  drawWidth: number,
  drawHeight: number,
  outputX: number,
  outputY: number,
  target: Uint8Array,
  targetOffset: number,
): void {
  const sourceLeft = Math.min(frame.width - 1, Math.floor(outputX * frame.width / drawWidth))
  const sourceTop = Math.min(frame.height - 1, Math.floor(outputY * frame.height / drawHeight))
  const sourceRight = Math.max(sourceLeft + 1, Math.min(frame.width, Math.ceil((outputX + 1) * frame.width / drawWidth)))
  const sourceBottom = Math.max(sourceTop + 1, Math.min(frame.height, Math.ceil((outputY + 1) * frame.height / drawHeight)))
  let red = 0
  let green = 0
  let blue = 0
  let count = 0
  for (let y = sourceTop; y < sourceBottom; y++) {
    for (let x = sourceLeft; x < sourceRight; x++) {
      const offset = y * frame.stride + x * 4
      red += pixels[offset]!
      green += pixels[offset + 1]!
      blue += pixels[offset + 2]!
      count++
    }
  }
  target[targetOffset] = Math.round(red / count)
  target[targetOffset + 1] = Math.round(green / count)
  target[targetOffset + 2] = Math.round(blue / count)
}

function setQuadrantCell(buffer: OpenTUI.OptimizedBuffer, x: number, y: number, samples: Uint8Array): void {
  let first = 0
  let second = 1
  let maximumDistance = sampleDistance(samples, first, second)
  for (let left = 0; left < 4; left++) {
    for (let right = left + 1; right < 4; right++) {
      const distance = sampleDistance(samples, left, right)
      if (distance <= maximumDistance) continue
      first = left
      second = right
      maximumDistance = distance
    }
  }

  const dark = sampleLuminance(samples, first) <= sampleLuminance(samples, second) ? first : second
  const light = dark === first ? second : first
  let quadrants = 0
  for (let index = 0; index < 4; index++) {
    if (sampleDistance(samples, index, dark) <= sampleDistance(samples, index, light)) quadrants |= QUADRANT_BITS[index]!
  }

  if (quadrants === 0) {
    buffer.setCell(x, y, QUADRANT_CHARACTERS[0], sampleColor(samples, dark), averageSampleColor(samples))
    return
  }
  if (quadrants === 15) {
    buffer.setCell(x, y, QUADRANT_CHARACTERS[15], averageSampleColor(samples), sampleColor(samples, light))
    return
  }
  buffer.setCell(x, y, QUADRANT_CHARACTERS[quadrants]!, sampleColor(samples, dark), sampleColor(samples, light))
}

function sampleDistance(samples: Uint8Array, left: number, right: number): number {
  const leftOffset = left * 3
  const rightOffset = right * 3
  const red = samples[leftOffset]! - samples[rightOffset]!
  const green = samples[leftOffset + 1]! - samples[rightOffset + 1]!
  const blue = samples[leftOffset + 2]! - samples[rightOffset + 2]!
  return red * red + green * green + blue * blue
}

function sampleLuminance(samples: Uint8Array, index: number): number {
  const offset = index * 3
  return 0.2126 * samples[offset]! + 0.7152 * samples[offset + 1]! + 0.0722 * samples[offset + 2]!
}

function sampleColor(samples: Uint8Array, index: number): OpenTUI.RGBA {
  const offset = index * 3
  return OpenTUI.RGBA.fromInts(samples[offset]!, samples[offset + 1]!, samples[offset + 2]!, 255)
}

function averageSampleColor(samples: Uint8Array): OpenTUI.RGBA {
  return OpenTUI.RGBA.fromInts(
    Math.round((samples[0]! + samples[3]! + samples[6]! + samples[9]!) / 4),
    Math.round((samples[1]! + samples[4]! + samples[7]! + samples[10]!) / 4),
    Math.round((samples[2]! + samples[5]! + samples[8]! + samples[11]!) / 4),
    255,
  )
}

function sameViewport(left: MediaViewport, right: MediaViewport): boolean {
  return left.width === right.width
    && left.height === right.height
    && left.drawWidth === right.drawWidth
    && left.drawHeight === right.drawHeight
    && left.maxFps === right.maxFps
    && left.output === right.output
    && left.protocol === right.protocol
}
