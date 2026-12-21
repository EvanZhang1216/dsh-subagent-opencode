import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  OpenCodeServerManager,
  OpenCodeSessionManager,
} from '../src/opencode/index.js'

interface MockServerState {
  readonly baseUrl: string
  readonly abortedSessions: string[]
  readonly receivedPrompts: Array<{ sessionId: string; text: string; model?: unknown }>
  pushSseEvent(event: Record<string, unknown>): void
  close(): Promise<void>
}

async function startMockOpenCodeServer(): Promise<MockServerState> {
  const sessions = new Map<string, { id: string; directory: string; title?: string }>()
  const abortedSessions: string[] = []
  const receivedPrompts: Array<{ sessionId: string; text: string; model?: unknown }> = []
  const sseClients = new Set<http.ServerResponse>()
  let counter = 0
  let inFlightResolvers = new Map<string, () => void>()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/global/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ healthy: true }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/event') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }

    if (req.method === 'POST' && url.pathname === '/session') {
      const body = await readJsonBody(req)
      counter += 1
      const id = `ses_${counter}`
      const directory = String(body.directory ?? url.searchParams.get('directory') ?? '')
      sessions.set(id, { id, directory, ...(typeof body.title === 'string' ? { title: body.title } : {}) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, directory }))
      return
    }

    const sessionMatch = url.pathname.match(/^\/session\/([^/]+)$/)
    if (req.method === 'GET' && sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]!)
      const found = sessions.get(id)
      if (!found) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(found))
      return
    }

    const abortMatch = url.pathname.match(/^\/session\/([^/]+)\/abort$/)
    if (req.method === 'POST' && abortMatch) {
      const id = decodeURIComponent(abortMatch[1]!)
      abortedSessions.push(id)
      const release = inFlightResolvers.get(id)
      if (release) {
        inFlightResolvers.delete(id)
        release()
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ aborted: true }))
      return
    }

    const msgMatch = url.pathname.match(/^\/session\/([^/]+)\/message$/)
    if (req.method === 'POST' && msgMatch) {
      const id = decodeURIComponent(msgMatch[1]!)
      const body = await readJsonBody(req)
      const parts = Array.isArray(body.parts) ? body.parts : []
      const text = String((parts[0] as Record<string, unknown> | undefined)?.text ?? '')
      receivedPrompts.push({ sessionId: id, text, model: body.model })

      if (text.includes('SLOW_TASK')) {
        await new Promise<void>(resolve => {
          inFlightResolvers.set(id, resolve)
          req.on('close', resolve)
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ parts: [{ type: 'text', text: 'aborted-slow-task' }] }))
        return
      }

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          parts: [{ type: 'text', text: `echo:${id}:${text}` }],
        }),
      )
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    abortedSessions,
    receivedPrompts,
    pushSseEvent(event: Record<string, unknown>) {
      const frame = `data: ${JSON.stringify(event)}\n\n`
      for (const client of sseClients) {
        client.write(frame)
      }
    },
    async close() {
      for (const client of sseClients) client.end()
      sseClients.clear()
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    },
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {}
}

