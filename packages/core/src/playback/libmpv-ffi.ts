import { CString, dlopen, ptr, type Pointer } from "bun:ffi"

export const MPV_RENDER_PARAM = {
  INVALID: 0,
  API_TYPE: 1,
  SKIP_RENDERING: 13,
  SW_SIZE: 17,
  SW_FORMAT: 18,
  SW_STRIDE: 19,
  SW_POINTER: 20,
} as const

export const MPV_RENDER_UPDATE_FRAME = 1n

export const MPV_FORMAT = {
  NONE: 0,
  STRING: 1,
  OSD_STRING: 2,
  FLAG: 3,
  INT64: 4,
  DOUBLE: 5,
} as const

export const MPV_EVENT = {
  NONE: 0,
  SHUTDOWN: 1,
  LOG_MESSAGE: 2,
  COMMAND_REPLY: 5,
  END_FILE: 7,
  FILE_LOADED: 8,
  PROPERTY_CHANGE: 22,
  QUEUE_OVERFLOW: 24,
} as const

export const MPV_END_FILE_REASON = {
  EOF: 0,
  STOP: 2,
  QUIT: 3,
  ERROR: 4,
  REDIRECT: 5,
} as const

const MPV_VERSION_RETURN: "u32" | "u64" = process.platform === "win32" ? "u32" : "u64"

export const MPV_SYMBOLS = {
  mpv_client_api_version: { args: [], returns: MPV_VERSION_RETURN },
  mpv_error_string: { args: ["i32"], returns: "ptr" },
  mpv_create: { args: [], returns: "ptr" },
  mpv_initialize: { args: ["ptr"], returns: "i32" },
  mpv_request_log_messages: { args: ["ptr", "ptr"], returns: "i32" },
  mpv_set_option_string: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  mpv_command_async: { args: ["ptr", "u64", "ptr"], returns: "i32" },
  mpv_observe_property: { args: ["ptr", "u64", "ptr", "i32"], returns: "i32" },
  mpv_wait_event: { args: ["ptr", "f64"], returns: "ptr" },
  mpv_render_context_create: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  mpv_render_context_update: { args: ["ptr"], returns: "u64" },
  mpv_render_context_render: { args: ["ptr", "ptr"], returns: "i32" },
  mpv_render_context_free: { args: ["ptr"], returns: "void" },
  mpv_destroy: { args: ["ptr"], returns: "void" },
  mpv_terminate_destroy: { args: ["ptr"], returns: "void" },
} as const

export function loadLibMpv(dllPath: string) {
  return dlopen(dllPath, MPV_SYMBOLS)
}

export type LibMpvLibrary = ReturnType<typeof loadLibMpv>
export type LibMpvSymbols = LibMpvLibrary["symbols"]

const encoder = new TextEncoder()

export function cString(value: string): Uint8Array {
  if (value.includes("\0")) throw new TypeError("C string contains NUL")
  const encoded = encoder.encode(value)
  const result = new Uint8Array(encoded.byteLength + 1)
  result.set(encoded)
  return result
}

export function cStringVector(values: readonly string[]): { strings: Uint8Array[]; pointers: BigUint64Array } {
  const strings = values.map(cString)
  const pointers = new BigUint64Array(strings.length + 1)
  for (let index = 0; index < strings.length; index++) pointers[index] = BigInt(ptr(strings[index]!))
  return { strings, pointers }
}

export function packRenderParams(entries: ReadonlyArray<readonly [type: number, data: Pointer]>): BigUint64Array {
  const storage = new BigUint64Array((entries.length + 1) * 2)
  const view = new DataView(storage.buffer)
  for (let index = 0; index < entries.length; index++) {
    const [type, data] = entries[index]!
    const offset = index * 16
    view.setInt32(offset, type, true)
    view.setBigUint64(offset + 8, BigInt(data), true)
  }
  return storage
}

export function pointerFromWord(value: bigint): Pointer {
  const number = Number(value)
  if (value === 0n || !Number.isSafeInteger(number) || BigInt(number) !== value) {
    throw new Error(`invalid native pointer: ${value}`)
  }
  return number as Pointer
}

export function mpvError(symbols: LibMpvSymbols, operation: string, status: number): Error {
  const messagePointer = symbols.mpv_error_string(status)
  const message = messagePointer ? String(new CString(messagePointer)) : `error ${status}`
  return new Error(`${operation}: ${message} (${status})`)
}

export function assertMpv(symbols: LibMpvSymbols, operation: string, status: number): void {
  if (status < 0) throw mpvError(symbols, operation, status)
}
