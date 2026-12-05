# CLAUDE.md

@AGENTS.md

## Claude Code specifics

- **Subagents:** use the model tiers declared in `.claude/agents/*.md`; avoid inherited-model
  subagents for routine work.
- **Review rounds:** run the reviewer as an Agent subagent of type `reviewer` and the triage as a
  `verifier` subagent in triage mode, each given only the brief path, never your own summary of
  the change. Without subagents, say so and stop. You can end the turn while one runs in the
  background.
- **Workflows** (`.claude/workflows/`): run one only when the user asks for a workflow.
- **Hooks** are listed once in `utils/harness/hooks.js`: edit it together with
  `.claude/settings.json`, then run `pnpm harness sync` (`docs/harness.md`).
