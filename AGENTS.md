# omp-files-overlay

## Orient

- Read `README.md` for commands, user-facing behavior, and keybindings.
- Read `docs/DESIGN.md` before changing overlay lifecycle, browser/viewer state, Git integration, rendering, or comments.
- Read `TODO.md` when selecting follow-up work; mark an item complete only with implementation or coverage that proves it.
- Host (omp) APIs are reached only through `src/host.ts`; nothing else imports `@oh-my-pi/*` at runtime.

## Layout

- `src/`: runtime extension. `src/index.ts` is the omp extension entry point.
- `test/`: `bun test` regression coverage.
- `docs/`: design records.

## Change flow

1. Trace the affected user path before editing. Preserve source-aligned comments, diff selection independence, terminal-width safety, and stale-work isolation across re-roots.
2. Add or update focused regression coverage for behavior changes.
3. Run `bun test`, `bun run typecheck` (both need the omp checkout links from `README.md`), and `git diff --check`.
4. Update `README.md`, `docs/DESIGN.md`, `TODO.md`, or `CHANGELOG.md` only when the changed behavior makes that document stale.
5. After a self-contained feature or fix passes required validation and its affected documentation is updated, commit its code, tests, and docs in one single-purpose commit unless the user asks to keep it uncommitted.

## Release checks

- Keep `package.json` → `omp.extensions` pointing at the runtime entry point.
- Keep commits single-purpose; fold small follow-ups into their owning change when that preserves a clearer release history.
