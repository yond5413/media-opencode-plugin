# media-opencode

Embedded busy-state media for the OpenCode terminal UI. It renders yt-dlp-supported video inside OpenCode while the current agent session is working, without opening an external player. The adaptive renderer uses Kitty graphics or Sixel when both OpenTUI and the terminal support native pixels, and otherwise falls back to safe aspect-correct true-color quadrants. OpenCode 1.18's bundled OpenTUI 0.4.5 uses the quadrant fallback; OpenTUI 0.5.1 or newer can use native pixels.

## Requirements

- OpenCode 1.18 or newer
- Bun 1.3 or newer
- libmpv client API 2

After the package is published, install it with:

```sh
opencode plugin media-opencode --global
```

The panel and command group use the **Media mode** label. Use `/media` to choose or retry a URL, `/media-change` to replace it, `/media-mute` to toggle audio, and `/media-stop` to stop playback. Playback starts muted by default, pauses video-on-demand while idle, and refreshes live media after idle.

See the [project README](https://github.com/yond5413/media-opencode-plugin#readme) for libmpv setup, source installation, configuration options, behavior, and security details.

This community project is not affiliated with or endorsed by the OpenCode team.

## License

GPL-3.0-only. See the project [LICENSE](https://github.com/yond5413/media-opencode-plugin/blob/main/LICENSE).
