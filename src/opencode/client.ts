/**
 * Lightweight, zero-dependency HTTP + SSE client for `opencode serve`.
 * Uses `node:http` / `node:https` for JSON turns (avoiding undici `fetch`'s
 * built-in 5-minute `headersTimeout` on long-running coding turns) and Node 22
 * streaming with an inactivity watchdog for SSE events.
 */

import http from 'node:http'
import https from 'node:https'

export interface OpenCodeSessionInfo {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly status?: string
}

export interface OpenCodePromptRequest {
  readonly text: string
  readonly model?: string | undefined
  readonly directory?: string | undefined
  readonly signal?: AbortSignal | undefined
}

export interface OpenCodePromptResponse {
  readonly text: string
  readonly raw?: unknown
}

export interface OpenCodeEvent {
  readonly type: string
  readonly properties?: Record<string, unknown>
}

export interface OpenCodeToolTrace {
  readonly tool: string
  readonly status: 'running' | 'completed' | 'error'
  readonly summary?: string
  readonly timestamp: number
}

export interface OpenCodeDiagnosticEntry {
  readonly file: string
  readonly severity: string
  readonly message: string
  readonly line?: number
}

export interface SubscribeEventsOptions {
  readonly signal: AbortSignal
  readonly onEvent: (event: OpenCodeEvent) => void
  readonly onWatchdogTimeout?: () => void
  readonly watchdogMs?: number
}

export class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly endpoint: string,
    message: string,
  ) {
    super(`OpenCode HTTP ${status} on ${endpoint}: ${message}`)
    this.name = 'OpenCodeHttpError'
  }
}

export class OpenCodeClient {
  private readonly baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
  }

  /** Probe whether `opencode serve` is accepting HTTP requests. */
  async health(signal?: AbortSignal): Promise<boolean> {
    for (const endpoint of ['/global/health', '/health', '/session']) {
      try {
        const res = await fetch(`${this.baseUrl}${endpoint}`, {
          method: 'GET',
          signal: signal ?? AbortSignal.timeout(2000),
        })
        if (res.ok) return true
      } catch {
        // Try next candidate endpoint.
      }
    }
    return false
  }

  /** Create a new OpenCode session bound to a specific working directory. */
  async createSession(params: {
    readonly directory: string
    readonly title?: string
    readonly signal?: AbortSignal
  }): Promise<OpenCodeSessionInfo> {
    const query = new URLSearchParams({ directory: params.directory })
    const body: Record<string, unknown> = {
      directory: params.directory,
      ...(params.title ? { title: params.title } : {}),
    }
    const data = await this.requestJson<Record<string, unknown>>(
      `/session?${query.toString()}`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          'x-opencode-directory': params.directory,
        },
        signal: params.signal,
      },
    )
    const id = typeof data.id === 'string'
      ? data.id
      : typeof (data.info as Record<string, unknown> | undefined)?.id === 'string'
        ? String((data.info as Record<string, unknown>).id)
        : undefined
    if (!id) {
      throw new Error('OpenCode createSession response did not include a session id')
    }
    return {
      id,
      directory: params.directory,
      ...(typeof data.title === 'string' ? { title: data.title } : {}),
    }
  }

  /** Fetch session metadata to verify existence / cold-resume readiness. */
  async getSession(
    sessionId: string,
    directory?: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeSessionInfo | undefined> {
    const query = directory ? `?${new URLSearchParams({ directory }).toString()}` : ''
    try {
      const data = await this.requestJson<Record<string, unknown>>(
        `/session/${encodeURIComponent(sessionId)}${query}`,
        {
          method: 'GET',
          headers: directory ? { 'x-opencode-directory': directory } : undefined,
          signal,
        },
      )
      const id = typeof data.id === 'string' ? data.id : sessionId
      return {
        id,
        ...(typeof data.title === 'string' ? { title: data.title } : {}),
        ...(typeof data.directory === 'string' ? { directory: data.directory } : {}),
        ...(typeof data.status === 'string' ? { status: data.status } : {}),
      }
    } catch (error: unknown) {
      if (error instanceof OpenCodeHttpError && error.status === 404) {
        return undefined
      }
      throw error
    }
  }

  /** Send a synchronous turn prompt to an OpenCode session and extract final assistant text. */
  async prompt(
    sessionId: string,
    req: OpenCodePromptRequest,
  ): Promise<OpenCodePromptResponse> {
    const query = req.directory
      ? `?${new URLSearchParams({ directory: req.directory }).toString()}`
      : ''

    const payload: Record<string, unknown> = {
      parts: [{ type: 'text', text: req.text }],
    }
    if (req.model) {
      const parsed = parseModelSpec(req.model)
      if (parsed) {
        payload.model = parsed
      }
    }

    const data = await this.requestJson<unknown>(
      `/session/${encodeURIComponent(sessionId)}/message${query}`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          'content-type': 'application/json',
          ...(req.directory ? { 'x-opencode-directory': req.directory } : {}),
        },
        signal: req.signal,
      },
    )

    return {
      text: extractAssistantTextFromResponse(data),
      raw: data,
    }
  }

  /** Request graceful abort of an active turn on the given session. */
  async abort(
    sessionId: string,
    directory?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const query = directory ? `?${new URLSearchParams({ directory }).toString()}` : ''
    await this.requestJson<unknown>(
      `/session/${encodeURIComponent(sessionId)}/abort${query}`,
      {
        method: 'POST',
        headers: directory ? { 'x-opencode-directory': directory } : undefined,
        signal,
      },
    )
  }

  /**
   * Subscribe to OpenCode's SSE event stream (`/event`) with an inactivity watchdog.
   */
  async subscribeEvents(options: SubscribeEventsOptions): Promise<void> {
    const res = await fetch(`${this.baseUrl}/event`, {
      method: 'GET',
      headers: { accept: 'text/event-stream' },
      signal: options.signal,
    })
    if (!res.ok || !res.body) {
      throw new OpenCodeHttpError(res.status, '/event', 'failed to open SSE stream')
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined

    const resetWatchdog = () => {
      if (watchdogTimer !== undefined) clearTimeout(watchdogTimer)
      if (options.watchdogMs && options.watchdogMs > 0) {
        watchdogTimer = setTimeout(() => {
          options.onWatchdogTimeout?.()
        }, options.watchdogMs)
        watchdogTimer.unref?.()
      }
    }

    resetWatchdog()
    try {
      while (!options.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        resetWatchdog()
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ''

        for (const frame of frames) {
          const parsed = parseSseFrame(frame)
          if (parsed) options.onEvent(parsed)
        }
      }
    } finally {
      if (watchdogTimer !== undefined) clearTimeout(watchdogTimer)
      try {
        await reader.cancel()
      } catch {
        // Ignore cancel errors on abort.
      }
    }
  }

  private async requestJson<T>(
    endpoint: string,
    init: {
      readonly method: string
      readonly body?: string
      readonly headers?: Record<string, string> | undefined
      readonly signal?: AbortSignal | undefined
    },
  ): Promise<T> {
    const targetUrl = new URL(`${this.baseUrl}${endpoint}`)
    const transport = targetUrl.protocol === 'https:' ? https : http

    const { statusCode, rawText } = await new Promise<{ statusCode: number; rawText: string }>((resolve, reject) => {
      if (init.signal?.aborted) {
        reject(new Error('Request aborted'))
        return
      }

      const headers: Record<string, string> = { ...(init.headers ?? {}) }
      if (init.body !== undefined) {
        headers['content-length'] = String(Buffer.byteLength(init.body, 'utf8'))
      }

      const req = transport.request(
        targetUrl,
        {
          method: init.method,
          headers,
          // Disable default socket/header timeouts so long multi-step coding turns
          // are bounded strictly by the caller's AbortSignal rather than undici's 5-min cap.
          timeout: 0,
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          res.on('end', () => {
            cleanup()
            resolve({
              statusCode: res.statusCode ?? 0,
              rawText: Buffer.concat(chunks).toString('utf8'),
            })
          })
          res.on('error', err => {
            cleanup()
            reject(err)
          })
        },
      )

      const onAbort = () => {
        req.destroy(new Error('Request aborted'))
      }

      const cleanup = () => {
        init.signal?.removeEventListener('abort', onAbort)
      }

      init.signal?.addEventListener('abort', onAbort, { once: true })

      req.on('error', err => {
        cleanup()
        reject(err)
      })

      if (init.body !== undefined) {
        req.write(init.body)
      }
      req.end()
    })

    if (statusCode < 200 || statusCode >= 300) {
      throw new OpenCodeHttpError(statusCode, endpoint, rawText.slice(0, 300))
    }
    if (rawText.trim().length === 0) {
      return {} as T
    }
    return JSON.parse(rawText) as T
  }
}

