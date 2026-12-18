import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../web/src/api.ts";
import { I18n, type Locale, translator } from "../web/src/i18n.ts";

// The root typecheck does not compile the console's JSX.
const source = "../web/src/ui.tsx";
const { AgentStatusText } = (await import(source)) as {
  AgentStatusText: FunctionComponent<{
    status: AgentStatus;
    doing: number;
    where: { host: string; reachable: boolean } | undefined;
  }>;
};

function render(status: AgentStatus, doing: number, locale: Locale = "en", remoteDown = false) {
  const value = { t: translator(locale), locale, localePreference: locale, setLocale: () => {} };
  const where = remoteDown ? { host: "lab", reachable: false } : undefined;
  return renderToStaticMarkup(
    createElement(I18n.Provider, { value }, createElement(AgentStatusText, { status, doing, where })),
  );
}

describe("agent activity in the sidebar and header", () => {
  it("uses the working dot only while background work is under way", () => {
    const active = render("idle", 1, "zh-CN");
    expect(active).toContain("bg-green breathe");
    expect(active).toContain(">在做 1 件事<");
    const idle = render("idle", 0);
    expect(idle).toContain(">Idle<");
    expect(idle).not.toContain("breathe");
  });

  it("preserves the main status and its indicator", () => {
    expect(render("thinking", 1)).toContain(">Thinking · 1 task<");
    expect(render("working", 2)).toContain(">Working · 2 tasks<");
    const error = render("error", 2, "zh-CN");
    expect(error).toContain(">出错 · 2 件事<");
    expect(error).toContain("bg-red");
  });

  it("does not present paused or cached work as active", () => {
    expect(render("paused", 1)).toContain(">Paused<");
    expect(render("offline", 1)).toContain(">Offline<");
    const unknown = render("idle", 2, "en", true);
    expect(unknown).toContain(">Status unknown · lab<");
    expect(unknown).not.toContain("bg-green");
  });
});
