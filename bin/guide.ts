import { confirm, input, select } from "@inquirer/prompts";

import type { GuideDisplay, GuideView } from "../src/domain/guide-view";
import type { GuideCheckReport } from "../src/application/guide-check";
export type { GuideDisplay, GuideView } from "../src/domain/guide-view";
export interface GuideOperations {
  targets(): Promise<Array<{ name: string; enabled: boolean; mode: string }>>;
  validateProfile(profile: string): Promise<void>;
  registered(target: string): Promise<boolean>;
  adoptionPreview(target: string): Promise<{ sourceBase64: string; scope: string; previewHash: string; resource: { canonicalPath: string } }>;
  adopt(target: string, hash: string): Promise<unknown>;
  preview(profile: string, target: string): Promise<{ conflicts: string[]; previewHash?: string; view?: GuideView }>;
  apply(profile: string, target: string, hash: string): Promise<{ status: string; previewHash: string }>;
  status(): Promise<{ targets: Array<{ name: string; syncState: string; warnings: string[]; nextAction: string }>; warnings: string[] }>;
  undo(target: string, transaction: string, apply: boolean, hash?: string): Promise<{ undoHash: string; view?: GuideView }>;
}
export interface GuideUI {
  tty: boolean;
  write(value: string): void;
  selectTarget(names: string[]): Promise<string>;
  inputProfile(): Promise<string>;
  confirm(message: string): Promise<boolean>;
  chooseAction(message: string, choices: Array<{ name: string; value: string }>, defaultValue: string): Promise<string>;
}
const terminal: GuideUI = {
  tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
  write: value => console.log(value),
  selectTarget: names => select({ message: "Choose one installed target", choices: names.map(value => ({ name: value, value })) }),
  inputProfile: () => input({ message: "Existing Profile v1 manifest path (.yaml)" }),
  confirm: message => confirm({ message, default: false }),
  chooseAction: (message, choices, defaultValue) => select({ message, choices, default: defaultValue }),
};
// Presentation never changes the strings or hashes passed to operations.
const control = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
const escapeControl = (character: string) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
const visible = (value: string) => value.replace(/\\/g, "\\\\").replace(control, escapeControl);
// Raw details and inline paths remain JSON-roundtrippable, including bidi/LS/PS.
const quoted = (value: string) => JSON.stringify(value).replace(
  /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, escapeControl,
);

function selections(args: string[]) {
  const result: { profile?: string; target?: string; details?: boolean } = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--details" && result.details === undefined) { result.details = true; continue; }
    const key = flag === "--profile" ? "profile" : flag === "--target" ? "target" : undefined;
    if (!key || result[key] !== undefined || !args[i + 1] || args[i + 1]!.startsWith("--")) {
      throw new Error("Usage: gentlesmith guide [--profile <manifest.yaml>] [--target <installed-name>] [--details] (interactive; no --yes or --force)");
    }
    result[key] = args[++i];
  }
  return result;
}

function showText(ui: GuideUI, label: string, text: string, details: boolean) {
  ui.write(text === "" ? `${label}: (empty)`
    : `${label}:\n${text.split("\n").map((line, index) => `${index + 1} | ${visible(line)}`).join("\n")}`);
  if (details) ui.write(`Raw ${label.toLowerCase()}: ${quoted(text)}`);
}

function showView(ui: GuideUI, view: GuideView, details: boolean) {
  files(ui, view);
  ui.write(`Destination: ${quoted(view.destination)}`);
  ui.write("Review key: numbered rows preserve LF boundaries (including final empty rows); backslashes and control characters are escaped. Nothing is truncated.");
  showText(ui, "Target definition before", view.bindingBefore, details);
  showText(ui, "Target definition after", view.bindingAfter, details);
  showText(ui, "Controlled region before", view.controlledBefore, details);
  showText(ui, "Controlled region after", view.controlledAfter, details);
  if (view.restoreDestination) ui.write(`Restore destination: ${view.restoreDestination === "absent" ? "absent (remove the transaction-created file)" : "original bytes"}`);
}

