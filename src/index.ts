/**
 * DeepSeek Harness (dsh) Cordis plugin entry for `dsh-subagent-opencode`.
 *
 * IMPORTANT: Uses named exports ONLY (no `export default`), matching DSH's
 * Cordis loader contract so `name`, `inject`, and `Config` metadata are preserved.
 *
 * @module dsh-subagent-opencode
 */

import type { DshContext, DshSystemPromptService } from './dsh-adapter/index.js'
import { OpenCodeLiveMonitor } from './monitor/server.js'
import {
  defaultStateDir,
  OpenCodeServerManager,
  OpenCodeSessionManager,
  type OpenCodeProviderOverride,
} from './opencode/index.js'
import { OpenCodeSubagentProvider } from './subagent/provider.js'
import { createOpenCodeTool } from './tools/opencode-tool.js'
import { buildDelegationGuidance, type DelegationMode } from './tools/prompt-guidance.js'

export const name = 'subagent-opencode'

export const inject = ['tools', 'subprocess'] as const

export interface Config {
  /** Optional explicit path to the `opencode` executable; defaults to `PATH` lookup. */
  executablePath?: string
  /** Default model in `provider/model-id` syntax (e.g. `anthropic/claude-sonnet-4-6`). */
  defaultModel?: string
  /** Optional provider / custom gateway & credential forwarding settings. */
  provider?: OpenCodeProviderOverride
  /** When false (default), isolates XDG config home so `~/.config/opencode` does not pollute runs. */
  inheritUserConfig?: boolean
  /** Persistent state directory for isolated OpenCode data and session index. */
  stateDir?: string
  /** Name of the Track A multi-action tool registered on `ctx.tools` (default: `opencode`). */
  toolName?: string
  /**
   * How DSH's parent agent delegates coding work to OpenCode via `ctx.systemPrompt`:
   * - `'selective'` (default): SDD mode — DSH handles simple tweaks directly and delegates complex/multi-module/parallel/isolated-review work in focused waves
   * - `'prefer'`: proactively delegate most non-trivial coding/multi-file/test tasks
   * - `'aggressive'`: route virtually all code writing and test runs to OpenCode
   * - `'passive'`: do not inject system prompt routing guidance
   */
  delegationMode?: DelegationMode
  /** Whether to also register the Track B one-shot provider on `ctx.subagents` (default: `true`). */
  enableSubagentProvider?: boolean
  /** Provider name on `ctx.subagents` when Track B is enabled (default: `opencode`). */
  providerName?: string
  /** Loopback bind hostname for `opencode serve` (default: `127.0.0.1`). */
  hostname?: string
  /** Optional fixed port for `opencode serve`; omitted picks a free ephemeral port. */
  port?: number
  /** Server startup readiness timeout in milliseconds (default: `15000`). */
  startupTimeoutMs?: number
  /** Subprocess termination grace in milliseconds (default: `3000`). */
  disposeGraceMs?: number
  /** Grace window to confirm abort quiescence before recycling server during `steer` (default: `4000`). */
  steerAbortGraceMs?: number
  /** SSE inactivity watchdog interval in milliseconds (default: `30000`). */
  sseWatchdogMs?: number
  /** Optional cooperative tool timeout budget in milliseconds. */
  turnTimeoutMs?: number
  /** Maximum characters returned per OpenCode turn output to protect parent context (default: `8000`). */
  maxOutputChars?: number
  /** Hard character limit per delegated prompt to prevent monolithic dumps; write shared contracts to disk instead (default: `6000`, `0` = unlimited). */
  maxPromptChars?: number
  /** Enable built-in zero-dependency Live Monitor dashboard (default: `true`). */
  enableMonitor?: boolean
  /** Preferred loopback port for Live Monitor dashboard (default: `4099`; falls back to ephemeral if busy). */
  monitorPort?: number
  /** Optional cutoff in ms: synchronous turns running longer seamlessly transition to background (default: `0` = disabled). */
  autoBackgroundMs?: number
  /** Recommended turn budget per session before surfacing a TURN_BUDGET_REACHED alert (default: `8`). */
  maxTurnsPerSession?: number
  /** Inactivity duration in ms before surfacing a SESSION_STALLED alert on a running session (default: `180000`). */
  stallThresholdMs?: number
  /** Max concurrent normal OpenCode turns; human followup/steer gets +1 reserved slot (default: `3`, `0` = unlimited). */
  maxConcurrentSessions?: number
  /** Extra explicit environment variables forwarded to the child process. */
  env?: Record<string, string>
  /** Optional externally-managed OpenCode server URL (for testing or remote dev). */
  externalServerUrl?: string
}