export function parseModelSpec(modelSpec: string): { providerID: string; modelID: string } | undefined {
  const trimmed = modelSpec.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  return {
    providerID: trimmed.slice(0, slash),
    modelID: trimmed.slice(slash + 1),
  }
}

export function parseSseFrame(frame: string): OpenCodeEvent | undefined {
  const dataLines: string[] = []
  let eventType: string | undefined
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      eventType = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim())
    }
  }
  if (dataLines.length === 0) return undefined
  const rawData = dataLines.join('\n')
  try {
    const parsed = JSON.parse(rawData) as Record<string, unknown>
    const type = typeof parsed.type === 'string' ? parsed.type : (eventType ?? 'message')
    const properties =
      parsed.properties && typeof parsed.properties === 'object'
        ? (parsed.properties as Record<string, unknown>)
        : parsed
    return { type, properties }
  } catch {
    return undefined
  }
}

export function extractAssistantTextFromResponse(data: unknown): string {
  if (typeof data === 'string') return data.trim()
  if (!data || typeof data !== 'object') return ''

  const record = data as Record<string, unknown>
  if (typeof record.text === 'string') return record.text.trim()

  const parts = Array.isArray(record.parts)
    ? record.parts
    : Array.isArray((record.message as Record<string, unknown> | undefined)?.parts)
      ? ((record.message as Record<string, unknown>).parts as unknown[])
      : undefined

  if (parts) {
    const texts: string[] = []
    for (const part of parts) {
      if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0) {
          texts.push(p.text.trim())
        }
      }
    }
    if (texts.length > 0) return texts.join('\n\n')
  }

  if (typeof record.content === 'string') return record.content.trim()
  return ''
}
