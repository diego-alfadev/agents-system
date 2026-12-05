import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGuide, type GuideOperations, type GuideUI } from "../bin/guide";

const repo = join(import.meta.dir, "..");
function scripted(answers: boolean[], tty = true, actions: string[] = []) {
  const events: string[] = [];
  const ui: GuideUI = { tty, write: value => { events.push(value); },
    selectTarget: async () => "codex", inputProfile: async () => "/fixture/profile.yaml",
    confirm: async message => { events.push(message); return answers.shift() ?? false; },
    chooseAction: async (message, choices, defaultValue) => { events.push(`MENU ${message}: ${choices.map(c => c.name).join(", ")} default=${defaultValue}`); return actions.shift() ?? defaultValue; } };
  return { ui, events };
}
function fake() {
  const calls: string[] = [];
  const operations: GuideOperations = {
    targets: async () => [{ name: "codex", enabled: true, mode: "managed-block" }],
    validateProfile: async () => {}, registered: async () => true,
    adoptionPreview: async () => { calls.push("adoption-preview"); return { sourceBase64: "", scope: "profile-scalar-only", previewHash: "adoption", resource: { canonicalPath: "/target.yaml" } }; },
    adopt: async () => { calls.push("adopt"); },
    preview: async () => { calls.push("preview"); return { conflicts: [], previewHash: "exact-preview", view: { bindingBefore: "old", bindingAfter: "new", controlledBefore: "", controlledAfter: "rendered", destination: "/AGENTS.md", display: { bindingPath: "/target.yaml", destinationPath: "/AGENTS.md", instructionsBefore: "", instructionsAfter: "rendered", requiresExactReview: false } } }; },
    apply: async (_profile, _target, hash) => { calls.push(`apply:${hash}`); return { status: "applied", previewHash: hash }; },
    status: async () => ({ targets: [{ name: "codex", syncState: "in-sync", warnings: [], nextAction: "" }], warnings: [] }),
    undo: async (_target, transaction, apply, hash) => { calls.push(`undo:${transaction}:${apply}:${hash ?? ""}`); return { undoHash: "exact-inverse", view: { bindingBefore: "new", bindingAfter: "old", controlledBefore: "rendered", controlledAfter: "", destination: "/AGENTS.md", restoreDestination: "bytes", display: { bindingPath: "/target.yaml", destinationPath: "/AGENTS.md", instructionsBefore: "rendered", instructionsAfter: "", requiresExactReview: false } } }; },
  };
  return { operations, calls };
}


function displayedValue(events: string[], label: string) {
  const block = events.find(event => event.startsWith(`${label}:\n`));
  if (!block) throw Error(`Missing readable block: ${label}`);
  return block.slice(label.length + 2).split("\n").map(line => {
    const value = line.replace(/^\d+ \| /, "");
    return value.replace(/\\(\\|u[0-9a-f]{4})/g, (_match, escape: string) =>
      escape === "\\" ? "\\" : String.fromCharCode(parseInt(escape.slice(1), 16)));
  }).join("\n");
}


