import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { OpenCodeClient } from '../src/opencode/client.js'
import { OpenCodeSessionManager } from '../src/opencode/session-manager.js'
import { createOpenCodeTool } from '../src/tools/opencode-tool.js'
import { buildDelegationGuidance } from '../src/tools/prompt-guidance.js'
import { resolveConfig } from '../src/index.js'

test('waitForSessions supports any, all, and timeout without polling', async () => {
  let seq = 0
  const resolvers = new Map<string, () => void>()
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (url.startsWith('/event')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      return
    }
    if (url.startsWith('/session') && req.method === 'POST' && !url.includes('/message')) {
      seq += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: `ses_w_${seq}` }))
      return
    }
    if (url.includes('/message') && req.method === 'POST') {
      const id = url.split('/')[2] ?? 'unknown'
      new Promise<void>(r => { resolvers.set(id, r) }).then(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ parts: [{ type: 'text', text: `done:${id}` }] }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  const client = new OpenCodeClient(`http://127.0.0.1:${addr.port}`)
  const tmpState = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wait-test-'))

  const fakeServer = {
    ensureStarted: async () => client,
    restart: async () => client,
    dispose: async () => {},
  }
  const noopLogger = { info() {}, warn() {}, error() {}, debug() {} }
  const manager = new OpenCodeSessionManager(fakeServer as never, noopLogger, {
    stateDir: tmpState,
    steerAbortGraceMs: 500,
    sseWatchdogMs: 10_000,
    maxConcurrentSessions: 3,
  })

  try {
    const s1 = await manager.start({ cwd: tmpState, prompt: 'task 1', background: true })
    const s2 = await manager.start({ cwd: tmpState, prompt: 'task 2', background: true })

    // Timeout while both still running
    const timed = await manager.waitForSessions({
      sessionIds: [s1.sessionId, s2.sessionId],
      mode: 'all',
      timeoutMs: 80,
    })
    assert.equal(timed.timedOut, true)
    assert.equal(timed.pendingIds.length, 2)

    // Mode 'any': resolves as soon as s1 completes
    const anyPromise = manager.waitForSessions({
      sessionIds: [s1.sessionId, s2.sessionId],
      mode: 'any',
      timeoutMs: 3000,
    })
    setTimeout(() => resolvers.get(s1.sessionId)?.(), 40)
    const anyRes = await anyPromise
    assert.equal(anyRes.timedOut, false)
    assert.deepEqual(anyRes.completedIds, [s1.sessionId])
    assert.deepEqual(anyRes.pendingIds, [s2.sessionId])

    // Mode 'all': waits until s2 also settles
    const allPromise = manager.waitForSessions({
      sessionIds: [s1.sessionId, s2.sessionId],
      mode: 'all',
      timeoutMs: 3000,
    })
    setTimeout(() => resolvers.get(s2.sessionId)?.(), 40)
    const allRes = await allPromise
    assert.equal(allRes.timedOut, false)
    assert.equal(allRes.completedIds.length, 2)
    assert.equal(allRes.pendingIds.length, 0)
  } finally {
    for (const r of resolvers.values()) r()
    await manager.dispose()
    server.close()
    await fs.rm(tmpState, { recursive: true, force: true })
  }
})

test('opencode tool hard-rejects prompts exceeding maxPromptChars and defaults to selective SDD mode', async () => {
  const resolved = resolveConfig({})
  assert.equal(resolved.delegationMode, 'selective')
  assert.equal(resolved.maxPromptChars, 6000)

  const guidance = buildDelegationGuidance('opencode', 'selective')
  assert.ok(guidance && guidance.includes('Selective SDD Engine'))
  assert.ok(guidance.includes('action: "run_wave"'))

  const fakeManager = {
    start: async () => { throw new Error('should not be called when prompt exceeds limit') },
    followup: async () => { throw new Error('should not be called') },
    steer: async () => { throw new Error('should not be called') },
    getStatus: async () => { throw new Error('should not be called') },
    listSessions: async () => [],
    waitForSessions: async () => { throw new Error('should not be called') },
    stop: async () => {},
  }
  const tool = createOpenCodeTool(fakeManager as never, {
    toolName: 'opencode',
    maxPromptChars: 100,
  })
  const fakeExec = {
    signal: new AbortController().signal,
    agent: { session: { header: { cwd: process.cwd() } } },
  }

  await assert.rejects(
    () => tool.execute({ action: 'start', prompt: 'x'.repeat(101) }, fakeExec as never),
    /exceeds maxPromptChars \(100\)/,
  )
})
