# Lightweight local builds

## Linux staged browser builds

On the Linux browser host, the user-level retention timer runs hourly against
`~/.local/state/nimbalyst-builds`. It keeps three stages: the running one
(launcher, build-pointer and process targets), its rollback (the stage named in
its `previous-service*` file, else the newest verified stage), and the newest
stage with `build-ready` but no `install-verified`, for two days. Every other
stage inactive for two hours is deleted whole, and its source worktree is
pruned from the repository, once Git holds all of that source: no tracked
edits and no commit `origin/main` lacks. Otherwise only its dependencies and
unpacked app go, and the source stays.

Run `python3 scripts/linux-build-retention.py` to preview the cleanup or
add `--apply` to run it. Before starting a local Linux build, run
`python3 scripts/linux-build-retention.py --check .` for a free-space
warning below 25 GiB.

Install the maintenance script and user timer from the checkout:

```sh
install -d ~/.local/lib/nimbalyst ~/.config/systemd/user
install -m 644 scripts/linux-build-retention.py ~/.local/lib/nimbalyst/
install -m 644 scripts/linux-build-retention.service scripts/linux-build-retention.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now linux-build-retention.timer
```

## macOS local builds

For this Mac, run from the repository root:

```sh
python3 scripts/rebuild-marilyst.py --install
```

This is the preferred one-command local workflow. It locates Node from `.nvmrc` and the exact cached pnpm version from `package.json`, including pnpm's `.mjs` launcher when Corepack still points at `.cjs`. It checks the Swift compiler/SDK compatibility **before** compiling the app, selects an installed compatible SDK, and applies the established Swift 5 legacy-module-map overlay inside the build cache. In a linked worktree, the builder prepares Node dependencies when pnpm finds that they are missing or stale. An unavailable toolchain fails early with an actionable error.

The script delegates compilation and packaging to the lightweight builder below. It keeps the 4 GB Node heap cap, priority 10, sequential component caching, license checks, native checks and packaging hooks. The dictation helper's selected SDK/compiler provenance is hashed with its inputs; its local probe must pass. The final local bundle receives an ad-hoc signature with the existing Electron entitlements, followed by strict recursive verification. This is not a signed/notarized release workflow.

Omit `--install` to build and sign only. Use `--heap-mb=3072` to explicitly try a smaller heap; it never increases the limit on failure. To install the already-built bundle without another build or signature change:

```sh
python3 scripts/rebuild-marilyst.py --install-only
```

The script warns when the build volume, or the destination volume for an install-only run, has less than 25 GiB available. Review older rollback bundles and rebuildable caches if space is low.

Installation stages and verifies a copy, checks its archive against the verified source, preserves the previous `/Applications/Marilyst.app` in a timestamped backup under `~/Library/Caches/Marilyst-backups.noindex/` on the same volume, and restores it if replacement verification fails. Failed/staged bundles remain available as evidence. A lock prevents concurrent replacements; after a killed install, its `.Marilyst-install.lock/owner.json` identifies the staging and backup paths for inspection before recovery. App configuration and user data are untouched. The script never quits, launches or restarts the app. Quit and reopen Marilyst when ready to load the new build. The receipt lives at `.cache/nimbalyst-local-build/last-install.json` at the worktree root.

The installed SDK can be selected explicitly with `NIMBALYST_SWIFT_SDK=/path/to/MacOSX.sdk`. The compatibility preflight still applies. No files under `/tmp` are required by this workflow.

Lower-level artifact commands remain available when the shell's Node/pnpm/Swift toolchain is already configured correctly.

Run from `packages/electron`:

```sh
pnpm run build:light
pnpm run build:mac:light
```

`build:light` produces main, preload, renderer, database/media workers and Cloudflare sandbox artifacts. `build:mac:light` also builds extensions and the host-architecture dictation helper, then packages `release/marilyst-light.noindex/mac-arm64/Marilyst.app` on Apple Silicon. Spotlight skips the `.noindex` build and backup directories. The rebuild script also attempts to unregister the packaged app and any new backup from LaunchServices. The lower-level build command does not install, launch, publish or notarize the app. Release commands keep their existing production settings.

The local profile disables JavaScript/CSS minification and compressed-size reporting. It retains production behavior, bundle policies, license validation and native runtime checks. macOS packaging always uses `build-with-env.js`, including extra-resource validation, packaged SDK/native-module checks and signing hooks. It does not bypass tests, Git hooks or release gates.

Builds run sequentially with nice priority 10 and a 4,096 MiB old-generation heap cap per Node process, down from the regular build's 8,192 MiB cap. This is not a limit on total RAM: native allocations, other Node heaps and the app also use memory. A smaller cap can increase garbage collection or cause a build to fail; failures do not trigger an automatic larger-heap retry.

```sh
pnpm run build:light --heap-mb=3072
pnpm run build:light --only=renderer
pnpm run build:light --force
```

Set `NIMBALYST_LOCAL_BUILD_TIMINGS=1` on a build to record where a Vite component spends its time. It writes `.cache/nimbalyst-local-build/<component>-timings.json` at the worktree root with transform, render and write phase durations, resident and heap memory at each phase boundary, and per-plugin hook totals, and prints a one-line summary into the component log. Hook totals are inclusive wall-clock time and overlap, so they rank plugins but do not add up to a phase. The variable is off by default and does not change build output or cache reuse; combine it with `--only=renderer --force` to measure a renderer build that would otherwise be reused.

`--only` accepts `main`, `preload`, `renderer`, `workers`, `cloudflare`, `extensions` or `dictation`; partial builds cannot package. The first build must establish its own cache. Existing output is never assumed to match the source.

Subsequent builds hash source contents, filenames, permissions, configuration, lockfiles and output contents. Main/preload/renderer also record Rollup's actual input graph, including ignored assets and installed JS dependencies. A UI-only change leaves main, preload and workers reusable; shared inputs conservatively invalidate dependent components. Missing or modified outputs, source additions/deletions, profile changes and failed/interrupted builds invalidate reuse. The native and license checks run even on an otherwise unchanged build. A lock prevents concurrent lightweight builds; do not run regular builds into the same `out/` directory concurrently.

Use `--force` after manually modifying build tools or native/worker dependencies under `node_modules`. Do not copy cache metadata between checkouts. This is component-level reuse, not an incremental compiler: a changed renderer still requires its whole module graph to be compiled.

Cache, per-step full logs and `last-build.json` live in `.cache/nimbalyst-local-build/` at the worktree root and survive dependency reinstalls. The first build after the move initializes that cache. On macOS each executed step records elapsed time and `/usr/bin/time -l` peak resident memory in bytes. These are process measurements, not total Mac memory usage. Cached steps are marked as reused rather than claiming zero-cost compilation. Compare measurements under similar load before claiming a speedup.

Repeated license verification retains identical inventory bytes when dependency/license evidence has not changed, avoiding timestamp-only source changes and cache invalidation. Changed evidence is regenerated and the normal approval check still runs.
