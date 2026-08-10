import type { PluginOptions } from "@opencode-ai/plugin"

export type GraphicsMode = "auto" | "pixels" | "blocks"

export interface MediaOptions {
  url: string | null
  muted: boolean
  maxRows: number
  maxFps: number
  graphics: GraphicsMode
  ytDlpPath?: string
  libMpvPath?: string
}

export interface CellSurface {
  width: number
  height: number
}

export function parseOptions(options: PluginOptions | undefined): MediaOptions {
  const url = stringOption(options?.url)
  const ytDlpPath = stringOption(options?.ytDlpPath)
  const libMpvPath = stringOption(options?.libMpvPath)
  return {
    url,
    muted: typeof options?.muted === "boolean" ? options.muted : true,
    maxRows: integerOption(options?.maxRows, 28, 6, 40),
    maxFps: integerOption(options?.maxFps, 15, 1, 24),
    graphics: graphicsOption(options?.graphics),
    ...(ytDlpPath ? { ytDlpPath } : {}),
    ...(libMpvPath ? { libMpvPath } : {}),
  }
}

export function isAgentActive(status: string | undefined): boolean {
  return status === "busy" || status === "retry"
}

export function fitCellSurface(
  sourceWidth: number | null,
  sourceHeight: number | null,
  availableColumns: number,
  maxRows: number,
  cellAspect = 0.5,
): CellSurface {
  const ratio = sourceWidth && sourceHeight ? sourceHeight / sourceWidth : 9 / 16
  const maximumWidth = Math.max(2, Math.floor(availableColumns))
  const maximumHeight = Math.max(1, Math.floor(maxRows))
  const normalizedCellAspect = Math.max(0.1, Math.min(2, cellAspect))
  const projectedHeight = Math.max(1, Math.round(maximumWidth * normalizedCellAspect * ratio))
  const width = projectedHeight <= maximumHeight
    ? maximumWidth
    : Math.max(2, Math.floor(maximumHeight / (normalizedCellAspect * ratio)))
  const height = Math.max(1, Math.min(maximumHeight, Math.round(width * normalizedCellAspect * ratio)))
  return { width, height }
}

function stringOption(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function integerOption(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(minimum, Math.min(maximum, Math.round(value)))
}

function graphicsOption(value: unknown): GraphicsMode {
  return value === "pixels" || value === "blocks" ? value : "auto"
}