export interface ResolvedPluginConfig {
  readonly executablePath?: string | undefined
  readonly defaultModel?: string | undefined
  readonly provider?: OpenCodeProviderOverride | undefined
  readonly inheritUserConfig: boolean
  readonly stateDir: string
  readonly toolName: string
  readonly delegationMode: DelegationMode
  readonly enableSubagentProvider: boolean
  readonly providerName: string
  readonly hostname: string
  readonly port?: number | undefined
  readonly startupTimeoutMs: number
  readonly disposeGraceMs: number
  readonly steerAbortGraceMs: number
  readonly sseWatchdogMs: number
  readonly turnTimeoutMs?: number | undefined
  readonly maxOutputChars: number
  readonly maxPromptChars: number
  readonly enableMonitor: boolean
  readonly monitorPort: number
  readonly autoBackgroundMs: number
  readonly maxTurnsPerSession: number
  readonly stallThresholdMs: number
  readonly maxConcurrentSessions: number
  readonly env: Readonly<Record<string, string>>
  readonly externalServerUrl?: string | undefined
}

export function resolveConfig(raw: Config = {}): ResolvedPluginConfig {
  return {
    executablePath: raw.executablePath,
    defaultModel: raw.defaultModel,
    provider: raw.provider,
    inheritUserConfig: raw.inheritUserConfig ?? false,
    stateDir: raw.stateDir ?? defaultStateDir(),
    toolName: raw.toolName && raw.toolName.trim().length > 0 ? raw.toolName.trim() : 'opencode',
    delegationMode: raw.delegationMode ?? 'selective',
    enableSubagentProvider: raw.enableSubagentProvider ?? true,
    providerName: raw.providerName && raw.providerName.trim().length > 0 ? raw.providerName.trim() : 'opencode',
    hostname: raw.hostname ?? '127.0.0.1',
    port: raw.port,
    startupTimeoutMs: assertPositive('startupTimeoutMs', raw.startupTimeoutMs ?? 15_000),
    disposeGraceMs: assertPositive('disposeGraceMs', raw.disposeGraceMs ?? 3_000),
    steerAbortGraceMs: assertPositive('steerAbortGraceMs', raw.steerAbortGraceMs ?? 4_000),
    sseWatchdogMs: assertPositive('sseWatchdogMs', raw.sseWatchdogMs ?? 30_000),
    turnTimeoutMs: raw.turnTimeoutMs !== undefined ? assertPositive('turnTimeoutMs', raw.turnTimeoutMs) : undefined,
    maxOutputChars: assertPositive('maxOutputChars', raw.maxOutputChars ?? 8000),
    maxPromptChars: assertNonNegativeInt('maxPromptChars', raw.maxPromptChars ?? 6000),
    enableMonitor: raw.enableMonitor ?? true,
    monitorPort: assertNonNegativeInt('monitorPort', raw.monitorPort ?? 4099),
    autoBackgroundMs: assertNonNegativeNumber('autoBackgroundMs', raw.autoBackgroundMs ?? 0),
    maxTurnsPerSession: assertNonNegativeInt('maxTurnsPerSession', raw.maxTurnsPerSession ?? 8),
    stallThresholdMs: assertNonNegativeNumber('stallThresholdMs', raw.stallThresholdMs ?? 180_000),
    maxConcurrentSessions: assertNonNegativeInt('maxConcurrentSessions', raw.maxConcurrentSessions ?? 3),
    env: raw.env ?? {},
    externalServerUrl: raw.externalServerUrl,
  }
}

