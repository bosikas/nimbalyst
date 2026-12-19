At the beginning of every AI session, read the root CLAUDE.md and any applicable package-level CLAUDE.md before taking actions.

Unless the user gives different delivery instructions, commit completed changes in the task worktree and push them to this fork’s `main`. From a task branch, fetch `origin main`, integrate any newer changes, then use `git push origin HEAD:main`. Keep Git hooks enabled and skip additional checks at commit and push time. This rule takes precedence over conflicting delivery instructions in `CLAUDE.md`.

Before reporting completion, check `git status --short` in each task worktree and verify that the delivered commit is on the remote with `git fetch origin main` and `git merge-base --is-ancestor HEAD origin/main`. A local build or installation does not publish the source. Preserve unrelated edits. If delivery is blocked, report the worktree, branch, and remaining changes.

For pull requests to `bosikas/nimbalyst-extensions`, the other reviewer’s “Ready to approve” comment counts as approval. Match the comment’s `Reviewed at` commit to the current PR head. A separate GitHub approval is unnecessary. When merging, respect any later blocking feedback and required GitHub checks, then squash-merge the reviewed commit into `main` through the PR. Never push directly to the extensions repository’s `main`.

For AWM-only updates, install the tested extension package, then reload only AWM. Use `extension_set_enabled` for `com.marius.awm` with `enabled: false` followed by `enabled: true` if it was enabled. Preserve an intentionally disabled state. Reopen the AWM panel if needed, verify the installed commit and check that `awm_queue` responds with `action: list`. Do not wait for unrelated sessions to finish or schedule a desktop restart for an extension update. Reserve the workspace idle check for desktop upgrades, and ask before replacing or restarting the desktop app.

Repository inspection hooks bound recognized shell reads and search previews to 20 lines per call, with an 8192-byte cap on measured file reads. Each pipeline contributes to the combined budget. Use context-mode `ctx_execute`/`ctx_batch` to analyze larger data and print only the answer; index reusable sources with `ctx_index` and query with `ctx_search`. The repository context-mode launcher also caps each delivered tool result at 20 lines and 8192 serialized bytes, saving the complete result in a private recovery file. Workstream overview and edited-file responses have a 20-line/8192-byte text budget in the application. Small instruction-only reads remain available at startup. These mechanisms do not cap arbitrary native programs, tool-discovery schemas, or aggregated `functions.exec` cells, and do not replace provider permission checks. Run `node --test scripts/__tests__/agent-context-budget.test.mjs scripts/__tests__/mcp-output-budget.test.mjs` after changing the guards.

When adding, significantly expanding, or removing a notable product capability, update [docs/FEATURE_INVENTORY.md](docs/FEATURE_INVENTORY.md) as part of implementation. Follow the inclusion test in [CLAUDE.md](CLAUDE.md): meaningful capabilities belong; minor UI improvements such as elapsed-time counters do not. Follow its shared-file ownership and final-report requirements. This applies to every agent provider, whether or not a skill or slash command is used.

## Replies

The owner reads many sessions. Short replies get read; long ones get
skimmed.

**Limits.** Count the words before sending.
- Status update, or a reply to a child session or hook: 40 words.
- Answer or result: 100 words.
- A list the owner asked for: a bare table, one short line per row, with
  at most two sentences around it.
- Go over only when the owner asks for depth in that message.

**Order.** Result first. Then the one thing the owner has to do, or
"nothing needed from you".

**Cut in this order when over the limit.**
1. Evidence (file:line, SHA, command). Keep one pointer, offer the rest.
2. Caveats that do not change what the owner does.
3. Anything the owner already saw in this session.
4. How it works. Keep what it means for the owner.

**Lists.** Over seven items: give the count per group and offer the full
list. Never print every key.

**Names.** On first mention in a reply, add up to four words saying what a
ticket, PR or session is: "NIM-123, contact locking fix". After that, use the
short name.

**Style.** Short sentences, about 10 words. Plain everyday words, one idea
per sentence. Prose over lists. Name internals (paths, unit names, hashes,
flags) only when the owner needs them to act.
