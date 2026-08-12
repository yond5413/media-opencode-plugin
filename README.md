# media-opencode

Embedded media for the OpenCode terminal UI. Give it a YouTube link, livestream, direct media URL, or another yt-dlp-supported URL and it renders inside OpenCode while the agent works.

`media-opencode` does not open an external player window. It resolves media with yt-dlp when needed, decodes frames through libmpv in a Bun worker, and adapts its OpenTUI output to the terminal's graphics capabilities.

> [!IMPORTANT]
> This project is community-built and is not affiliated with or endorsed by the OpenCode team.

## Features

- Automatically uses OpenTUI-native Kitty graphics or Sixel when the host exposes native pixel graphics.
- Bridges stock OpenCode 1.18 to synchronized Sixel in direct Windows Terminal sessions, with strict positioning, occlusion, and cleanup guards.
- Falls back to safe, aspect-correct true-color quadrant rendering when pixel graphics are unavailable or any guard fails.
- Renders in OpenCode's right sidebar on wide terminals and moves to a compact bottom panel at 120 columns or narrower.
- Recomputes the pixel and cell viewport on terminal resize without resolving the media URL again.
- Pre-resolves configured media in the background and keeps resolved sources in a plugin-scoped in-memory cache.
- Plays only while the current session is `busy` or retrying, pauses video-on-demand while idle, and refreshes live media after an idle transition.
- Bypasses yt-dlp for direct HTTP or HTTPS media files and HLS or DASH manifest URLs.
- Starts muted and exposes slash commands for URL, audio, and stop controls.
- Downloads the official standalone yt-dlp binary on first use and verifies its GitHub SHA-256 digest.
- Runs libmpv in an isolated worker with bounded frame buffers and timed cleanup.

## Requirements

