# 04 — Parallel Multi-Executor & Git Worktree Isolation

- **Priority**: P1
- **Target**: `v0.3.0`
- **Status**: Planned
- **Modules**: `src/tools/opencode-tool.ts`, `src/opencode/session-manager.ts`

## Problem Statement

Although `dsh-subagent-opencode` already supports concurrent sessions (`isConcurrencySafe: () => true`), running multiple OpenCode executors against the **same working directory** causes file overwrites and `npm install` lock contention.

## Proposed Design

1. **Optional `worktree: true` on `action: "start"`**:
   - Automatically provision an isolated `git worktree` (e.g. under `.dsh-opencode-worktrees/<sessionId>`) branched from `HEAD`.
   - Bind the OpenCode session to that worktree path so 2–4 executors can build independent modules in parallel with zero conflicts.
2. **Lifecycle Cleanup**:
   - Provide `action: "stop"` / cleanup hooks to prune temporary worktrees once DSH merges or discards changes.
3. **DSH Native Worktree Interop**:
   - Continue honoring explicit `cwd` passed by DSH's own `@deepseek-ai/dsh-experimental-tool-worktree`.

## Acceptance Criteria
- [ ] Optional `worktree` mode creates and tracks an isolated git worktree per session.
- [ ] Cleanly reports branch name and worktree path in `start` / `status` / `list`.
- [ ] Safe teardown removes temporary worktrees without touching uncommitted main-branch work.
