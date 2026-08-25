export interface PlaybackHttpHeaders {
  referer?: string
  origin?: string
  userAgent?: string
}

export interface PlaybackSource {
  url: string
  audioUrl?: string
  httpHeaders?: PlaybackHttpHeaders
}

export type MpvNetworkOption = readonly [name: string, value: string]

export function validatePlaybackSource(source: PlaybackSource): PlaybackSource {
  assertMediaUrl("stream URL", source.url)
  if (source.audioUrl !== undefined) assertMediaUrl("audio stream URL", source.audioUrl)

  const headers = source.httpHeaders
  if (headers?.userAgent !== undefined) assertHeaderValue("User-Agent", headers.userAgent)
  if (headers?.referer !== undefined) {
    assertHeaderValue("Referer", headers.referer)
    assertHttpUrl("Referer", headers.referer)
  }
  if (headers?.origin !== undefined) {
    assertHeaderValue("Origin", headers.origin)
    const origin = assertHttpUrl("Origin", headers.origin)
    if (origin.origin !== headers.origin.replace(/\/$/, "") || headers.origin.includes(",")) {
      throw new Error("Origin must be a single HTTP origin")
    }
  }
  return source
}

function assertMediaUrl(name: string, value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    throw new Error(`${name} is invalid`, { cause })
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${name} must use HTTP or HTTPS`)
  }
}

export function mpvNetworkOptions(headers: PlaybackHttpHeaders | undefined): MpvNetworkOption[] {
  if (!headers) return []
  if (headers.userAgent !== undefined) assertHeaderValue("User-Agent", headers.userAgent)
  if (headers.referer !== undefined) assertHeaderValue("Referer", headers.referer)
  if (headers.origin !== undefined) assertHeaderValue("Origin", headers.origin)
  const output: MpvNetworkOption[] = []
  if (headers.userAgent) output.push(["user-agent", headers.userAgent])
  if (headers.referer) output.push(["referrer", headers.referer])
  if (headers.origin) output.push(["http-header-fields", `Origin: ${headers.origin}`])
  return output
}

function assertHeaderValue(name: string, value: string): void {
  if (!value || /[\0\r\n]/.test(value)) throw new Error(`${name} contains invalid characters`)
}

function assertHttpUrl(name: string, value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    throw new Error(`${name} is not a valid URL`, { cause })
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${name} must use HTTP or HTTPS`)
  return url
}
