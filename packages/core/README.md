# media-opencode-core

Bun media resolution and headless libmpv playback for terminal applications. It provides the OpenCode-independent engine used by [`media-opencode`](https://github.com/yond5413/media-opencode-plugin).

## Features

- Resolves yt-dlp-supported HTTP and HTTPS media URLs without invoking a shell.
- Downloads the official standalone yt-dlp binary when needed and verifies its SHA-256 digest.
- Runs libmpv software decoding in an isolated Bun worker.
- Exposes bounded RGBA frames and true-color terminal half-block conversion.
- Supports pause, seek, mute, volume, resize, and timed teardown controls.

## Requirements

- Bun 1.3 or newer
- libmpv client API 2

```sh
bun add media-opencode-core
```

The package exports TypeScript source for Bun consumers. See the [project README](https://github.com/yond5413/media-opencode-plugin#readme) for platform setup, API architecture, security details, and native smoke-test instructions.

## License

GPL-3.0-only. See the project [LICENSE](https://github.com/yond5413/media-opencode-plugin/blob/main/LICENSE).
