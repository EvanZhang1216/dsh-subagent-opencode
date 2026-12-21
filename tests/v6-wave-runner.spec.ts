import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { OpenCodeClient } from '../src/opencode/client.js'
import { OpenCodeSessionManager } from '../src/opencode/session-manager.js'
import { detectFileOwnershipConflicts } from '../src/opencode/wave-runner.js'
import { createOpenCodeTool } from '../src/tools/opencode-tool.js'

test('detectFileOwnershipConflicts catches exact and nested path overlaps while allowing worktree isolation', () => {
  const cwd = path.resolve(os.tmpdir(), 'wave-repo')

  // Exact overlap (with mixed slashes / ./ prefix)
  const exact = detectFileOwnershipConflicts(
    [
      { id: 'a', prompt: 'p', ownsFiles: ['./src/graph.ts'] },
      { id: 'b', prompt: 'p', ownsFiles: ['src\\graph.ts'] },
    ],
    cwd,
  )
  assert.equal(exact.length, 1)
  assert.equal(exact[0]?.taskA, 'a')
  assert.equal(exact[0]?.taskB, 'b')

  // Nested directory overlap
  const nested = detectFileOwnershipConflicts(
    [
      { id: 'a', prompt: 'p', ownsFiles: ['src/core'] },
      { id: 'b', prompt: 'p', ownsFiles: ['src/core/scheduler.ts'] },
    ],
    cwd,
  )
  assert.equal(nested.length, 1)

  // Disjoint files -> OK
  const disjoint = detectFileOwnershipConflicts(
    [
      { id: 'a', prompt: 'p', ownsFiles: ['src/graph.ts'] },
      { id: 'b', prompt: 'p', ownsFiles: ['src/journal.ts'] },
    ],
    cwd,
  )
  assert.equal(disjoint.length, 0)

  // Overlapping files isolated via worktree: true -> OK
  const isolated = detectFileOwnershipConflicts(
    [
      { id: 'a', prompt: 'p', ownsFiles: ['src/shared.ts'], worktree: true },
      { id: 'b', prompt: 'p', ownsFiles: ['src/shared.ts'], worktree: true },
    ],
    cwd,
  )
  assert.equal(isolated.length, 0)
})

test('opencode tool run_wave fans out parallel tasks, enforces owns_files, and executes deterministic verify_cmd', async () => {
  let seq = 0
  const startedPrompts: string[] = []
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (url.startsWith('/event')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      return
    }
    if (url.startsWith('/session') && req.method === 'POST' && !url.includes('/message')) {
      seq += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: `ses_wave_${seq}` }))
      return
    }
    if (url.includes('/message') && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        startedPrompts.push(Buffer.concat(chunks).toString('utf8'))
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ parts: [{ type: 'text', text: 'module implemented' }] }))
        }, 30)
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  const client = new OpenCodeClient(`http://127.0.0.1:${addr.port}`)
  const tmpState = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wave-test-'))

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
  const tool = createOpenCodeTool(manager, {
    toolName: 'opencode',
    maxPromptChars: 500,
  })
  const fakeExec = {
    signal: new AbortController().signal,
    agent: { session: { header: { cwd: tmpState } } },
  }

  try {
    // 1. Overlapping owns_files rejected before spawning any task
    await assert.rejects(
      () =>
        tool.execute(
          {
            action: 'run_wave',
            wave_name: 'Bad Wave',
            tasks: [
              { id: 't1', prompt: 'edit a', owns_files: ['src/index.ts'] },
              { id: 't2', prompt: 'edit a too', owns_files: ['src/index.ts'] },
            ],
          },
          fakeExec as never,
        ),
      /file ownership conflict/,
    )
    assert.equal(startedPrompts.length, 0)

    // 2. Clean wave with passing verify_cmd
    const rawPass = (await tool.execute(
      {
        action: 'run_wave',
        wave_name: 'Wave 1: Core',
        verify_cmd: 'node -e "console.log(\'VERIFY_OK\')"',
        tasks: [
          { id: 'graph', title: 'Graph module', prompt: 'implement graph', owns_files: ['src/graph.ts'] },
          { id: 'journal', title: 'Journal module', prompt: 'implement journal', owns_files: ['src/journal.ts'] },
        ],
      },
      fakeExec as never,
    )) as Record<string, unknown>

    assert.equal(rawPass.allSucceeded, true)
    assert.equal(startedPrompts.length, 2)
    const renderedPass = String((tool.output.render({}, rawPass)[0] as { text?: string } | undefined)?.text ?? '')
    assert.match(renderedPass, /OpenCode Wave "Wave 1: Core": PASSED \(2 tasks\)/)
    assert.match(renderedPass, /Deterministic Gate: PASS \(exit 0\)/)
    assert.match(renderedPass, /VERIFY_OK/)

    // 3. Failing verify_cmd surfaces FAIL gate cleanly
    const rawFail = (await tool.execute(
      {
        action: 'run_wave',
        wave_name: 'Wave 2: Failing Gate',
        verify_cmd: 'node -e "console.error(\'TYPE_ERR\'); process.exit(2)"',
        tasks: [{ id: 'events', prompt: 'implement events', owns_files: ['src/events.ts'] }],
      },
      fakeExec as never,
    )) as Record<string, unknown>

    assert.equal(rawFail.allSucceeded, false)
    const renderedFail = String((tool.output.render({}, rawFail)[0] as { text?: string } | undefined)?.text ?? '')
    assert.match(renderedFail, /OpenCode Wave "Wave 2: Failing Gate": NEEDS ATTENTION/)
    assert.match(renderedFail, /Deterministic Gate: FAIL \(exit 2\)/)
    assert.match(renderedFail, /TYPE_ERR/)
  } finally {
    await manager.dispose()
    server.close()
    await fs.rm(tmpState, { recursive: true, force: true })
  }
})
