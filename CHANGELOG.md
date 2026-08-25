# Changelog

All notable changes will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added

- Initial `media-opencode` plugin and `media-opencode-core` package identity.
- Generic Bun media core with direct-media bypass, verified yt-dlp bootstrap, and resolution.
- Worker-isolated libmpv software decoding with bounded frame buffers.
- Adaptive Kitty/Sixel rendering when host APIs permit it, plus a version-gated synchronized adaptive 256-color Sixel bridge for stock OpenCode 1.18 on Windows Terminal 1.22 or newer, a bounded 216-color encoding fallback, and a safe aspect-correct true-color quadrant fallback.
- Dynamic decoder resizing without media re-resolution.
- Plugin-scoped background pre-resolution and in-memory caching.
- OpenCode busy/idle playback lifecycle with VOD pause and live-edge refresh behavior.
- `/media`, `/media-change`, `/media-mute`, and `/media-stop` commands.
- Wide sidebar and narrow bottom-panel placements.
- Unit, native smoke, and real OpenCode PTY smoke coverage.

### Fixed

- Avoid stalled yt-dlp extraction on unusable Windows IPv6 routes, allow up to 60 seconds for webpage extraction, and report actionable timeout recovery guidance.
- Resolve current yt-dlp video/audio pairs in libmpv and replace stale legacy managed yt-dlp caches with a verified current binary.
- Find the real OpenCode executable behind Windows npm and NVM shims in PTY smoke tests, and replace the retired direct-media fixture.

[0.1.0]: https://github.com/yond5413/media-opencode-plugin/releases/tag/v0.1.0
