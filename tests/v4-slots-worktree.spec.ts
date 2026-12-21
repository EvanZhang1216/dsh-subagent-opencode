import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  cleanupWorktree,
  ConcurrencySlotPool,
  provisionWorktree,
} from '../src/index.js'

test('ConcurrencySlotPool enforces normal cap, reserves +1 human slot, and prioritizes human waiters', async () => {
  const pool = new ConcurrencySlotPool(1)

  // Normal slot #1 acquired
  const release1 = await pool.acquire('normal')
  assert.deepEqual(pool.stats(), { active: 1, limit: 1, queued: 0 })

  // Normal slot #2 must queue
  let normal2Acquired = false
  const normal2Promise = pool.acquire('normal').then(rel => {
    normal2Acquired = true
    return rel
  })
  assert.equal(pool.stats().queued, 1)
  assert.equal(normal2Acquired, false)

  // Human priority gets the +1 reserved slot immediately without waiting for normal #1
  const releaseHuman = await pool.acquire('human')
  assert.deepEqual(pool.stats(), { active: 2, limit: 1, queued: 1 })

  // A second human waiter jumps ahead of queued normal #2
  const order: string[] = []
  const human2Promise = pool.acquire('human').then(rel => {
    order.push('human2')
    return rel
  })
  void normal2Promise.then(() => order.push('normal2'))

  // Releasing human #1 brings active to 1 (< 2 for human, not < 1 for normal) -> wakes human #2 immediately
  releaseHuman()
  const releaseHuman2 = await human2Promise
  assert.deepEqual(order, ['human2'])

  // Release remaining slots -> normal #2 wakes up
  release1()
  releaseHuman2()
  const releaseNormal2 = await normal2Promise
  assert.equal(normal2Acquired, true)
  assert.deepEqual(order, ['human2', 'normal2'])
  releaseNormal2()
  assert.deepEqual(pool.stats(), { active: 0, limit: 1, queued: 0 })
})

test('provisionWorktree creates isolated branch checkout and cleanupWorktree removes it safely', async () => {
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wt-repo-'))
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo, stdio: 'ignore' })
    await fs.writeFile(path.join(tmpRepo, 'main.txt'), 'main-content\n', 'utf8')
    execFileSync('git', ['add', 'main.txt'], { cwd: tmpRepo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' })

    // Uncommitted change on main checkout must remain untouched
    await fs.writeFile(path.join(tmpRepo, 'dirty-main.txt'), 'keep-me\n', 'utf8')

    const wt = await provisionWorktree(tmpRepo, 'feat-auth')
    assert.ok(wt.branch.startsWith('opencode/feat-auth-'))
    assert.ok(wt.worktreePath.includes('.dsh-opencode-worktrees'))

    // Write file inside isolated worktree -> must not appear in main checkout
    await fs.writeFile(path.join(wt.worktreePath, 'isolated.txt'), 'wt-only\n', 'utf8')
    await assert.rejects(fs.access(path.join(tmpRepo, 'isolated.txt')))

    // Cleanup removes worktree directory while preserving dirty-main.txt
    await cleanupWorktree(wt)
    await assert.rejects(fs.access(wt.worktreePath))
    const preserved = await fs.readFile(path.join(tmpRepo, 'dirty-main.txt'), 'utf8')
    assert.equal(preserved, 'keep-me\n')
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true })
  }
})

test('OpenCodeSessionManager refreshes activity on streaming reasoning/delta SSE events (no false stall)', async () => {
  const { OpenCodeSessionManager } = await import('../src/opencode/session-manager.js')
  const { OpenCodeClient } = await import('../src/opencode/client.js')
  const http = await import('node:http')

  let sseRes: import('node:http').ServerResponse | undefined
  let resolveTurn: (() => void) | undefined
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (url.startsWith('/event')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      sseRes = res
      return
    }
    if (url.startsWith('/session') && req.method === 'POST' && !url.includes('/message')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ses_stream_alive' }))
      return
    }
    if (url.includes('/message') && req.method === 'POST') {
      new Promise<void>(r => { resolveTurn = r }).then(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ parts: [{ type: 'text', text: 'done' }] }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  const client = new OpenCodeClient(`http://127.0.0.1:${addr.port}`)
  const tmpState = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-stall-test-'))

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
    stallThresholdMs: 250,
  })

  try {
    const started = await manager.start({
      cwd: tmpState,
      prompt: 'long reasoning task',
      background: true,
    })
    assert.equal(started.sessionId, 'ses_stream_alive')

    // Wait 120ms, emit a reasoning delta SSE event, wait another 180ms (total 300ms > 250ms stall threshold)
    await new Promise(r => setTimeout(r, 120))
    sseRes?.write(
      `data: ${JSON.stringify({
        type: 'message.part.delta',
        properties: { sessionID: 'ses_stream_alive', field: 'reasoning', delta: 'thinking...' },
      })}\n\n`,
    )
    await new Promise(r => setTimeout(r, 180))

    const status = await manager.getStatus('ses_stream_alive')
    assert.equal(status.currentActivity, 'Streaming reasoning...')
    assert.equal(
      status.alerts.some(a => a.code === 'SESSION_STALLED'),
      false,
      'must not fire SESSION_STALLED while reasoning delta SSE events are flowing',
    )
  } finally {
    resolveTurn?.()
    sseRes?.end()
    await manager.dispose()
    server.close()
    await fs.rm(tmpState, { recursive: true, force: true })
  }
})
