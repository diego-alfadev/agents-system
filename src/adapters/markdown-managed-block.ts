import type { RenderedTargetOutput } from "./target-adapter";
import type { ResourceGraph, ResourceGraphNode } from "../domain/resource-graph";

export function renderManagedMarkdown(input: {
  graph: ResourceGraph;
  targetName: string;
}): RenderedTargetOutput {
  if (input.graph.profile.adoption) return renderVerbatimMarkdown(input.graph);
  const lines: string[] = [];

  for (const node of input.graph.nodes) {
    if (node.exposure === "none") continue;
    if (node.exposure === "mention") {
      lines.push(...renderMention(node), "");
      continue;
    }
    lines.push(...renderEmbed(node), "");
  }

  return {
    content: `${trimTrailingBlankLines(lines).join("\n")}\n`,
    warnings: input.graph.warnings,
  };
}

/** Adopted profiles reproduce the hand-written bytes exactly: no added headings,
 * no trimming, no separators between artifacts. */
function renderVerbatimMarkdown(graph: ResourceGraph): RenderedTargetOutput {
  let content = "";
  for (const node of graph.nodes) {
    if (node.exposure !== "embed") {
      throw new Error(`Verbatim render supports only embedded artifacts; ${node.ref} is ${node.exposure}.`);
    }
    content += node.rawBody;
  }
  // gentle-ai deletes unpaired markers anywhere in a file it syncs, so emitting
  // one from our region would let another manager rewrite our content.
  if (content.includes("<!-- gentle-ai:") || content.includes("<!-- /gentle-ai:")) {
    throw new Error("Verbatim render contains a gentle-ai marker literal; refusing to emit it.");
  }
  return { content, warnings: graph.warnings };
}

function renderEmbed(node: ResourceGraphNode): string[] {
  return [`## ${labelFor(node)}: ${titleFor(node)}`, "", node.body];
}

function renderMention(node: ResourceGraphNode): string[] {
  const label = labelFor(node);
  if (node.artifact.type === "skill-ref") {
    return [
      `## ${label}: ${titleFor(node)}`,
      "",
      `Use/load external skill \`${node.artifact.name}\`: ${node.artifact.description}`,
    ];
  }
  return [`## ${label}: ${titleFor(node)}`, "", `Reference \`${node.artifact.name}\`: ${node.artifact.description}`];
}

function labelFor(node: ResourceGraphNode): string {
  const labels: Record<ResourceGraphNode["artifact"]["type"], string> = {
    "capability-ref": "Capability Reference",
    context: "Context",
    prompt: "Prompt",
    rule: "Rule",
    "skill-ref": "Skill Reference",
    workflow: "Workflow",
  };
  return labels[node.artifact.type];
}

function titleFor(node: ResourceGraphNode): string {
  const override = adapterOverrideFor(node);
  if (typeof override.title === "string" && override.title.trim().length > 0) {
    return override.title;
  }
  return humanizeArtifactName(node.artifact.name);
}

function humanizeArtifactName(name: string): string {
  return name
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((token) => `${token.charAt(0).toUpperCase()}${token.slice(1)}`)
    .join(" ");
}

function adapterOverrideFor(node: ResourceGraphNode): Record<string, unknown> {
  const raw = node.overrides?.["markdown-managed-block"];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function trimTrailingBlankLines(lines: string[]): string[] {
  const out = [...lines];
  while (out[out.length - 1] === "") out.pop();
  return out;
}