export function apply(ctx: DshContext, rawConfig: Config = {}): () => void {
  const config = resolveConfig(rawConfig)

  const server = new OpenCodeServerManager(ctx, {
    executablePath: config.executablePath,
    defaultModel: config.defaultModel,
    provider: config.provider,
    inheritUserConfig: config.inheritUserConfig,
    stateDir: config.stateDir,
    hostname: config.hostname,
    port: config.port,
    startupTimeoutMs: config.startupTimeoutMs,
    disposeGraceMs: config.disposeGraceMs,
    env: config.env,
    externalServerUrl: config.externalServerUrl,
  })

  const manager = new OpenCodeSessionManager(server, ctx.logger, {
    stateDir: config.stateDir,
    defaultModel: config.defaultModel,
    steerAbortGraceMs: config.steerAbortGraceMs,
    sseWatchdogMs: config.sseWatchdogMs,
    autoBackgroundMs: config.autoBackgroundMs,
    maxTurnsPerSession: config.maxTurnsPerSession,
    stallThresholdMs: config.stallThresholdMs,
    maxConcurrentSessions: config.maxConcurrentSessions,
  })

  const monitor = config.enableMonitor
    ? new OpenCodeLiveMonitor(manager, ctx.logger, {
        hostname: config.hostname,
        port: config.monitorPort,
      })
    : undefined

  if (monitor) {
    void monitor.start()
  }

  const disposers: Array<() => void> = []

  // Track A (Primary): full continuable OpenCode tool on `ctx.tools`.
  const toolDisposer = ctx.tools.register(
    createOpenCodeTool(manager, {
      toolName: config.toolName,
      turnTimeoutMs: config.turnTimeoutMs,
      ctx,
      delegationMode: config.delegationMode,
      maxOutputChars: config.maxOutputChars,
      maxPromptChars: config.maxPromptChars,
      getMonitorUrl: () => monitor?.url,
    }),
  )
  if (typeof toolDisposer === 'function') disposers.push(toolDisposer)

  // Inject system prompt delegation guidance when `ctx.systemPrompt` is available.
  const guidanceText = buildDelegationGuidance(config.toolName, config.delegationMode)
  if (guidanceText !== undefined) {
    const systemPrompt = ctx.get?.<DshSystemPromptService>('systemPrompt')
    if (systemPrompt !== undefined) {
      const promptDisposer = systemPrompt.section({
        name: `tool:${config.toolName}`,
        order: 265,
        text: guidanceText,
      })
      if (typeof promptDisposer === 'function') disposers.push(promptDisposer)
    }
  }

  // Track B (Compatibility): standard one-shot provider on `ctx.subagents` (optional seam).
  if (config.enableSubagentProvider) {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['subagents'], subCtx => {
        if (subCtx.subagents) {
          const d = subCtx.subagents.registerProvider(
            new OpenCodeSubagentProvider(config.providerName, manager, subCtx.logger ?? ctx.logger),
          )
          disposers.push(d)
        }
      })
    } else if (ctx.subagents) {
      const providerDisposer = ctx.subagents.registerProvider(
        new OpenCodeSubagentProvider(config.providerName, manager, ctx.logger),
      )
      disposers.push(providerDisposer)
    }
  }

  const cleanup = () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Ignore individual teardown errors.
      }
    }
    void monitor?.dispose()
    void manager.dispose()
  }

  ctx.effect?.(() => cleanup)
  return cleanup
}

function assertPositive(field: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`dsh-subagent-opencode: ${field} must be a positive finite number`)
  }
  return value
}

function assertNonNegativeInt(field: string, value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`dsh-subagent-opencode: ${field} must be an integer between 0 and 65535`)
  }
  return value
}

function assertNonNegativeNumber(field: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`dsh-subagent-opencode: ${field} must be a non-negative finite number`)
  }
  return value
}

export * from './dsh-adapter/index.js'
export * from './opencode/index.js'
export { OpenCodeLiveMonitor, type LiveMonitorOptions } from './monitor/server.js'
export { OpenCodeSubagentProvider } from './subagent/provider.js'
export {
  createOpenCodeTool,
  truncateOutputForParent,
  type OpenCodeToolAction,
  type OpenCodeToolArgs,
} from './tools/opencode-tool.js'
export { buildDelegationGuidance, type DelegationMode } from './tools/prompt-guidance.js'
