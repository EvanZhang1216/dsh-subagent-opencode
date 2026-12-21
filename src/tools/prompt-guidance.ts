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
    `- **Stage 1 — Spec & Contract First (Intent-Gated)**: Before delegating a multi-module build, first write shared interfaces/specs to disk (e.g. \`SPEC.md\` or \`src/types.ts\`) and break the work into disjoint waves. Never paste giant specs into \`prompt\` (hard-capped by \`maxPromptChars\`). For large or ambiguous architectures, briefly present the wave breakdown to the user before executing unless they asked for full autonomy.`,
    `- **Stage 2 — Execute One Wave at a Time (\`action: "run_wave"\`)**: Use \`action: "run_wave"\` for multi-task waves: declare exclusive \`owns_files\` per task (the harness rejects overlapping files unless isolated via \`worktree: true\`), keep each task prompt short and referencing on-disk contracts, and pass \`verify_cmd\` (e.g. \`npm run typecheck && npm test\`) as the deterministic gate. For single sequential tasks or follow-up fixes on an existing session, use \`start\` / \`followup\`.`,
    `- **Stage 3 — Dual Gate & Adaptive Re-plan**: After each wave returns, inspect Gate 1 (\`Structured Handoff\` + \`verify_cmd\`) AND perform Gate 2 (a quick fresh-context semantic review against \`SPEC.md\` to catch logic gaps or missing requirements). Update \`todo_write\`, send a 1-2 sentence milestone update (sharing \`Live Monitor\` URL), and adapt the next wave if anything changed.`,
    `- **Steer & circuit-break**: Fix test/LSP failures via \`followup\` on the task's \`session_id\`; redirect a drifting background run via \`steer\`; on \`REPEATED_TOOL_ERROR\` or \`TURN_BUDGET_REACHED\`, halt retries and report diagnostics to the user.`,
    `- **Low-token verification**: Rely on \`Structured Handoff\` + deterministic \`verify_cmd\` and spot-check only key \`src/\` files instead of reading full generated test suites or long READMEs into the main context.`,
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
