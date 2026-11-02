import { describe, expect, test } from "bun:test";
import { assertPayload, packageCoverage, validateArchiveListing } from "../scripts/package-smoke";

const expected = new Map([
  ["package.json", { bytes: Buffer.from("{}"), executable: false }],
  ["bin/distribute.ts", { bytes: Buffer.from("entry"), executable: true }],
]);
const names = "package/package.json\npackage/bin/distribute.ts\n";
const types = "-rw-r--r-- metadata package/package.json\n-rwxr-xr-x metadata package/bin/distribute.ts\n";

describe("explicit extracted-package smoke guards", () => {
  test("accepts the exact public payload and executable projection", () => {
    expect(validateArchiveListing(names, types, expected)).toEqual([
      { path: "package.json", executable: false },
      { path: "bin/distribute.ts", executable: true },
    ]);
    expect(() => assertPayload(expected, new Map(expected))).not.toThrow();
  });

  test.each([
    "../escape", "/absolute", "package/../escape", "package/bin/../escape",
    "package/bin//file", "package/bin/./file", "package/secret\nname",
  ])("refuses unsafe archive member %s before materialization", (name) => {
    expect(() => validateArchiveListing(`${name}\n`, "-rw-r--r-- metadata\n", expected)).toThrow();
  });

  test.each(["l", "h", "b", "c", "p", "s"])("rejects archive type %s", (type) => {
    expect(() => validateArchiveListing(names, types.replace(/^-/, type), expected)).toThrow();
  });

  test("refuses duplicates, missing or extra files and executable drift", () => {
    expect(() => validateArchiveListing(names + names, types + types, expected)).toThrow();
    expect(() => validateArchiveListing("package/package.json\n", types.split("\n")[0] + "\n", expected)).toThrow();
    expect(() => validateArchiveListing(names + "package/private.txt\n", types + "-rw-r--r-- metadata\n", expected)).toThrow();
    expect(() => validateArchiveListing(names, types.replace("-rwxr-xr-x", "-rw-r--r--"), expected)).toThrow();
  });

  test("allows only directories that contain approved files", () => {
    expect(validateArchiveListing("package/\npackage/bin/\n" + names,
      "drwxr-xr-x metadata\ndrwxr-xr-x metadata\n" + types, expected)).toHaveLength(2);
    expect(() => validateArchiveListing("package/private/\n" + names,
      "drwxr-xr-x metadata\n" + types, expected)).toThrow();
  });

  test("refuses changed source, missing bytes or different executable modes", () => {
    expect(() => assertPayload(expected, new Map())).toThrow();
    expect(() => assertPayload(expected, new Map([...expected, ["extra", { bytes: Buffer.alloc(0), executable: false }]]))).toThrow();
    const changed = new Map(expected);
    changed.set("package.json", { bytes: Buffer.from("changed"), executable: false });
    expect(() => assertPayload(expected, changed)).toThrow();
    changed.set("package.json", { bytes: Buffer.from("{}"), executable: true });
    expect(() => assertPayload(expected, changed)).toThrow();
  });
});

describe("explicit package capability coverage", () => {
  test("reports an engine-only payload without claiming guide or skill coverage", () => {
    const core = new Map(expected);
    expect(packageCoverage(core)).toEqual({ guide: false, agentSkill: false });
  });

  test("reports included guide and paired skill assets without claiming activation", () => {
    const included = new Map(expected);
    for (const path of ["bin/guide.ts", "skills/gentlesmith/SKILL.md", "skills/gentlesmith/references/cli-workflows.md"]) {
      included.set(path, { bytes: Buffer.from("asset"), executable: false });
    }
    expect(packageCoverage(included)).toEqual({ guide: true, agentSkill: true });
  });

  test.each(["skills/gentlesmith/SKILL.md", "skills/gentlesmith/references/cli-workflows.md"])("refuses incomplete skill packaging with only %s", path => {
    const incomplete = new Map(expected);
    incomplete.set(path, { bytes: Buffer.from("asset"), executable: false });
    expect(() => packageCoverage(incomplete)).toThrow("Incomplete Gentlesmith skill assets");
  });
});
