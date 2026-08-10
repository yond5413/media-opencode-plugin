import type { PlaybackSource } from "./playback/source"

export interface ResolvedMedia {
  id?: string
  title: string
  webpageUrl: string
  extractor?: string
  durationSeconds: number | null
  width: number | null
  height: number | null
  live: boolean
  resolvedAt: number
  source: PlaybackSource
}

export function validateMediaUrl(input: string): string {
  const value = input.trim()
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    throw new Error("media URL is invalid", { cause })
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("media URL must use HTTP or HTTPS")
  }
  return url.href
}
