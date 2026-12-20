/**
 * Track B (Standard Compatibility): Registers a compliant one-shot `SubagentProvider`
 * on `ctx.subagents` so users and presets relying on `@deepseek-ai/dsh-tool-subagent`
 * can invoke OpenCode through the standard DSH subagent catalog & capacity controls.
 */

import crypto from 'node:crypto'
import {
  assertUsableCwd,
  extractPromptText,
  formatSafeDiagnostic,
  NO_START_CAPABILITIES,
  type DshLogger,
  type DshResolvedSubagentStartRequest,
  type DshSubagentProvider,
  type DshSubagentResult,
  type DshSubagentRun,
} from '../dsh-adapter/index.js'
import { OpenCodeBinaryNotFoundError, type OpenCodeSessionManager } from '../opencode/index.js'

export class OpenCodeSubagentProvider implements DshSubagentProvider {
  readonly capabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly manager: OpenCodeSessionManager,
    private readonly logger: DshLogger,
  ) {}

  async start(request: DshResolvedSubagentStartRequest): Promise<DshSubagentRun> {
    if (request.signal.aborted) {
      throw new Error('dsh-subagent-opencode: request was aborted before startup')
    }

    const cwd = assertUsableCwd(request.cwd)
    const promptText = extractPromptText(request.prompt)
    if (promptText.length === 0) {
      throw new Error('dsh-subagent-opencode: subagent prompt must contain non-empty text')
    }

    const runId = `opencode-${crypto.randomUUID()}`
    const controller = new AbortController()
    let remoteSessionId: string | undefined
    let disposed = false

    const forwardAbort = () => controller.abort()
    request.signal.addEventListener('abort', forwardAbort, { once: true })

    const resultPromise: Promise<DshSubagentResult> = (async (): Promise<DshSubagentResult> => {
      try {
        const outcome = await this.manager.start({
          cwd,
          prompt: promptText,
          label: request.label,
          background: false,
          signal: controller.signal,
        })
        remoteSessionId = outcome.sessionId

        if (controller.signal.aborted) {
          return {
            output: outcome.output ? [{ type: 'text', text: outcome.output }] : [],
            stopReason: 'aborted',
          }
        }

        if (outcome.output.trim().length === 0) {
          return {
            output: [],
            stopReason: 'error',
            diagnostic: formatSafeDiagnostic('turn', 'empty-output'),
          }
        }

        return {
          output: [{ type: 'text', text: outcome.output }],
          stopReason: 'completed',
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        const category = error instanceof OpenCodeBinaryNotFoundError ? 'binary-not-found' : 'execution-error'
        this.logger.warn(`dsh-subagent-opencode "${this.name}": run failed (${category}): %o`, error)
        return {
          output: [],
          stopReason: 'error',
          diagnostic: formatSafeDiagnostic('run', category),
        }
      } finally {
        request.signal.removeEventListener('abort', forwardAbort)
      }
    })()

    return {
      id: runId,
      result: resultPromise,
      async dispose(): Promise<void> {
        if (disposed) return
        disposed = true
        controller.abort()
        if (remoteSessionId) {
          await Promise.resolve().then(() => undefined)
        }
      },
    }
  }
}
