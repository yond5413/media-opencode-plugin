export interface SixelImageConfig {
  image: Uint8Array
  width: number
  height: number
  palette: [number, number, number][]
  write: (chunk: Uint8Array) => void
  transparentIndex?: number
  stride?: number
  offset?: number
}

export function encodeSixelImage(config: SixelImageConfig): void
