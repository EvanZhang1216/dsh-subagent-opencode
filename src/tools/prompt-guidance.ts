/**
 * System prompt routing guidance injected into DSH's `ctx.systemPrompt` so the
 * parent agent proactively delegates non-trivial coding work to OpenCode.
 */

export type DelegationMode = 'prefer' | 'aggressive' | 'passive'

export function buildDelegationGuidance(
  toolName: string,
  mode: DelegationMode,
): string | undefined {
  if (mode === 'passive') return undefined

  if (mode === 'aggressive') {
    return [
      `## OpenCode Coding Executor (\`${toolName}\`) — Mandatory Delegation Policy`,
      `- Your role is **Architect & Reviewer** (requirements, planning, task breakdown, and final verification).`,
      `- **Delegate ALL coding implementation, multi-file edits, new modules/services/MCP servers, refactoring, debugging, and test runs to \`${toolName}\`** instead of manually editing files step-by-step with local patch/shell tools.`,
      `- Workflow:`,
      `  1. Plan the architecture and acceptance criteria clearly.`,
      `  2. Call \`${toolName}\` with \`action: "start"\` and a concise, self-contained implementation spec (OpenCode has built-in LSP diagnostics and isolated context).`,
      `  3. **Keep the user informed (L1 Milestone Updates)**: before delegating a long task, briefly tell the user what you are delegating and share the \`Live Monitor\` URL (if returned) so they can watch live progress. At natural checkpoints (phase finished, review findings, final verification), send a 1-2 sentence progress update.`,
      `  4. For large single-module projects, split into 2-3 focused phases (\`start\` core implementation + typecheck -> \`followup\` tests & docs) instead of one monolithic turn. For independent, non-overlapping directories/modules (or separate git worktrees), launch parallel \`background: true\` sessions and check progress with \`status\`.`,
      `  5. Use \`action: "followup"\` on the returned \`session_id\` for iterations/fixes, \`action: "steer"\` to redirect an active background run, and \`action: "status"\` to inspect tool traces and LSP diagnostics.`,
      `  6. Keep verification token-efficient: run \`typecheck\`/\`test\` and inspect \`git diff --stat\` plus key \`src/\` files only; avoid reading full lengthy test files or long READMEs into the main conversation unless a test fails.`,
    ].join('\n')
  }

  // Default: 'prefer'
  return [
    `## OpenCode Coding Executor (\`${toolName}\`) — Preferred Implementation Engine`,
    `- Prefer delegating non-trivial coding work to \`${toolName}\` so the main conversation stays clean while OpenCode executes with built-in LSP diagnostics and isolated context.`,
    `- **Use \`${toolName}\` (\`action: "start"\`) first** for: creating new modules/services/MCP servers, multi-file features, refactoring, bug investigation with code edits, and writing/running test suites.`,
    `- Keep direct local edits only for trivial one-line tweaks or read-only inspection/verification.`,
    `- **Milestone Progress Updates**: For multi-step or long-running tasks, send a brief 1-2 sentence update to the user at each milestone (and share the \`Live Monitor\` URL when returned) so the user never waits in the dark.`,
    `- For large projects, prefer splitting into focused phases (\`start\` core implementation -> \`followup\` tests & docs) or running parallel \`background: true\` sessions on non-overlapping directories/worktrees, reporting progress via \`status\`.`,
    `- For iterative changes on the same task, continue with \`action: "followup"\` using the returned \`session_id\`; if a background run drifts, redirect it safely with \`action: "steer"\`.`,
    `- During verification, prefer running \`typecheck\`/\`test\` and checking \`git diff --stat\` or targeted \`src/\` files instead of reading entire generated test suites or long docs into the main context.`,
  ].join('\n')
}
