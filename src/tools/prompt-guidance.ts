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

  const sharedRules = [
    `- **No premature over-design**: OpenCode has its own file search, LSP diagnostics, and shell. Do NOT spend turns reading the whole repo, inventing extra requirements, or writing monolithic implementation plans before delegating. Pass the user's original goal plus concrete constraints directly to \`${toolName}\`.`,
    `- **Bounded dispatch contract (blind specialist)**: OpenCode does NOT see this conversation history. Never write "as discussed above". Every \`action: "start"\` prompt must explicitly state: (1) target \`cwd\` / file boundaries, (2) negative constraints (what NOT to touch or add), (3) Definition of Done (e.g. \`typecheck\`/\`test\` passing), (4) instruct OpenCode to start writing files incrementally right away (scaffold \`package.json\`/\`tsconfig\` then write \`src/\` modules one by one — never dump a giant upfront plan or all code in one response), and (5) request a concise summary-only hand-back (changed files, verification commands & results, known limits).`,
    `- **Sync by default; isolate parallel runs**: Call \`action: "start"\` synchronously by default (omit \`background: true\`) — never spin in a \`status\` polling loop for a single task. Only use \`background: true\` when fanning out truly independent subtasks; when parallel runs touch the same git repository, pass \`worktree: true\` on \`start\` and \`cleanup_worktree: true\` on \`stop\` after review/merge.`,
    `- **Phase large work & keep UI progress in sync**: For large projects, split into 2 focused turns (\`start\` core implementation + \`typecheck\`/\`build\` -> \`followup\` tests & docs) so files land quickly. Before delegating a long run and at each phase transition (\`start\`/\`followup\`/\`steer\`/verification), send a 1-2 sentence update (sharing the \`Live Monitor\` URL when returned) AND update your \`todo_write\` task list if active so the bottom progress bar always matches actual execution.`,
    `- **Steer & circuit-break (no silent takeover)**: If \`Structured Handoff\` reports \`lspErrors > 0\` or failing tests, send exact errors back via \`followup\`. If a background run drifts, use \`steer\` rather than immediately calling \`stop\`. On \`REPEATED_TOOL_ERROR\` or \`TURN_BUDGET_REACHED\` (2-3 consecutive failures), halt blind retries and escalate diagnostics to the user instead of silently stopping OpenCode to rewrite everything yourself.`,
    `- **Low-token verification**: Inspect \`Structured Handoff\` (\`changedFiles\`, \`diffStat\`, \`lspErrors\`) first, run \`typecheck\`/\`test\`, and spot-check only key \`src/\` files — avoid reading entire generated test suites or long READMEs into the main context unless a test fails.`,
  ]

  if (mode === 'aggressive') {
    return [
      `## OpenCode Coding Executor (\`${toolName}\`) — Mandatory Delegation Policy`,
      `- Your role is **Orchestrator & Verifier** (scoping, routing, review, and final verification).`,
      `- **Delegate ALL coding implementation, multi-file edits, new modules/services/MCP servers, refactoring, debugging, and test suites to \`${toolName}\`** instead of editing code files step-by-step locally.`,
      ...sharedRules,
    ].join('\n')
  }

  // Default: 'prefer'
  return [
    `## OpenCode Coding Executor (\`${toolName}\`) — Preferred Implementation Engine`,
    `- Prefer delegating non-trivial coding work (new modules/services/MCP servers, multi-file features, refactoring, bug fixes, test suites) to \`${toolName}\` so the main conversation stays lean while OpenCode executes with built-in LSP diagnostics and isolated context.`,
    `- Reserve direct local edits for trivial one-line tweaks or read-only verification.`,
    ...sharedRules,
  ].join('\n')
}
