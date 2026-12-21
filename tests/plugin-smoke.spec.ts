import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  apply,
  formatSafeDiagnostic,
  inject,
  name,
  truncateOutputForParent,
  type DshContext,
  type DshSubagentProvider,
  type DshToolDefinition,
} from '../src/index.js'

test('plugin exports named Cordis metadata and registers both tracks cleanly', async () => {
  assert.equal(name, 'subagent-opencode')
  assert.deepEqual(inject, ['tools', 'subprocess'])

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
      return
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ses_smoke' }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/session/ses_smoke/message') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ parts: [{ type: 'text', text: 'smoke-ok' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-smoke-'))
  const registeredTools: DshToolDefinition[] = []
  const registeredProviders: DshSubagentProvider[] = []

  const ctx: DshContext = {
    logger: { warn: () => undefined },
    tools: {
      register(tool) {
        registeredTools.push(tool)
        return () => undefined
      },
    },
    subagents: {
      registerProvider(provider) {
        registeredProviders.push(provider)
        return () => undefined
      },
    },
    subprocess: {
      spawn() {
        throw new Error('externalServerUrl used in smoke test')
      },
    },
  }

  const dispose = apply(ctx, {
    stateDir: tmpDir,
    externalServerUrl: baseUrl,
    enableMonitor: false,
  })

  try {
    assert.equal(registeredTools.length, 1)
    assert.equal(registeredTools[0]?.name, 'opencode')
    assert.equal(registeredProviders.length, 1)
    assert.equal(registeredProviders[0]?.name, 'opencode')

    // Track A tool call
    const toolResult = await registeredTools[0]!.execute(
      { action: 'start', prompt: 'hello' },
      { cwd: tmpDir, signal: new AbortController().signal },
    )
    const rendered = registeredTools[0]!.output.render({}, toolResult)
    assert.match(String(rendered[0]?.text ?? ''), /smoke-ok/)

    // Track B subagent provider call
    const run = await registeredProviders[0]!.start({
      cwd: tmpDir,
      prompt: [{ type: 'text', text: 'hello via subagent' }],
      parent: { cwd: tmpDir },
      signal: new AbortController().signal,
    })
    const subagentResult = await run.result
    assert.equal(subagentResult.stopReason, 'completed')
    assert.equal(subagentResult.output[0]?.text, 'smoke-ok')
    await run.dispose()
  } finally {
    dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('formatSafeDiagnostic respects 4096-byte bound and sanitizes delimiters', () => {
  const diag = formatSafeDiagnostic('run\nstage', 'execution;error', { detail: 'x'.repeat(5000) })
  assert.ok(Buffer.byteLength(diag, 'utf8') <= 4096)
  assert.equal(diag.includes('\n'), false)
  assert.match(diag, /^Subagent failure \(provider: opencode;/)
})

test('apply injects systemPrompt delegation guidance according to delegationMode', () => {
  const sections: Array<{ name: string; order: number; text: string }> = []
  const makeCtx = (): DshContext => ({
    logger: { warn: () => undefined },
    tools: { register: () => () => undefined },
    subprocess: { spawn: () => { throw new Error('unused') } },
    get<T>(key: string) {
      if (key !== 'systemPrompt') return undefined
      return {
        section(entry: { name: string; order: number; text: string }) {
          sections.push(entry)
          return () => undefined
        },
      } as T
    },
  })

  const d1 = apply(makeCtx(), { delegationMode: 'prefer', enableMonitor: false })
  assert.equal(sections.length, 1)
  assert.equal(sections[0]?.name, 'tool:opencode')
  assert.match(sections[0]?.text ?? '', /Preferred Implementation Engine/)
  d1()

  const d2 = apply(makeCtx(), { delegationMode: 'aggressive', enableMonitor: false })
  assert.equal(sections.length, 2)
  assert.match(sections[1]?.text ?? '', /Mandatory Delegation Policy/)
  d2()

  const d3 = apply(makeCtx(), { delegationMode: 'passive', enableMonitor: false })
  assert.equal(sections.length, 2)
  d3()
})

test('truncateOutputForParent preserves head and tail within maxChars budget', () => {
  const short = 'hello'
  assert.equal(truncateOutputForParent(short, 1000), short)

  const long = `HEAD_MARKER_${'a'.repeat(5000)}_TAIL_MARKER`
  const clipped = truncateOutputForParent(long, 600)
  assert.ok(clipped.length < long.length)
  assert.ok(clipped.startsWith('HEAD_MARKER_'))
  assert.ok(clipped.endsWith('_TAIL_MARKER'))
  assert.match(clipped, /truncated \d+ chars/)
})
