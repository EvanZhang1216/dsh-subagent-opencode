/**
 * System prompt routing guidance injected into DSH's `ctx.systemPrompt` so the
 * parent agent proactively delegates non-trivial coding work to OpenCode.
 */

export type DelegationMode = 'selective' | 'prefer' | 'aggressive' | 'passive'

export function buildDelegationGuidance(
  toolName: string,
  mode: DelegationMode,
): string | undefined {
  if (mode === 'passive') return undefined

  const sddRules = [
    `- **Contract on disk, short prompts**: Never paste full specs or thousands of lines of code into \`prompt\` (hard-capped by \`maxPromptChars\`). Write shared interfaces/contracts to disk first (e.g. \`SPEC.md\` or \`src/types.ts\`), then send focused prompts referencing those files with exact file ownership, negative constraints, and verification commands.`,
    `- **Wave dispatch (SDD)**:`,
    `  - Dependent subtasks: run sequentially in one session (\`start\` -> \`followup\`) to preserve OpenCode's context and KV cache.`,
    `  - Independent subtasks with disjoint files: fan out in parallel with \`background: true\` (use \`worktree: true\` if modifying shared files in a git repo, and \`cleanup_worktree: true\` on \`stop\` after merge), then join in ONE call via \`action: "wait"\` (\`session_ids: [...]\`) — never poll \`status\` in a loop.`,
    `- **Milestone reporting & progress sync**: After each wave/task finishes, review its \`Structured Handoff\` (\`changedFiles\`, \`diffStat\`, \`lspErrors\`), update \`todo_write\` if active, and send a 1-2 sentence progress update (sharing the \`Live Monitor\` URL when returned).`,
    `- **Steer & circuit-break**: Fix test/LSP failures via \`followup\`; redirect a drifting background run via \`steer\`; on \`REPEATED_TOOL_ERROR\` or \`TURN_BUDGET_REACHED\`, halt retries and report diagnostics to the user.`,
    `- **Low-token verification**: Rely on \`Structured Handoff\` plus independent \`typecheck\`/\`test\` runs and spot-checks of key \`src/\` files instead of reading full generated test suites or long READMEs into the main context.`,
  ]

  if (mode === 'aggressive') {
    return [
      `## OpenCode Coding Executor (\`${toolName}\`) — Mandatory Delegation Policy`,
      `- Your role is **Orchestrator & Verifier**: split work into focused SDD waves, freeze shared contracts on disk, delegate implementation/tests to \`${toolName}\`, and verify deliverables.`,
      ...sddRules,
    ].join('\n')
  }

  if (mode === 'prefer') {
    return [
      `## OpenCode Coding Executor (\`${toolName}\`) — Preferred Implementation Engine`,
      `- Prefer delegating non-trivial coding work (multi-file features, services, refactoring, test suites) to \`${toolName}\` in focused SDD waves; reserve direct local edits for trivial tweaks and verification.`,
      ...sddRules,
    ].join('\n')
  }

  // Default: 'selective'
  return [
    `## OpenCode Coding Executor (\`${toolName}\`) — Selective SDD Engine`,
    `- Handle small/local edits and tightly-coupled single-file changes directly in this session.`,
    `- Delegate to \`${toolName}\` using Subagent-Driven Development (SDD) when: (1) the user explicitly requests OpenCode, (2) a multi-module project benefits from splitting into focused waves or parallel workers, (3) OpenCode is configured with a specialized coding model, or (4) you want fresh-context writer/reviewer separation.`,
    ...sddRules,
  ].join('\n')
}
