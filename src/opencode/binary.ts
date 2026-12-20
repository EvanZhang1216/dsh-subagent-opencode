/**
 * OpenCode executable resolution (Strategy A: zero bundled binaries).
 * Resolution order:
 * 1. Explicit `config.executablePath`
 * 2. System `PATH` (`opencode` / `opencode.exe` / `opencode.cmd` on Windows)
 */

import fs from 'node:fs'
import path from 'node:path'

export class OpenCodeBinaryNotFoundError extends Error {
  readonly code = 'OPENCODE_BINARY_NOT_FOUND'

  constructor(checkedPath?: string) {
    const detail = checkedPath
      ? `Configured executablePath "${checkedPath}" does not exist or is not executable.`
      : 'Could not find "opencode" on PATH.'
    super(
      `dsh-subagent-opencode: ${detail} `
      + 'Install OpenCode (e.g. `curl -fsSL https://opencode.ai/install | bash` or `npm i -g opencode-ai`) '
      + 'or set `executablePath` in your plugin config.',
    )
    this.name = 'OpenCodeBinaryNotFoundError'
  }
}

export function resolveOpenCodeBinary(
  executablePath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (executablePath !== undefined && executablePath.trim().length > 0) {
    const resolved = path.resolve(executablePath.trim())
    if (!isExecutableFile(resolved, platform)) {
      throw new OpenCodeBinaryNotFoundError(resolved)
    }
    return resolved
  }

  const pathVar = env.PATH ?? env.Path ?? ''
  const dirs = pathVar.split(path.delimiter).filter(Boolean)
  const candidates = platform === 'win32'
    ? ['opencode.exe', 'opencode.cmd', 'opencode.bat', 'opencode']
    : ['opencode']

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const fullPath = path.join(dir, candidate)
      if (isExecutableFile(fullPath, platform)) {
        return fullPath
      }
    }
  }

  throw new OpenCodeBinaryNotFoundError()
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    if (platform === 'win32') return true
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}