describe("human-first guide flow", () => {
  function human(confirmations: boolean[], actions: string[]) {
    const s = scripted(confirmations);
    s.ui.chooseAction = async (message: string, choices: Array<{ value: string; name: string }>, defaultValue: string) => {
      s.events.push(`MENU ${message}: ${choices.map(choice => choice.value).join(",")} default=${defaultValue}`);
      return actions.shift() ?? defaultValue;
    };
    return s;
  }
  function planned() {
    const f = fake(); const preview = f.operations.preview;
    f.operations.preview = async (...args) => {
      const p = await preview(...args);
      p.view!.display = { bindingPath: "/canonical/target.yaml", destinationPath: "/canonical/AGENTS.md",
        profileName: "Guided", agent: "Codex", instructionsBefore: "", instructionsAfter: "Keep foreign instructions.", requiresExactReview: false };
      return p;
    };
    const undo = f.operations.undo;
    f.operations.undo = async (...args) => { const p = await undo(...args); p.view!.display = {
      bindingPath: "/canonical/target.yaml", destinationPath: "/canonical/AGENTS.md", agent: "Codex",
      instructionsBefore: "Keep foreign instructions.", instructionsAfter: "", requiresExactReview: false }; return p; };
    return f;
  }
  test("human blocks show literal goal, both files and safe default choices without ordinary YAML", async () => {
    const f = planned(), s = human([true], ["cancel"]); await runGuide([], f.operations, s.ui);
    const out = s.events.join("\n");
    expect(out).toContain("\nYour change\n-----------\n");
    expect(out).toContain('Use "Guided" with "Codex"');
    expect(out).toContain("+ Keep foreign instructions.");
    expect(out).toContain("/canonical/target.yaml"); expect(out).toContain("/canonical/AGENTS.md");
    expect(out).toContain("default=cancel"); expect(out).not.toContain("Target definition before");
    expect(f.calls).toEqual(["preview"]);
  });
  test("review redraw keeps the same preview and only explicit Apply writes", async () => {
    const f = planned(), s = human([true], ["review", "review", "apply", "finish"]);
    await runGuide([], f.operations, s.ui);
    expect(f.calls).toEqual(["preview", "apply:exact-preview"]);
    expect(s.events.filter(event => event.startsWith("Target definition before:"))).toHaveLength(2);
    expect(s.events.join("\n")).toContain("default=finish");
  });
  test("invalid actions and missing canonical display evidence never apply", async () => {
    const f = planned(); await expect(runGuide([], f.operations, human([true], ["approve-everything"]).ui)).rejects.toThrow();
    expect(f.calls).toEqual(["preview"]);
    const g = fake(), missing = g.operations.preview; g.operations.preview = async (...args) => { const p = await missing(...args); delete p.view!.display; return p; }; await runGuide([], g.operations, human([true], ["apply"]).ui);
    expect(g.calls).toEqual(["preview"]);
  });
  test("opaque view requires exact review before Apply; review alone never writes", async () => {
    const f = planned(), preview = f.operations.preview;
    f.operations.preview = async (...args) => { const p = await preview(...args); p.view!.display!.requiresExactReview = true; return p; };
    await expect(runGuide([], f.operations, human([true], ["apply"]).ui)).rejects.toThrow();
    expect(f.calls).toEqual(["preview"]);
    const g = planned(), s = human([true], ["review", "cancel"]); await runGuide([], g.operations, s.ui);
    expect(g.calls).toEqual(["preview"]);
  });
  test("undo inverse review is held and Undo still needs a separate false-default confirmation", async () => {
    const f = planned(), s = human([true, false], ["apply", "review-undo", "review", "undo"]);
    await runGuide([], f.operations, s.ui);
    expect(f.calls).toEqual(["preview", "apply:exact-preview", "undo:exact-preview:false:"]);
    expect(s.events.join("\n")).toContain("Completed deployment retained");
    const g = planned(), t = human([true, true], ["apply", "review-undo", "undo"]);
    await runGuide([], g.operations, t.ui);
    expect(g.calls.at(-1)).toBe("undo:exact-preview:true:exact-inverse");
    expect(t.events.join("\n")).toContain("Change undone");
  });
  test("record-only configuration has narrow review/cancel/record choices and no apply consent", async () => {
    const f = planned(); f.operations.registered = async () => false;
    const s = human([true], ["review", "record", "cancel"]); await runGuide([], f.operations, s.ui);
    expect(f.calls).toEqual(["adoption-preview", "adopt", "preview"]);
    expect(s.events.join("\n")).toContain("selected-profile changes only");
    expect(s.events.join("\n")).toContain("/target.yaml");
  });
});

