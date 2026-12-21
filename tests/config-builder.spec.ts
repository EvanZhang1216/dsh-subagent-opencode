import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildOpenCodeEnvironment,
  OpenCodeBinaryNotFoundError,
  resolveOpenCodeBinary,
} from '../src/opencode/index.js'

test('buildOpenCodeEnvironment isolates XDG dirs by default and never writes raw API keys to disk', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-cfg-'))
  try {
    const built = await buildOpenCodeEnvironment(
      {
        get<T>(key: string) {
          if (key !== 'credentials') return undefined
          return {
            async resolve(name: string) {
              return name === 'CUSTOM_GATEWAY_KEY'
                ? { value: 'sk-super-secret-value', source: 'file' }
                : undefined
            },
          } as T
        },
      },
      {
        defaultModel: 'my-gw/claude-sonnet-4-6',
        inheritUserConfig: false,
        stateDir: tmpDir,
        provider: {
          id: 'my-gw',
          baseURL: 'https://gateway.example.com/v1',
          apiKeyEnv: 'CUSTOM_GATEWAY_KEY',
          npm: '@ai-sdk/openai-compatible',
        },
      },
    )

    assert.ok(built.env.XDG_CONFIG_HOME?.startsWith(tmpDir))
    assert.ok(built.env.XDG_DATA_HOME?.startsWith(tmpDir))
    assert.equal(built.env.OPENCODE_CONFIG, built.configPath)
    assert.equal(built.env.OPENCODE_DSH_API_KEY_MY_GW, 'sk-super-secret-value')

    const diskJson = await fs.readFile(built.configPath, 'utf8')
    assert.equal(diskJson.includes('sk-super-secret-value'), false, 'API key must not be persisted in opencode.json')

    const parsed = JSON.parse(diskJson) as Record<string, unknown>
    assert.equal(parsed.permission, 'allow')
    assert.equal(parsed.model, 'my-gw/claude-sonnet-4-6')
    const provider = (parsed.provider as Record<string, Record<string, unknown>>)['my-gw']
    assert.equal((provider?.options as Record<string, unknown>)?.apiKey, '{env:OPENCODE_DSH_API_KEY_MY_GW}')
    assert.equal((provider?.options as Record<string, unknown>)?.baseURL, 'https://gateway.example.com/v1')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('buildOpenCodeEnvironment preserves user XDG dirs when inheritUserConfig is true', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-inherit-'))
  try {
    const built = await buildOpenCodeEnvironment(
      {},
      {
        inheritUserConfig: true,
        stateDir: tmpDir,
      },
    )
    assert.equal(built.env.XDG_CONFIG_HOME, undefined)
    assert.equal(built.env.XDG_DATA_HOME, undefined)
    assert.equal(built.env.OPENCODE_CONFIG, built.configPath)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('buildOpenCodeEnvironment auto-forwards DSH DEEPSEEK_API_KEY with zero config', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-auto-'))
  try {
    const built = await buildOpenCodeEnvironment(
      {
        get<T>(key: string) {
          if (key !== 'credentials') return undefined
          return {
            async resolve(name: string) {
              return name === 'DEEPSEEK_API_KEY'
                ? { value: 'sk-dsh-existing-key', source: 'file' }
                : undefined
            },
          } as T
        },
      },
      {
        inheritUserConfig: false,
        stateDir: tmpDir,
      },
    )

    assert.equal(built.env.OPENCODE_DSH_API_KEY_DEEPSEEK, 'sk-dsh-existing-key')
    assert.equal(built.env.DEEPSEEK_API_KEY, 'sk-dsh-existing-key')

    const diskJson = await fs.readFile(built.configPath, 'utf8')
    assert.equal(diskJson.includes('sk-dsh-existing-key'), false)
    const parsed = JSON.parse(diskJson) as Record<string, unknown>
    assert.equal(parsed.model, 'deepseek/deepseek-flash')
    const provider = (parsed.provider as Record<string, Record<string, unknown>>).deepseek
    assert.equal((provider?.options as Record<string, unknown>)?.apiKey, '{env:OPENCODE_DSH_API_KEY_DEEPSEEK}')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('resolveOpenCodeBinary throws actionable error when missing', () => {
  assert.throws(
    () => resolveOpenCodeBinary(undefined, { PATH: '' }, 'linux'),
    (error: unknown) => {
      assert.ok(error instanceof OpenCodeBinaryNotFoundError)
      assert.match(error.message, /opencode\.ai\/install/)
      return true
    },
  )
})
