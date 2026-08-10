/** @jsxImportSource @opentui/solid */
import { validateMediaUrl } from "media-opencode-core"
import type { TuiKV, TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { Show } from "./solid"
import { useTerminalDimensions } from "@opentui/solid"
import { createMediaController } from "./controller"
import { MediaPanel } from "./panel"
import { parseOptions } from "./options"

const URL_KEY = "media-opencode.url"
const ENABLED_KEY = "media-opencode.enabled"
const MUTED_KEY = "media-opencode.muted"
const LEGACY_URL_KEY = "chad-opencode.url"
const LEGACY_ENABLED_KEY = "chad-opencode.enabled"
const LEGACY_MUTED_KEY = "chad-opencode.muted"

const tui: TuiPlugin = async (api, rawOptions) => {
  if (rawOptions?.enabled === false) return
  const options = parseOptions(rawOptions)
  const persistedUrl = migratedValue(api.kv, URL_KEY, LEGACY_URL_KEY, options.url)
  const persistedEnabled = migratedValue(api.kv, ENABLED_KEY, LEGACY_ENABLED_KEY, Boolean(persistedUrl))
  const persistedMuted = migratedValue(api.kv, MUTED_KEY, LEGACY_MUTED_KEY, options.muted)
  const controller = createMediaController(api, options, {
    url: persistedUrl,
    enabled: persistedEnabled,
    muted: persistedMuted,
  })

  const saveUrl = (value: string) => {
    controller.setUrl(value)
    api.kv.set(URL_KEY, value)
    api.kv.set(ENABLED_KEY, true)
  }
  const stop = () => {
    controller.stop()
    api.kv.set(ENABLED_KEY, false)
  }
  const toggleMute = () => {
    const value = controller.toggleMuted()
    api.kv.set(MUTED_KEY, value)
    api.ui.toast({ variant: "success", title: "Media mode", message: value ? "Video muted" : "Video audio enabled" })
  }

  const promptForUrl = () => {
    const DialogPrompt = api.ui.DialogPrompt
    api.ui.dialog.setSize("medium")
    api.ui.dialog.replace(() => (
      <DialogPrompt
        title="Media mode video"
        description={() => <text fg={api.theme.current.textMuted}>YouTube, livestream, or any yt-dlp-supported URL</text>}
        placeholder="https://www.youtube.com/watch?v=..."
        value={controller.url() ?? ""}
        onConfirm={(input) => {
          try {
            const value = validateMediaUrl(input)
            saveUrl(value)
            api.ui.dialog.clear()
            api.ui.toast({ variant: "success", title: "Media mode", message: "Video will play while the agent works" })
          } catch (cause) {
            api.ui.toast({
              variant: "error",
              title: "Invalid media URL",
              message: cause instanceof Error ? cause.message : String(cause),
            })
          }
        }}
        onCancel={() => api.ui.dialog.clear()}
      />
    ))
  }

  api.keymap.registerLayer({
    commands: [
      {
        name: "media.open",
        title: "Choose media mode video",
        desc: "Play a video while the agent works",
        category: "Media mode",
        namespace: "palette",
        slashName: "media",
        run: promptForUrl,
      },
      {
        name: "media.change",
        title: "Change media mode video",
        desc: "Replace the configured media URL",
        category: "Media mode",
        namespace: "palette",
        slashName: "media-change",
        run: promptForUrl,
      },
      {
        name: "media.stop",
        title: "Stop media mode",
        desc: "Stop embedded video playback",
        category: "Media mode",
        namespace: "palette",
        slashName: "media-stop",
        run() {
          stop()
          api.ui.toast({ variant: "success", title: "Media mode", message: "Playback stopped" })
        },
      },
      {
        name: "media.mute",
        title: "Toggle media mode audio",
        desc: "Mute or unmute embedded video",
        category: "Media mode",
        namespace: "palette",
        slashName: "media-mute",
        run: toggleMute,
      },
    ],
  })

  api.slots.register({
    order: 150,
    slots: {
      sidebar_content(_ctx, props) {
        const dimensions = useTerminalDimensions()
        return (
          <Show when={dimensions().width > 120}>
            <MediaPanel api={api} sessionId={props.session_id} controller={controller} options={options} />
          </Show>
        )
      },
      app_bottom() {
        const dimensions = useTerminalDimensions()
        const sessionId = () => {
          const current = api.route.current
          if (current.name !== "session" || !("params" in current) || !current.params) return null
          return typeof current.params.sessionID === "string" ? current.params.sessionID : null
        }
        const narrowSessionId = () => dimensions().width <= 120 ? sessionId() : null
        return (
          <Show when={narrowSessionId()} keyed>
            {(id: string) => <MediaPanel api={api} sessionId={id} controller={controller} options={options} compact />}
          </Show>
        )
      },
    },
  })

  api.lifecycle.onDispose(() => controller.dispose())
}

const plugin: TuiPluginModule & { id: string } = {
  id: "media-opencode",
  tui,
}

export default plugin

function migratedValue<Value>(kv: TuiKV, key: string, legacyKey: string, fallback: Value): Value {
  const current = kv.get<Value | undefined>(key, undefined)
  if (current !== undefined) return current
  const legacy = kv.get<Value | undefined>(legacyKey, undefined)
  if (legacy === undefined) return fallback
  kv.set(key, legacy)
  return legacy
}
