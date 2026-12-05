# Gentlesmith beta demo

Demonstrate the current public-beta path: **scan → import → inspect → preview → hash-bound apply**. Gentlesmith composes user behavior; Gentle AI continues to own agent infrastructure.

## Prepare

Use a disposable home or a machine whose selected target you are authorized to change. Do not use this demo to overwrite a live harness without reviewing its preview and rollback path.

From the checkout, invoke `bun run bin/distribute.ts` in place of `gentlesmith` if a package has not yet been published. The commands below use `gentlesmith` for readability.

```bash
gentlesmith scan
gentlesmith import demo
gentlesmith init
gentlesmith target list
```

`import` writes a Profile v1 draft under `.gentlesmith-v1-draft-demo/`. Choose a target actually listed by `target list`; `codex` below is an example only. If the target is template-only, install just its metadata with `gentlesmith target add codex`.

## Review and apply one target

```bash
gentlesmith v1 inspect --profile .gentlesmith-v1-draft-demo/gentlesmith.profile.yaml
TARGET=codex
gentlesmith v1 preview --profile .gentlesmith-v1-draft-demo/gentlesmith.profile.yaml --target "$TARGET" --json
```

Choose an enabled `managed-block` or `prepend` target. The preview must report empty `conflicts` and a `previewHash`; otherwise stop. Review the destination and binding changes, then explicitly authorize and run the **fully populated** `nextAction` emitted by the preview. Do not type a placeholder hash. Re-preview if any source, binding, or destination changes.

Profile v1 apply creates a backup and transaction journal. If a transaction remains pending, inspect and use `gentlesmith v1 recover --target "$TARGET" --apply` only after reviewing the recovery state. Do not interpret recovery as a general undo command.

## What to show

1. `scan` identifies the source without modifying it.
2. `import` creates a portable, reviewable draft.
3. `v1 inspect` exposes resources and portability warnings.
4. `v1 preview --json` shows conflicts, intended changes, a hash, and one exact next action.
5. An authorized apply changes only the selected target binding and destination; backup/recovery remain available.
6. `export --profile <manifest.yaml>` packages the reviewed profile separately from deployment.

The old root `sync --apply`, root `apply --apply`, `target set-profile`, `target purge`, and Browse apply actions are not beta deployment routes. Read-only `sync` remains for low-level preview/export. Per-fragment and OpenCode deployment are unsupported until a preview-linked transaction exists for them.
