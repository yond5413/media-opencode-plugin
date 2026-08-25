import { describe, expect, test } from "bun:test"
import { resolveOpenCodeExecutable } from "./resolve-opencode"

describe("resolveOpenCodeExecutable", () => {
  test("finds the real Windows binary behind an npm or NVM shim", () => {
    const installed = "C:\\Users\\dev\\nvm\\v22\\node_modules\\opencode-ai\\bin\\opencode.exe"
    const files = new Set([
      "C:\\Users\\dev\\nvm\\v22\\opencode",
      installed,
    ])

    expect(resolveOpenCodeExecutable({
      platform: "win32",
      execPath: "C:\\nvm4w\\nodejs\\node.exe",
      searchPath: "C:\\Windows;C:\\Users\\dev\\nvm\\v22",
      exists: (path) => files.has(path),
    })).toBe(installed)
  })

  test("honors an explicit executable override", () => {
    expect(resolveOpenCodeExecutable({
      explicit: "D:\\tools\\opencode-custom.exe",
      exists: () => false,
    })).toBe("D:\\tools\\opencode-custom.exe")
  })

  test("falls back to the platform executable name", () => {
    expect(resolveOpenCodeExecutable({
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      searchPath: "",
      exists: () => false,
    })).toBe("opencode.exe")
  })
})
