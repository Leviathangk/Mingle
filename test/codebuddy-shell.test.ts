import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRuntimes } from "@botiverse/oar";
import { promptAndWait } from "@botiverse/oar/observe";
import { afterEach, describe, expect, it } from "vitest";

// Pins Mingle's patch to OAR (patches/@botiverse__oar@*.patch): CodeBuddy sends the full Bash
// command in terminal/create's `command` with no `args`. Without terminalShellCommand OAR spawns
// the whole string as an executable, so every command with arguments fails with
// `Internal error: spawn ls / ENOENT`.
const { codebuddyAcpProfile } = (await import(
  new URL("./runtimes/codebuddy/session.js", import.meta.resolve("@botiverse/oar")).href
)) as { codebuddyAcpProfile: { terminalShellCommand?: boolean } };

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("CodeBuddy ACP shell commands", () => {
  it("treats the full terminal command as a shell command", () => {
    expect(codebuddyAcpProfile.terminalShellCommand).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "runs a CodeBuddy terminal command with arguments in the session environment",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "mingle-codebuddy-test-"));
      const bin = join(dir, "codebuddy-acp");
      copyFileSync(new URL("./fixtures/codebuddy-acp.cjs", import.meta.url), bin);
      chmodSync(bin, 0o755);
      const session = await defaultRuntimes
        .require("codebuddy")
        .session(
          { kind: "available", via: "executable", command: bin, version: "2.191.0" },
          { cwd: dir, env: { MINGLE_TEST: "present" } },
        );
      try {
        const result = await promptAndWait(session, "check the terminal", { timeoutMs: 3000 });
        expect(result).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
        expect(result.kind === "ended" && result.text.trim()).toBe("present");
      } finally {
        await session.dispose();
      }
    },
  );
});
