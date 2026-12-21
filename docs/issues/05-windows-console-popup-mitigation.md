# 05 — Windows GUI Host Subprocess Console Window Flash

- **Priority**: P2
- **Target**: Ongoing (Upstream-Dependent)
- **Status**: Mitigated (`v0.1.1`)
- **Modules**: `src/opencode/config-builder.ts`, `src/opencode/binary.ts`

## Problem Statement

When `dsh-subagent-opencode` runs inside **DSH Desktop (Windows Electron GUI process, no attached console)**:
1. Previously, OpenCode's `bash` tool invoking `npx <pkg> --version` triggered interactive `Ok to proceed? (y)` prompts inside visible Windows Terminal / `cmd.exe` windows that stayed open indefinitely.
2. Even for non-interactive commands, `opencode.exe` (Bun runtime) spawning grandchild console processes on Windows without `CREATE_NO_WINDOW` can briefly flash console windows because the parent Electron GUI process has no console to inherit.

## Current Mitigation (Shipped)
- In `src/opencode/config-builder.ts`, enforce non-interactive environment variables by default:
  - `CI=true`
  - `npm_config_yes=false`
  - `NO_COLOR=1`
  - `TERM=dumb`
  This eliminates hanging interactive `npx` prompts completely.
- In `src/opencode/binary.ts`, bypass `.cmd` shims and invoke native `opencode.exe` directly under DSH's `ctx.subprocess` (`shell: false`).

## Remaining Work
- Track upstream OpenCode / Bun Windows `CREATE_NO_WINDOW` support for grandchild processes spawned from headless `opencode serve`.
- Verify whether a future OpenCode release flag or server option suppresses grandchild console allocation on Windows GUI hosts.
