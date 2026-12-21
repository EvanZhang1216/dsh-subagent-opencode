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
      `  3. Use \`action: "followup"\` on the returned \`session_id\` for iterations/fixes, \`action: "steer"\` to redirect an active background run, and \`action: "status"\` to inspect tool traces and LSP diagnostics.`,
      `  4. Verify deliverables (read key files or check test output) before reporting completion to the user.`,
    ].join('\n')
  }

  // Default: 'prefer'
  return [
    `## OpenCode Coding Executor (\`${toolName}\`) — Preferred Implementation Engine`,
    `- Prefer delegating non-trivial coding work to \`${toolName}\` so the main conversation stays clean while OpenCode executes with built-in LSP diagnostics and isolated context.`,
    `- **Use \`${toolName}\` (\`action: "start"\`) first** for: creating new modules/services/MCP servers, multi-file features, refactoring, bug investigation with code edits, and writing/running test suites.`,
    `- Keep direct local edits only for trivial one-line tweaks or read-only inspection/verification.`,
    `- For iterative changes on the same task, continue with \`action: "followup"\` using the returned \`session_id\`; if a background run drifts, redirect it safely with \`action: "steer"\`.`,
  ].join('\n')
}
