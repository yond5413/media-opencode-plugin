# Security Policy

## Supported Versions

Until the first stable release, security fixes are made on the latest `main` branch and latest `0.x` release only.

## Reporting A Vulnerability

Use GitHub's private vulnerability reporting for `yond5413/media-opencode`. Do not open a public issue for an unpatched vulnerability.

Include:

- Affected version or commit
- Operating system and architecture
- Reproduction steps
- Impact and attacker-controlled inputs
- Any proposed mitigation

Avoid including credentials, signed media URLs, cookies, or private stream headers.

## Security Boundaries

- User media URLs are untrusted input.
- yt-dlp output is untrusted and is parsed before use.
- Stream URLs are limited to HTTP and HTTPS.
- Header values reject NUL, carriage return, and newline injection.
- yt-dlp runs without a shell and with user configuration disabled.
- Downloaded yt-dlp binaries require the SHA-256 digest published by GitHub for the official release asset.
- libmpv runs in a worker, but it still parses untrusted remote media using native code. Keep mpv current.
