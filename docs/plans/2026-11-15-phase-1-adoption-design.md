# Phase 1 design: from an existing instruction file to a first useful preview

Status: proposal, 2026-11-15. Nothing here is implemented. Evidence is cited as path:line on `consolidation/final`.

## Outcome

A developer who already has an instruction file (the normal case) runs one guided step and gets a preview they can apply and undo with a receipt. Today nobody reaches that preview on a machine with a current gentle-ai, and those who do get a result they would not want.

## What actually blocks today

The mapping changed the diagnosis. There are three separate problems, and the first one is not about adoption at all.

| # | Problem | Evidence | Who it hits |
|---|---|---|---|
| 1 | **Version gate.** The gentle-ai ownership provider claims the whole destination file whenever gentle-ai is present but is not version `2.1.6`. Whole-file plus our managed region is a hard block (`whole-file-intersection`). | `bin/distribute.ts:1009`, `src/application/profile-migration.ts:1107` pin `["2.1.6"]`; `src/adapters/local-manager-ownership-evidence.ts:166,180`; `src/domain/ownership.ts:135`. Installed here: gentle-ai 4.2.0. With gentle-ai off `PATH` the same preview passes. | Every Claude Code or Codex user with a current gentle-ai. The file's content is irrelevant. |
| 2 | **Adoption duplicates.** Once past the gate, `prepend` puts the managed block in front of the untouched original, so every instruction appears twice. The render is also not faithful: it adds `## Context: <Title>` above bodies that already carry their heading and drops H1 lines before the first H2. | `src/adapters/markdown-managed-block.ts:26`, `src/importers/agents-cataloger.ts:59,88` | Every user with a hand-written file. |
| 3 | **Legacy output has no way in.** `status` no longer detects installed legacy targets, and `import` strips every managed span, including our own, before cataloguing, so nothing is left to import. | `bin/runtime.ts:301` (`detectExistingTargetTemplates`, defined, never called); `src/importers/agents-cataloger.ts:24`; `src/domain/generated-output.ts` | Users of the pre-v1 format. |

Two things already work and should be reused rather than rebuilt:

- The legacy wrapper `<!-- gentle-ai-overlay:gentlesmith -->` is the same marker v1 writes, so a v1 preview replaces a legacy region in place and keeps foreign regions byte for byte.
- `coach migrate --retire-section` already pairs "delete these hand-written H2 sections" with "splice the managed block" in one v1 transaction, with full-file undo. It only accepts assessment-synthesis drafts (`profile-migration.ts:335-342`).

## Work units

### P1.1 Replace the version pin with a verified contract

The gate exists for a good reason: if we cannot tell what gentle-ai owns, assume it owns everything. The defect is that "cannot tell" is decided by an exact version string.

| Option | What changes | Cost | Risk |
|---|---|---|---|
| A. Widen the pin | Add verified versions to the list. | Minutes. | Breaks again at the next gentle-ai release; we ship a release per upstream release. |
| B. Contract probe (recommended) | Decide support by what the installed gentle-ai exposes (state schema version, marker grammar), covered by a fixture test per known major. Unknown contract still falls back to the whole-file claim. | A few days; needs fixtures for 2.x and 4.x. | The probe must fail closed. |
| C. Audited override on preview | Let `v1 preview` take the claim-bound, hash-bound override that `import` already has (`bin/import.ts:54-80`). | Small; pattern exists. | An escape hatch can become the default path if B is missing. |

Recommendation: B, plus C for the unknown-contract case so that a user is never dead-ended. A alone is a stopgap worth doing first only to unblock our own testing.

Acceptance: on a machine with gentle-ai 4.2.0, `v1 preview` on a file containing well-formed gentle-ai regions returns no `whole-file-intersection`; with a malformed or unknown state it still blocks and names the override.

### P1.2 `adopt`: take ownership of a hand-written file without changing what the agent reads

New operation, reusing the existing pieces:

1. Catalogue the file into a draft profile (existing import path).
2. Build one transaction: retire every imported span (`manual-span-delete`) and splice the managed block (`own-managed-splice`).
3. Show one preview and take one confirmation bound to the hash of the whole batch.
4. Apply through `applyProfileV1Transaction`; undo restores the original bytes (already how undo works).

Required changes:

- `applyProfileMigration` accepts import drafts, not only assessment-synthesis drafts.
- Faithful render: no added heading when the body already has it; keep the H1 preamble; define a rule for text outside any H2.
- Batch confirmation for span deletion that keeps hash binding.

The acceptance test is the product promise in miniature: **after `adopt`, the instructions the agent reads are unchanged apart from the two marker lines**, and `undo` returns the file to its original hash.

Decision needed: should the adopted file be byte-identical inside the markers (strict), or may the renderer normalise headings and spacing (loose)? Strict is harder and is what makes the first preview trustworthy; the recommendation is strict, with normalisation offered later as its own previewed change.

### P1.3 Legacy output

- `target add --from-existing`: call `detectExistingTargetTemplates` so `status` stops answering "no installed targets".
- Source of content, two options: rebuild from the original recipe through `promoteLegacyFragment` (`src/application/profile-draft.ts:131-212`), or let the cataloguer read the interior of our own span while still excluding foreign ones. The second is more general and does not depend on the recipe still existing; it needs the "generated output is never a source of truth" rule relaxed for our own region only, with the existing audited override.
- Then a normal `replace-block` preview.

Note: commit `68d3f58` removed the old runtime migration. None of what it removed converted output into a profile, so it does not need reverting for this.

### P1.4 One guided entry

A single entry (`gentlesmith guide`, and the same sequence in the packaged skill) that detects the case and walks it: scan, register the target, adopt or replace, preview. Each step states what it will change and stops for consent before any write.

Small defects to fix on the way:

- `import --help` performs a real import into the current directory (`bin/import.ts:27-33`).
- `isGeneratedAgentOutput` matches three substrings anywhere in the file, so prose that mentions a marker is classified as generated (`src/domain/generated-output.ts`).
- The default profile name for `import` is a personal name (`bin/import.ts:29`).
- `target adopt` registers the target definition only; its name suggests it adopts file content. Rename or document once `adopt` exists.

## Order and exit criteria

P1.1 first: it blocks every test of the rest on a real machine. Then P1.2, P1.4, P1.3.

Phase 1 is done when both simulations, run with gentle-ai present, end with an undo receipt and a file identical to the original:

- hand-written file (fixture: a real pre-tool file with no markers);
- legacy Gentlesmith output with foreign gentle-ai regions.

Then the one-person supervised test.

## Open questions

- Which gentle-ai contract fields are stable enough to probe? Needs a look at gentle-ai 4.x state and release notes.
- What exact error did `target adopt` return in the simulation? The run did not keep it.
- For legacy users, does the original recipe still match the deployed file?
