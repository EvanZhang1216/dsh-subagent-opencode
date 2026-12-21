/**
 * Isolated Git Worktree provisioning and safe cleanup for parallel OpenCode
 * executors working on the same repository without file conflicts.
 */

import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 15_000

export interface ProvisionedWorktree {
  readonly repoRoot: string
  readonly worktreePath: string
  readonly branch: string
}

/**
 * Create an isolated git worktree branched from HEAD under
 * `<repoRoot>/.dsh-opencode-worktrees/<slug>`.
 */
export async function provisionWorktree(
  baseCwd: string,
  label?: string,
): Promise<ProvisionedWorktree> {
  const { stdout: topOut } = await execFileAsync(
    'git',
    ['rev-parse', '--show-toplevel'],
    { cwd: baseCwd, timeout: GIT_TIMEOUT_MS, windowsHide: true },
  ).catch(err => {
    throw new Error(
      `dsh-subagent-opencode: worktree isolation requires a git repository (${err instanceof Error ? err.message : String(err)})`,
    )
  })

  const repoRoot = path.resolve(topOut.trim())
  const slugBase = sanitizeSlug(label) || 'task'
  const suffix = crypto.randomBytes(3).toString('hex')
  const slug = `${slugBase}-${suffix}`
  const branch = `opencode/${slug}`
  const worktreesDir = path.join(repoRoot, '.dsh-opencode-worktrees')
  const worktreePath = path.join(worktreesDir, slug)

  await fs.mkdir(worktreesDir, { recursive: true })

  await execFileAsync(
    'git',
    ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'],
    { cwd: repoRoot, timeout: GIT_TIMEOUT_MS, windowsHide: true },
  )

  return {
    repoRoot,
    worktreePath,
    branch,
  }
}

/**
 * Safely remove a provisioned git worktree without touching uncommitted changes
 * on the main repository checkout.
 */
export async function cleanupWorktree(info: ProvisionedWorktree): Promise<void> {
  try {
    await execFileAsync(
      'git',
      ['worktree', 'remove', '--force', info.worktreePath],
      { cwd: info.repoRoot, timeout: GIT_TIMEOUT_MS, windowsHide: true },
    )
  } catch {
    // Fallback: remove directory directly if git metadata was already pruned.
    await fs.rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined)
  }
}

function sanitizeSlug(raw?: string): string {
  if (!raw) return ''
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
}
