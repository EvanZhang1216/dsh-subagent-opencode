# 02 — Automated Review–Fix Loop & Iteration Budget

- **Priority**: P1
- **Target**: `v0.2.0`
- **Status**: Planned
- **Modules**: `src/opencode/session-manager.ts`, `src/tools/prompt-guidance.ts`

## Problem Statement

Field testing confirmed that **DSH (Architect/Reviewer) + OpenCode (Executor)** catches subtle defects (such as host-validation security bugs) that a single agent misses. However, without an explicit iteration budget or structured review contract, two agents can either stop too early or burn tokens in repetitive back-and-forth loops.

## Proposed Design

1. **Per-Session Turn Counter & Budget**: Track turn count per `sessionId` in `OpenCodeSessionManager` (configurable `maxAutoReviewTurns`, e.g., default `5`).
2. **Structured Review Handoff Guidance**: Guide DSH to issue surgical `followup` instructions containing `(defect, reproduction, expected behavior)` rather than vague re-prompts.
3. **Budget Warning**: When a session approaches `maxAutoReviewTurns`, surface a structured notice so DSH escalates unresolved blockers to the human instead of looping indefinitely.

## Acceptance Criteria
- [ ] Persist `turnCount` in `sessions.json` so budgets survive cold resume.
- [ ] Add optional `maxTurnsPerSession` config with warning metadata in tool responses.
- [ ] Update `prompt-guidance.ts` with concise Review–Fix escalation rules.
