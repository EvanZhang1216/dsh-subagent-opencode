# Issue & Evolution Tracker (`dsh-subagent-opencode`)

This directory tracks architectural enhancements, Agent-to-Agent (A2A) collaboration improvements, and known platform issues for `dsh-subagent-opencode`.

## Summary

| ID | Title | Priority | Target | Status |
| :--- | :--- | :---: | :---: | :---: |
| [01](01-structured-handoff-protocol.md) | Structured Agent-to-Agent Handoff Protocol | **P0** | `v0.3.0` | Done (`v0.3.0`) |
| [02](02-review-fix-loop-and-budget.md) | Automated Review–Fix Loop & Iteration Budget | **P1** | `v0.3.0` | Done (`v0.3.0`) |
| [03](03-active-supervision-and-auto-steer.md) | Active SSE Supervision & Auto-Steer Signals | **P1** | `v0.3.0` | Done (`v0.3.0`) |
| [04](04-parallel-worktree-isolation.md) | Parallel Multi-Executor & Git Worktree Isolation | **P1** | `v0.4.0` | Planned |
| [05](05-windows-console-popup-mitigation.md) | Windows GUI Host Subprocess Console Window Flash | **P2** | Ongoing | Mitigated |
| [06](06-superagent-execution-slots-and-auto-background.md) | Superagent-Inspired Auto-Backgrounding & Worker Slots | **P1** | `v0.3.0` | Partially Done (`autoBackgroundMs` shipped in `v0.3.0`) |

## Core Design Principle

Human-to-Agent bandwidth is low (minutes per turn), whereas **Agent-to-Agent bandwidth is high** (seconds per structured round). Future milestones prioritize machine-readable handoffs, bounded self-correcting review loops, and conflict-free parallel execution so humans only define goals up front and approve verified deliverables at the end.
