/**
 * Structural contracts mirroring the public DeepSeek Harness (dsh) seams.
 *
 * Isolating all `@deepseek-ai/*` shapes behind this thin adapter layer lets
 * `dsh-subagent-opencode` survive upstream DSH type or minor API changes
 * without modifying core OpenCode engine code, and keeps unit tests runnable
 * without requiring the full DSH monorepo at test time.
 */

import type { Readable, Writable } from 'node:stream'

export interface DshLogger {
  debug?(message: string, ...args: unknown[]): void
  info?(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error?(message: string, ...args: unknown[]): void
}

export interface DshContentTextBlock {
  readonly type: 'text'
  readonly text: string
}

export type DshContentBlock = DshContentTextBlock | { readonly type: string; readonly [key: string]: unknown }

export interface DshSubprocessOutcome {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
}

export interface DshSubprocessStdio {
  readonly stdin: 'ignore' | 'pipe' | { readonly data: string }
  readonly stdout: 'pipe' | 'inherit' | { readonly maxBytes: number }
  readonly stderr: 'pipe' | 'inherit' | { readonly maxBytes: number }
}

export interface DshSubprocessSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: DshSubprocessStdio
  readonly graceMs: number
  readonly signal?: AbortSignal | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}

export interface DshSubprocessHandle {
  readonly stdin?: Writable | null | undefined
  readonly stdout?: Readable | null | undefined
  readonly stderr?: Readable | null | undefined
  readonly done: Promise<DshSubprocessOutcome>
  terminate?(signal?: NodeJS.Signals): void
  waitForExit?(timeoutMs?: number): Promise<DshSubprocessOutcome | undefined>
}

export interface DshSubprocessService {
  spawn(spec: DshSubprocessSpawnSpec): DshSubprocessHandle
}

export interface DshSessionLike {
  readonly id?: string
  readonly header?: { readonly cwd?: string }
}

export interface DshWorkingDirectoryService {
  get?(session: DshSessionLike): string | undefined
}

export interface DshSystemPromptService {
  section(entry: {
    readonly name: string
    readonly order: number
    readonly text: string
  }): (() => void) | void
}

export interface DshAgentLike {
  readonly id?: string
  readonly sessionId?: string
  readonly session?: DshSessionLike
  readonly cwd?: string
  getCwd?(): string
  readonly workingDirectory?: string
}

export interface DshToolRunContext {
  readonly callId?: string
  readonly agent?: DshAgentLike | undefined
  readonly cwd?: string | undefined
  readonly signal: AbortSignal
}

export interface DshToolOutputDefinition {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: unknown): DshContentBlock[]
  presentationMeta?(args: unknown, value: unknown): unknown
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: DshToolOutputDefinition
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  presentCall?(args: unknown): Record<string, unknown> | undefined
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>
}

export interface DshToolsService {
  register(tool: DshToolDefinition): (() => void) | void
}

export interface DshSubagentCapabilities {
  readonly agentOptions: boolean
  readonly agentPreset: boolean
  readonly outputSchema: boolean
  readonly depthLimit: boolean
}

export interface DshResolvedSubagentStartRequest {
  readonly cwd: string
  readonly label?: string
  readonly prompt: readonly DshContentBlock[]
  readonly parent: DshAgentLike
  readonly signal: AbortSignal
}

export type DshSubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'

export interface DshSubagentResult {
  readonly output: readonly DshContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: DshSubagentStopReason
}

export interface DshSubagentRun {
  readonly id: string
  readonly result: Promise<DshSubagentResult>
  dispose(): Promise<void>
}

export interface DshSubagentProvider {
  readonly name: string
  readonly capabilities: DshSubagentCapabilities
  readonly inheritsParentContext: boolean
  start(request: DshResolvedSubagentStartRequest): Promise<DshSubagentRun>
}

export interface DshSubagentsService {
  registerProvider(provider: DshSubagentProvider): () => void
}

export interface DshResolvedCredential {
  readonly value: string
  readonly source?: string
}

export interface DshCredentialsService {
  resolve?(name: string): Promise<string | DshResolvedCredential | undefined> | string | DshResolvedCredential | undefined
  get?(name: string): Promise<string | DshResolvedCredential | undefined> | string | DshResolvedCredential | undefined
}

export interface DshContext {
  readonly logger: DshLogger
  readonly tools: DshToolsService
  readonly subagents?: DshSubagentsService | undefined
  readonly subprocess: DshSubprocessService
  readonly credentials?: DshCredentialsService | undefined
  get?<T = unknown>(key: string): T | undefined
  inject?(deps: readonly string[], callback: (ctx: DshContext) => void): void
  effect?(callback: () => (() => void) | void): () => void
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void
}

export const NO_START_CAPABILITIES: DshSubagentCapabilities = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
})
