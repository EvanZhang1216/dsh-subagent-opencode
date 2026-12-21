/**
 * Track A (Primary): Registers a unified, multi-action `opencode` tool on `ctx.tools`
 * that unlocks full continuable execution on top of OpenCode:
 * - `start`: start a new coding task in the caller's cwd (sync or background)
 * - `followup`: continue an existing session (with automatic cold resume)
 * - `steer`: safely redirect an in-flight turn (abort -> confirm idle -> send)
 * - `status`: inspect current state, recent tool trace summary, and LSP diagnostics
 * - `list`: list managed OpenCode sessions
 * - `stop`: cancel an active turn on a session
 */

import {
  resolveCwdFromToolExec,
  type DshContentBlock,
  type DshContext,
  type DshToolDefinition,
  type DshToolRunContext,
} from '../dsh-adapter/index.js'
import {
  runWave,
  type OpenCodeSessionManager,
  type SessionStatusSnapshot,
  type TurnOutcome,
  type WaitMode,
  type WaveTaskSpec,
} from '../opencode/index.js'
import type { DelegationMode } from './prompt-guidance.js'

export type OpenCodeToolAction = 'start' | 'followup' | 'steer' | 'status' | 'wait' | 'run_wave' | 'list' | 'stop'

export interface OpenCodeToolArgs {
  readonly action: OpenCodeToolAction
  readonly session_id?: string
  readonly session_ids?: readonly string[]
  readonly wait_mode?: WaitMode
  readonly timeout_ms?: number
  readonly wave_name?: string
  readonly tasks?: readonly WaveTaskSpec[]
  readonly verify_cmd?: string
  readonly prompt?: string
  readonly cwd?: string
  readonly model?: string
  readonly label?: string
  readonly worktree?: boolean
  readonly cleanup_worktree?: boolean
  readonly background?: boolean
  readonly auto_background_ms?: number
}

export interface CreateOpenCodeToolOptions {
  readonly toolName: string
  readonly turnTimeoutMs?: number | undefined
  readonly ctx?: Pick<DshContext, 'get'> | undefined
  readonly delegationMode?: DelegationMode | undefined
  readonly maxOutputChars?: number | undefined
  readonly maxPromptChars?: number | undefined
  readonly getMonitorUrl?: () => string | undefined
}

const DEFAULT_MAX_OUTPUT_CHARS = 8000
const DEFAULT_MAX_PROMPT_CHARS = 6000

export function truncateOutputForParent(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text
  const headChars = Math.max(200, Math.floor(maxChars * 0.65))
  const tailChars = Math.max(100, maxChars - headChars - 80)
  const omitted = text.length - headChars - tailChars
  if (omitted <= 0) return text
  return `${text.slice(0, headChars)}\n\n...[truncated ${omitted} chars to keep parent context compact]...\n\n${text.slice(-tailChars)}`
}

