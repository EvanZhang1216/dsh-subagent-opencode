/**
 * Adaptive SDD Wave Runner (`action: "run_wave"`).
 *
 * Enforces industry gold-standard harness invariants in code rather than relying
 * purely on prompt compliance:
 * 1. `ownsFiles` conflict validation: rejects overlapping file ownership within
 *    the same wave unless isolated via `worktree: true` or distinct `cwd`.
 * 2. `maxPromptChars` enforcement per task: prevents monolithic prompt dumps.
 * 3. Parallel fan-out + zero-polling join via `SessionManager.waitForSessions`.
 * 4. Deterministic Gate (`verifyCmd`): runs a verification command after the
 *    wave settles and returns structured pass/fail evidence for the parent's
 *    semantic review and adaptive re-planning of the next wave.
 */

import { exec } from 'node:child_process'
import path from 'node:path'
import type { OpenCodeSessionManager, SessionStatusSnapshot } from './session-manager.js'

export interface WaveTaskSpec {
  readonly id: string
  readonly title?: string | undefined
  readonly prompt: string
  readonly ownsFiles: readonly string[]
  readonly cwd?: string | undefined
  readonly model?: string | undefined
  readonly worktree?: boolean | undefined
}

export interface RunWaveInput {
  readonly waveName?: string | undefined
  readonly defaultCwd: string
  readonly tasks: readonly WaveTaskSpec[]
  readonly verifyCmd?: string | undefined
  readonly maxPromptChars: number
  readonly timeoutMs?: number | undefined
  readonly verifyTimeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface WaveVerificationResult {
  readonly command: string
  readonly passed: boolean
  readonly exitCode: number
  readonly outputTail: string
}

export interface WaveTaskResult {
  readonly id: string
  readonly title?: string | undefined
  readonly ownsFiles: readonly string[]
  readonly session: SessionStatusSnapshot
}

export interface WaveExecutionResult {
  readonly waveName?: string | undefined
  readonly timedOut: boolean
  readonly allSucceeded: boolean
  readonly tasks: readonly WaveTaskResult[]
  readonly verification?: WaveVerificationResult | undefined
}

export interface OwnershipConflict {
  readonly taskA: string
  readonly taskB: string
  readonly pathA: string
  readonly pathB: string
}

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000
const MAX_VERIFY_OUTPUT_CHARS = 3000

function normalizeRelPath(p: string): string {
  const cleaned = p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
}

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * Detect overlapping `ownsFiles` across tasks in the same wave that share a
 * working directory without git worktree isolation.
 */
export function detectFileOwnershipConflicts(
  tasks: readonly WaveTaskSpec[],
  defaultCwd: string,
): OwnershipConflict[] {
  const conflicts: OwnershipConflict[] = []
  for (let i = 0; i < tasks.length; i += 1) {
    const tA = tasks[i]!
    if (tA.worktree) continue
    const cwdA = normalizeCwd(tA.cwd ?? defaultCwd)
    for (let j = i + 1; j < tasks.length; j += 1) {
      const tB = tasks[j]!
      if (tB.worktree) continue
      const cwdB = normalizeCwd(tB.cwd ?? defaultCwd)
      if (cwdA !== cwdB) continue

      for (const rawA of tA.ownsFiles) {
        const normA = normalizeRelPath(rawA)
        for (const rawB of tB.ownsFiles) {
          const normB = normalizeRelPath(rawB)
          if (pathsOverlap(normA, normB)) {
            conflicts.push({
              taskA: tA.id,
              taskB: tB.id,
              pathA: rawA,
              pathB: rawB,
            })
          }
        }
      }
    }
  }
  return conflicts
}

export async function runWave(
  manager: OpenCodeSessionManager,
  input: RunWaveInput,
): Promise<WaveExecutionResult> {
  if (input.tasks.length === 0) {
    throw new Error('dsh-subagent-opencode: run_wave requires at least one task in "tasks".')
  }

  const seenIds = new Set<string>()
  for (const task of input.tasks) {
    const id = task.id.trim()
    if (!id) {
      throw new Error('dsh-subagent-opencode: every task in run_wave must have a non-empty "id".')
    }
    if (seenIds.has(id)) {
      throw new Error(`dsh-subagent-opencode: duplicate task id "${id}" in run_wave.`)
    }
    seenIds.add(id)

    if (!task.prompt || task.prompt.trim().length === 0) {
      throw new Error(`dsh-subagent-opencode: task "${id}" is missing a non-empty "prompt".`)
    }
    if (input.maxPromptChars > 0 && task.prompt.length > input.maxPromptChars) {
      throw new Error(
        `dsh-subagent-opencode: task "${id}" prompt length (${task.prompt.length} chars) exceeds maxPromptChars (${input.maxPromptChars}). `
        + 'Write shared interfaces/specs to disk first, then keep each wave task prompt short and focused.',
      )
    }
    if (!Array.isArray(task.ownsFiles) || task.ownsFiles.length === 0) {
      throw new Error(
        `dsh-subagent-opencode: task "${id}" must declare at least one file/directory in "owns_files" to guarantee safe parallel boundaries.`,
      )
    }
  }

  const conflicts = detectFileOwnershipConflicts(input.tasks, input.defaultCwd)
  if (conflicts.length > 0) {
    const details = conflicts
      .slice(0, 5)
      .map(c => `"${c.taskA}" (${c.pathA}) <-> "${c.taskB}" (${c.pathB})`)
      .join('; ')
    throw new Error(
      `dsh-subagent-opencode: file ownership conflict detected in the same wave: ${details}. `
      + 'Split conflicting tasks into sequential waves, narrow owns_files, or set worktree: true.',
    )
  }

  // Fan out all wave tasks in parallel (slot pool enforces maxConcurrentSessions).
  const started = await Promise.all(
    input.tasks.map(async task => {
      const outcome = await manager.start({
        cwd: task.cwd ?? input.defaultCwd,
        prompt: task.prompt,
        model: task.model,
        label: task.title ?? `${input.waveName ? `${input.waveName}: ` : ''}${task.id}`,
        worktree: task.worktree,
        background: true,
        signal: input.signal,
      })
      return { task, sessionId: outcome.sessionId }
    }),
  )

  const waited = await manager.waitForSessions({
    sessionIds: started.map(item => item.sessionId),
    mode: 'all',
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  })

  const byId = new Map(waited.sessions.map(s => [s.sessionId, s]))
  const taskResults: WaveTaskResult[] = started.map(({ task, sessionId }) => {
    const snap = byId.get(sessionId)
    if (!snap) {
      throw new Error(`dsh-subagent-opencode: missing status snapshot for session "${sessionId}"`)
    }
    return {
      id: task.id,
      ...(task.title ? { title: task.title } : {}),
      ownsFiles: [...task.ownsFiles],
      session: snap,
    }
  })

  const tasksClean = !waited.timedOut && taskResults.every(t => t.session.state === 'idle')

  let verification: WaveVerificationResult | undefined
  if (input.verifyCmd && input.verifyCmd.trim().length > 0 && tasksClean) {
    verification = await runVerifyCommand(
      input.verifyCmd.trim(),
      input.defaultCwd,
      input.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
      input.signal,
    )
  }

  const allSucceeded = tasksClean && (verification ? verification.passed : true)

  return {
    ...(input.waveName ? { waveName: input.waveName } : {}),
    timedOut: waited.timedOut,
    allSucceeded,
    tasks: taskResults,
    ...(verification ? { verification } : {}),
  }
}

async function runVerifyCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WaveVerificationResult> {
  return new Promise<WaveVerificationResult>(resolve => {
    const child = exec(
      command,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          CI: 'true',
          npm_config_yes: 'false',
          NO_COLOR: '1',
          TERM: 'dumb',
        },
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
        const tail = combined.length > MAX_VERIFY_OUTPUT_CHARS
          ? `...${combined.slice(-MAX_VERIFY_OUTPUT_CHARS)}`
          : combined
        const exitCode = error
          ? typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : 1
          : 0
        resolve({
          command,
          passed: !error,
          exitCode,
          outputTail: tail || (error ? error.message : 'OK'),
        })
      },
    )
    child.stdin?.end()
  })
}