- [OpenCode](https://opencode.ai/) `>=1.18.0`
- [Bun](https://bun.sh/) `>=1.3.0`
- libmpv client API 2
- A true-color terminal for block output; Kitty graphics or Sixel is optional

yt-dlp does not need to be installed manually. The core looks for `MEDIA_OPENCODE_YTDLP`, then `PATH`, then its verified local cache.

### Install libmpv

Windows requires an mpv development build containing `libmpv-2.dll`. Set its full path if it is not in a discovered location:

```powershell
$env:MEDIA_OPENCODE_LIBMPV = "C:\path\to\libmpv-2.dll"
```

macOS:

```sh
brew install mpv
```

Debian or Ubuntu:

```sh
sudo apt install libmpv2
```

Other Linux distributions should install their libmpv runtime package or set `MEDIA_OPENCODE_LIBMPV` to the shared library.

## Source Install

The packages are not published to npm yet. Install from source:

```sh
git clone https://github.com/yond5413/media-opencode-plugin.git
cd media-opencode
bun install
```

Add the TUI module to `~/.config/opencode/tui.json`, using an absolute path:

```json
{
  "$schema": "https://opencode.ai/tui.json",
  "plugin": [
    "/absolute/path/to/media-opencode/packages/plugin/src/tui.tsx"
  ]
}
```

Restart OpenCode. Once the npm package is released, the intended install command is:

```sh
opencode plugin media-opencode --global
```

## Usage

OpenCode labels the panel and command group **Media mode**. Run these commands:

| Command | Action |
| --- | --- |
| `/media` | Choose or retry a media URL and enable playback |
| `/media-change` | Replace the configured URL |
| `/media-mute` | Toggle audio |
| `/media-stop` | Stop playback without forgetting the URL |

The user-entered webpage URL, enabled state, and mute state persist in OpenCode's KV store. Re-running `/media` with the same URL reuses an active resolution; otherwise it forces a fresh resolution and playback session.

Resolved signed stream URLs and request headers are never persisted. They remain only in the current plugin instance's memory. When media is enabled, a full OpenCode restart performs one fresh background resolution of the persisted webpage URL and starts with a new in-memory cache.

## Rendering And Lifecycle

In `auto` mode, the renderer prefers Kitty graphics and then Sixel when the host OpenTUI runtime exports its native-image APIs. It derives the image footprint from the terminal's reported physical pixel resolution and cell grid, so media keeps the correct aspect ratio instead of assuming a fixed cell size. OpenTUI 0.5.1 or newer uses that native path.

OpenCode 1.18's bundled OpenTUI 0.4.5 does not expose native-image APIs. In a direct Windows Terminal session, the plugin can instead encode the existing RGB0 frame with a sampled adaptive 256-color palette and submit each synchronized Sixel frame through serialized native writes. Palettes are held across nearby frames and refreshed after material scene changes; palette or payload failures select the bounded 216-color cube for the remainder of that playback session. This guarded bridge requires synchronized-output support, physical pixel resolution, alternate-screen mode, no terminal multiplexer, no conflicting graphics or protocol override, a fully visible surface, and ownership of every covered cell. Sixel support must be reported by OpenTUI, returned by a direct terminal probe, or confirmed from the active Windows Terminal process at version 1.22 or newer. It keeps a stable quadrant frame beneath the image, pauses Sixel behind dialogs and OpenTUI debug overlays, repaints stale cells before moving or stopping, and falls back after detection, encoding, reported output, placement, or lifecycle failures. Reported writer errors also trigger best-effort terminal-state recovery; OpenTUI 0.4.5's void native writer cannot expose errors it suppresses internally. Automatic bridge output is capped proportionally at 480x270 and 6 FPS; `graphics: "pixels"` raises that ceiling to 640x360 and 8 FPS.

Terminal and panel resizes update the active decoder and redraw dimensions dynamically; they do not run yt-dlp again. The configured webpage URL is pre-resolved while idle and held in a plugin-scoped in-memory cache of up to three entries. Direct media paths such as MP4, WebM, HLS, and DASH bypass yt-dlp entirely.

Video-on-demand remains loaded and paused while the agent is idle, then resumes from the same playback session. A live playback session is stopped and its cached resolution is discarded on idle, so the next busy transition resolves a fresh live edge.

## Configuration

Plugin entries may include options:

```json
{
  "$schema": "https://opencode.ai/tui.json",
  "plugin": [
    [
      "/absolute/path/to/media-opencode/packages/plugin/src/tui.tsx",
      {
        "url": "https://www.youtube.com/watch?v=...",
        "muted": true,
        "graphics": "auto",
        "maxRows": 28,
        "maxFps": 15,
        "ytDlpPath": "/custom/path/to/yt-dlp",
        "libMpvPath": "/custom/path/to/libmpv"
      }
    ]
  ]
}
```

| Option | Default | Notes |
| --- | --- | --- |
| `url` | none | Initial HTTP or HTTPS media URL |
| `muted` | `true` | Initial audio state before persisted state is available |
| `graphics` | `auto` | `auto` selects guarded Kitty/Sixel output when supported, `pixels` prefers pixel output with a higher ceiling, and `blocks` forces the adaptive quadrant fallback |
| `maxRows` | `28` | Maximum video height in terminal rows, clamped to `6..40`; the compact panel caps this at 16 |
| `maxFps` | `15` | Decode and render rate, clamped to `1..24` |
| `ytDlpPath` | discovered | Explicit yt-dlp executable |
| `libMpvPath` | discovered | Explicit libmpv shared library |

Equivalent production environment variables are `MEDIA_OPENCODE_YTDLP` and `MEDIA_OPENCODE_LIBMPV`.

## Architecture

This Bun workspace publishes two independent surfaces:

- `media-opencode-core`: URL validation, direct-media detection, verified yt-dlp bootstrap, media resolution, libmpv FFI, worker playback, and bounded RGBA frames.
- `media-opencode`: OpenCode TUI slots, commands, busy/idle lifecycle, persisted user settings, in-memory resolution cache, and adaptive framebuffer rendering.

The core has no OpenCode, Solid, or OpenTUI dependency. Terminal applications can consume it independently.

## Development

```sh
bun install
bun run check
```

Core native smoke test:

```sh
bun run smoke -- "https://www.youtube.com/watch?v=jNQXAC9IVRw"
```

Real OpenCode TUI smoke test:

```sh
bun run tui-smoke
```

Exercise webpage extraction through yt-dlp in the same TUI flow:

```sh
bun run tui-smoke:ytdlp
```

The default PTY smoke forces block output because its headless terminal does not display Sixel. On Windows Terminal 1.22 or newer, exercise the stock-OpenCode Sixel bridge with an emulated synchronized-output reply:

```powershell
$env:MEDIA_TEST_SIXEL = "1"
bun run tui-smoke
```

The default TUI smoke test uses Node 22.18+, a Windows/Linux/macOS PTY, a public direct-MP4 fixture, and the configured OpenCode model. It verifies the URL dialog, wide sidebar, narrow fallback, decoded frame, idle pause, mute toggles, stop command, and cleanup. `tui-smoke:ytdlp` runs the same flow with a public YouTube fixture and allows for the resolver's 60-second extraction deadline. Pass a different OpenCode working directory as the first argument or set `MEDIA_TEST_CWD`. Override either fixture with `MEDIA_TEST_URL`, `MEDIA_TEST_TITLE`, and `MEDIA_TEST_PROMPT`; use `OPENCODE_BIN` to select the OpenCode executable.

See [CONTRIBUTING.md](CONTRIBUTING.md) for repository conventions.

## Security And Privacy

- User-entered webpage URLs are passed to yt-dlp when resolution is required and resolved media is requested from its host.
- Direct HTTP or HTTPS media paths bypass yt-dlp and are passed to libmpv.
- The bootstrap downloads only a platform-specific asset from the latest official yt-dlp GitHub release and requires a matching SHA-256 digest.
- Commands use argument arrays, not a shell.
- Resolver-produced signed stream URLs and request headers are never persisted by this project.
- Only the user-entered webpage URL and playback preferences are stored by OpenCode.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 media-opencode contributors.

This project is licensed under the [GNU General Public License v3.0 only](LICENSE). `@lib/sixel` is 0BSD, `gifenc` is MIT, and libmpv and yt-dlp remain governed by their respective licenses.
