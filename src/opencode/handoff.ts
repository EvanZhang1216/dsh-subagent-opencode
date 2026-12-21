/**
 * Structured Agent-to-Agent (A2A) Handoff collector.
 *
 * Gathers objective workspace facts (changed files, git diff --stat, LSP error
 * counts, and turn budget status) so the parent DSH agent can verify deliverables
 * without re-reading large generated files or trusting free-form prose alone.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { OpenCodeDiagnosticEntry } from './client.js'

const execFileAsync = promisify(execFile)

export interface StructuredHandoff {
  readonly isGitRepo: boolean
  readonly changedFiles: readonly string[]
  readonly diffStat?: string | undefined
  readonly lspErrorCount: number
  readonly lspWarningCount: number
  readonly turnCount: number
  readonly maxTurnsPerSession: number
}

const MAX_CHANGED_FILES = 30
const GIT_TIMEOUT_MS = 2000

export async function collectStructuredHandoff(params: {
  readonly cwd: string
  readonly diagnostics: readonly OpenCodeDiagnosticEntry[]
  readonly turnCount: number
  readonly maxTurnsPerSession: number
}): Promise<StructuredHandoff> {
  let lspErrorCount = 0
  let lspWarningCount = 0
  for (const diag of params.diagnostics) {
    const sev = diag.severity.toLowerCase()
    if (sev === 'error') lspErrorCount += 1
    else if (sev === 'warning' || sev === 'warn') lspWarningCount += 1
  }

  const gitFacts = await inspectGitWorkspace(params.cwd)

  return {
    isGitRepo: gitFacts.isGitRepo,
    changedFiles: gitFacts.changedFiles,
    ...(gitFacts.diffStat ? { diffStat: gitFacts.diffStat } : {}),
    lspErrorCount,
    lspWarningCount,
    turnCount: params.turnCount,
    maxTurnsPerSession: params.maxTurnsPerSession,
  }
}

async function inspectGitWorkspace(cwd: string): Promise<{
  readonly isGitRepo: boolean
  readonly changedFiles: readonly string[]
  readonly diffStat?: string | undefined
}> {
  try {
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['status', '--porcelain'],
      { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
    )

    const changedFiles = statusOut
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, MAX_CHANGED_FILES)

    let diffStat: string | undefined
    try {
      const { stdout: diffOut } = await execFileAsync(
        'git',
        ['diff', '--stat'],
        { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
      )
      const trimmed = diffOut.trim()
      if (trimmed.length > 0) {
        // Keep the last 12 lines (file stats + summary line) so parent context stays compact.
        const lines = trimmed.split(/\r?\n/)
        diffStat = lines.slice(-12).join('\n')
      }
    } catch {
      // Ignore diff failures (e.g. initial repo with no commits yet).
    }

    return {
      isGitRepo: true,
      changedFiles,
      ...(diffStat ? { diffStat } : {}),
    }
  } catch {
    return {
      isGitRepo: false,
      changedFiles: [],
    }
  }
}
