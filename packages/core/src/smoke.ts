import { findLibMpv, libMpvInstallHint } from "./binary"
import { frameToHalfBlocks } from "./frame"
import { LibMpvSession } from "./playback/session"
import { resolveMedia } from "./resolver"

const input = Bun.argv[2]
if (!input) {
  console.error("Usage: bun run smoke -- <media-url>")
  process.exit(1)
}

const dllPath = findLibMpv()
if (!dllPath) throw new Error(libMpvInstallHint())

const media = await resolveMedia(input)
const width = 32
const sourceHeight = media.width && media.height ? Math.round(width * media.height / media.width) : 18
const height = Math.max(2, Math.min(56, sourceHeight + sourceHeight % 2))
const session = new LibMpvSession({
  dllPath,
  source: media.source,
  width,
  height,
  maxFps: 10,
  muted: true,
})

try {
  const output = await new Promise<{ title: string; width: number; height: number; firstPixel: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for a decoded frame")), 20_000)
    session.onState((state) => console.error(`[smoke] ${state.status} ${state.positionSeconds.toFixed(2)}s`))
    session.onWarning((message) => console.error(`[smoke] warning: ${message}`))
    session.onFailure((error) => reject(error))
    session.onEnded((_natural, error) => reject(new Error(error ?? "playback ended before producing a frame")))
    session.onFrame((frame) => {
      clearTimeout(timer)
      const blocks = frameToHalfBlocks(frame)
      resolve({
        title: media.title,
        width: blocks.width,
        height: blocks.height,
        firstPixel: blocks.foreground.length >= 3
          ? `#${Array.from(blocks.foreground.subarray(0, 3), (value) => value.toString(16).padStart(2, "0")).join("")}`
          : "unknown",
      })
    })
  })
  console.log(JSON.stringify(output, null, 2))
} finally {
  await session.stop()
}
