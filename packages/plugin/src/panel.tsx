/** @jsxImportSource @opentui/solid */
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { Show, createEffect, onCleanup } from "./solid"
import type { MediaController, MediaView } from "./controller"
import type { MediaOptions } from "./options"
import { MediaSurface } from "./video-frame"

interface MediaPanelProps {
  api: TuiPluginApi
  sessionId: string
  controller: MediaController
  options: MediaOptions
  compact?: boolean
}

export function MediaPanel(props: MediaPanelProps) {
  let view: MediaView | null = null
  let attachedSessionId: string | null = null

  createEffect(() => {
    const sessionId = props.sessionId
    if (sessionId === attachedSessionId) return
    view?.dispose()
    view = props.controller.attachView(sessionId)
    attachedSessionId = sessionId
  })

  onCleanup(() => view?.dispose())

  const status = () => {
    if (!props.controller.enabled() || !props.controller.url()) return "run /media to choose a video"
    if (props.controller.phase() === "error") return props.controller.error() ?? props.controller.warning() ?? "playback failed"
    if (!props.controller.busy()) return "waiting for the agent"
    if (props.controller.phase() === "resolving") return "resolving media..."
    if (props.controller.phase() === "loading") return "starting video..."
    if (props.controller.phase() === "paused") return "paused"
    return "preparing video..."
  }

  const content = () => (
    <box flexDirection="column" width="100%" gap={1} alignItems="center">
      <box flexDirection="row" width="100%" justifyContent="space-between">
        <text fg={props.api.theme.current.primary}>
          <b>media mode</b>
        </text>
        <text fg={props.api.theme.current.textMuted}>{props.controller.muted() ? "muted" : "audio"}</text>
      </box>
      <Show when={props.controller.media()}>
        {(value) => <text width="100%" fg={props.api.theme.current.textMuted}>{truncate(value().title, 35)}</text>}
      </Show>
      <Show
        when={props.controller.busy() && (props.controller.session() || props.controller.phase() !== "error") ? props.controller.media() : null}
        fallback={<text width="100%" fg={props.controller.phase() === "error" ? props.api.theme.current.error : props.api.theme.current.textMuted}>{status()}</text>}
      >
        {(value) => (
          <MediaSurface
            media={value()}
            session={props.controller.session}
            graphics={props.options.graphics}
            maxRows={props.compact ? Math.min(16, props.options.maxRows) : props.options.maxRows}
            maxFps={props.options.maxFps}
            onViewport={(next) => view?.setViewport(next)}
          />
        )}
      </Show>
      <Show when={props.controller.session() ? props.controller.error() : null}>
        {(value) => <text width="100%" fg={props.api.theme.current.error}>{value()}</text>}
      </Show>
    </box>
  )

  return props.compact ? (
    <Show when={props.controller.busy()}>
      <box paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1} backgroundColor={props.api.theme.current.backgroundPanel}>
        {content()}
      </box>
    </Show>
  ) : content()
}

function truncate(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`
}
