# 03 — Active SSE Supervision & Auto-Steer Signals

- **Priority**: P1
- **Target**: `v0.2.x`
- **Status**: Planned
- **Modules**: `src/opencode/client.ts`, `src/opencode/session-manager.ts`, `src/tools/opencode-tool.ts`

## Problem Statement

When running long background tasks (`background: true`), the parent agent currently polls `action: "status"` passively. If OpenCode gets stuck repeating the same failing command or edits files outside the intended scope, DSH has no machine-readable anomaly signal to trigger `action: "steer"` automatically.

## Proposed Design

Add lightweight heuristic detectors on the live SSE stream in `OpenCodeSessionManager`:
- **Repeated Error Detector**: Flag when the same tool fails `N` consecutive times (e.g., `N >= 3`).
- **Stall Detector**: Flag when a `running` session emits zero SSE activity beyond a configurable threshold.
- **Scope Drift Warning**: When optional `allowedPaths` is passed to `start`, flag edits touching files outside those prefixes.

Expose an `alerts: readonly SessionAlert[]` array in `status` responses so DSH can autonomously decide to `steer` or `stop` without human babysitting.

## Acceptance Criteria
- [ ] Track consecutive tool error streaks and last-activity timestamps per session.
- [ ] Surface structured `alerts` in `status` output.
- [ ] Unit tests simulating repeated failures and inactivity stalls via mock SSE server.