export function createOpenCodeTool(
  manager: OpenCodeSessionManager,
  options: CreateOpenCodeToolOptions,
): DshToolDefinition {
  const mode = options.delegationMode ?? 'selective'
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS
  const maxPromptChars = options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS
  const lead =
    mode === 'aggressive'
      ? 'Primary coding executor (delegate coding implementation, multi-file edits, refactoring, and test runs in focused SDD waves).'
      : mode === 'prefer'
        ? 'Preferred high-execution coding engine (delegate non-trivial multi-file implementation and test suites in focused SDD waves).'
        : mode === 'selective'
          ? 'Specialized coding executor for Subagent-Driven Development (SDD): delegate focused, bounded subtasks after writing shared contracts/specs to disk, or fan out independent modules in parallel.'
          : 'Delegate coding and implementation tasks to OpenCode.'

  return {
    name: options.toolName,
    description:
      `${lead} Powered by OpenCode with built-in LSP diagnostics, file editing, and shell execution in an isolated context. `
      + 'Supports single-session turns (`start`, `followup`), Adaptive SDD wave orchestration (`run_wave` with automatic `owns_files` conflict checks, parallel execution, zero-polling join, and deterministic `verify_cmd`), manual join (`wait`), safe mid-turn redirection (`steer`), progress inspection (`status`, `list`), and cancellation (`stop`).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'followup', 'steer', 'status', 'wait', 'run_wave', 'list', 'stop'],
          description:
            'Operation to perform: `run_wave` executes one SDD wave of 1-N disjoint tasks in parallel (validating `owns_files`, joining automatically, and running optional `verify_cmd`); '
            + '`start` creates a single OpenCode session; `followup` continues an idle/cold session; '
            + '`wait` blocks without polling until background sessions settle; '
            + '`steer` safely interrupts and redirects an active turn; `status` inspects progress; '
            + '`list` enumerates sessions; `stop` cancels an active turn.',
        },
        wave_name: {
          type: 'string',
          description: 'Optional human-readable label for `run_wave` (e.g. "Wave 1: Core Modules").',
        },
        tasks: {
          type: 'array',
          description: 'Required for `run_wave`: list of focused subtasks to execute in parallel in this wave. Each task must declare disjoint `owns_files` (unless isolated via `worktree: true`).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'prompt', 'owns_files'],
            properties: {
              id: { type: 'string', description: 'Unique short task identifier within this wave (e.g. "graph").' },
              title: { type: 'string', description: 'Optional human-readable task title.' },
              prompt: { type: 'string', description: 'Short, focused task instruction referencing on-disk spec/type files.' },
              owns_files: {
                type: 'array',
                items: { type: 'string' },
                description: 'Files or directories exclusively owned by this task (overlap within the same wave is rejected unless `worktree: true`).',
              },
              cwd: { type: 'string', description: 'Optional working directory override for this task.' },
              model: { type: 'string', description: 'Optional `provider/model-id` override for this task.' },
              worktree: { type: 'boolean', description: 'Set true to isolate this task in its own git worktree branch.' },
            },
          },
        },
        verify_cmd: {
          type: 'string',
          description: 'Optional deterministic gate command executed after all tasks in `run_wave` succeed (e.g. "npm run typecheck && npm test").',
        },
        session_id: {
          type: 'string',
          description: 'Target OpenCode session id (required for `followup`, `steer`, `status`, and `stop`; optional single target for `wait`).',
        },
        session_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of OpenCode session ids to join in `wait` (for parallel wave fan-in).',
        },
        wait_mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'For `wait`: `"all"` (default) waits until every target session settles; `"any"` returns as soon as the first one settles.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Optional timeout in milliseconds for `wait` (omitted waits until completion).',
        },
        prompt: {
          type: 'string',
          description:
            `Focused task or follow-up/steering instruction (required for \`start\`, \`followup\`, and \`steer\`). `
            + (maxPromptChars > 0
              ? `Keep prompts concise (hard limit: ${maxPromptChars} chars): write shared interfaces/specs to disk (e.g. SPEC.md or src/types.ts) first and reference them instead of pasting full code into the prompt.`
              : 'Keep prompts focused on a single cohesive subtask and reference on-disk spec/type files.'),
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory override for `start` (defaults to the current DSH session workspace directory).',
        },
        model: {
          type: 'string',
          description: 'Optional `provider/model-id` override for this turn.',
        },
        label: {
          type: 'string',
          description: 'Optional short human-readable task label for `start`.',
        },
        worktree: {
          type: 'boolean',
          description: 'When true on `start`, automatically creates an isolated git worktree branch so parallel OpenCode sessions never conflict.',
        },
        cleanup_worktree: {
          type: 'boolean',
          description: 'When true on `stop`, removes the temporary git worktree created for this session.',
        },
        background: {
          type: 'boolean',
          description: 'When true, return immediately while OpenCode continues running; join parallel runs with `action: "wait"` (avoid polling `status`).',
        },
        auto_background_ms: {
          type: 'number',
          description: 'Optional cutoff in ms: wait synchronously up to this duration, then seamlessly transition to background if still running.',
        },
      },
    },
    ...(options.turnTimeoutMs ? { timeoutMs: options.turnTimeoutMs } : {}),
    isConcurrencySafe: () => true,
    presentCall(rawArgs: unknown) {
      const obj = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {}
      const action = typeof obj.action === 'string' ? obj.action : 'run'
      const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined
      const sessionId = typeof obj.session_id === 'string' && obj.session_id.trim() ? obj.session_id.trim() : undefined
      return {
        card: 'generic',
        title: `opencode ${action}${label ? `: ${label}` : sessionId ? ` (${sessionId})` : ''}`,
        kind: 'subagent',
        rawInput: rawArgs,
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['action'],
        properties: {
          action: { type: 'string' },
          sessionId: { type: 'string' },
          state: { type: 'string' },
          output: { type: 'string' },
          background: { type: 'boolean' },
          sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
          toolSummary: { type: 'array', items: { type: 'object', additionalProperties: true } },
          lspDiagnostics: { type: 'array', items: { type: 'object', additionalProperties: true } },
          alerts: { type: 'array', items: { type: 'object', additionalProperties: true } },
          handoff: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value): DshContentBlock[] => [{ type: 'text', text: renderToolValue(value) }],
    },
    async execute(rawArgs: unknown, exec: DshToolRunContext): Promise<unknown> {
      const args = parseArgs(rawArgs)

      switch (args.action) {
        case 'start': {
          const prompt = enforcePromptLimit(requireNonEmpty(args.prompt, 'prompt', 'start'), maxPromptChars)
          const cwd = resolveCwdFromToolExec(exec, options.ctx, args.cwd)
          const outcome = await manager.start({
            cwd,
            prompt,
            model: args.model,
            label: args.label,
            worktree: args.worktree,
            background: args.background,
            autoBackgroundMs: args.auto_background_ms,
            signal: exec.signal,
          })
          return serializeTurnOutcome('start', outcome, maxOutputChars, options.getMonitorUrl?.())
        }
        case 'followup': {
          const sessionId = requireNonEmpty(args.session_id, 'session_id', 'followup')
          const prompt = enforcePromptLimit(requireNonEmpty(args.prompt, 'prompt', 'followup'), maxPromptChars)
          const outcome = await manager.followup({
            sessionId,
            prompt,
            model: args.model,
            background: args.background,
            autoBackgroundMs: args.auto_background_ms,
            signal: exec.signal,
          })
          return serializeTurnOutcome('followup', outcome, maxOutputChars, options.getMonitorUrl?.())
        }
        case 'steer': {
          const sessionId = requireNonEmpty(args.session_id, 'session_id', 'steer')
          const prompt = enforcePromptLimit(requireNonEmpty(args.prompt, 'prompt', 'steer'), maxPromptChars)
          const outcome = await manager.steer({
            sessionId,
            prompt,
            model: args.model,
            background: args.background,
            autoBackgroundMs: args.auto_background_ms,
            signal: exec.signal,
          })
          return serializeTurnOutcome('steer', outcome, maxOutputChars, options.getMonitorUrl?.())
        }
        case 'status': {
          const sessionId = requireNonEmpty(args.session_id, 'session_id', 'status')
          const snap = await manager.getStatus(sessionId)
          return serializeSnapshot('status', snap, maxOutputChars, options.getMonitorUrl?.())
        }
        case 'wait': {
          const ids = [
            ...(args.session_ids ?? []),
            ...(args.session_id ? [args.session_id] : []),
          ]
          if (ids.length === 0) {
            throw new Error('dsh-subagent-opencode: "session_ids" (or "session_id") is required for action "wait"')
          }
          const result = await manager.waitForSessions({
            sessionIds: ids,
            mode: args.wait_mode,
            timeoutMs: args.timeout_ms,
            signal: exec.signal,
          })
          const monitorUrl = options.getMonitorUrl?.()
          const perSessionBudget = Math.max(1200, Math.floor(maxOutputChars / Math.max(1, result.sessions.length)))
          return {
            action: 'wait',
            mode: result.mode,
            timedOut: result.timedOut,
            completedIds: result.completedIds,
            pendingIds: result.pendingIds,
            ...(monitorUrl ? { monitorUrl } : {}),
            sessions: result.sessions.map(s => serializeSnapshot('status', s, perSessionBudget)),
          }
        }
        case 'run_wave': {
          const defaultCwd = resolveCwdFromToolExec(exec, options.ctx, args.cwd)
          const wave = await runWave(manager, {
            waveName: args.wave_name,
            defaultCwd,
            tasks: args.tasks ?? [],
            verifyCmd: args.verify_cmd,
            maxPromptChars,
            timeoutMs: args.timeout_ms,
            signal: exec.signal,
          })
          const monitorUrl = options.getMonitorUrl?.()
          const perTaskBudget = Math.max(1200, Math.floor(maxOutputChars / Math.max(1, wave.tasks.length)))
          return {
            action: 'run_wave',
            ...(wave.waveName ? { waveName: wave.waveName } : {}),
            timedOut: wave.timedOut,
            allSucceeded: wave.allSucceeded,
            ...(monitorUrl ? { monitorUrl } : {}),
            tasks: wave.tasks.map(t => ({
              id: t.id,
              ...(t.title ? { title: t.title } : {}),
              ownsFiles: t.ownsFiles,
              session: serializeSnapshot('status', t.session, perTaskBudget),
            })),
            ...(wave.verification ? { verification: wave.verification } : {}),
          }
        }
        case 'list': {
          const sessions = await manager.listSessions()
          const monitorUrl = options.getMonitorUrl?.()
          return {
            action: 'list',
            ...(monitorUrl ? { monitorUrl } : {}),
            sessions: sessions.map(s => ({
              sessionId: s.sessionId,
              state: s.state,
              cwd: s.cwd,
              ...(s.label ? { label: s.label } : {}),
              ...(s.model ? { model: s.model } : {}),
              ...(s.currentActivity ? { currentActivity: s.currentActivity } : {}),
              updatedAt: s.updatedAt,
            })),
          }
        }
        case 'stop': {
          const sessionId = requireNonEmpty(args.session_id, 'session_id', 'stop')
          await manager.stop(sessionId, exec.signal, { cleanupWorktree: args.cleanup_worktree })
          return {
            action: 'stop',
            sessionId,
            state: 'idle',
            ...(args.cleanup_worktree ? { worktreeCleaned: true } : {}),
          }
        }
      }
    },
  }
}