describe("readable guide presentation", () => {
  test("full readable lines preserve blank endings and distinguish literal escapes from controls", async () => {
    const f = fake(), s = scripted([true], true, ["review", "cancel"]);
    const controls = String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i),
      ...Array.from({ length: 33 }, (_, i) => 0x7f + i), 0x061c, 0x200e, 0x200f,
      0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069);
    const view: import("../bin/guide").GuideView = { bindingBefore: 'agent: codex\nprofile: "old"\n', bindingAfter: 'agent: codex\nprofile: "new"\n',
      controlledBefore: "", controlledAfter: `literal \\u001b and \\n\n${controls}\n\n`, destination: "/AGENTS.md" };
    view.display = { bindingPath: "/target.yaml", destinationPath: "/AGENTS.md", instructionsBefore: "", instructionsAfter: view.controlledAfter, requiresExactReview: false };
    const original = { ...view };
    f.operations.preview = async () => ({ conflicts: [], previewHash: "exact-preview", view });
    await runGuide([], f.operations, s.ui);
    expect(s.events.join("\n")).toContain('Target: "codex"');
    expect(s.events).toContain("Controlled region before: (empty)");
    expect(displayedValue(s.events, "Target definition before")).toBe(view.bindingBefore);
    expect(displayedValue(s.events, "Target definition after")).toBe(view.bindingAfter);
    expect(displayedValue(s.events, "Controlled region after")).toBe(view.controlledAfter);
    expect(s.events.join("\n")).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);
    expect(s.events.join("\n")).not.toContain("exact-preview");
    expect(view).toEqual(original);
  });

  test("optional details expose exact evidence without new prompts or operation calls", async () => {
    const outputs: string[][] = [], calls: string[][] = [];
    for (const args of [[], ["--details"]]) {
      const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]);
      f.operations.registered = async () => false;
      f.operations.adoptionPreview = async () => { f.calls.push("adoption-preview"); return {
        sourceBase64: Buffer.from("agent: codex\nprofile: previous\n").toString("base64"),
        scope: "profile-scalar-only", previewHash: "adoption", resource: { canonicalPath: "/target.yaml" } }; };
      const originalChoose = s.ui.chooseAction; let record = true; s.ui.chooseAction = async (...args) => { if (record) { record = false; return "record"; } return originalChoose(...args); };
      await runGuide(args, f.operations, s.ui); outputs.push(s.events); calls.push(f.calls);
    }
    expect(calls[1]).toEqual(calls[0]);
    const questions = (events: string[]) => events.filter(event => event.endsWith("?"));
    expect(questions(outputs[1]!)).toEqual(questions(outputs[0]!));
    expect(outputs[0]!.join("\n")).not.toContain("Exact target definition (base64)");
    expect(outputs[1]!.join("\n")).toContain("Exact target definition (base64)");
    expect(outputs[1]!.join("\n")).toContain("Preview hash: exact-preview");
    const raw = outputs[1]!.find(event => event.startsWith("Raw controlled region after: "))!;
    expect(JSON.parse(raw.slice("Raw controlled region after: ".length))).toBe("rendered");
    const f = fake();
    await expect(runGuide(["--details", "--details"], f.operations, scripted([true], true, ["apply"]).ui)).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });

  test("non-UTF-8 adoption bytes remain visible evidence without optional details", async () => {
    const f = fake(), s = scripted([true], true, ["cancel"]); f.operations.registered = async () => false;
    f.operations.adoptionPreview = async () => ({ sourceBase64: Buffer.from([0xff, 0x1b]).toString("base64"),
      scope: "profile-scalar-only", previewHash: "adoption", resource: { canonicalPath: "/target.yaml" } });
    await runGuide([], f.operations, s.ui);
    expect(s.events.join("\n")).toContain("Non-UTF-8 bytes (base64): /xs=");
    expect(s.events.join("\n")).not.toContain("\ufffd");
  });

  test("every declined stage reports retained state without implying rollback", async () => {
    for (const [answers, actions, outcome] of [
      [[false], [], "Preview cancelled. No files were changed."],
      [[true], ["cancel"], "Deployment cancelled. No deployment occurred; authorized preview bookkeeping can remain."],
      [[true], ["apply", "finish"], "Undo not requested. Completed deployment retained."],
      [[true, false], ["apply", "review-undo", "undo"], "Undo cancelled. Completed deployment retained."]
    ] as Array<[boolean[], string[], string]>) {
      const f = fake(), s = scripted(answers, true, actions); await runGuide([], f.operations, s.ui);
      expect(s.events).toContain(outcome);
    }
    const f = fake(), s = scripted([true], true, ["cancel"]); f.operations.registered = async () => false;
    await runGuide([], f.operations, s.ui);
    expect(s.events.join("\n")).toContain("Registration cancelled. No adoption or deployment occurred");
  });

  test("prompt interruption before deployment and after deployment is explicit", async () => {
    for (const stopAt of [1, 2, 3, 4]) {
      const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]); let count = 0;
      const choose = s.ui.chooseAction;
      const interruption = () => { if (++count === stopAt) { const e = new Error("cancel"); e.name = "AbortPromptError"; throw e; } };
      s.ui.confirm = async () => { interruption(); return true; };
      s.ui.chooseAction = async (...args) => { interruption(); return choose(...args); };
      await runGuide([], f.operations, s.ui);
      expect(s.events.join("\n")).toContain(stopAt > 2 ? "Completed deployment retained; no undo completed." : "No deployment occurred.");
    }
  });

  test("completed undo is distinct from unknown prior-profile status", async () => {
    const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]); let reports = 0;
    f.operations.status = async () => ({ targets: [{ name: "codex", syncState: ++reports === 1 ? "in-sync" : "unknown",
      warnings: reports === 2 ? ["Prior profile unresolved."] : [], nextAction: "Inspect prior profile." }], warnings: [] });
    await runGuide([], f.operations, s.ui);
    const restored = s.events.indexOf("The files are back as they were before this change. Backups and undo evidence are retained.");
    expect(restored).toBeGreaterThan(-1);
    expect(s.events.slice(restored + 1)).toContain("Undo completed; this separate check could not compare the restored profile with the current files.");
    expect(s.events.slice(restored + 1).join("\n")).toContain("Prior profile unresolved.");
    expect(s.events.slice(restored + 1).join("\n")).not.toContain("in-sync");
  });
});