test('OpenCodeSessionManager supports start, followup, cold resume, SSE traces, and safe steer', async () => {
  const mock = await startMockOpenCodeServer()
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-sm-'))

  const stubCtx = {
    logger: { warn: () => undefined },
    subprocess: {
      spawn() {
        throw new Error('externalServerUrl should bypass local spawn')
      },
    },
  }

  const createManager = () => {
    const server = new OpenCodeServerManager(stubCtx, {
      inheritUserConfig: false,
      stateDir: tmpDir,
      hostname: '127.0.0.1',
      startupTimeoutMs: 5000,
      disposeGraceMs: 1000,
      externalServerUrl: mock.baseUrl,
    })
    return new OpenCodeSessionManager(server, stubCtx.logger, {
      stateDir: tmpDir,
      defaultModel: 'anthropic/claude-sonnet-4-6',
      steerAbortGraceMs: 2000,
      sseWatchdogMs: 10_000,
    })
  }

  const manager1 = createManager()
  try {
    // 1. Start session
    const started = await manager1.start({
      cwd: tmpDir,
      prompt: 'Implement feature A',
      label: 'feat-a',
    })
    assert.equal(started.sessionId, 'ses_1')
    assert.equal(started.output, 'echo:ses_1:Implement feature A')
    assert.equal(started.state, 'idle')

    // 2. Push OpenCode 1.x nested `properties.part` SSE tool trace + LSP diagnostic events
    await new Promise(r => setTimeout(r, 50))
    mock.pushSseEvent({
      type: 'message.part.updated',
      properties: {
        part: {
          sessionID: 'ses_1',
          type: 'tool',
          tool: 'edit',
          state: {
            status: 'running',
            input: { filePath: 'src/app.ts' },
          },
        },
      },
    })
    mock.pushSseEvent({
      type: 'message.part.updated',
      properties: {
        part: {
          sessionID: 'ses_1',
          type: 'tool',
          tool: 'edit',
          state: {
            status: 'completed',
            title: 'Updated src/app.ts',
          },
        },
      },
    })
    mock.pushSseEvent({
      type: 'lsp.diagnostics',
      properties: {
        sessionID: 'ses_1',
        file: 'src/app.ts',
        severity: 'error',
        line: 42,
        message: 'Type string is not assignable to number',
      },
    })
    await new Promise(r => setTimeout(r, 50))

    const snap = await manager1.getStatus('ses_1')
    assert.equal(snap.toolTraces.length, 1, 'running -> completed for same tool should collapse cleanly')
    assert.equal(snap.toolTraces[0]?.tool, 'edit')
    assert.equal(snap.toolTraces[0]?.status, 'completed')
    assert.equal(snap.toolTraces[0]?.summary, 'Updated src/app.ts')
    assert.equal(snap.lspDiagnostics.length, 1)
    assert.equal(snap.lspDiagnostics[0]?.line, 42)

    // 3. Dispose manager1 and cold-resume from manager2 using persisted sessions.json
    await manager1.dispose()
    const manager2 = createManager()
    try {
      const follow = await manager2.followup({
        sessionId: 'ses_1',
        prompt: 'Fix the type error',
      })
      assert.equal(follow.output, 'echo:ses_1:Fix the type error')

      // 4. Safe steer on an active background slow task
      const bg = await manager2.followup({
        sessionId: 'ses_1',
        prompt: 'SLOW_TASK refactor everything',
        background: true,
      })
      assert.equal(bg.background, true)
      assert.equal(bg.state, 'running')

      const steered = await manager2.steer({
        sessionId: 'ses_1',
        prompt: 'Stop refactoring, only add unit tests',
      })
      assert.ok(mock.abortedSessions.includes('ses_1'), 'steer must abort in-flight turn first')
      assert.equal(steered.output, 'echo:ses_1:Stop refactoring, only add unit tests')
      assert.equal(steered.state, 'idle')

      // 5. Caller cancellation on a synchronous turn must propagate remote /abort
      const beforeAbortCount = mock.abortedSessions.length
      const cancelController = new AbortController()
      const slowTurn = manager2.followup({
        sessionId: 'ses_1',
        prompt: 'SLOW_TASK cancelled by user',
        signal: cancelController.signal,
      })
      setTimeout(() => cancelController.abort(), 60)
      await assert.rejects(slowTurn, /abort/i)
      await new Promise(r => setTimeout(r, 80))
      assert.ok(
        mock.abortedSessions.length > beforeAbortCount,
        'caller AbortSignal must propagate remote /abort to OpenCode server',
      )
      const afterCancel = await manager2.getStatus('ses_1')
      assert.equal(afterCancel.state, 'idle')
    } finally {
      await manager2.dispose()
    }
  } finally {
    await mock.close()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
