/**
 * Superagent-inspired worker concurrency slot pool.
 *
 * Enforces `maxConcurrentSessions` for normal background/new launches while
 * reserving +1 priority slot for human follow-ups / steering (`priority: 'human'`),
 * and always waking human-priority waiters ahead of queued normal launches.
 */

export type SlotPriority = 'normal' | 'human'

export interface SlotPoolStats {
  readonly active: number
  readonly limit: number
  readonly queued: number
}

interface Waiter {
  readonly priority: SlotPriority
  readonly resolve: (release: () => void) => void
  readonly reject: (error: Error) => void
  readonly cleanup?: () => void
}

export class ConcurrencySlotPool {
  private active = 0
  private readonly waiters: Waiter[] = []

  constructor(private readonly maxConcurrent: number) {}

  stats(): SlotPoolStats {
    return {
      active: this.active,
      limit: this.maxConcurrent,
      queued: this.waiters.length,
    }
  }

  async acquire(priority: SlotPriority, signal?: AbortSignal): Promise<() => void> {
    // 0 disables concurrency throttling.
    if (this.maxConcurrent <= 0) {
      this.active += 1
      return this.makeReleaser()
    }

    if (signal?.aborted) {
      throw new Error('dsh-subagent-opencode: aborted while waiting for a concurrency slot')
    }

    const effectiveCap = priority === 'human' ? this.maxConcurrent + 1 : this.maxConcurrent
    if (this.active < effectiveCap) {
      this.active += 1
      return this.makeReleaser()
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort)
        },
      }

      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        waiter.cleanup?.()
        reject(new Error('dsh-subagent-opencode: aborted while queued for a concurrency slot'))
      }

      signal?.addEventListener('abort', onAbort, { once: true })

      // Human-priority waiters jump ahead of queued normal launches (preserving FIFO within each priority).
      if (priority === 'human') {
        const firstNormalIdx = this.waiters.findIndex(w => w.priority === 'normal')
        if (firstNormalIdx === -1) this.waiters.push(waiter)
        else this.waiters.splice(firstNormalIdx, 0, waiter)
      } else {
        this.waiters.push(waiter)
      }
    })
  }

  private makeReleaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.drain()
    }
  }

  private drain(): void {
    if (this.maxConcurrent <= 0) return

    while (this.waiters.length > 0) {
      // Find first eligible waiter (human waiters are already ordered before normal waiters).
      const idx = this.waiters.findIndex(w => {
        const cap = w.priority === 'human' ? this.maxConcurrent + 1 : this.maxConcurrent
        return this.active < cap
      })
      if (idx === -1) break

      const [next] = this.waiters.splice(idx, 1)
      if (!next) break
      next.cleanup?.()
      this.active += 1
      next.resolve(this.makeReleaser())
    }
  }
}