describe("human file-status and undo outcomes", () => {
  test("all canonical states have file-only copy; absent and unrecognized results stay unknown", async () => {
    const states = [
      ["in-sync", "Your Gentlesmith instructions match the selected profile."],
      ["drifted", "Your Gentlesmith instructions differ from the selected profile."],
      ["missing", "The destination file is missing."],
      ["unmanaged", "This file has no recognized Gentlesmith-managed instructions."],
      ["unknown", "The current file status could not be checked."],
      ["future-state", "The current file status could not be checked."],
      ["constructor", "The current file status could not be checked."],
      ["absent-result", "The current file status could not be checked."],
    ];
    for (const [state, message] of states) {
      const f = fake(), s = scripted([true], true, ["apply", "finish"]);
      f.operations.status = async () => ({ targets: state === "absent-result" ? [] : [
        { name: "codex", syncState: state!, warnings: [], nextAction: "" }], warnings: [] });
      await runGuide([], f.operations, s.ui);
      expect(s.events).toContain(message!);
      expect(s.events).toContain("This checks files only, not agent behavior.");
      expect(s.events.join("\n")).not.toContain("Observed own-region state");
      expect(s.events.join("\n")).not.toContain("Undo completed");
      if (["unknown", "future-state", "constructor", "absent-result"].includes(state!)) {
        expect(s.events).toContain("Next: Inspect the target definition and bound profile before another file-status check.");
        expect(s.events).not.toContain(states[0]![1]!);
      }
    }
  });

  test("complete warnings and next steps stay visible and details preserve exact raw evidence", async () => {
    const warning = "Read failed:\n\u001b[31m\\u001b\u202e", next = "Inspect \"profile.yaml\"\tbefore retrying.", calls: string[][] = [];
    for (const details of [false, true]) {
      const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]);
      f.operations.status = async () => ({ targets: [{ name: "codex", syncState: "future-state", warnings: [warning], nextAction: next }], warnings: ["Global inspection note."] });
      await runGuide(details ? ["--details"] : [], f.operations, s.ui); calls.push(f.calls);
      expect(s.events).toContain("Note: Global inspection note.");
      expect(s.events).toContain("Note: Read failed:\\u000a\\u001b[31m\\\\u001b\\u202e");
      expect(s.events).toContain('Next: Inspect "profile.yaml"\\u0009before retrying.');
      expect(s.events.join("\n")).not.toMatch(/[\u001b\u202e]/);
      expect(s.events.filter(event => event === "Exact file-status evidence is available with --details.")).toHaveLength(details ? 0 : 1);
      if (details) {
        expect(JSON.parse(s.events.find(event => event.startsWith("Raw file state: "))!.slice("Raw file state: ".length))).toBe("future-state");
        expect(s.events.filter(event => event.startsWith("Raw warning: ")).map(event => JSON.parse(event.slice("Raw warning: ".length)))).toContain(warning);
        expect(JSON.parse(s.events.find(event => event.startsWith("Raw next action: "))!.slice("Raw next action: ".length))).toBe(next);
      } else expect(s.events.join("\n")).not.toContain("Raw warning:");
    }
    expect(calls[1]).toEqual(calls[0]);
    const f = fake(), s = scripted([true], true, ["apply", "finish"]);
    f.operations.status = async () => ({ targets: [], warnings: [] });
    await runGuide(["--details"], f.operations, s.ui);
    expect(s.events).toContain("Raw file state: null");
    expect(s.events).toContain("Raw next action: null");
  });

  test("status failures preserve original error and confirmed apply/undo stage", async () => {
    for (const afterUndo of [false, true]) {
      const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]), error = new Error("Exact inspection failure.");
      let reports = 0; const status = f.operations.status;
      f.operations.status = async () => { if (++reports === (afterUndo ? 2 : 1)) throw error; return status(); };
      await expect(runGuide([], f.operations, s.ui)).rejects.toBe(error);
      expect(s.events).toContain(afterUndo ? "Undo completed before this error; the files are back as they were before this change."
        : "The reviewed change completed before this error; no undo completed.");
      expect(s.events.join("\n")).toContain("no automatic recovery is promised");
    }
  });

  test("failed or interrupted undo cannot report a successful restoration", async () => {
    for (const interrupt of [false, true]) {
      const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]), undo = f.operations.undo;
      const error = new Error("Undo did not finish."); if (interrupt) error.name = "AbortPromptError";
      f.operations.undo = async (...args) => { if (args[2]) throw error; return undo(...args); };
      if (interrupt) await runGuide([], f.operations, s.ui);
      else await expect(runGuide([], f.operations, s.ui)).rejects.toBe(error);
      expect(s.events.join("\n")).not.toContain("Change undone");
      expect(s.events.join("\n")).not.toContain("The files are back as they were");
      expect(s.events.join("\n")).not.toContain("Undo completed");
    }
  });
});

