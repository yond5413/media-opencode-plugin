import { existsSync } from "node:fs"
import { posix, win32 } from "node:path"

interface ResolveOpenCodeOptions {
  platform?: NodeJS.Platform
  execPath?: string
  searchPath?: string
  explicit?: string
  exists?: (path: string) => boolean
}

export function resolveOpenCodeExecutable(options: ResolveOpenCodeOptions = {}): string {
  const platform = options.platform ?? process.platform
  const paths = platform === "win32" ? win32 : posix
  const executable = platform === "win32" ? "opencode.exe" : "opencode"
  const explicit = options.explicit ?? process.env.OPENCODE_BIN
  if (explicit?.trim()) return explicit

  const roots = [
    paths.dirname(options.execPath ?? process.execPath),
    ...(options.searchPath ?? process.env.PATH ?? "").split(platform === "win32" ? ";" : ":"),
  ]
  const exists = options.exists ?? existsSync
  for (const value of roots) {
    const root = value.trim().replace(/^"(.*)"$/, "$1")
    if (!root) continue
    const candidates = [
      paths.resolve(root, executable),
      paths.resolve(root, "node_modules", "opencode-ai", "bin", executable),
    ]
    for (const candidate of candidates) {
      if (exists(candidate)) return candidate
    }
  }
  return executable
}