async function showStatus(operations: GuideOperations, ui: GuideUI, name: string, details: boolean, undoCompleted = false, offerDetails = true) {
  const report = await operations.status(), selected = report.targets.find(target => target.name === name);
  const copy: Record<string, string> = {
    "in-sync": "Your Gentlesmith instructions match the selected profile.",
    drifted: "Your Gentlesmith instructions differ from the selected profile.",
    missing: "The destination file is missing.",
    unmanaged: "This file has no recognized Gentlesmith-managed instructions.",
    unknown: "The current file status could not be checked.",
  };
  const rawState = selected?.syncState ?? null;
  const state = rawState !== null && Object.hasOwn(copy, rawState) ? rawState : "unknown";
  ui.write(state === "unknown" && undoCompleted
    ? "Undo completed; this separate check could not compare the restored profile with the current files." : copy[state]!);
  const warnings = [...report.warnings, ...selected?.warnings ?? []];
  for (const warning of warnings) ui.write(`Note: ${visible(warning)}`);
  const next = selected?.nextAction || (state === "unknown"
    ? "Inspect the target definition and bound profile before another file-status check." : "");
  if (next) ui.write(`Next: ${visible(next)}`);
  ui.write("This checks files only, not agent behavior.");
  if (details) {
    ui.write(`Raw file state: ${rawState === null ? "null" : quoted(rawState)}`);
    for (const warning of warnings) ui.write(`Raw warning: ${quoted(warning)}`);
    ui.write(`Raw next action: ${selected ? quoted(selected.nextAction) : "null"}`);
  }
  const hintShown = !details && offerDetails && (state !== "in-sync" || warnings.length > 0);
  if (hintShown) ui.write("Exact file-status evidence is available with --details.");
  return hintShown;
}


function block(ui: GuideUI, title: string) {
  ui.write(`\n${title}\n${"-".repeat(title.length)}\n`);
}
function files(ui: GuideUI, view: GuideView) {
  const display = view.display;
  if (!display?.bindingPath || !display.destinationPath) throw Error("Canonical affected files are unavailable; no change is authorized by this guide.");
  ui.write(`Files affected:\n${quoted(display.bindingPath)}\n${quoted(display.destinationPath)}`);
}
function humanView(ui: GuideUI, view: GuideView, name: string, profile: string, inverse = false) {
  files(ui, view);
  const display = view.display!;
  ui.write(inverse ? `Undo the change for ${quoted(display.agent ?? name)}`
    : `Use ${quoted(display.profileName ?? profile)} with ${quoted(display.agent ?? name)}`);
  if (display.instructionsBefore !== undefined && display.instructionsAfter !== undefined) {
    const before = display.instructionsBefore, after = display.instructionsAfter;
    if (before === after) ui.write("Your instructions do not change.");
    else {
      if (before !== "") showText(ui, "Current instructions", before, false);
      if (after === "") ui.write("Remove the instructions added by this change.");
      else {
        ui.write(before === "" ? "Add these instructions:" : "Replace the current instructions with:");
        ui.write(after.split("\n").map(line => `+ ${visible(line)}`).join("\n"));
      }
    }
  } else ui.write("Exact review required: these instructions cannot be summarized faithfully.");
  ui.write("Your other instructions and infrastructure will stay.");
  if (view.bindingBefore !== view.bindingAfter) ui.write(inverse ? "Restore the previous selected profile."
    : "We will also remember this as the selected profile.");
  if (view.restoreDestination === "absent") ui.write("The file created by this change will be removed.");
}
async function action(ui: GuideUI, message: string, choices: Array<{ name: string; value: string }>) {
  const chosen = await ui.chooseAction(message, choices, choices[0]!.value);
  if (!choices.some(choice => choice.value === chosen)) throw Error("Invalid guide action; no implicit consent.");
  return chosen;
}
async function reviewedAction(ui: GuideUI, view: GuideView, details: boolean, inverse = false) {
  let reviewed = details;
  if (details) showView(ui, view, true);
  for (;;) {
    const choices = [{ name: "Cancel", value: "cancel" }, { name: "Review changes", value: "review" }];
    if ((!view.display!.requiresExactReview && view.display!.instructionsBefore !== undefined && view.display!.instructionsAfter !== undefined) || reviewed) choices.push({ name: inverse ? "Undo" : "Apply", value: inverse ? "undo" : "apply" });
    const chosen = await action(ui, inverse ? "Undo options" : "Change options", choices);
    if (chosen !== "review") return chosen;
    block(ui, "Exact changes"); showView(ui, view, details); reviewed = true;
  }
}

