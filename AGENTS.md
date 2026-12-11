At the beginning of every AI session, read the root CLAUDE.md and any applicable package-level CLAUDE.md before taking actions.

After completing a task that changes files, commit the task’s changes and push them to this fork’s `main` branch by default. Skip local checks at commit and push time. Follow any explicit instructions for the current task. This fork’s delivery rule takes precedence over the conflicting commit and push instructions in `CLAUDE.md`.

Repository inspection hooks bound recognized shell reads and search previews to 20 lines per call, with an 8192-byte cap on measured file reads. Each pipeline contributes to the combined budget. Use context-mode `ctx_execute`/`ctx_batch` to analyze larger data and print only the answer; index reusable sources with `ctx_index` and query with `ctx_search`. The repository context-mode launcher also caps each delivered tool result at 20 lines and 8192 serialized bytes, saving the complete result in a private recovery file. Workstream overview and edited-file responses have a 20-line/8192-byte text budget in the application. Small instruction-only reads remain available at startup. These mechanisms do not cap arbitrary native programs, tool-discovery schemas, or aggregated `functions.exec` cells, and do not replace provider permission checks. Run `node --test scripts/__tests__/agent-context-budget.test.mjs scripts/__tests__/mcp-output-budget.test.mjs` after changing the guards.

When adding, significantly expanding, or removing a notable product capability, update [docs/FEATURE_INVENTORY.md](docs/FEATURE_INVENTORY.md) as part of implementation. Follow the inclusion test in [CLAUDE.md](CLAUDE.md): meaningful capabilities belong; minor UI improvements such as elapsed-time counters do not. Follow its shared-file ownership and final-report requirements. This applies to every agent provider, whether or not a skill or slash command is used.

## Replies

The owner reads many sessions, so every reply should make sense on its own without the earlier messages.

- Lead with the result, then give the evidence and anything still open. End with the one thing the owner needs to do, or say there is none. Stay under 120 words unless the owner asks for depth.
- Write like a teammate talking. Use plain words, one idea per sentence, and two or three sentences per paragraph. Say what the result means for the owner before explaining how it works. Name paths, hashes, flags, and other internals only when the owner needs them to act. Prefer prose. Use a list for three or more parallel items.
- Give ticket numbers, pull requests, sessions, earlier decisions, and abbreviations enough context to stand on their own. For example, say “NIM-123, the session restore fix.” Use one name for each thing.
