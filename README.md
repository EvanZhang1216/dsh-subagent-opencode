<div align="center">

# `dsh-subagent-opencode`

**Production-Grade, Dual-Track OpenCode Execution Engine for DeepSeek Harness (`dsh`)**

*Pair DeepSeek Harness's planning and orchestration strengths with OpenCode's LSP-backed coding execution — zero core forks, full multi-turn control, safe mid-turn steering, and cold session resume.*

[![CI](https://github.com/EvanZhang1216/dsh-subagent-opencode/actions/workflows/ci.yml/badge.svg)](https://github.com/EvanZhang1216/dsh-subagent-opencode/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**English** | [简体中文](README.zh.md)

</div>

---

## Overview

**DeepSeek Harness (`dsh`)** excels at high-level planning, session orchestration, and multi-agent coordination, while **[OpenCode](https://opencode.ai)** delivers top-tier coding execution powered by real-time **LSP diagnostics**, 75+ model providers, and a persistent Client-Server runtime.

However, DSH's native `ctx.subagents` seam currently restricts out-of-process providers (Claude Code, Codex, ACP) to **one-shot** executions with no follow-ups, no mid-turn redirection, and no intermediate tool/diagnostic visibility.

**`dsh-subagent-opencode`** bridges both worlds as a **zero-intrusion, standalone Cordis plugin bundle**:

- **Zero Fork, Upgrade-Resilient**: Never modifies `deepseek-harness` source. All DSH contracts are isolated behind a thin [`src/dsh-adapter/`](src/dsh-adapter/) layer.
- **Dual-Track Architecture**:
  - **Track A (Primary — `ctx.tools`)**: Unified multi-action `opencode` tool unlocking multi-turn sessions, cold resume across restarts, safe `steer` redirection, and concise tool + LSP diagnostic summaries.
  - **Track B (Standard Compatibility — `ctx.subagents`)**: Optional one-shot `SubagentProvider` fully compatible with `@deepseek-ai/dsh-tool-subagent`, DSH subagent catalogs, and concurrency limits.
- **Battle-Tested Guardrails**: Built-in mitigations for known headless `opencode serve` edge cases (zombie child processes on abort, `prompt_async` race conditions, and silent SSE stream stalls).

---

## Capability Comparison

| Capability | DSH Built-in External Subagents (`acp` / `claude-code` / `codex`) | `dsh-subagent-opencode` |
| :--- | :---: | :---: |
| **Multi-turn Follow-up (`followup`)** | One-shot only | **Full support** |
| **Cold Resume Across Restarts** | No | **Persisted session index** |
| **Safe Mid-Turn Redirection (`steer`)** | Abort only | **State-machine protected `steer`** |
| **Built-in LSP Diagnostics & Tool Traces** | Opaque final text | **Concise tool + LSP summaries** |
| **Unified Model / Gateway / Key Forwarding** | Manual per-CLI setup | **Forwarded from DSH (never written to disk)** |
| **Isolated Runtime Environment** | Ambient host config | **Isolated XDG by default (`inheritUserConfig` toggle)** |
| **Standard `ctx.subagents` Compatibility** | Yes | **Yes (Track B, enabled by default)** |

---

## Architecture

```mermaid
flowchart TD
    DSH["DeepSeek Harness Host (Cordis Context)"] --> Adapter["DshHostAdapter (src/dsh-adapter/)"]
    Adapter --> TrackA["Track A (Primary): ctx.tools — opencode"]
    Adapter --> TrackB["Track B (Compat): ctx.subagents — opencode"]

    TrackA --> SM["OpenCodeSessionManager\n(State Machine · Cold Resume · Safe Steer · SSE Summaries)"]
    TrackB --> SM

    SM --> Server["OpenCodeServerManager\n(Managed opencode serve Lifecycle)"]
    SM --> Cfg["IsolatedConfigBuilder\n(XDG Isolation · Credential Forwarding)"]
    Server --> Subproc["ctx.subprocess.spawn\n(Cross-Platform Process-Tree Teardown)"]
    Subproc --> OC["OpenCode Headless Server\n(Built-in LSP · Auto-Approved Tool Execution)"]
```

### Engineering Highlights

1. **Safe `steer` State Machine** — Instead of blindly injecting `prompt_async` into an active tool execution (which can race and drop messages), `steer` issues an explicit `abort`, awaits turn quiescence within `steerAbortGraceMs`, automatically recycles the managed server if a child process stalls, and then cleanly dispatches the steering prompt via cold resume.
2. **Zero-Secret-On-Disk Credential Forwarding** — Resolves `apiKeyEnv` through DSH's `ctx.credentials` seam (with explicit env fallback) and passes secrets to the child process via `{env:OPENCODE_DSH_API_KEY_*}` references. Raw API keys are **never** persisted in `opencode.json`.
3. **Strict DSH Loader & Security Compliance** — Uses strict **named exports only** (preventing Cordis loader metadata loss), bounds all Track B failure diagnostics to `<= 4096` UTF-8 bytes with zero secret/payload leakage, and delegates subprocess lifecycles to `ctx.subprocess` for clean Windows/POSIX process-tree teardown.

---

## Quick Start

### 1. Prerequisites

- **Node.js** `>= 22.0.0`
- **DeepSeek Harness (`dsh`)** installed
- **OpenCode CLI** installed on `PATH` (or configured via `executablePath`):

```bash
curl -fsSL https://opencode.ai/install | bash
# or
npm i -g opencode-ai
```

### 2. Install Plugin in DeepSeek Harness (Zero Config!)

- **DSH Desktop App**: Open **Settings → Plugins** and install `dsh-subagent-opencode` directly from npm, then restart.
- **DSH CLI (`web` / `tui` / `headless` profile)**:

```bash
dsh plugin --profile web add dsh-subagent-opencode
# or for the tui profile:
# dsh plugin --profile tui add dsh-subagent-opencode
```

That's it! Restart DSH and start coding — **`dsh-subagent-opencode` automatically detects and reuses your existing DSH `DEEPSEEK_API_KEY` with `deepseek/deepseek-flash`**, with **zero YAML editing required**.

### 3. Optional: Switch Models or Custom Gateways (`cordis.patch.yml`)

Only needed if you want to override the default model (e.g. Claude / OpenAI / custom gateway) or inherit your local `opencode auth login` settings:

```yaml
- id: subagent-opencode
  name: 'dsh-subagent-opencode'
  config:
    defaultModel: 'anthropic/claude-sonnet-4-6'
    delegationMode: 'prefer' # 'prefer' | 'aggressive' | 'passive'
    inheritUserConfig: false # set true to reuse `opencode auth login`
    provider:
      id: 'anthropic'
      apiKeyEnv: 'ANTHROPIC_API_KEY'
      # Optional custom OpenAI/Anthropic compatible gateway:
      # baseURL: 'https://your-gateway.example.com/v1'
      # npm: '@ai-sdk/openai-compatible'
```

---

## Usage (Track A: `opencode` Tool)

The parent DSH agent interacts with OpenCode through a single token-efficient tool with 6 actions:

```jsonc
// 1. Start a coding task in the current workspace (sync or background)
{ "action": "start", "label": "auth-refactor", "prompt": "Refactor JWT refresh flow and fix all TS errors." }

// 2. Follow up on an existing session (automatically cold-resumes after DSH restarts)
{ "action": "followup", "session_id": "ses_1", "prompt": "Add unit tests for expired refresh tokens." }

// 3. Safely steer an in-flight background task without losing state
{ "action": "steer", "session_id": "ses_1", "prompt": "Skip e2e tests for now; focus only on unit tests." }

// 4. Inspect progress, recent tool activity, and LSP diagnostics
{ "action": "status", "session_id": "ses_1" }

// 5. Adaptive SDD Wave Orchestration (parallel fan-out + owns_files guard + deterministic gate)
{
  "action": "run_wave",
  "wave_name": "Wave 1: Core Modules",
  "verify_cmd": "npm run typecheck",
  "tasks": [
    { "id": "graph", "owns_files": ["src/graph.ts"], "prompt": "Read src/types.ts and implement src/graph.ts." },
    { "id": "journal", "owns_files": ["src/journal.ts"], "prompt": "Read src/types.ts and implement src/journal.ts." }
  ]
}

// 6. Or manually join background sessions without polling
{ "action": "wait", "session_ids": ["ses_1", "ses_2"], "wait_mode": "all" }

// 7. List all managed sessions or stop an active turn (optionally cleaning worktree)
{ "action": "list" }
{ "action": "stop", "session_id": "ses_1", "cleanup_worktree": true }
```

---

## When to Use Single Agent vs. OpenCode SDD

Multi-agent orchestration is **not** a silver bullet — splitting tightly-coupled code on the same model often adds coordination overhead without speed gains. `dsh-subagent-opencode` defaults to **`delegationMode: 'selective'`** following **Subagent-Driven Development (SDD)**:

- **Keep in DSH (Single Agent)**: small local edits, tightly-coupled single-file changes, or quick scripts where shared context matters most.
- **Delegate to OpenCode (SDD Waves)**:
  1. **Heterogeneous Model Routing**: DSH handles planning, architecture, and review (e.g., DeepSeek), while OpenCode runs a specialized frontier coding model (e.g., Claude Sonnet/Opus, Codex).
  2. **Decoupled Parallel Waves**: write shared contracts/types to disk first (`SPEC.md` / `src/types.ts`), fan out disjoint modules in parallel (`background: true` + optional `worktree: true`), and join cleanly in one call via `action: "wait"`.
  3. **Fresh-Context Writer / Reviewer Separation**: keep the parent conversation lean while OpenCode absorbs compiler/test noise, then let DSH independently audit the `Structured Handoff` and diff.

---

## Configuration Reference

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `executablePath` | `string` | `PATH` lookup | Explicit path to the `opencode` binary. |
| `defaultModel` | `string` | — | Default model in `provider/model-id` format (e.g. `anthropic/claude-sonnet-4-6`). |
| `provider` | `object` | — | Custom provider/gateway config: `{ id, baseURL?, apiKeyEnv?, npm?, models? }`. |
| `inheritUserConfig` | `boolean` | `false` | When `false`, isolates `XDG_CONFIG_HOME` / `XDG_DATA_HOME` so `~/.config/opencode` cannot pollute runs. |
| `stateDir` | `string` | `~/.dsh/plugins/dsh-subagent-opencode` | Persistent directory for isolated OpenCode data and `sessions.json`. |
| `toolName` | `string` | `'opencode'` | Model-facing tool name registered on `ctx.tools` (Track A). |
| `delegationMode` | `'selective' \| 'prefer' \| 'aggressive' \| 'passive'` | `'selective'` | Controls SDD routing guidance injected into `ctx.systemPrompt` (`'selective'` delegates by scenario; `'passive'` disables prompt injection). |
| `enableSubagentProvider` | `boolean` | `true` | Whether to also register the Track B one-shot provider on `ctx.subagents`. |
| `providerName` | `string` | `'opencode'` | Registry name on `ctx.subagents` when Track B is enabled. |
| `hostname` | `string` | `'127.0.0.1'` | Loopback bind address for managed `opencode serve`. |
| `port` | `number` | Ephemeral | Fixed port for `opencode serve`; omitted selects a free loopback port. |
| `startupTimeoutMs` | `number` | `15000` | Maximum wait time for `opencode serve` readiness. |
| `disposeGraceMs` | `number` | `3000` | Staged `SIGTERM` → `SIGKILL` grace window on teardown. |
| `steerAbortGraceMs` | `number` | `4000` | Quiescence wait after `abort` before recycling the server during `steer`. |
| `sseWatchdogMs` | `number` | `30000` | Inactivity watchdog interval for the SSE event stream. |
| `turnTimeoutMs` | `number` | — | Optional cooperative tool timeout budget forwarded to DSH. |
| `maxOutputChars` | `number` | `8000` | Maximum characters returned per OpenCode turn output to keep parent context compact. |
| `maxPromptChars` | `number` | `6000` | Hard character cap per delegated prompt (`0` = unlimited) to prevent monolithic prompt dumps and enforce on-disk contracts. |
| `enableMonitor` | `boolean` | `true` | Starts the built-in zero-dependency Live Monitor dashboard (`http://127.0.0.1:4099`) for real-time tool timelines, LSP diagnostics, and one-click Stop. |
| `monitorPort` | `number` | `4099` | Preferred loopback port for Live Monitor (automatically falls back to an ephemeral port if busy). |
| `autoBackgroundMs` | `number` | `0` | Optional cutoff in ms: synchronous turns exceeding this duration seamlessly transition to background without aborting OpenCode. |
| `maxTurnsPerSession` | `number` | `8` | Turn budget per session before surfacing a `TURN_BUDGET_REACHED` alert. |
| `stallThresholdMs` | `number` | `180000` | Inactivity window in ms (zero SSE events of any kind) before surfacing a `SESSION_STALLED` alert on an active session. |
| `maxConcurrentSessions` | `number` | `3` | Max concurrent normal OpenCode turns (`0` = unlimited); human `followup`/`steer` gets `+1` reserved priority slot. |
| `env` | `Record<string, string>` | `{}` | Additional explicit environment variables forwarded to the child process. |

---

## Development & Verification

This repository has **zero runtime dependencies** and uses Node 22's built-in test runner (`node:test`) with an in-process mock HTTP/SSE OpenCode server:

```bash
git clone https://github.com/EvanZhang1216/dsh-subagent-opencode.git
cd dsh-subagent-opencode
npm install

npm run typecheck   # Strict TypeScript check
npm test            # Unit + mock HTTP/SSE integration suite
npm run build       # Emit dist/ ESM bundle + .d.ts declarations
```

---

## Roadmap

- [x] Dual-track Cordis plugin (`ctx.tools` continuable + `ctx.subagents` one-shot)
- [x] Persisted session index & automatic cold resume
- [x] Safe `steer` state machine with server-recycle recovery
- [x] Isolated XDG environment & zero-secret-on-disk credential forwarding
- [x] Optional per-session git worktree isolation helper (`worktree: true` / `cleanup_worktree: true`)
- [x] Zero-polling parallel wave join (`action: "wait"`) & `maxPromptChars` on-disk contract guardrail
- [ ] Streaming progress adapter when DSH exposes live tool-progress hooks
- [ ] Pluggable multi-executor adapter interface (e.g., Pi RPC backend alongside OpenCode)

---

## License

[MIT](LICENSE) © 2026 [EvanZhang1216](https://github.com/EvanZhang1216)