function parseArgs(raw: unknown): OpenCodeToolArgs {
  if (!raw || typeof raw !== 'object') {
    throw new Error('dsh-subagent-opencode: tool arguments must be an object')
  }
  const obj = raw as Record<string, unknown>
  const action = obj.action
  if (
    action !== 'start'
    && action !== 'followup'
    && action !== 'steer'
    && action !== 'status'
    && action !== 'wait'
    && action !== 'run_wave'
    && action !== 'list'
    && action !== 'stop'
  ) {
    throw new Error(`dsh-subagent-opencode: unsupported action "${String(action)}"`)
  }
  const sessionIds = Array.isArray(obj.session_ids)
    ? obj.session_ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined
  const waitMode: WaitMode | undefined =
    obj.wait_mode === 'all' || obj.wait_mode === 'any' ? obj.wait_mode : undefined
  const tasks: WaveTaskSpec[] | undefined = Array.isArray(obj.tasks)
    ? obj.tasks
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map(item => ({
          id: typeof item.id === 'string' ? item.id : '',
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          prompt: typeof item.prompt === 'string' ? item.prompt : '',
          ownsFiles: Array.isArray(item.owns_files)
            ? item.owns_files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            : [],
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
          ...(typeof item.model === 'string' ? { model: item.model } : {}),
          ...(typeof item.worktree === 'boolean' ? { worktree: item.worktree } : {}),
        }))
    : undefined
  return {
    action,
    ...(typeof obj.session_id === 'string' ? { session_id: obj.session_id } : {}),
    ...(sessionIds && sessionIds.length > 0 ? { session_ids: sessionIds } : {}),
    ...(waitMode ? { wait_mode: waitMode } : {}),
    ...(typeof obj.timeout_ms === 'number' && Number.isFinite(obj.timeout_ms) && obj.timeout_ms > 0
      ? { timeout_ms: obj.timeout_ms }
      : {}),
    ...(typeof obj.wave_name === 'string' ? { wave_name: obj.wave_name } : {}),
    ...(tasks ? { tasks } : {}),
    ...(typeof obj.verify_cmd === 'string' ? { verify_cmd: obj.verify_cmd } : {}),
    ...(typeof obj.prompt === 'string' ? { prompt: obj.prompt } : {}),
    ...(typeof obj.cwd === 'string' ? { cwd: obj.cwd } : {}),
    ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
    ...(typeof obj.label === 'string' ? { label: obj.label } : {}),
    ...(typeof obj.worktree === 'boolean' ? { worktree: obj.worktree } : {}),
    ...(typeof obj.cleanup_worktree === 'boolean' ? { cleanup_worktree: obj.cleanup_worktree } : {}),
    ...(typeof obj.background === 'boolean' ? { background: obj.background } : {}),
    ...(typeof obj.auto_background_ms === 'number' && Number.isFinite(obj.auto_background_ms) && obj.auto_background_ms >= 0
      ? { auto_background_ms: obj.auto_background_ms }
      : {}),
  }
}