describe("guided deployment decisions", () => {
  test("no TTY, denied preview persistence and invalid flags never invoke writers", async () => {
    for (const tty of [false, true]) {
      const f = fake(), s = scripted([], tty);
      await runGuide([], f.operations, s.ui);
      expect(f.calls).toEqual([]);
    }
    for (const args of [["--yes"], ["--force"], ["--target", "codex", "--target", "codex"]]) {
      const f = fake();
      await expect(runGuide(args, f.operations, scripted([true], true, ["apply"]).ui)).rejects.toThrow();
      expect(f.calls).toEqual([]);
    }
  });

  test("apply and undo use reviewed exact hashes and distinct default-no confirmations", async () => {
    const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]);
    await runGuide([], f.operations, s.ui);
    expect(f.calls).toEqual(["preview", "apply:exact-preview", "undo:exact-preview:false:", "undo:exact-preview:true:exact-inverse"]);
    expect(s.events.join("\n")).toContain("rendered");
    expect(s.events.join("\n")).toContain("Your Gentlesmith instructions match the selected profile.");
    expect(s.events.filter(e => e.startsWith("MENU Change options"))).toHaveLength(1);
    expect(s.events.filter(e => e === "Undo this exact reviewed change?")).toHaveLength(1);
  });

  test("adoption consent is not apply consent", async () => {
    const f = fake(); f.operations.registered = async () => false;
    await runGuide([], f.operations, scripted([true], true, ["review", "cancel"]).ui);
    expect(f.calls).toEqual(["adoption-preview"]);
    const g = fake(); g.operations.registered = async () => false;
    await runGuide([], g.operations, scripted([true], true, ["record", "cancel"]).ui);
    expect(g.calls).toEqual(["adoption-preview", "adopt", "preview"]);
  });

  test("declined undo keeps completed deployment; conflicts and stale registration stop", async () => {
    const f = fake();
    await runGuide([], f.operations, scripted([true], true, ["apply", "finish"]).ui);
    expect(f.calls).toEqual(["preview", "apply:exact-preview"]);
    const blocked = fake(); blocked.operations.preview = async () => ({ conflicts: ["drift"], previewHash: undefined, view: undefined });
    await runGuide([], blocked.operations, scripted([true], true, ["apply", "finish"]).ui);
    expect(blocked.calls).toEqual([]);
    const stale = fake(); stale.operations.registered = async () => { throw new Error("stale"); };
    await expect(runGuide([], stale.operations, scripted([true], true, ["apply", "finish"]).ui)).rejects.toThrow("stale");
    expect(stale.calls).toEqual([]);
  });

  test("disabled, unsupported and missing targets fail before persistence", async () => {
    for (const targets of [[], [{ name: "codex", enabled: false, mode: "managed-block" }], [{ name: "codex", enabled: true, mode: "per-fragment" }]]) {
      const f = fake(); f.operations.targets = async () => targets;
      await expect(runGuide(["--target", "codex"], f.operations, scripted([true], true, ["apply"]).ui)).rejects.toThrow();
      expect(f.calls).toEqual([]);
    }
  });

  test("prompt cancellation changes only separately authorized stages; rendered control bytes are escaped", async () => {
    for (const stopAt of [1, 2, 3, 4]) {
      const f = fake(), s = scripted([true, true], true, ["apply", "review-undo", "undo"]);
      let question = 0; const confirm = s.ui.confirm, choose = s.ui.chooseAction;
      s.ui.confirm = async message => {
        if (++question === stopAt) { const error = new Error("cancel"); error.name = "ExitPromptError"; throw error; }
        return confirm(message);
      };
      s.ui.chooseAction = async (...args) => { if (++question === stopAt) { const error = new Error("cancel"); error.name = "ExitPromptError"; throw error; } return choose(...args); };
      await runGuide([], f.operations, s.ui);
      expect(f.calls.some(call => call.startsWith("apply:"))).toBe(stopAt > 2);
      expect(f.calls.some(call => call.includes(":true:"))).toBe(false);
    }
    const f = fake(), s = scripted([true], true, ["review", "cancel"]);
    const preview = f.operations.preview;
    f.operations.preview = async (...args) => { const p = await preview(...args); p.view!.controlledAfter = "\u001b[2Junsafe"; return p; };
    await runGuide([], f.operations, s.ui);
    expect(s.events.join("\n")).not.toContain("\u001b");
    expect(s.events.join("\n")).toContain("\\u001b[2Junsafe");
  });

  test("apply refusal never triggers status or undo recovery", async () => {
    const f = fake(); f.operations.apply = async () => { throw new Error("interrupted transaction"); };
    await expect(runGuide([], f.operations, scripted([true, true], true, ["apply", "review-undo", "undo"]).ui)).rejects.toThrow("interrupted");
    expect(f.calls).toEqual(["preview"]);
  });

  test("DEL, C1 and bidi controls are visible JSON escapes without altering reviewed inputs", async () => {
    const controls = String.fromCharCode(...Array.from({ length: 33 }, (_, i) => 0x7f + i),
      0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069);
    const rawPresentationControls = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
    const profile = `/profile${controls}.yaml`, f = fake(), s = scripted([true], true, ["apply", "finish"]);
    const view: import("../bin/guide").GuideView = { bindingBefore: `old${controls}`, bindingAfter: `new${controls}`,
      controlledBefore: `before${controls}`, controlledAfter: `after${controls}`, destination: `/file${controls}.md` };
    view.display = { bindingPath: "/target.yaml", destinationPath: "/AGENTS.md", instructionsBefore: "", instructionsAfter: view.controlledAfter, requiresExactReview: false };
    const original = { ...view };
    let appliedProfile: string | undefined;
    f.operations.preview = async selected => { expect(selected).toBe(profile); return { conflicts: [], previewHash: "exact-preview", view }; };
    f.operations.apply = async (selected, _target, hash) => { appliedProfile = selected; expect(hash).toBe("exact-preview"); return { status: "applied", previewHash: hash }; };
    f.operations.status = async () => ({ targets: [{ name: "codex", syncState: "unknown", warnings: [controls], nextAction: `inspect${controls}` }], warnings: [] });
    await runGuide(["--profile", profile, "--target", "codex", "--details"], f.operations, s.ui);
    expect(s.events.join("\n")).not.toMatch(rawPresentationControls);
    expect(appliedProfile).toBe(profile);
    expect(view).toEqual(original);
    for (const [label, value] of [["Destination", view.destination], ["Target definition before", view.bindingBefore],
      ["Target definition after", view.bindingAfter], ["Controlled region before", view.controlledBefore], ["Controlled region after", view.controlledAfter]]) {
      const prefix = label === "Destination" ? `${label}: ` : `Raw ${label!.toLowerCase()}: `;
      const displayed = s.events.find(event => event.startsWith(prefix))!;
      expect(JSON.parse(displayed.slice(prefix.length))).toBe(value);
    }
    const applyQuestion = s.events.join("\n");
    expect(applyQuestion).toContain("\\u009b");
    expect(applyQuestion).toContain("\\u202e");
  });
});

