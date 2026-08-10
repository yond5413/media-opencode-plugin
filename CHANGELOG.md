# Changelog

All notable changes will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added

- Initial `media-opencode` plugin and `media-opencode-core` package identity.
- Generic Bun media core with direct-media bypass, verified yt-dlp bootstrap, and resolution.
- Worker-isolated libmpv software decoding with bounded frame buffers.
- Adaptive Kitty/Sixel rendering when host APIs and terminal capabilities permit it, with a safe aspect-correct true-color quadrant fallback for OpenCode 1.18.
- Dynamic decoder resizing without media re-resolution.
- Plugin-scoped background pre-resolution and in-memory caching.
- OpenCode busy/idle playback lifecycle with VOD pause and live-edge refresh behavior.
- `/media`, `/media-change`, `/media-mute`, and `/media-stop` commands.
- Wide sidebar and narrow bottom-panel placements.
- Unit, native smoke, and real OpenCode PTY smoke coverage.

[0.1.0]: https://github.com/yond5413/media-opencode-plugin/releases/tag/v0.1.0
