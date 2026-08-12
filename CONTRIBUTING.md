# Contributing

Contributions are welcome. Keep changes focused, tested, and compatible with the package boundary between the generic media core and the OpenCode plugin.

## Setup

Requirements:

- Bun 1.3 or newer
- Node 22.18 or newer for the PTY smoke harness
- OpenCode 1.18 or newer for TUI integration work
- libmpv for native smoke tests

```sh
git clone https://github.com/yond5413/media-opencode-plugin.git
cd media-opencode
bun install
bun run check
```

## Repository Rules

- Keep `packages/core` independent of OpenCode, Solid, and OpenTUI.
- Do not move native libmpv calls onto the TUI thread.
- Preserve bounded frame ownership between the worker and session.
- Never invoke yt-dlp or media URLs through a shell.
- Validate untrusted URLs and header values before native playback.
- Prefer one framebuffer update over per-cell component creation.
- Add regression tests for resolver, lifecycle, cancellation, and frame changes.

## Verification

Run unit tests and strict type checking:

```sh
bun run check
```

Run native resolution and decoding:

```sh
bun run smoke -- "https://www.youtube.com/watch?v=jNQXAC9IVRw"
```

Run the actual OpenCode interaction flow:

```sh
bun run tui-smoke
```

The TUI smoke invokes a configured model and a public media endpoint. Do not run it in offline unit-test jobs.

## Pull Requests

- Explain the user-visible behavior and failure mode being addressed.
- Include tests or state why automated coverage is not practical.
- Include native or TUI smoke evidence for playback-path changes.
- Do not commit downloaded yt-dlp or libmpv binaries.
- Keep unrelated formatting and refactors out of the change.

By contributing, you agree that your contribution is licensed under GPL-3.0-only.
