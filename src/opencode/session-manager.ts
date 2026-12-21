/**
 * Continuable OpenCode session manager with:
 * - Persistent session index on disk (enabling cold resume across DSH restarts)
 * - Per-session serialized state machine (`idle` | `running` | `steering` | `error`)
 * - Safe `steer` flow: abort -> confirm idle (or recover server) -> send steering prompt
 * - Bounded tool trace and LSP diagnostic summaries for concise parent reporting
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import type { DshLogger } from '../dsh-adapter/index.js'
import {
  OpenCodeClient,
  type OpenCodeDiagnosticEntry,
  type OpenCodeEvent,
  type OpenCodeToolTrace,
} from './client.js'
import { collectStructuredHandoff, type StructuredHandoff } from './handoff.js'
import type { OpenCodeServerManager } from './server.js'
import { ConcurrencySlotPool, type SlotPoolStats, type SlotPriority } from './slots.js'
import { cleanupWorktree, provisionWorktree, type ProvisionedWorktree } from './worktree.js'

export type SessionState = 'idle' | 'running' | 'steering' | 'error'

export type SessionAlertCode = 'REPEATED_TOOL_ERROR' | 'SESSION_STALLED' | 'TURN_BUDGET_REACHED'

export interface SessionAlert {
  readonly code: SessionAlertCode
  readonly severity: 'warning' | 'error'
  readonly message: string
}

export interface PersistedSessionRecord {
  readonly sessionId: string
  readonly cwd: string
  readonly model?: string | undefined
  readonly label?: string | undefined
  readonly turnCount?: number | undefined
  readonly worktree?: ProvisionedWorktree | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

export interface SessionStatusSnapshot {
  readonly sessionId: string
  readonly state: SessionState
  readonly cwd: string
  readonly model?: string | undefined
  readonly label?: string | undefined
  readonly worktree?: ProvisionedWorktree | undefined
  readonly turnCount: number
  readonly activeSince?: number | undefined
  readonly currentActivity?: string | undefined
  readonly lastOutput: string
  readonly lastError?: string | undefined
  readonly toolTraces: readonly OpenCodeToolTrace[]
  readonly lspDiagnostics: readonly OpenCodeDiagnosticEntry[]
  readonly alerts: readonly SessionAlert[]
  readonly handoff?: StructuredHandoff | undefined
  readonly updatedAt: number
}

export type SessionManagerListener = (snapshot: SessionStatusSnapshot) => void

export interface StartSessionInput {
  readonly cwd: string
  readonly prompt: string
  readonly model?: string | undefined
  readonly label?: string | undefined
  readonly worktree?: boolean | undefined
  readonly background?: boolean | undefined
  readonly autoBackgroundMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface FollowupSessionInput {
  readonly sessionId: string
  readonly prompt: string
  readonly model?: string | undefined
  readonly background?: boolean | undefined
  readonly autoBackgroundMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface SteerSessionInput {
  readonly sessionId: string
  readonly prompt: string
  readonly model?: string | undefined
  readonly background?: boolean | undefined
  readonly autoBackgroundMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface TurnOutcome {
  readonly sessionId: string
  readonly state: SessionState
  readonly output: string
  readonly background: boolean
  readonly autoBackgrounded?: boolean | undefined
  readonly currentActivity?: string | undefined
  readonly worktree?: ProvisionedWorktree | undefined
  readonly turnCount: number
  readonly toolTraces: readonly OpenCodeToolTrace[]
  readonly lspDiagnostics: readonly OpenCodeDiagnosticEntry[]
  readonly alerts: readonly SessionAlert[]
  readonly handoff?: StructuredHandoff | undefined
}

export type WaitMode = 'all' | 'any'

export interface WaitSessionsInput {
  readonly sessionIds: readonly string[]
  readonly mode?: WaitMode | undefined
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface WaitSessionsOutcome {
  readonly mode: WaitMode
  readonly timedOut: boolean
  readonly completedIds: readonly string[]
  readonly pendingIds: readonly string[]
  readonly sessions: readonly SessionStatusSnapshot[]
}

interface LiveSession {
  record: PersistedSessionRecord
  state: SessionState
  turnCount: number
  activeSince?: number | undefined
  lastActivityAt: number
  consecutiveToolErrors: number
  currentActivity?: string | undefined
  lastOutput: string
  lastError?: string | undefined
  toolTraces: OpenCodeToolTrace[]
  lspDiagnostics: OpenCodeDiagnosticEntry[]
  lastStreamNotifyAt?: number | undefined
  activeAbort?: AbortController | undefined
  activeTurnPromise?: Promise<void> | undefined
}

const MAX_TOOL_TRACES = 20
const MAX_DIAGNOSTICS = 20
const DEFAULT_MAX_TURNS = 8
const DEFAULT_STALL_THRESHOLD_MS = 180_000
const DEFAULT_MAX_CONCURRENT_SESSIONS = 3
const STREAM_NOTIFY_THROTTLE_MS = 2_000

export interface SessionManagerOptions {
  readonly stateDir: string
  readonly defaultModel?: string | undefined
  readonly steerAbortGraceMs: number
  readonly sseWatchdogMs: number
  readonly autoBackgroundMs?: number | undefined
  readonly maxTurnsPerSession?: number | undefined
  readonly stallThresholdMs?: number | undefined
  readonly maxConcurrentSessions?: number | undefined
}

export class OpenCodeSessionManager {
  private readonly sessions = new Map<string, LiveSession>()
  private readonly listeners = new Set<SessionManagerListener>()
  private readonly slotPool: ConcurrencySlotPool
  private readonly indexPath: string
  private loaded = false
  private eventStreamAbort: AbortController | undefined

  constructor(
    private readonly server: OpenCodeServerManager,
    private readonly logger: DshLogger,
    private readonly options: SessionManagerOptions,
  ) {
    this.indexPath = path.join(path.resolve(options.stateDir), 'sessions.json')
    this.slotPool = new ConcurrencySlotPool(options.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS)
  }

  slotStats(): SlotPoolStats {
    return this.slotPool.stats()
  }

  subscribe(listener: SessionManagerListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async start(input: StartSessionInput): Promise<TurnOutcome> {
    await this.ensureIndexLoaded()

    let worktree: ProvisionedWorktree | undefined
    let effectiveCwd = input.cwd
    if (input.worktree === true) {
      worktree = await provisionWorktree(input.cwd, input.label)
      effectiveCwd = worktree.worktreePath
    }

    const client = await this.server.ensureStarted(effectiveCwd, input.signal)
    this.ensureEventStream(client)

    const created = await client.createSession({
      directory: effectiveCwd,
      ...(input.label ? { title: input.label } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })

    const now = Date.now()
    const record: PersistedSessionRecord = {
      sessionId: created.id,
      cwd: effectiveCwd,
      model: input.model ?? this.options.defaultModel,
      label: input.label,
      ...(worktree ? { worktree } : {}),
      createdAt: now,
      updatedAt: now,
    }

    const live: LiveSession = {
      record,
      state: 'idle',
      turnCount: 0,
      lastActivityAt: now,
      consecutiveToolErrors: 0,
      lastOutput: '',
      toolTraces: [],
      lspDiagnostics: [],
    }
    this.sessions.set(created.id, live)
    this.notify(live)
    await this.persistIndex()

    return this.executeTurn(
      live,
      client,
      input.prompt,
      record.model,
      input.background === true,
      'normal',
      input.autoBackgroundMs,
      input.signal,
    )
  }

  async followup(input: FollowupSessionInput): Promise<TurnOutcome> {
    await this.ensureIndexLoaded()
    const live = await this.requireSession(input.sessionId)

    if (live.state === 'running' || live.state === 'steering') {
      throw new Error(
        `Session "${input.sessionId}" is currently ${live.state}. `
        + 'Use action "steer" to safely redirect an in-flight turn or "status" to inspect progress.',
      )
    }

    const client = await this.ensureColdResumed(live, input.signal)
    const model = input.model ?? live.record.model ?? this.options.defaultModel
    return this.executeTurn(
      live,
      client,
      input.prompt,
      model,
      input.background === true,
      'human',
      input.autoBackgroundMs,
      input.signal,
    )
  }

  /**
   * Safe steer: never blindly calls `prompt_async` into an active tool execution.
   * Instead: abort active turn -> wait for quiescence (or force server recovery) -> run steering prompt.
   */
  async steer(input: SteerSessionInput): Promise<TurnOutcome> {
    await this.ensureIndexLoaded()
    const live = await this.requireSession(input.sessionId)
    const previousState = live.state
    live.state = 'steering'
    live.currentActivity = 'Steering: aborting current turn...'
    this.notify(live)

    let client = await this.ensureColdResumed(live, input.signal)

    if (previousState === 'running' || live.activeTurnPromise) {
      live.activeAbort?.abort()
      try {
        await client.abort(live.record.sessionId, live.record.cwd, input.signal)
      } catch (error: unknown) {
        this.logger.warn('dsh-subagent-opencode: abort before steer returned error: %o', error)
      }

      const settled = await waitForPromiseWithTimeout(
        live.activeTurnPromise ?? Promise.resolve(),
        this.options.steerAbortGraceMs,
      )

      if (!settled) {
        // Recover from known OpenCode stuck-abort edge case by recycling the managed server.
        this.logger.warn(
          `dsh-subagent-opencode: session "${live.record.sessionId}" did not settle after abort; recycling server for cold resume`,
        )
        client = await this.server.restart(live.record.cwd, input.signal)
        this.ensureEventStream(client)
      }
    }

    const model = input.model ?? live.record.model ?? this.options.defaultModel
    return this.executeTurn(
      live,
      client,
      input.prompt,
      model,
      input.background === true,
      'human',
      input.autoBackgroundMs,
      input.signal,
    )
  }

  async getStatus(sessionId: string): Promise<SessionStatusSnapshot> {
    await this.ensureIndexLoaded()
    const live = await this.requireSession(sessionId)
    const snap = this.toSnapshot(live)
    const handoff = await collectStructuredHandoff({
      cwd: live.record.cwd,
      diagnostics: live.lspDiagnostics,
      turnCount: live.turnCount,
      maxTurnsPerSession: this.options.maxTurnsPerSession ?? DEFAULT_MAX_TURNS,
    })
    return { ...snap, handoff }
  }

  async listSessions(): Promise<readonly SessionStatusSnapshot[]> {
    await this.ensureIndexLoaded()
    return [...this.sessions.values()].map(live => this.toSnapshot(live))
  }

  /**
   * Block until one (`any`) or all (`all`, default) target sessions reach a settled
   * state (`idle` or `error`), or until `timeoutMs` expires. Eliminates polling loops
   * when fanning out parallel background OpenCode tasks.
   */
  async waitForSessions(input: WaitSessionsInput): Promise<WaitSessionsOutcome> {
    await this.ensureIndexLoaded()
    const uniqueIds = [...new Set(input.sessionIds.map(id => id.trim()).filter(Boolean))]
    if (uniqueIds.length === 0) {
      throw new Error('waitForSessions requires at least one sessionId.')
    }
    const mode: WaitMode = input.mode ?? 'all'
    const lives = await Promise.all(uniqueIds.map(id => this.requireSession(id)))
    const watchedSet = new Set(uniqueIds)

    const isSettled = (live: LiveSession): boolean =>
      live.state === 'idle' || live.state === 'error'
    const isConditionMet = (): boolean =>
      mode === 'any' ? lives.some(isSettled) : lives.every(isSettled)

    let timedOut = false
    if (!isConditionMet()) {
      if (input.signal?.aborted) {
        throw new Error('Wait aborted by caller.')
      }
      timedOut = await new Promise<boolean>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const cleanup = () => {
          unsubscribe()
          if (timer !== undefined) clearTimeout(timer)
          input.signal?.removeEventListener('abort', onAbort)
        }
        const onAbort = () => {
          cleanup()
          reject(new Error('Wait aborted by caller.'))
        }
        const unsubscribe = this.subscribe(snapshot => {
          if (!watchedSet.has(snapshot.sessionId)) return
          if (isConditionMet()) {
            cleanup()
            resolve(false)
          }
        })
        if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
          timer = setTimeout(() => {
            cleanup()
            resolve(true)
          }, input.timeoutMs)
          timer.unref?.()
        }
        input.signal?.addEventListener('abort', onAbort, { once: true })
        // Re-check after subscribing in case state changed synchronously before subscribe.
        if (isConditionMet()) {
          cleanup()
          resolve(false)
        }
      })
    }

    const sessions = await Promise.all(uniqueIds.map(id => this.getStatus(id)))
    const completedIds = sessions
      .filter(s => s.state === 'idle' || s.state === 'error')
      .map(s => s.sessionId)
    const pendingIds = sessions
      .filter(s => s.state === 'running' || s.state === 'steering')
      .map(s => s.sessionId)

    return {
      mode,
      timedOut,
      completedIds,
      pendingIds,
      sessions,
    }
  }

  async stop(
    sessionId: string,
    signal?: AbortSignal,
    options?: { readonly cleanupWorktree?: boolean | undefined },
  ): Promise<void> {
    await this.ensureIndexLoaded()
    const live = this.sessions.get(sessionId)
    if (!live) return

    live.activeAbort?.abort()
    try {
      const client = await this.server.ensureStarted(live.record.cwd, signal)
      await client.abort(sessionId, live.record.cwd, signal)
    } catch {
      // Best-effort remote abort.
    }
    if (options?.cleanupWorktree && live.record.worktree) {
      await cleanupWorktree(live.record.worktree)
      live.record = { ...live.record, worktree: undefined }
    }
    live.state = 'idle'
    live.activeSince = undefined
    live.currentActivity = 'Stopped by user'
    live.record = { ...live.record, updatedAt: Date.now() }
    this.notify(live)
    await this.persistIndex()
  }

  async dispose(): Promise<void> {
    this.eventStreamAbort?.abort()
    this.eventStreamAbort = undefined
    for (const live of this.sessions.values()) {
      live.activeAbort?.abort()
    }
    await this.server.dispose()
  }

  private async executeTurn(
    live: LiveSession,
    client: OpenCodeClient,
    prompt: string,
    model: string | undefined,
    background: boolean,
    priority: SlotPriority,
    autoBackgroundMs?: number,
    callerSignal?: AbortSignal,
  ): Promise<TurnOutcome> {
    const releaseSlot = await this.slotPool.acquire(priority, callerSignal)

    const turnAbort = new AbortController()
    const now = Date.now()
    live.activeAbort = turnAbort
    live.state = 'running'
    live.turnCount += 1
    live.activeSince = now
    live.lastActivityAt = now
    live.consecutiveToolErrors = 0
    live.currentActivity = `Turn #${live.turnCount}: processing prompt...`
    live.lastError = undefined
    this.notify(live)

    let detachedToBackground = background

    const forwardAbort = () => {
      if (detachedToBackground) return
      turnAbort.abort()
      // Notify remote OpenCode server so cancelling a synchronous turn in DSH
      // also stops background model/tool execution instead of burning tokens.
      void client.abort(live.record.sessionId, live.record.cwd).catch(() => undefined)
    }
    if (!background) {
      callerSignal?.addEventListener('abort', forwardAbort, { once: true })
    }

    let runPromise: Promise<void> | undefined
    runPromise = (async () => {
      try {
        const res = await client.prompt(live.record.sessionId, {
          text: prompt,
          model,
          directory: live.record.cwd,
          signal: turnAbort.signal,
        })
        live.lastOutput = res.text
        live.state = 'idle'
        live.activeSince = undefined
        live.lastActivityAt = Date.now()
        live.currentActivity = `Turn #${live.turnCount} completed`
      } catch (error: unknown) {
        if (turnAbort.signal.aborted) {
          live.state = 'idle'
          live.currentActivity = 'Turn cancelled'
        } else {
          live.state = 'error'
          live.lastError = error instanceof Error ? error.message : String(error)
          live.currentActivity = `Error: ${live.lastError.slice(0, 120)}`
        }
        live.activeSince = undefined
        live.lastActivityAt = Date.now()
        if (!detachedToBackground) throw error
      } finally {
        releaseSlot()
        callerSignal?.removeEventListener('abort', forwardAbort)
        if (live.activeAbort === turnAbort) live.activeAbort = undefined
        if (live.activeTurnPromise === runPromise) live.activeTurnPromise = undefined
        live.record = { ...live.record, model, turnCount: live.turnCount, updatedAt: Date.now() }
        this.notify(live)
        await this.persistIndex().catch(() => undefined)
      }
    })()

    live.activeTurnPromise = runPromise

    if (background) {
      return {
        sessionId: live.record.sessionId,
        state: live.state,
        output: '',
        background: true,
        autoBackgrounded: false,
        currentActivity: live.currentActivity,
        ...(live.record.worktree ? { worktree: live.record.worktree } : {}),
        turnCount: live.turnCount,
        toolTraces: [...live.toolTraces],
        lspDiagnostics: [...live.lspDiagnostics],
        alerts: this.computeAlerts(live),
      }
    }

    const effectiveAutoBg = autoBackgroundMs ?? this.options.autoBackgroundMs ?? 0
    if (effectiveAutoBg > 0) {
      const finishedInTime = await waitForPromiseWithTimeout(runPromise, effectiveAutoBg)
      if (!finishedInTime) {
        // Seamlessly transition to background without interrupting OpenCode.
        detachedToBackground = true
        callerSignal?.removeEventListener('abort', forwardAbort)
        // Suppress unhandled rejection if background turn later fails.
        void runPromise.catch(() => undefined)
        return {
          sessionId: live.record.sessionId,
          state: live.state,
          output: '',
          background: true,
          autoBackgrounded: true,
          currentActivity: live.currentActivity,
          ...(live.record.worktree ? { worktree: live.record.worktree } : {}),
          turnCount: live.turnCount,
          toolTraces: [...live.toolTraces],
          lspDiagnostics: [...live.lspDiagnostics],
          alerts: this.computeAlerts(live),
        }
      }
    }

    await runPromise

    const handoff = await collectStructuredHandoff({
      cwd: live.record.cwd,
      diagnostics: live.lspDiagnostics,
      turnCount: live.turnCount,
      maxTurnsPerSession: this.options.maxTurnsPerSession ?? DEFAULT_MAX_TURNS,
    })

    return {
      sessionId: live.record.sessionId,
      state: live.state,
      output: live.lastOutput,
      background: false,
      autoBackgrounded: false,
      currentActivity: live.currentActivity,
      ...(live.record.worktree ? { worktree: live.record.worktree } : {}),
      turnCount: live.turnCount,
      toolTraces: [...live.toolTraces],
      lspDiagnostics: [...live.lspDiagnostics],
      alerts: this.computeAlerts(live),
      handoff,
    }
  }

  private async ensureColdResumed(
    live: LiveSession,
    signal?: AbortSignal,
  ): Promise<OpenCodeClient> {
    const client = await this.server.ensureStarted(live.record.cwd, signal)
    this.ensureEventStream(client)
    const remote = await client.getSession(live.record.sessionId, live.record.cwd, signal)
    if (!remote) {
      throw new Error(
        `OpenCode session "${live.record.sessionId}" is no longer available on server (cannot cold-resume).`,
      )
    }
    return client
  }

  private ensureEventStream(client: OpenCodeClient): void {
    if (this.eventStreamAbort && !this.eventStreamAbort.signal.aborted) return
    const controller = new AbortController()
    this.eventStreamAbort = controller

    void client
      .subscribeEvents({
        signal: controller.signal,
        watchdogMs: this.options.sseWatchdogMs,
        onEvent: event => this.handleEvent(event),
        onWatchdogTimeout: () => {
          this.logger.debug?.('dsh-subagent-opencode: SSE watchdog tick')
        },
      })
      .catch(() => {
        // Stream ends cleanly on dispose/restart; next turn re-subscribes automatically.
      })
      .finally(() => {
        if (this.eventStreamAbort === controller) {
          this.eventStreamAbort = undefined
        }
      })
  }

  private handleEvent(event: OpenCodeEvent): void {
    const props = event.properties ?? {}
    const sessionId = extractSessionId(props)
    if (!sessionId) return
    const live = this.sessions.get(sessionId)
    if (!live) return

    // Any SSE event for this session proves the server/LLM stream is alive.
    const now = Date.now()
    live.lastActivityAt = now
    live.record = { ...live.record, updatedAt: now }

    // Unwrap OpenCode 1.x nested `properties.part` payload (e.g. `message.part.updated`).
    const part = props.part && typeof props.part === 'object'
      ? (props.part as Record<string, unknown>)
      : props
    const partState = part.state && typeof part.state === 'object'
      ? (part.state as Record<string, unknown>)
      : undefined

    if (event.type.includes('tool') || part.type === 'tool') {
      const toolName = String(part.tool ?? part.name ?? props.tool ?? props.name ?? 'tool')
      const rawStatus = String(partState?.status ?? part.status ?? props.status ?? 'running')
      const status: OpenCodeToolTrace['status'] =
        rawStatus === 'completed' || rawStatus === 'done'
          ? 'completed'
          : rawStatus === 'error' || rawStatus === 'failed'
            ? 'error'
            : 'running'

      const inputObj = partState?.input && typeof partState.input === 'object'
        ? (partState.input as Record<string, unknown>)
        : undefined
      const rawSummary =
        typeof partState?.title === 'string' && partState.title.trim().length > 0
          ? partState.title
          : typeof part.title === 'string' && part.title.trim().length > 0
            ? part.title
            : typeof part.summary === 'string' && part.summary.trim().length > 0
              ? part.summary
              : typeof inputObj?.filePath === 'string'
                ? inputObj.filePath
                : typeof inputObj?.command === 'string'
                  ? inputObj.command
                  : undefined
      const summary = rawSummary ? rawSummary.trim().slice(0, 160) : undefined

      const traceEntry: OpenCodeToolTrace = {
        tool: toolName,
        status,
        ...(summary ? { summary } : {}),
        timestamp: Date.now(),
      }

      // Collapse consecutive updates for the same tool call (pending -> running -> completed).
      const lastTrace = live.toolTraces[live.toolTraces.length - 1]
      if (lastTrace && lastTrace.tool === toolName && lastTrace.status === 'running' && status !== 'running') {
        live.toolTraces[live.toolTraces.length - 1] = traceEntry
      } else {
        live.toolTraces.push(traceEntry)
      }
      if (status === 'error') {
        live.consecutiveToolErrors += 1
      } else if (status === 'completed') {
        live.consecutiveToolErrors = 0
      }

      if (live.toolTraces.length > MAX_TOOL_TRACES) {
        live.toolTraces.splice(0, live.toolTraces.length - MAX_TOOL_TRACES)
      }
      live.lastActivityAt = Date.now()
      live.currentActivity = `${toolName} [${status}]${summary ? `: ${summary.slice(0, 100)}` : ''}`
      live.record = { ...live.record, updatedAt: live.lastActivityAt }
      this.notify(live)
      return
    }

    if (part.type === 'step-start') {
      live.currentActivity = 'Reasoning next step...'
      this.notify(live)
      return
    }

    if (
      event.type === 'message.part.delta'
      || part.type === 'reasoning'
      || part.type === 'text'
    ) {
      const isReasoning = part.type === 'reasoning' || props.field === 'reasoning'
      live.currentActivity = isReasoning ? 'Streaming reasoning...' : 'Streaming response...'
      if (now - (live.lastStreamNotifyAt ?? 0) >= STREAM_NOTIFY_THROTTLE_MS) {
        live.lastStreamNotifyAt = now
        this.notify(live)
      }
      return
    }

    if (event.type.includes('diagnostic') || event.type.includes('lsp')) {
      const diagnostics = Array.isArray(props.diagnostics) ? props.diagnostics : [props]
      for (const item of diagnostics) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (typeof rec.message !== 'string') continue
        live.lspDiagnostics.push({
          file: String(rec.file ?? rec.uri ?? 'unknown'),
          severity: String(rec.severity ?? 'error'),
          message: rec.message.slice(0, 200),
          ...(typeof rec.line === 'number' ? { line: rec.line } : {}),
        })
      }
      if (live.lspDiagnostics.length > MAX_DIAGNOSTICS) {
        live.lspDiagnostics.splice(0, live.lspDiagnostics.length - MAX_DIAGNOSTICS)
      }
      live.record = { ...live.record, updatedAt: Date.now() }
      this.notify(live)
    }
  }

  private computeAlerts(live: LiveSession): SessionAlert[] {
    const alerts: SessionAlert[] = []
    if (live.consecutiveToolErrors >= 3) {
      alerts.push({
        code: 'REPEATED_TOOL_ERROR',
        severity: 'error',
        message: `${live.consecutiveToolErrors} consecutive tool errors detected; consider steering or stopping.`,
      })
    }
    const stallMs = this.options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS
    if (
      (live.state === 'running' || live.state === 'steering')
      && stallMs > 0
      && Date.now() - live.lastActivityAt >= stallMs
    ) {
      alerts.push({
        code: 'SESSION_STALLED',
        severity: 'warning',
        message: `No SSE events (tool, reasoning, or output) received for ${Math.floor((Date.now() - live.lastActivityAt) / 1000)}s.`,
      })
    }
    const maxTurns = this.options.maxTurnsPerSession ?? DEFAULT_MAX_TURNS
    if (maxTurns > 0 && live.turnCount >= maxTurns) {
      alerts.push({
        code: 'TURN_BUDGET_REACHED',
        severity: 'warning',
        message: `Session reached ${live.turnCount}/${maxTurns} turns; review deliverables or escalate unresolved blockers to the user.`,
      })
    }
    return alerts
  }

  private toSnapshot(live: LiveSession): SessionStatusSnapshot {
    return {
      sessionId: live.record.sessionId,
      state: live.state,
      cwd: live.record.cwd,
      model: live.record.model,
      label: live.record.label,
      ...(live.record.worktree ? { worktree: live.record.worktree } : {}),
      turnCount: live.turnCount,
      activeSince: live.activeSince,
      currentActivity: live.currentActivity,
      lastOutput: live.lastOutput,
      lastError: live.lastError,
      toolTraces: [...live.toolTraces],
      lspDiagnostics: [...live.lspDiagnostics],
      alerts: this.computeAlerts(live),
      updatedAt: live.record.updatedAt,
    }
  }

  private notify(live: LiveSession): void {
    if (this.listeners.size === 0) return
    const snap = this.toSnapshot(live)
    for (const listener of this.listeners) {
      try {
        listener(snap)
      } catch {
        // Isolate observer errors from core execution.
      }
    }
  }

  private async requireSession(sessionId: string): Promise<LiveSession> {
    const live = this.sessions.get(sessionId)
    if (!live) {
      throw new Error(`Unknown OpenCode session "${sessionId}". Start one first with action "start".`)
    }
    return live
  }

  private async ensureIndexLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(raw) as PersistedSessionRecord[]
      if (Array.isArray(parsed)) {
        for (const rec of parsed) {
          if (rec && typeof rec.sessionId === 'string' && typeof rec.cwd === 'string') {
            this.sessions.set(rec.sessionId, {
              record: rec,
              state: 'idle',
              turnCount: typeof rec.turnCount === 'number' ? rec.turnCount : 0,
              lastActivityAt: rec.updatedAt || Date.now(),
              consecutiveToolErrors: 0,
              lastOutput: '',
              toolTraces: [],
              lspDiagnostics: [],
            })
          }
        }
      }
    } catch {
      // First run or no persisted index yet.
    }
  }

  private async persistIndex(): Promise<void> {
    const records = [...this.sessions.values()].map(s => s.record)
    await fs.mkdir(path.dirname(this.indexPath), { recursive: true })
    await fs.writeFile(this.indexPath, `${JSON.stringify(records, null, 2)}\n`, 'utf8')
  }
}

function extractSessionId(props: Record<string, unknown>): string | undefined {
  if (typeof props.sessionID === 'string') return props.sessionID
  if (typeof props.sessionId === 'string') return props.sessionId
  const part = props.part as Record<string, unknown> | undefined
  if (part && typeof part.sessionID === 'string') return part.sessionID
  const info = props.info as Record<string, unknown> | undefined
  if (info && typeof info.sessionID === 'string') return info.sessionID
  if (info && typeof info.id === 'string' && info.id.startsWith('ses_')) return info.id
  return undefined
}

async function waitForPromiseWithTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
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
