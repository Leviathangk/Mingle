import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Pins Mingle's patch to OAR (patches/@botiverse__oar@*.patch): DeepSeek Harness Desktop bundles
// `dsh` at resources/runtime/cli/bin and only optionally registers it on PATH, so a Desktop-only
// install read as "not installed" (earayu/Mingle#220).
type Snapshot = { kind: string; command?: string };
const { dshDesktopExecutableCandidates, dshInstallation } = (await import(
  new URL("./runtimes/dsh/installation.js", import.meta.resolve("@botiverse/oar")).href
)) as {
  dshDesktopExecutableCandidates(platform: string, home: string, env: Record<string, string | undefined>): string[];
  dshInstallation(probe?: { env?: Record<string, string | undefined> }): Promise<Snapshot>;
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("DeepSeek Harness Desktop detection", () => {
  it("looks for the launcher Desktop bundles on Windows and macOS", () => {
    expect(
      dshDesktopExecutableCandidates("win32", "C:\\Users\\u", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }),
    ).toEqual(["C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd"]);
    expect(dshDesktopExecutableCandidates("win32", "C:\\Users\\u", {})).toEqual([
      "C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
    ]);
    expect(dshDesktopExecutableCandidates("darwin", "/Users/u", {})).toEqual([
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      "/Users/u/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    ]);
    expect(dshDesktopExecutableCandidates("linux", "/home/u", {})).toEqual([]);
  });

  it.runIf(process.platform === "darwin")("finds a Desktop-only install that is not on PATH", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "mingle-dsh-"));
    dirs.push(home);
    const bin = path.join(
      home,
      "Applications",
      "DeepSeek Harness.app",
      "Contents",
      "Resources",
      "runtime",
      "cli",
      "bin",
    );
    mkdirSync(bin, { recursive: true });
    const dsh = path.join(bin, "dsh");
    writeFileSync(
      dsh,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.2.2"; else echo "Usage: dsh [options]"; fi\n',
    );
    chmodSync(dsh, 0o755);
    const snapshot = await dshInstallation({ env: { HOME: home, PATH: "/usr/bin:/bin" } });
    expect(snapshot.kind).toBe("available");
    expect(snapshot.command).toBe(dsh);
  });
});
