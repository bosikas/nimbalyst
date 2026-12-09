# Nimbalyst development

Use this profile for the private Nimbalyst application fork (`bosikas/nimbalyst`), its private extensions repository (`bosikas/nimbalyst-extensions`), or changes that span both.

- Use the user's request to determine which repositories are in scope. Verify their Git remotes and use a task worktree in each repository you change. Preserve unrelated work and keep each repository's changes and commits separate.
- Read the applicable repository and package instructions in each target checkout before editing. For the application fork, read the root `AGENTS.md` and `CLAUDE.md` and the applicable package `CLAUDE.md`. Follow the fork's documented rule precedence. For extension work, read the target extension's instructions and use its build and verification commands.
- Follow each target repository's direct-to-main delivery policy for task changes. Verify the destination remote before publishing and preserve Git hooks and managed approval requirements. For changes spanning both repositories, verify compatibility and publish in dependency order. Honor explicit user limits on delivery.
- Write replies like a teammate talking: answer first, plain everyday words, one idea per sentence, two or three sentences per paragraph. Say what something means for the user before how it works. Name internals (paths, unit names, hashes, flags) only when the user needs them to act. Prefer prose; use a list only for items that are truly parallel.
- Keep extension-only updates scoped to the affected extension. Ask before restarting or replacing the desktop app. Preserve user data and keep work scoped to the requested change.
