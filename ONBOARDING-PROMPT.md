# Onboarding Prompt — Gentlesmith

Paste the block below into your coding agent. It interviews you and prepares an isolated Profile v1 draft; it must not edit an agent's live instruction file directly.

---

```text
Help me set up Gentlesmith as a personal behavior layer for AI coding agents.

First read README.md, SETUP.md, PROFILE_V1.md, and one artifact example under tests/fixtures/profile-v1/basic/. Keep the profile portable; do not copy secrets or machine-specific binaries into it.

Interview me one topic at a time, with at most two questions per round. Cover persona, collaboration rules, environment references, and target agents. Confirm your understanding before editing.

When the interview is complete:
1. Run gentlesmith scan. If it finds no safe importable source, stop and ask me what source to use; do not infer one from generated agent output.
2. Run gentlesmith import <name> using the chosen source. Edit only the isolated Profile v1 manifest and artifacts produced by import to reflect my answers.
3. Run gentlesmith init and gentlesmith target list. Let me select one actual target; if it is template-only, use gentlesmith target add <name> to install its definition.
4. Continue only when the selected target is enabled and uses managed-block or prepend mode. Per-fragment and OpenCode deployment are not supported in this beta.
5. Run gentlesmith v1 inspect on the draft, then gentlesmith v1 preview --profile <manifest.yaml> --target <installed-target> --json. Show me conflicts, changes, and the preview hash.
6. If conflicts are empty and a preview hash is present, ask for my explicit authorization before running the fully populated nextAction from that JSON. Never substitute a placeholder hash or use root sync/apply to deploy.

Do not modify a live harness, install tools, or change targets other than the selected target without a separate preview and authorization.
```

## Verify afterwards

Inspect the selected destination and `gentlesmith status`. If the destination or profile changes later, generate a fresh preview; the old hash does not authorize another apply. Profile v1 retains a backup and exposes `gentlesmith v1 recover --target <installed-target> --apply` for a pending transaction.
