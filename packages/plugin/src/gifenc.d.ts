export interface QuantizeOptions {
  format?: "rgb565" | "rgb444" | "rgba4444"
}

export function quantize(
  rgba: Uint8Array | Uint8ClampedArray,
  maxColors: number,
  options?: QuantizeOptions,
): number[][]