function enforcePromptLimit(prompt: string, maxPromptChars: number): string {
  if (maxPromptChars > 0 && prompt.length > maxPromptChars) {
    throw new Error(
      `dsh-subagent-opencode: prompt length (${prompt.length} chars) exceeds maxPromptChars (${maxPromptChars}). `
      + 'Write shared specs/interfaces to disk (e.g. SPEC.md or src/types.ts) first, '
      + 'then dispatch smaller focused tasks referencing those files.',
    )
  }
  return prompt
}

function requireNonEmpty(value: string | undefined, field: string, action: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`dsh-subagent-opencode: "${field}" is required for action "${action}"`)
  }
  return value.trim()
}

function serializeTurnOutcome(
  action: OpenCodeToolAction,
  outcome: TurnOutcome,
  maxOutputChars: number,
  monitorUrl?: string,
): Record<string, unknown> {
  return {
    action,
    sessionId: outcome.sessionId,
    state: outcome.state,
    background: outcome.background,
    ...(outcome.autoBackgrounded ? { autoBackgrounded: true } : {}),
    ...(outcome.worktree ? { worktree: outcome.worktree } : {}),
    turnCount: outcome.turnCount,
    ...(monitorUrl ? { monitorUrl } : {}),
    ...(outcome.currentActivity ? { currentActivity: outcome.currentActivity } : {}),
    output: truncateOutputForParent(outcome.output, maxOutputChars),
    toolSummary: outcome.toolTraces.slice(-10).map(t => ({
      tool: t.tool,
      status: t.status,
      ...(t.summary ? { summary: t.summary } : {}),
    })),
    lspDiagnostics: outcome.lspDiagnostics.slice(-10),
    alerts: outcome.alerts,
    ...(outcome.handoff ? { handoff: outcome.handoff } : {}),
  }
}

