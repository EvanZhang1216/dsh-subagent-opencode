# 06 — Superagent-Inspired Auto-Backgrounding & Worker Slots

- **Priority**: P1
- **Target**: `v0.3.0`
- **Status**: Planned
- **Reference**: DeepSeek `dsh-superagent-prototype` (`docs/000-philosophy.md`, `docs/003-execution.md`)
- **Modules**: `src/opencode/session-manager.ts`, `src/tools/opencode-tool.ts`

## Problem Statement

Long coding turns (5–15 minutes) currently require the caller to decide upfront whether to pass `background: true`. If a synchronous turn runs long, the parent agent is blocked until completion; conversely, if the parent starts in background mode and polls with `Start-Sleep`, it wastes minutes of wall-clock time.

## Proposed Design (Inspired by `dsh-superagent-prototype`)

1. **Auto-Background Cutoff (`autoBackgroundMs`)**:
   - Start a turn synchronously; if it finishes within e.g. `15–30s`, return the final result immediately.
   - If still running past the cutoff, seamlessly transition to a background handle and return `{ state: 'running', sessionId, monitorUrl, currentActivity }` so the parent agent stays responsive to human input and `steer`.
2. **Reserved Human-Priority Concurrency Slot**:
   - Enforce a configurable `maxConcurrentSessions` for automated background runs, while reserving +1 priority slot so human-triggered `status` / `steer` / `followup` requests are never starved.
3. **Prepare Hook per Task Directory**:
   - Support an optional `prepareCommand` (e.g., `git worktree add`) before launching a fresh session, isolating concurrent coding tasks cleanly.

## Acceptance Criteria
- [ ] Add optional `autoBackgroundMs` to `start` / `followup` / `steer`.
- [ ] Enforce worker slot limits with +1 reserved priority slot for human follow-ups.
- [ ] Add unit tests verifying seamless sync-to-background handoff without dropping SSE state.
