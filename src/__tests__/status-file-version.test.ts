import { describe, it, expect } from "vitest";
import { readFileSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "node:url";
import { createStatusFileModule } from "../status-file.js";
import { DEFAULT_CONFIG } from "../config.js";
import { createSession } from "../session-state.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("status file version metadata", () => {
  it("reports the real package version, resolved from the module location", async () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf-8"));
    const statusFilePath = `/tmp/opencode-plugin-version-${Date.now()}.json`;

    const sessions = new Map();
    sessions.set("test", createSession());

    const statusFile = createStatusFileModule({
      config: { ...DEFAULT_CONFIG, statusFilePath },
      sessions,
      log: () => {},
    });

    statusFile.writeStatusFile("test");
    // flush the 500ms write debounce
    await new Promise((r) => setTimeout(r, 700));

    const status = JSON.parse(readFileSync(statusFilePath, "utf-8"));
    expect(status.version).toBe(pkg.version);
    expect(status.version).not.toBe("unknown");

    try {
      unlinkSync(statusFilePath);
    } catch {
      // ignore cleanup errors
    }
  }, 5000);
});
