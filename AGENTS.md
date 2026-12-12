# Repository Guidance

Applies to this skill repository, not consuming projects

## Skill Maintenance

- Keep `SKILL.md` sufficient for common decisions; use `references/` for on-demand detail, not to meet file-size targets
- Diagnose skill failures before editing: separate discovery, reading, interpretation, execution noncompliance, and missing structure or tooling; solve enforceable issues in code, types, or checks rather than prose
- Revise, merge, or delete before adding rules: every new clause must change a concrete decision, and edits should prune superseded or non-decisive text; link shared criteria without triggering full workflows
- Keep project-specific commands, paths, and environment requirements in their owning repositories
- Treat model exercises as interpretation checks, not proof of skill discovery or execution; validate substantive edits on real tasks with negative controls that test for over-triggering

## Commits

- Use concise Conventional Commit subjects that capture the main changes in behavior or responsibility, not just the editing activity
- Add a brief body when the subject cannot convey important behavior, intent, or boundaries; omit it only when the subject is sufficient. Group related meaning, not implementation details; avoid file lists, diff narration, and repetition. Concise does not mean subject-only; do not require a body or a fixed item count
- Use real newlines and `- ` items, without terminal punctuation or blank lines between items; capitalization is optional
