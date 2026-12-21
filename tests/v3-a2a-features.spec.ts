import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  collectStructuredHandoff,
  OpenCodeServerManager,
  OpenCodeSessionManager,
} from '../src/index.js'

test('collectStructuredHandoff gathers git changed files, diffStat, and LSP counts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-handoff-'))
  try {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' })
    await fs.writeFile(path.join(tmpDir, 'a.ts'), 'export const a = 1\n', 'utf8')
    execFileSync('git', ['add', 'a.ts'], { cwd: tmpDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' })

    // Modify tracked file and add untracked file
    await fs.writeFile(path.join(tmpDir, 'a.ts'), 'export const a = 2\n', 'utf8')
    await fs.writeFile(path.join(tmpDir, 'b.ts'), 'export const b = 3\n', 'utf8')

    const handoff = await collectStructuredHandoff({
      cwd: tmpDir,
      diagnostics: [
        { file: 'a.ts', severity: 'error', message: 'boom', line: 1 },
        { file: 'b.ts', severity: 'warning', message: 'unused', line: 1 },
      ],
      turnCount: 3,
      maxTurnsPerSession: 8,
    })

    assert.equal(handoff.isGitRepo, true)
    assert.ok(handoff.changedFiles.some(line => line.includes('a.ts')))
    assert.ok(handoff.changedFiles.some(line => line.includes('b.ts')))
    assert.match(handoff.diffStat ?? '', /a\.ts/)
    assert.equal(handoff.lspErrorCount, 1)
    assert.equal(handoff.lspWarningCount, 1)
    assert.equal(handoff.turnCount, 3)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('SessionManager supports autoBackgroundMs handoff, repeated tool error alerts, and turn budget', async () => {
  const sseClients = new Set<http.ServerResponse>()
  let releaseSlow: (() => void) | undefined

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/global/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': ok\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ses_v3' }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/session/ses_v3') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ses_v3' }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/session/ses_v3/message') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { parts?: Array<{ text?: string }> }
      const text = body.parts?.[0]?.text ?? ''
      if (text.includes('AUTO_BG')) {
        await new Promise<void>(resolve => {
          releaseSlow = resolve
        })
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ parts: [{ type: 'text', text: `done:${text}` }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-v3-sm-'))
  const stubCtx = {
    logger: { warn: () => undefined },
    subprocess: {
      spawn() {
        throw new Error('externalServerUrl bypasses spawn')
      },
    },
  }

  const srvMgr = new OpenCodeServerManager(stubCtx, {
    inheritUserConfig: false,
    stateDir: tmpDir,
    hostname: '127.0.0.1',
    startupTimeoutMs: 5000,
    disposeGraceMs: 1000,
    externalServerUrl: baseUrl,
  })
  const manager = new OpenCodeSessionManager(srvMgr, stubCtx.logger, {
    stateDir: tmpDir,
    steerAbortGraceMs: 1000,
    sseWatchdogMs: 10_000,
    autoBackgroundMs: 80,
    maxTurnsPerSession: 2,
  })

  try {
    // 1. Auto-backgrounding when a turn exceeds autoBackgroundMs
    const autoBg = await manager.start({
      cwd: tmpDir,
      prompt: 'AUTO_BG long task',
    })
    assert.equal(autoBg.background, true)
    assert.equal(autoBg.autoBackgrounded, true)
    assert.equal(autoBg.state, 'running')

    // 2. Push 3 consecutive tool errors over SSE -> triggers REPEATED_TOOL_ERROR alert
    await new Promise(r => setTimeout(r, 40))
    for (let i = 0; i < 3; i += 1) {
      const frame = `data: ${JSON.stringify({
        type: 'message.part.updated',
        properties: {
          part: {
            sessionID: 'ses_v3',
            type: 'tool',
            tool: 'bash',
            state: { status: 'error', title: `fail ${i}` },
          },
        },
      })}\n\n`
      for (const client of sseClients) client.write(frame)
    }
    await new Promise(r => setTimeout(r, 40))

    const snapDuring = await manager.getStatus('ses_v3')
    assert.ok(
      snapDuring.alerts.some(a => a.code === 'REPEATED_TOOL_ERROR'),
      'expected REPEATED_TOOL_ERROR alert after 3 consecutive tool errors',
    )

    // Release slow turn and wait for idle
    releaseSlow?.()
    await new Promise(r => setTimeout(r, 80))

    // 3. Second turn hits maxTurnsPerSession (2) -> triggers TURN_BUDGET_REACHED alert
    const turn2 = await manager.followup({
      sessionId: 'ses_v3',
      prompt: 'quick followup',
    })
    assert.equal(turn2.background, false)
    assert.equal(turn2.output, 'done:quick followup')
    assert.equal(turn2.turnCount, 2)
    assert.ok(
      turn2.alerts.some(a => a.code === 'TURN_BUDGET_REACHED'),
      'expected TURN_BUDGET_REACHED alert at turn 2/2',
    )
    assert.ok(turn2.handoff, 'completed synchronous turn must attach StructuredHandoff')
  } finally {
    for (const c of sseClients) c.end()
    await manager.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
