/**
 * Helpers that bridge DSH runtime objects cleanly into plugin internals:
 * - CWD extraction (faithfully honoring DSH-supplied cwd)
 * - Prompt text extraction from DSH ContentBlock[]
 * - Credential lookup (DSH credentials seam -> process.env fallback)
 * - Safe diagnostic formatting (<= 4096 UTF-8 bytes, zero credential leakage)
 */

import path from 'node:path'
import type {
  DshContentBlock,
  DshContext,
  DshSubprocessHandle,
  DshToolRunContext,
  DshWorkingDirectoryService,
} from './contracts.js'

const MAX_DIAGNOSTIC_BYTES = 4096

/**
 * Extract plain text from DSH ContentBlock[] without dropping multi-block prompts.
 */
export function extractPromptText(blocks: readonly DshContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  return parts.join('\n\n')
}

/**
 * Resolve the effective working directory faithfully from DSH tool execution context.
 * Lookup order:
 * 1. Explicit `overrideCwd` argument (when provided; relative paths resolve against session cwd)
 * 2. DSH `workingDirectory` service (`ctx.get('workingDirectory').get(exec.agent.session)`)
 * 3. `exec.cwd` / `exec.agent.session.header.cwd` / `exec.agent.getCwd()` / `exec.agent.cwd`
 * 4. `fallbackCwd` / `process.cwd()`
 */
export function resolveCwdFromToolExec(
  exec: DshToolRunContext,
  ctx?: Pick<DshContext, 'get'>,
  overrideCwd?: string,
  fallbackCwd?: string,
): string {
  const wdService = ctx?.get?.<DshWorkingDirectoryService>('workingDirectory')
  const sessionCwd =
    (exec.agent?.session ? wdService?.get?.(exec.agent.session) : undefined)
    ?? exec.cwd
    ?? exec.agent?.session?.header?.cwd
    ?? exec.agent?.getCwd?.()
    ?? exec.agent?.cwd
    ?? exec.agent?.workingDirectory
    ?? fallbackCwd
    ?? process.cwd()

  const baseCwd = assertUsableCwd(sessionCwd)
  if (overrideCwd !== undefined && overrideCwd.trim().length > 0) {
    return path.resolve(baseCwd, overrideCwd.trim())
  }
  return baseCwd
}

/**
 * Validate and normalize an absolute working directory path.
 */
export function assertUsableCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  if (trimmed.length === 0) {
    throw new Error('dsh-subagent-opencode: working directory (cwd) must be a non-empty path')
  }
  return path.resolve(trimmed)
}

/**
 * Resolve a secret/credential by env-var name via DSH's optional `credentials`
 * seam first (always using `ctx.get('credentials')` so Cordis never throws
 * `cannot get property "credentials" without inject`), falling back to ambient
 * `process.env` when explicitly configured by the user.
 */
export async function resolveCredential(
  ctx: Pick<DshContext, 'credentials' | 'get'>,
  envName: string,
): Promise<string | undefined> {
  const name = envName.trim()
  if (!name) return undefined

  const credService = typeof ctx.get === 'function'
    ? ctx.get<DshContext['credentials']>('credentials')
    : ctx.credentials

  if (credService) {
    const viaResolve = unwrapCredentialValue(await credService.resolve?.(name))
    if (viaResolve) return viaResolve
    const viaGet = unwrapCredentialValue(await credService.get?.(name))
    if (viaGet) return viaGet
  }

  const fromEnv = process.env[name]
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : undefined
}

function unwrapCredentialValue(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (raw && typeof raw === 'object') {
    const val = (raw as { value?: unknown }).value
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

/**
 * Format a safe, bounded single-line diagnostic that obeys DSH's subagent
 * security contract: no credentials, no raw protocol payloads, no tool inputs,
 * capped at 4096 UTF-8 bytes.
 */
export function formatSafeDiagnostic(
  stage: string,
  category: string,
  extras?: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  const fields: string[] = [
    'provider: opencode',
    `stage: ${sanitizeToken(stage)}`,
    `category: ${sanitizeToken(category)}`,
  ]
  if (extras) {
    for (const [k, v] of Object.entries(extras)) {
      if (v !== undefined) {
        fields.push(`${sanitizeToken(k)}: ${sanitizeToken(String(v))}`)
      }
    }
  }
  const line = `Subagent failure (${fields.join('; ')})`
  return truncateUtf8(line, MAX_DIAGNOSTIC_BYTES)
}

function sanitizeToken(value: string): string {
  return value.replace(/[\r\n;()]+/g, ' ').trim().slice(0, 128)
}

export function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8')
  if (buf.byteLength <= maxBytes) return input
  return buf.subarray(0, maxBytes).toString('utf8')
}

/**
 * Terminate a DSH-managed subprocess handle cleanly with staged escalation.
 */
export async function terminateSubprocessGracefully(
  handle: DshSubprocessHandle,
  graceMs: number,
): Promise<void> {
  try {
    handle.stdin?.end()
  } catch {
    // Ignore already-closed stdin.
  }

  try {
    handle.terminate?.('SIGTERM')
  } catch {
    // Ignore if already exited.
  }

  const settled = await raceWithTimeout(handle.done, graceMs)
  if (settled) return

  try {
    handle.terminate?.('SIGKILL')
  } catch {
    // Ignore if already exited.
  }

  await raceWithTimeout(handle.done, Math.min(graceMs, 2000))
}

async function raceWithTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
