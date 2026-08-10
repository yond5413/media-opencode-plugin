import type { PlaybackFrame } from "./playback/protocol"

export interface HalfBlockFrame {
  width: number
  height: number
  foreground: Uint8Array
  background: Uint8Array
}

export function frameToHalfBlocks(frame: PlaybackFrame): HalfBlockFrame {
  if (frame.format !== "rgb0") throw new Error(`unsupported frame format: ${frame.format}`)
  if (frame.width < 1 || frame.height < 1 || frame.stride < frame.width * 4) throw new Error("playback frame dimensions are invalid")
  const required = frame.offset + frame.stride * frame.height
  if (frame.offset < 0 || required > frame.buffer.byteLength) throw new Error("playback frame buffer is truncated")

  const pixels = new Uint8Array(frame.buffer)
  const height = Math.ceil(frame.height / 2)
  const foreground = new Uint8Array(frame.width * height * 4)
  const background = new Uint8Array(frame.width * height * 4)
  for (let row = 0; row < height; row++) {
    const top = row * 2
    const bottom = Math.min(top + 1, frame.height - 1)
    for (let column = 0; column < frame.width; column++) {
      const target = (row * frame.width + column) * 4
      copyPixel(pixels, frame.offset + top * frame.stride + column * 4, foreground, target)
      copyPixel(pixels, frame.offset + bottom * frame.stride + column * 4, background, target)
    }
  }
  return { width: frame.width, height, foreground, background }
}

function copyPixel(source: Uint8Array, sourceOffset: number, target: Uint8Array, targetOffset: number): void {
  target[targetOffset] = source[sourceOffset]!
  target[targetOffset + 1] = source[sourceOffset + 1]!
  target[targetOffset + 2] = source[sourceOffset + 2]!
  target[targetOffset + 3] = 255
}