/** Coordinates existing operations only. Prompts never replace engine authority. */
export async function runGuide(args: string[], operations: GuideOperations, ui: GuideUI = terminal): Promise<void | 1> {
  const selected = selections(args), details = selected.details === true;
  if (!ui.tty) {
    ui.write("The guide requires an interactive terminal. No files were changed. Inspect with `gentlesmith status`; review deployment separately with `gentlesmith v1 preview --profile <manifest.yaml> --target <installed-name>` (that command persists preview bookkeeping).");
    return 1;
  }
  if (typeof ui.chooseAction !== "function") throw Error("This guide UI requires explicit action menus; no automatic approval is available.");
  let previewAllowed = false, adopted = false, deploymentCompleted = false, undoCompleted = false;
  try {
    const targets = await operations.targets();
    const eligible = targets.filter(target => /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(target.name)
      && target.enabled && ["managed-block", "prepend"].includes(target.mode));
    if (!eligible.length) throw Error("No supported enabled installed target. Inspect with gentlesmith target list; setup is separate.");
    const name = selected.target ?? await ui.selectTarget(eligible.map(target => target.name));
    if (!eligible.some(target => target.name === name)) throw Error("Selected target is missing, disabled or unsupported. Inspect with gentlesmith target list.");
    const profile = selected.profile ?? await ui.inputProfile();
    if (!profile.trim() || !profile.endsWith(".yaml")) throw Error("Select an existing Profile v1 .yaml manifest; draft creation is separate.");
    await operations.validateProfile(profile);
    const registered = await operations.registered(name);
    block(ui, "Prepare a review");
    ui.write(`Target: ${quoted(name)}\nProfile manifest: ${quoted(profile)}`);
    ui.write("First save the review on disk. This does not change your instructions or grant permission to apply.");
    if (!await ui.confirm("Save a review on disk?")) { ui.write("Preview cancelled. No files were changed."); return; }
    previewAllowed = true;
    if (!registered) {
      const adoption = await operations.adoptionPreview(name);
      if (!adoption.resource.canonicalPath) throw Error("Canonical configuration file is unavailable; no record can be confirmed.");
      block(ui, "Record this configuration");
      ui.write(`Configuration file: ${quoted(adoption.resource.canonicalPath)}`);
      ui.write("Record this exact configuration for selected-profile changes only. No instructions change yet; applying needs its own choice.");
      const bytes = Buffer.from(adoption.sourceBase64, "base64"), text = bytes.toString("utf8"), readable = Buffer.from(text).equals(bytes);
      const definition = readable ? text : `Non-UTF-8 bytes (base64): ${adoption.sourceBase64}`;
      if (!readable || details) showText(ui, "Target definition text", definition, details);
      if (details) { ui.write(`Exact target definition (base64): ${visible(adoption.sourceBase64)}`); ui.write(`Adoption preview hash: ${quoted(adoption.previewHash)}`); }
      for (;;) {
        const choice = await action(ui, "Configuration options", [{ name: "Cancel", value: "cancel" },
          { name: "Review definition", value: "review" }, { name: "Record for profile changes", value: "record" }]);
        if (choice === "cancel") { ui.write("Registration cancelled. No adoption or deployment occurred; authorized preview bookkeeping can remain."); return; }
        if (choice === "review") { showText(ui, "Target definition text", definition, details); continue; }
        break;
      }
      await operations.adopt(name, adoption.previewHash); adopted = true;
      ui.write("Configuration recorded. No instructions changed.");
    }
    const preview = await operations.preview(profile, name);
    if (preview.conflicts.length || !preview.previewHash || !preview.view) {
      block(ui, "Change blocked");
      for (const conflict of preview.conflicts) ui.write(`Conflict: ${quoted(conflict)}`);
      ui.write("No deployment occurred. Resolve the reported prerequisite before another review."); return;
    }
    if (!preview.view.display?.bindingPath || !preview.view.display.destinationPath) {
      block(ui, "Change blocked"); ui.write("Canonical affected files are unavailable. No deployment occurred; saved review/configuration records can remain."); return;
    }
    block(ui, "Your change"); humanView(ui, preview.view, name, profile);
    if (details) ui.write(`Preview hash: ${visible(preview.previewHash)}`);
    if (await reviewedAction(ui, preview.view, details) !== "apply") {
      ui.write(adopted ? "Deployment cancelled. No deployment occurred; completed registration and authorized preview bookkeeping remain."
        : "Deployment cancelled. No deployment occurred; authorized preview bookkeeping can remain."); return;
    }
    const applied = await operations.apply(profile, name, preview.previewHash);
    if (!["applied", "unchanged"].includes(applied.status) || applied.previewHash !== preview.previewHash) throw Error("No matching successful transaction returned; automatic recovery/undo is unavailable.");
    deploymentCompleted = true;
    block(ui, applied.status === "applied" ? "Applied" : "No change needed");
    ui.write("The files match the reviewed change. Backup and exact undo evidence available. This does not verify agent behavior.");
    if (details) ui.write(`Exact transaction: ${visible(applied.previewHash)}`);
    block(ui, "Current file status"); const detailsHintShown = await showStatus(operations, ui, name, details);
    if (await action(ui, "Next", [{ name: "Finish", value: "finish" }, { name: "Review undo", value: "review-undo" }]) === "finish") {
      ui.write("Undo not requested. Completed deployment retained."); return;
    }
    const undo = await operations.undo(name, applied.previewHash, false);
    if (!undo.view) throw Error("Exact undo review is unavailable; no undo applied.");
    block(ui, "Undo this change"); humanView(ui, undo.view, name, profile, true);
    if (details) ui.write(`Undo hash: ${visible(undo.undoHash)}`);
    if (await reviewedAction(ui, undo.view, details, true) !== "undo" || !await ui.confirm("Undo this exact reviewed change?")) {
      ui.write("Undo cancelled. Completed deployment retained."); return;
    }
    await operations.undo(name, applied.previewHash, true, undo.undoHash); undoCompleted = true;
    block(ui, "Change undone");
    ui.write("The files are back as they were before this change. Backups and undo evidence are retained.");
    block(ui, "Current file status"); await showStatus(operations, ui, name, details, undoCompleted, !detailsHintShown);
  } catch (error) {
    if (error instanceof Error && ["ExitPromptError", "AbortPromptError"].includes(error.name)) {
      block(ui, "Cancelled");
      ui.write(`Guide cancelled. ${undoCompleted ? "Exact undo completed; the files are back as they were before this change." : deploymentCompleted
        ? "Completed deployment retained; no undo completed." : "No deployment occurred."}`);
      if (adopted) ui.write("Completed registration remains.");
      if (previewAllowed) ui.write("Authorized preview bookkeeping can remain. Inspect with gentlesmith status before continuing."); return;
    }
    block(ui, "Needs attention"); ui.write("The operation did not complete normally. Confirmed stages/evidence may remain; no automatic recovery is promised.");
    if (undoCompleted) ui.write("Undo completed before this error; the files are back as they were before this change.");
    else if (deploymentCompleted) ui.write("The reviewed change completed before this error; no undo completed.");
    if (adopted) ui.write("Completed registration remains.");
    if (previewAllowed) ui.write("Authorized preview bookkeeping can remain.");
    throw error;
  }
}

