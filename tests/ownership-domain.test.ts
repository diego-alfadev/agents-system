import { describe, expect, test } from "bun:test";
import {
  classifyOwnershipCollisions,
  type DirectorySubtreeClaim,
  type OwnershipClaim,
  type OwnershipFindingKind,
} from "../src/domain/ownership";

const base = (
  claimId: string, ownerId: string, resourceId: string,
  ancestorResourceIds: readonly string[] = [],
) => ({ claimId, ownerId, resourceId, ancestorResourceIds });

const wholeFile = (
  claimId: string, ownerId: string, resourceId: string,
  ancestorResourceIds: readonly string[] = [],
): OwnershipClaim => ({ ...base(claimId, ownerId, resourceId, ancestorResourceIds), mode: "whole-file" });

const managedRegion = (
  claimId: string, ownerId: string, resourceId: string, regionId: string,
): OwnershipClaim => ({ ...base(claimId, ownerId, resourceId), mode: "managed-region", regionId });

const configEntry = (
  claimId: string, ownerId: string, resourceId: string, selector: string,
): OwnershipClaim => ({ ...base(claimId, ownerId, resourceId), mode: "config-entry", selector });

const subtree = (
  claimId: string, ownerId: string, resourceId: string,
  exactChildResourceIds: readonly string[] = [],
  existingChildResourceIds: readonly string[] = exactChildResourceIds,
  ancestorResourceIds: readonly string[] = [],
): DirectorySubtreeClaim => ({
  ...base(claimId, ownerId, resourceId, ancestorResourceIds),
  mode: "directory-subtree",
  exactChildResourceIds,
  existingChildResourceIds,
});

describe("ownership collision classifier", () => {
  test("allows an unopposed claim and overlaps from the same opaque owner", () => {
    const decision = classifyOwnershipCollisions([
      wholeFile("write", "owner:alpha", "file:agents"),
      managedRegion("region", "owner:alpha", "file:agents", "persona"),
    ]);

    expect(decision).toEqual({ outcome: "allow", findings: [] });
  });

  const pairCases: Array<readonly [
    name: string,
    claims: readonly OwnershipClaim[],
    outcome: "allow" | "block",
    kind?: OwnershipFindingKind,
  ]> = [
    [
      "foreign whole-file ownership meets a region on the same resource",
      [wholeFile("whole", "owner:a", "file:agents"),
        managedRegion("region", "owner:b", "file:agents", "persona")],
      "block",
      "whole-file-intersection",
    ],
    [
      "different managed regions share a document",
      [managedRegion("rules", "owner:a", "file:agents", "rules"),
        managedRegion("persona", "owner:b", "file:agents", "persona")],
      "allow",
    ],
    [
      "the same managed region has two owners",
      [managedRegion("persona-a", "owner:a", "file:agents", "persona"),
        managedRegion("persona-b", "owner:b", "file:agents", "persona")],
      "block",
      "managed-region-intersection",
    ],
    [
      "unknown mixed scopes share a resource",
      [managedRegion("region", "owner:a", "file:config", "settings"),
        configEntry("entry", "owner:b", "file:config", "$.theme")],
      "block",
      "unknown-scope-intersection",
    ],
  ];

  for (const [name, claims, outcome, kind] of pairCases) {
    test(name, () => {
      const decision = classifyOwnershipCollisions(claims);

      expect(decision.outcome).toBe(outcome);
      expect(decision.findings.map((finding) => finding.kind)).toEqual(
        kind ? [kind] : [],
      );
    });
  }

  test("allows exact sibling children owned by different managers", () => {
    const decision = classifyOwnershipCollisions([
      wholeFile("alpha", "owner:a", "file:skills/alpha", ["dir:skills"]),
      wholeFile("beta", "owner:b", "file:skills/beta", ["dir:skills"]),
    ]);

    expect(decision).toEqual({ outcome: "allow", findings: [] });
  });

  test("blocks a foreign claim at or below a claimed subtree", () => {
    const root = subtree("tree", "owner:a", "dir:skills", ["file:skills/alpha"]);

    for (const foreign of [
      wholeFile("same-root", "owner:b", "dir:skills"),
      wholeFile("descendant", "owner:b", "file:skills/alpha", ["dir:skills"]),
    ]) {
      const decision = classifyOwnershipCollisions([root, foreign]);

      expect(decision.outcome).toBe("block");
      expect(decision.findings[0]?.kind).toBe("subtree-intersection");
    }
  });

  test("blocks existing subtree children omitted from the exact expansion", () => {
    const decision = classifyOwnershipCollisions([
      subtree(
        "tree",
        "owner:a",
        "dir:skills",
        ["file:skills/owned"],
        ["file:skills/owned", "file:skills/foreign", "file:skills/unknown"],
      ),
    ]);

    expect(decision.outcome).toBe("block");
    expect(decision.findings).toEqual([
      {
        severity: "block",
        kind: "unowned-subtree-child",
        claimIds: ["tree"],
        resourceIds: ["file:skills/foreign"],
      },
      {
        severity: "block",
        kind: "unowned-subtree-child",
        claimIds: ["tree"],
        resourceIds: ["file:skills/unknown"],
      },
    ]);
  });

  test("defers disjoint config selectors but blocks the same selector", () => {
    const disjoint = classifyOwnershipCollisions([
      configEntry("theme", "owner:a", "file:config", "$.theme"),
      configEntry("model", "owner:b", "file:config", "$.model"),
    ]);
    const overlapping = classifyOwnershipCollisions([
      configEntry("theme-a", "owner:a", "file:config", "$.theme"),
      configEntry("theme-b", "owner:b", "file:config", "$.theme"),
    ]);

    expect(disjoint.outcome).toBe("warn");
    expect(disjoint.findings[0]?.kind).toBe("config-entry-policy-deferred");
    expect(overlapping.outcome).toBe("block");
    expect(overlapping.findings[0]?.kind).toBe("config-entry-selector-intersection");
  });

  test("treats manager names as opaque owner identifiers", () => {
    const named = classifyOwnershipCollisions([
      wholeFile("a", "gentle-ai", "file:agents"),
      wholeFile("b", "Synaptic", "file:agents"),
    ]);
    const anonymous = classifyOwnershipCollisions([
      wholeFile("a", "owner:1", "file:agents"),
      wholeFile("b", "owner:2", "file:agents"),
    ]);

    expect(named).toEqual(anonymous);
  });

  test("is deterministic and does not mutate the supplied claims", () => {
    const claims = [
      configEntry("z", "owner:z", "file:config", "$.z"),
      configEntry("a", "owner:a", "file:config", "$.a"),
    ];
    const before = structuredClone(claims);

    expect(classifyOwnershipCollisions(claims)).toEqual(
      classifyOwnershipCollisions([...claims].reverse()),
    );
    expect(claims).toEqual(before);
  });
});
