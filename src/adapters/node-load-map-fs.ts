import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { AuditFs } from "../application/audit";

export function createNodeLoadMapFs(): AuditFs {
  return {
    stat(path) {
      try {
        const info = statSync(path);
        if (!info.isFile() && !info.isDirectory()) return null;
        return { kind: info.isFile() ? "file" : "dir", size: info.size, realPath: realpathSync(path) };
      } catch {
        return null;
      }
    },
    listDir(path) {
      try {
        return readdirSync(path).sort();
      } catch {
        return [];
      }
    },
    readText(path) {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    readBytes(path) {
      try {
        return new Uint8Array(readFileSync(path));
      } catch {
        return null;
      }
    },
    parseConfig(text, format) {
      if (format === "toml") return Bun.TOML.parse(text);
      try {
        return JSON.parse(text);
      } catch (error) {
        // Bun.JSONC is newer than the rest of the Bun API this package uses; without it only strict JSON parses.
        if (typeof Bun.JSONC?.parse !== "function") throw error;
        return Bun.JSONC.parse(text);
      }
    },
  };
}