const CHECK_USAGE = "Usage: gentlesmith guide --check [--target <id>] [--json] (read-only)";

/** Read-only case check: never prompts and needs no TTY, so agents can call it. */
export async function runGuideCheck(args: string[], check: (target?: string) => Promise<GuideCheckReport>,
  write: (value: string) => void = value => console.log(value)): Promise<void> {
  let target: string | undefined, json = false, checkFlag = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--check" && !checkFlag) { checkFlag = true; continue; }
    if (flag === "--json" && !json) { json = true; continue; }
    if (flag === "--target" && target === undefined && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(args[i + 1] ?? "")) { target = args[++i]; continue; }
    throw new Error(CHECK_USAGE);
  }
  if (!checkFlag) throw new Error(CHECK_USAGE);
  const report = await check(target);
  if (json) { write(JSON.stringify(report, null, 2)); return; }
  write("gentlesmith guide --check (read-only)");
  for (const entry of report.targets) {
    write(`\n${visible(entry.target)} -> ${entry.path === null ? "(no destination)" : quoted(entry.path)}`);
    write(`  Case: ${entry.case}`);
    write(`  Why: ${visible(entry.reason)}`);
    write(`  Next: ${entry.next.command === null ? "none" : visible(entry.next.command)}`);
    write(`  Changes: ${visible(entry.next.writes)}`);
    if (entry.later) write(`  Later: ${visible(entry.later)}`);
  }
  write("\nThis check changed nothing. Each next command keeps its own preview and consent steps.");
}