function serializeSnapshot(
  action: OpenCodeToolAction,
  snap: SessionStatusSnapshot,
  maxOutputChars: number,
  monitorUrl?: string,
): Record<string, unknown> {
  return {
    action,
    sessionId: snap.sessionId,
    state: snap.state,
    cwd: snap.cwd,
    turnCount: snap.turnCount,
    ...(monitorUrl ? { monitorUrl } : {}),
    ...(snap.label ? { label: snap.label } : {}),
    ...(snap.worktree ? { worktree: snap.worktree } : {}),
    ...(snap.model ? { model: snap.model } : {}),
    ...(snap.currentActivity ? { currentActivity: snap.currentActivity } : {}),
    output: truncateOutputForParent(snap.lastOutput, maxOutputChars),
    ...(snap.lastError ? { error: snap.lastError } : {}),
    toolSummary: snap.toolTraces.slice(-10).map(t => ({
      tool: t.tool,
      status: t.status,
      ...(t.summary ? { summary: t.summary } : {}),
    })),
    lspDiagnostics: snap.lspDiagnostics.slice(-10),
    alerts: snap.alerts,
    ...(snap.handoff ? { handoff: snap.handoff } : {}),
  }
}

function renderToolValue(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value ?? '')
  const rec = value as Record<string, unknown>
  const action = String(rec.action ?? '')

  if (action === 'list') {
    const list = Array.isArray(rec.sessions) ? rec.sessions : []
    const monitorLine = typeof rec.monitorUrl === 'string' ? `\nLive Monitor: ${rec.monitorUrl}` : ''
    if (list.length === 0) return `No OpenCode sessions recorded.${monitorLine}`
    return (
      list
        .map(item => {
          const s = item as Record<string, unknown>
          return `- ${String(s.sessionId)} [${String(s.state)}]${s.label ? ` (${String(s.label)})` : ''} cwd=${String(s.cwd)}`
        })
        .join('\n') + monitorLine
    )
  }

  if (action === 'stop') {
    return `Stopped OpenCode session ${String(rec.sessionId)}.`
  }

  if (action === 'run_wave') {
    const waveName = typeof rec.waveName === 'string' ? ` "${rec.waveName}"` : ''
    const statusLabel = rec.timedOut === true ? 'TIMED OUT' : rec.allSucceeded === true ? 'PASSED' : 'NEEDS ATTENTION'
    const tasks = Array.isArray(rec.tasks) ? rec.tasks : []
    const lines: string[] = [
      `OpenCode Wave${waveName}: ${statusLabel} (${tasks.length} task${tasks.length === 1 ? '' : 's'})`,
    ]
    if (typeof rec.monitorUrl === 'string') {
      lines.push(`Live Monitor: ${rec.monitorUrl}`)
    }
    for (const item of tasks) {
      const t = item as Record<string, unknown>
      const owns = Array.isArray(t.ownsFiles) ? t.ownsFiles.join(', ') : ''
      lines.push(
        '',
        `=== Task [${String(t.id ?? '')}]${t.title ? ` ${String(t.title)}` : ''} (owns: ${owns}) ===`,
        renderToolValue(t.session),
      )
    }
    if (rec.verification && typeof rec.verification === 'object') {
      const v = rec.verification as Record<string, unknown>
      lines.push(
        '',
        `=== Deterministic Gate: ${v.passed === true ? 'PASS' : 'FAIL'} (exit ${String(v.exitCode ?? '')}) ===`,
        `Command: ${String(v.command ?? '')}`,
        String(v.outputTail ?? ''),
      )
    }
    lines.push(
      '',
      'Next step (Adaptive SDD): Review the handoff and verification output against SPEC, update todo_write + report milestone to the user, then adapt or launch the next wave.',
    )
    return lines.join('\n')
  }

  if (action === 'wait') {
    const mode = String(rec.mode ?? 'all')
    const timedOut = rec.timedOut === true
    const completed = Array.isArray(rec.completedIds) ? rec.completedIds.map(String) : []
    const pending = Array.isArray(rec.pendingIds) ? rec.pendingIds.map(String) : []
    const sessions = Array.isArray(rec.sessions) ? rec.sessions : []
    const header = [
      `OpenCode wait (${mode}): ${timedOut ? 'TIMED OUT' : 'SETTLED'} — completed=${completed.length}, pending=${pending.length}`,
      ...(typeof rec.monitorUrl === 'string' ? [`Live Monitor: ${rec.monitorUrl}`] : []),
    ]
    const blocks = sessions.map(item => `---\n${renderToolValue(item)}`)
    return [...header, ...blocks].join('\n')
  }

  const lines: string[] = [
    `OpenCode session: ${String(rec.sessionId ?? '')} (state: ${String(rec.state ?? 'unknown')})`,
  ]
  if (typeof rec.monitorUrl === 'string') {
    lines.push(`Live Monitor: ${rec.monitorUrl}`)
  }
  if (rec.worktree && typeof rec.worktree === 'object') {
    const wt = rec.worktree as Record<string, unknown>
    lines.push(`Worktree: ${String(wt.branch ?? '')} (${String(wt.worktreePath ?? '')})`)
  }
  if (typeof rec.currentActivity === 'string' && rec.currentActivity.length > 0) {
    lines.push(`Activity: ${rec.currentActivity}`)
  }
  if (rec.background === true) {
    lines.push(
      rec.autoBackgrounded === true
        ? 'Turn exceeded auto-background threshold and is continuing in background. Use `action: "wait"` to join when ready, check Live Monitor, or use `steer` to redirect.'
        : 'Running in background. Call `opencode` with `action: "wait"` (passing `session_ids`) to join without polling, or `action: "steer"` to redirect.',
    )
  }

  const alerts = Array.isArray(rec.alerts) ? rec.alerts : []
  if (alerts.length > 0) {
    lines.push(
      '',
      'Alerts:',
      ...alerts.map(item => {
        const a = item as Record<string, unknown>
        return `- [${String(a.severity ?? 'warning').toUpperCase()}] ${String(a.code ?? '')}: ${String(a.message ?? '')}`
      }),
    )
  }

  if (rec.handoff && typeof rec.handoff === 'object') {
    const h = rec.handoff as Record<string, unknown>
    const changed = Array.isArray(h.changedFiles) ? h.changedFiles : []
    lines.push(
      '',
      `Structured Handoff: turns=${String(h.turnCount ?? 0)}/${String(h.maxTurnsPerSession ?? 8)}, lspErrors=${String(h.lspErrorCount ?? 0)}, lspWarnings=${String(h.lspWarningCount ?? 0)}, changedFiles=${changed.length}`,
    )
    if (changed.length > 0) {
      lines.push(...changed.slice(0, 15).map(f => `  ${String(f)}`))
      if (changed.length > 15) lines.push(`  ...and ${changed.length - 15} more`)
    }
    if (typeof h.diffStat === 'string' && h.diffStat.length > 0) {
      lines.push(h.diffStat)
    }
  }
  if (typeof rec.output === 'string' && rec.output.length > 0) {
    lines.push('', rec.output)
  }
  if (typeof rec.error === 'string' && rec.error.length > 0) {
    lines.push('', `Error: ${rec.error}`)
  }

  const tools = Array.isArray(rec.toolSummary) ? rec.toolSummary : []
  if (tools.length > 0) {
    lines.push(
      '',
      'Recent tool activity:',
      ...tools.map(item => {
        const t = item as Record<string, unknown>
        return `- ${String(t.tool)} [${String(t.status)}]${t.summary ? `: ${String(t.summary)}` : ''}`
      }),
    )
  }

  const diags = Array.isArray(rec.lspDiagnostics) ? rec.lspDiagnostics : []
  if (diags.length > 0) {
    lines.push(
      '',
      'LSP diagnostics:',
      ...diags.map(item => {
        const d = item as Record<string, unknown>
        return `- ${String(d.file)}${d.line !== undefined ? `:${String(d.line)}` : ''} [${String(d.severity)}] ${String(d.message)}`
      }),
    )
  }

  return lines.join('\n')
}