async function fixture(mode = "managed-block", adopt = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-guide-")));
  const home = join(root, "home"), runtime = join(root, "runtime"), destination = join(root, "AGENTS.md");
  const profile = join(root, "gentlesmith.profile.yaml"), target = join(runtime, "targets", "codex.yaml");
  await mkdir(home); await mkdir(join(runtime, "targets"), { recursive: true });
  await Bun.write(profile, "schemaVersion: 1\nname: guided\nartifacts:\n  - ref: rule.md\ntargets:\n  codex:\n    adapter: markdown-managed-block\n");
  await Bun.write(join(root, "rule.md"), "---\nname: safety\ntype: rule\ndescription: Safety.\n---\nKeep foreign instructions.\n");
  await Bun.write(destination, "Human instructions.\n");
  const bytes = `agent: codex\nprofile: previous\ndestination: ${JSON.stringify(destination)}\nmode: ${mode}\nenabled: true\n`;
  await Bun.write(target, bytes);
  return { root, home, runtime, destination, profile, target, adopt, bytes };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function real(state: Fixture, answers: boolean[], actions: string[] = [], extra = "") {
  const code = `import { runGuide } from ${JSON.stringify(join(repo, "bin/guide.ts"))};
import { createGuideOperations } from ${JSON.stringify(join(repo, "bin/distribute.ts"))};
import { previewTargetAdoption, applyTargetAdoption } from ${JSON.stringify(join(repo, "src/application/target-registration.ts"))};
if (${state.adopt}) { const p = await previewTargetAdoption(process.env.GENTLESMITH_HOME, "codex"); await applyTargetAdoption(process.env.GENTLESMITH_HOME, "codex", p.previewHash); }
const answers = ${JSON.stringify(answers)}, actions = ${JSON.stringify(actions)}; const events = []; let confirms = 0;
await runGuide(["--target", "codex", "--profile", ${JSON.stringify(state.profile)}], createGuideOperations(), {
tty: true, write: text => events.push(text), selectTarget: async () => { throw Error("unexpected selection"); }, inputProfile: async () => { throw Error("unexpected profile"); },
confirm: async message => { events.push(message); confirms++; ${extra} return answers.shift() ?? false; },
chooseAction: async (message, choices, defaultValue) => { events.push(message); confirms++; ${extra} return actions.shift() ?? defaultValue; }
}); console.log(JSON.stringify(events));`;
  return Bun.spawnSync({ cmd: [process.execPath, "-e", code], cwd: state.root,
    env: { HOME: state.home, GENTLESMITH_HOME: state.runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" }, stdout: "pipe", stderr: "pipe" });
}
async function inventory(root: string) {
  const result: Record<string, string> = {};
  for (const name of await readdir(root, { recursive: true })) {
    try { result[name] = (await readFile(join(root, name))).toString("base64"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EISDIR") throw error; result[name] = "<directory>"; }
  }
  return result;
}

describe("guided real v1 operations in isolated fixtures", () => {
  test("canonical no-op and binding-only change preserve instruction truth while user whitespace remains meaningful", async () => {
    const f = await fixture();
    try {
      const applied = real(f, [true], ["apply", "finish"]);
      expect(applied.exitCode).toBe(0); f.adopt = false;
      const original = await readFile(f.destination, "utf8");
      const unchanged = real(f, [true], ["cancel"]);
      expect(unchanged.exitCode).toBe(0);
      expect(unchanged.stdout.toString()).toContain("Your instructions do not change.");
      expect(unchanged.stdout.toString()).not.toContain("Replace the current instructions with:");
      expect(unchanged.stdout.toString()).not.toContain("We will also remember this as the selected profile.");
      const other = join(f.root, "same-instructions.yaml");
      await Bun.write(other, await readFile(f.profile)); f.profile = other;
      const bindingOnly = real(f, [true], ["cancel"]);
      expect(bindingOnly.exitCode).toBe(0);
      expect(bindingOnly.stdout.toString()).toContain("Your instructions do not change.");
      expect(bindingOnly.stdout.toString()).toContain("We will also remember this as the selected profile.");
      expect(bindingOnly.stdout.toString()).not.toContain("Replace the current instructions with:");
      const whitespace = original.replace("Keep foreign instructions.", "\nKeep foreign instructions.\n");
      await Bun.write(f.destination, whitespace);
      const changed = real(f, [true], ["cancel"]);
      expect(changed.exitCode).toBe(0);
      expect(changed.stdout.toString()).toContain("Replace the current instructions with:");
      expect(changed.stdout.toString()).not.toContain("Your instructions do not change.");
      expect(await readFile(f.destination, "utf8")).toBe(whitespace);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("managed-block and prepend apply, scoped status and exact completed undo", async () => {
    for (const mode of ["managed-block", "prepend"]) {
      const f = await fixture(mode);
      try {
        const result = real(f, [true, true], ["apply", "review-undo", "undo"]);
        expect(result.stderr.toString()).toBe("");
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString()).toContain("Keep foreign instructions.");
        expect(result.stdout.toString()).toContain("Your Gentlesmith instructions match the selected profile.");
        expect(await readFile(f.destination, "utf8")).toBe("Human instructions.\n");
        expect(await readFile(f.target, "utf8")).toBe(f.bytes);
      } finally { await rm(f.root, { recursive: true, force: true }); }
    }
  });

  test("completed undo can restore original destination absence without claiming a file exists", async () => {
    const f = await fixture();
    try {
      await rm(f.destination);
      const result = real(f, [true, true], ["apply", "review-undo", "undo"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("The files are back as they were before this change.");
      expect(result.stdout.toString()).toContain("Undo completed; this separate check could not compare the restored profile with the current files.");
      await expect(readFile(f.destination)).rejects.toHaveProperty("code", "ENOENT");
      expect(await readFile(f.target, "utf8")).toBe(f.bytes);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("explicit adoption then declined deployment leaves target and destination bytes unchanged", async () => {
    const f = await fixture("managed-block", false);
    try {
      const result = real(f, [true], ["record", "cancel"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("selected-profile changes only");
      expect(await readFile(f.target, "utf8")).toBe(f.bytes);
      expect(await readFile(f.destination, "utf8")).toBe("Human instructions.\n");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("no TTY and no persistence consent leave the complete fixture unchanged", async () => {
    const f = await fixture("managed-block", false);
    try {
      const before = await inventory(f.root);
      const result = Bun.spawnSync({ cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "guide", "--target", "codex", "--profile", f.profile],
        env: { HOME: f.home, GENTLESMITH_HOME: f.runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" }, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toContain("The guide requires an interactive terminal. No files were changed.");
      expect(await inventory(f.root)).toEqual(before);
      expect(real(f, [false]).exitCode).toBe(0);
      expect(await inventory(f.root)).toEqual(before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  test("destination drift after displayed review is rejected by the same v1 engine", async () => {
    const f = await fixture();
    try {
      const result = real(f, [true], ["apply"], `if (confirms === 2) await Bun.write(${JSON.stringify(f.destination)}, "Foreign drift.\\n");`);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("hash mismatch");
      expect(await readFile(f.target, "utf8")).toBe(f.bytes);
      expect(await readFile(f.destination, "utf8")).toBe("Foreign drift.\n");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});


test("importing the CLI adapter does not execute commands or bootstrap runtime", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-guide-import-")));
  const home = join(root, "home"), runtime = join(root, "absent-runtime");
  await mkdir(home);
  try {
    const entry = join(repo, "bin/distribute.ts");
    const code = `process.argv = [process.execPath, ${JSON.stringify(entry)}, "--version"];
const loaded = await import(${JSON.stringify(entry)});
if (typeof loaded.createGuideOperations !== "function") throw Error("Guide adapter unavailable");
console.log("Adapter imported without execution");`;
    const result = Bun.spawnSync({ cmd: [process.execPath, "-e", code], cwd: root,
      env: { HOME: home, GENTLESMITH_HOME: runtime, PATH: "", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" }, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toBe("Adapter imported without execution\n");
    expect(await readdir(home)).toEqual([]);
    expect(await readdir(root)).toEqual(["home"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
