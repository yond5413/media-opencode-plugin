import type { PlaybackSource } from "./source"

export type PlaybackStatus = "loading" | "playing" | "paused" | "ended" | "stopping" | "stopped" | "error"

export interface PlaybackSnapshot {
  status: PlaybackStatus
  positionSeconds: number
  durationSeconds: number | null
  paused: boolean
  buffering: boolean
  volume: number
  muted: boolean
}

export interface PlaybackFrame {
  id: number
  generation: number
  width: number
  height: number
  stride: number
  offset: number
  format: "rgb0"
  buffer: ArrayBuffer
}

export interface StartPlaybackMessage {
  type: "start"
  dllPath: string
  source: PlaybackSource
  width: number
  height: number
  maxFps: number
  startSeconds?: number
  muted: boolean
  volume: number
  loop: boolean
}

export type PlaybackWorkerRequest =
  | StartPlaybackMessage
  | { type: "command"; args: string[] }
  | { type: "resize"; width: number; height: number; maxFps: number }
  | { type: "release"; id: number; generation: number; buffer: ArrayBuffer }
  | { type: "stop" }

export type PlaybackWorkerEvent =
  | ({ type: "frame" } & PlaybackFrame)
  | { type: "ready" }
  | { type: "property"; name: string; value: string | number | boolean | null }
  | { type: "ended"; natural: boolean; error?: string }
  | { type: "warning"; message: string }
  | { type: "failure"; message: string }
  | { type: "stopped"; clean: boolean; error?: string }
