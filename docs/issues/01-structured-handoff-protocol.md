# 01 — Structured Agent-to-Agent Handoff Protocol

- **Priority**: P0
- **Target**: `v0.2.0`
- **Status**: Planned
- **Modules**: `src/opencode/session-manager.ts`, `src/tools/opencode-tool.ts`

## Problem Statement

Currently, when OpenCode finishes a turn, it returns free-form natural language prose to DeepSeek Harness (`dsh`). The parent DSH agent must then spend additional turns and uncached input tokens running `git status` or re-reading large generated files just to verify what actually changed and whether checks passed.

## Proposed Design

Attach a compact, machine-readable `handoff` object to every `start` / `followup` / `steer` / `status` tool result:

```ts
export interface StructuredHandoff {
  readonly changedFiles: readonly string[]
  readonly diffStat?: string
  readonly lspErrorCount: number
  readonly lspWarningCount: number
  readonly recentTools: readonly { tool: string; status: string; summary?: string }[]
  readonly truncated: boolean
}
```

### Key Benefits
- **Higher A2A precision**: DSH evaluates objective workspace facts instead of trusting self-reported prose.
- **Lower uncached token cost**: Cuts redundant file reads during verification and keeps DSH KV-cache hit rate high.
- **Zero-intrusion**: Computed locally in the plugin using lightweight git inspection (when inside a git repo) + SSE event aggregation.

## Acceptance Criteria
- [ ] Automatically collect `git status --short` / `git diff --stat` scoped to the session `cwd` when inside a git repository.
- [ ] Include exact `lspErrorCount` / `lspWarningCount` aggregated from SSE diagnostics.
- [ ] Render a concise structured header above the prose summary in `opencode` tool output.
- [ ] Unit tests covering both git and non-git workspaces.
