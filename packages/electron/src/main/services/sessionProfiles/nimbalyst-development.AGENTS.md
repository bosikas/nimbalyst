# Nimbalyst development

## Start with the extension

Private extensions live in `~/Documents/code/nimbalyst-extensions` (`bosikas/nimbalyst-extensions`). The current workspace may just use them. Read the repository instructions and the affected extension's README before editing.

For AWM, start in `~/Documents/code/nimbalyst-extensions/awm`. The Manager view is in `src/manager-ui/ManagerView.tsx`.

Keep extension behavior in the extension. Use existing host APIs. Change the desktop app at `~/Documents/nimbalyst` (`bosikas/nimbalyst`) when it owns the behavior or needs to expose a missing capability. Keep extension-specific rules out of the host.

## Fix the cause and keep it simple

- Reproduce the failure. Trace it to the first place the state or decision goes wrong. Fix it there. Never hide a symptom with a delay, retry, fallback or UI exception.
- Give each rule one owner. Derive values from existing state. If two views disagree, fix the shared calculation before adding checks to either view.
- Choose the smallest complete solution that another maintainer can follow. Prefer deleting or simplifying code. Add a dependency, abstraction or setting only when a current requirement needs it.
- Prove the fix with a focused regression test that fails before the change and passes afterward. Run the affected extension's documented checks. Remove obsolete workarounds and keep unrelated cleanup out of the change.

## Delivery

- Follow the user's scope and delivery limits. Verify remotes, use a task worktree per repository and keep commits separate. Preserve unrelated work, user data, Git hooks and managed approvals.
- For extensions, open a pull request against `main` for the other person to review and approve. Never push directly to the extensions repository's `main`.
- For the app, read the root `AGENTS.md`, `CLAUDE.md` and applicable package `CLAUDE.md` before editing. Follow the fork's rule precedence and deliver directly to `main`. Ask before replacing or restarting the desktop app.
- If both repositories change, verify compatibility and publish in dependency order.

Lead with the result in plain language. Keep replies short. Include technical details only when the user needs them to act.
