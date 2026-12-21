import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  OpenCodeLiveMonitor,
  OpenCodeServerManager,
  OpenCodeSessionManager,
} from '../src/index.js'

test('OpenCodeLiveMonitor serves dashboard HTML, session JSON, live SSE updates, and stop endpoint', async () => {
  const aborted: string[] = []
  const mockOpenCode = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/global/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': ok\n\n')
      return
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ses_mon_1' }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/session/ses_mon_1/message') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ parts: [{ type: 'text', text: 'monitor-turn-ok' }] }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/session/ses_mon_1/abort') {
      aborted.push('ses_mon_1')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ aborted: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>(resolve => mockOpenCode.listen(0, '127.0.0.1', resolve))
  const mockAddr = mockOpenCode.address()
  assert.ok(mockAddr && typeof mockAddr !== 'string')
  const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}`

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-mon-'))
  const stubCtx = {
    logger: { warn: () => undefined },
    subprocess: {
      spawn() {
        throw new Error('externalServerUrl bypasses spawn')
      },
    },
  }
  const serverMgr = new OpenCodeServerManager(stubCtx, {
    inheritUserConfig: false,
    stateDir: tmpDir,
    hostname: '127.0.0.1',
    startupTimeoutMs: 5000,
    disposeGraceMs: 1000,
    externalServerUrl: mockBaseUrl,
  })
  const sessionMgr = new OpenCodeSessionManager(serverMgr, stubCtx.logger, {
    stateDir: tmpDir,
    steerAbortGraceMs: 1000,
    sseWatchdogMs: 10_000,
  })
  const monitor = new OpenCodeLiveMonitor(sessionMgr, stubCtx.logger, {
    hostname: '127.0.0.1',
    port: 0,
  })

  try {
    const url = await monitor.start()
    assert.ok(url && url.startsWith('http://127.0.0.1:'))

    // 1. Dashboard HTML
    const htmlRes = await fetch(`${url}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /OpenCode Live Monitor/)

    // 2. Subscribe to SSE stream and verify live update on session start
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${url}/api/events`, { signal: sseAbort.signal })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()

    const firstChunk = await reader.read()
    assert.match(decoder.decode(firstChunk.value), /event: snapshot/)

    await sessionMgr.start({ cwd: tmpDir, prompt: 'hello monitor', label: 'mon-test' })

    const nextChunk = await reader.read()
    const nextText = decoder.decode(nextChunk.value)
    assert.match(nextText, /event: update/)
    assert.match(nextText, /ses_mon_1/)
    sseAbort.abort()

    // 3. JSON sessions list
    const listRes = await fetch(`${url}/api/sessions`)
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { sessions: Array<{ sessionId: string; turnCount: number }> }
    assert.equal(listJson.sessions.length, 1)
    assert.equal(listJson.sessions[0]?.sessionId, 'ses_mon_1')
    assert.equal(listJson.sessions[0]?.turnCount, 1)

    // 4. One-click Stop API
    const stopRes = await fetch(`${url}/api/sessions/ses_mon_1/stop`, { method: 'POST' })
    assert.equal(stopRes.status, 200)
    assert.ok(aborted.includes('ses_mon_1'))
  } finally {
    await monitor.dispose()
    await sessionMgr.dispose()
    await new Promise<void>(resolve => mockOpenCode.close(() => resolve()))
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
