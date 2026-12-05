import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSkills } from "../src/application/discover-skills";

describe("skill discovery provenance", () => {
  test("recognizes skills created by gentle-ai Agent Builder across installed agents", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gentlesmith-skill-provenance-"));
    try {
      const skillName = "personal-finance-portfolio-manager";
      const codexSkill = join(homeDir, ".codex", "skills", skillName, "SKILL.md");
      const claudeSkill = join(homeDir, ".claude", "skills", skillName, "SKILL.md");
      await mkdir(join(codexSkill, ".."), { recursive: true });
      await mkdir(join(claudeSkill, ".."), { recursive: true });
      await Bun.write(codexSkill, "# Personal Finance & Portfolio Manager\n");
      await Bun.write(claudeSkill, "# Personal Finance & Portfolio Manager\n");
      await mkdir(join(homeDir, ".config", "gentle-ai"), { recursive: true });
      const registryPath = join(homeDir, ".config", "gentle-ai", "custom-agents.json");
      await Bun.write(registryPath, JSON.stringify({
        version: 1,
        agents: [{
          name: skillName,
          title: "Personal Finance & Portfolio Manager",
          generation_engine: "claude-code",
          installed_agents: ["claude-code", "codex"],
        }],
      }));

      const skills = await discoverSkills(homeDir);

      expect(skills).toHaveLength(2);
      expect(skills.every((skill) => skill.provider === "gentle-ai-agent-builder")).toBe(true);
      expect(skills.every((skill) => skill.ownership === "external")).toBe(true);
      expect(skills.every((skill) => skill.registryPath === registryPath)).toBe(true);
      expect(skills.every((skill) => skill.generationEngine === "claude-code")).toBe(true);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("keeps ordinary installed skills external without inventing a provider", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gentlesmith-skill-generic-"));
    try {
      const skillPath = join(homeDir, ".codex", "skills", "manual-skill", "SKILL.md");
      await mkdir(join(skillPath, ".."), { recursive: true });
      await Bun.write(skillPath, "# Manual Skill\n");

      const skills = await discoverSkills(homeDir);

      expect(skills).toEqual([expect.objectContaining({
        name: "manual-skill",
        source: "codex",
        ownership: "external",
      })]);
      expect(skills[0].provider).toBeUndefined();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("attributes Agent Builder provenance only to registry-declared installations", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gentlesmith-skill-target-provenance-"));
    try {
      const skillName = "personal-finance-portfolio-manager";
      for (const skillPath of [
        join(homeDir, ".codex", "skills", skillName, "SKILL.md"),
        join(homeDir, ".claude", "skills", skillName, "SKILL.md"),
        join(homeDir, ".agents", "skills", skillName, "SKILL.md"),
      ]) {
        await mkdir(join(skillPath, ".."), { recursive: true });
        await Bun.write(skillPath, "# Personal Finance & Portfolio Manager\n");
      }
      await mkdir(join(homeDir, ".config", "gentle-ai"), { recursive: true });
      await Bun.write(join(homeDir, ".config", "gentle-ai", "custom-agents.json"), JSON.stringify({
        version: 1,
        agents: [{
          name: skillName,
          generation_engine: "claude-code",
          installed_agents: ["codex"],
        }],
      }));

      const skills = await discoverSkills(homeDir);

      expect(skills.find((skill) => skill.source === "codex")?.provider).toBe("gentle-ai-agent-builder");
      expect(skills.find((skill) => skill.source === "claude")?.provider).toBeUndefined();
      expect(skills.find((skill) => skill.source === "agents")?.provider).toBeUndefined();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });
});
