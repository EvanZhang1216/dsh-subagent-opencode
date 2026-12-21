/**
 * Manages the lifecycle of a local `opencode serve` headless server process
 * spawned via DSH's `ctx.subprocess` seam (ensuring cross-platform process-tree
 * cleanup on shutdown or forced recovery).
 */

import net from 'node:net'
import {
  terminateSubprocessGracefully,
  type DshContext,
  type DshSubprocessHandle,
} from '../dsh-adapter/index.js'
import { resolveOpenCodeBinary } from './binary.js'
import { OpenCodeClient } from './client.js'
import {
  buildOpenCodeEnvironment,
  type OpenCodeRuntimeConfigOptions,
} from './config-builder.js'

export interface OpenCodeServerOptions extends OpenCodeRuntimeConfigOptions {
  readonly executablePath?: string | undefined
  readonly hostname: string
  readonly port?: number | undefined
  readonly startupTimeoutMs: number
  readonly disposeGraceMs: number
  /** Optional externally-hosted server URL (primarily for tests or remote dev). */
  readonly externalServerUrl?: string | undefined
}

export class OpenCodeServerManager {
  private handle: DshSubprocessHandle | undefined
  private client: OpenCodeClient | undefined
  private baseUrl: string | undefined
  private startPromise: Promise<OpenCodeClient> | undefined
  private disposed = false

  constructor(
    private readonly ctx: Pick<DshContext, 'subprocess' | 'credentials' | 'get' | 'logger'>,
    private readonly options: OpenCodeServerOptions,
  ) {}

  get serverUrl(): string | undefined {
    return this.baseUrl
  }

  /**
   * Ensure a healthy `opencode serve` instance is running and return its client.
   * Safe to call concurrently; deduplicates parallel startup attempts.
   */
  async ensureStarted(cwd: string, signal?: AbortSignal): Promise<OpenCodeClient> {
    if (this.disposed) {
      throw new Error('dsh-subagent-opencode: server manager has been disposed')
    }

    if (this.client && (await this.client.health(signal))) {
      return this.client
    }

    if (!this.startPromise) {
      this.startPromise = this.startInternal(cwd, signal).finally(() => {
        this.startPromise = undefined
      })
    }
    return this.startPromise
  }

  /**
   * Force-restart the underlying `opencode serve` process (used for recovery
   * when an aborted turn leaves a zombie child process).
   */
  async restart(cwd: string, signal?: AbortSignal): Promise<OpenCodeClient> {
    await this.stop()
    return this.ensureStarted(cwd, signal)
  }

  async stop(): Promise<void> {
    const active = this.handle
    this.handle = undefined
    this.client = undefined
    this.baseUrl = undefined
    if (active) {
      await terminateSubprocessGracefully(active, this.options.disposeGraceMs)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
  }

  private async startInternal(cwd: string, signal?: AbortSignal): Promise<OpenCodeClient> {
    if (this.options.externalServerUrl) {
      const external = new OpenCodeClient(this.options.externalServerUrl)
      const ok = await external.health(signal)
      if (!ok) {
        throw new Error(`dsh-subagent-opencode: external server at ${this.options.externalServerUrl} is unreachable`)
      }
      this.baseUrl = this.options.externalServerUrl
      this.client = external
      return external
    }

    const binary = resolveOpenCodeBinary(this.options.executablePath)
    const builtEnv = await buildOpenCodeEnvironment(this.ctx, this.options)
    const port = this.options.port ?? (await pickFreePort(this.options.hostname))
    const url = `http://${this.options.hostname}:${port}`

    const handle = this.ctx.subprocess.spawn({
      argv: [binary, 'serve', '--hostname', this.options.hostname, '--port', String(port)],
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 64 * 1024 },
        stderr: { maxBytes: 64 * 1024 },
      },
      graceMs: this.options.disposeGraceMs,
      env: builtEnv.env,
    })

    this.handle = handle
    let exitedEarly = false
    void handle.done.then(
      () => {
        exitedEarly = true
        if (this.handle === handle) {
          this.handle = undefined
          this.client = undefined
          this.baseUrl = undefined
        }
      },
      () => {
        exitedEarly = true
      },
    )

    const client = new OpenCodeClient(url)
    const deadline = Date.now() + this.options.startupTimeoutMs

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await this.stop()
        throw new Error('dsh-subagent-opencode: server startup aborted')
      }
      if (exitedEarly) {
        throw new Error('dsh-subagent-opencode: `opencode serve` exited before becoming ready')
      }
      if (await client.health(signal)) {
        this.baseUrl = url
        this.client = client
        return client
      }
      await sleep(150, signal)
    }

    await this.stop()
    throw new Error(
      `dsh-subagent-opencode: \`opencode serve\` did not become ready within ${this.options.startupTimeoutMs}ms`,
    )
  }
}

async function pickFreePort(hostname: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, hostname, () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate free loopback port')))
        return
      }
      const { port } = address
      server.close(err => {
        if (err) reject(err)
        else resolve(port)
      })
    })
  })
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}
