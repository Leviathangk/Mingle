import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelConnection } from "../src/channels/channel.ts";
import { failureText, LiveReplies, stepKind } from "../src/core/live.ts";
import { type Failure, type Harness, HarnessError } from "../src/harness/harness.ts";
import { type InboundState, Store } from "../src/store/store.ts";
import { driveInbound, messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("step labels", () => {
  it("names tools from different harnesses in plain words", () => {
    expect(stepKind("Bash")).toBe("command");
    expect(stepKind("exec_command")).toBe("command");
    expect(stepKind("Read")).toBe("read");
    expect(stepKind("apply_patch")).toBe("edit");
    expect(stepKind("Grep")).toBe("search");
    expect(stepKind("WebFetch")).toBe("web");
    expect(stepKind("TodoWrite")).toBe("plan");
    expect(stepKind("mystery")).toBe("other");
  });

  it("renders elapsed time and the latest steps, newest last", () => {
    let now = 0;
    const replies = new LiveReplies(
      () => {},
      () => now,
    );
    now = 75_000;
    const text = replies.render({
      lang: "zh",
      startedAt: 0,
      working: true,
      steps: [
        { kind: "read", count: 1 },
        { kind: "command", count: 3 },
        { kind: "web", count: 1 },
      ],
    });
    expect(text).toBe("**正在处理** · 1 分 15 秒\n\n- 查看文件\n- 运行命令 ×3\n- 查资料…");
  });

  it("shows no elapsed time until there is some to show", () => {
    let now = 0;
    const replies = new LiveReplies(
      () => {},
      () => now,
    );
    const entry = { lang: "zh" as const, startedAt: 0, working: false, steps: [] };
    expect(replies.render(entry)).toBe("**正在思考…**");
    now = 2_000;
    expect(replies.render({ ...entry, lang: "en" })).toBe("**Thinking…**");
    now = 5_000;
    expect(replies.render(entry)).toBe("**正在思考** · 5 秒");
  });
});

/** The harness reports every failed turn as `failure`, as a real one does for a sign-in or quota problem. */
const failingAs =
  (failure: Failure, reason: string) =>
  (harness: Harness): Harness => ({
    ...harness,
    name: () => "Claude Code",
    open: (options, events) =>
      harness.open(options, {
        ...events,
        onTurnEnded: (outcome) =>
          events.onTurnEnded(outcome.kind === "failed" ? { kind: "failed", reason, failure } : outcome),
      }),
  });

describe("failure notes", () => {
  it("says what went wrong and what helps, in the chat's language", () => {
    const why = { failure: "auth" as const, harness: "Claude Code" };
    expect(failureText("zh", why)).toBe(
      "Claude Code 没有登录，暂时回复不了。请在运行 Mingle 的电脑上登录 Claude Code，然后再发一次。",
    );
    expect(failureText("en", { ...why, failure: "overloaded" })).toMatch(/busy right now/);
    expect(failureText("en", { ...why, failure: "unknown" })).toBe("Something went wrong. Send it again in a moment.");
    expect(failureText("en", undefined)).toBe("Something went wrong. Send it again in a moment.");
  });

  it("gives the reset time of a usage limit when the harness reports it", () => {
    const now = new Date(2026, 10, 13, 9, 0).getTime();
    const resetsAt = new Date(2026, 10, 13, 14, 30).getTime();
    expect(failureText("zh", { failure: "quota", harness: "Codex", resetsAt }, now)).toBe(
      "Codex 的用量额度用完了，暂时回复不了，预计 14:30 恢复。",
    );
    // A reset time already past is not worth repeating.
    expect(failureText("en", { failure: "quota", harness: "Codex", resetsAt: now - 1 }, now)).toBe(
      "Codex has used up its usage limit, so I can't reply right now.",
    );
  });
});

describe("live replies", () => {
  it("shows progress at once, then turns into the answer", async () => {
    current = await rig(
      async (t) => {
        await t.tool("Bash", "curl forecast", () => sleep(1300));
        const [id] = messageIds(t.input);
        await runCli(t.options.env as Record<string, string>, ["message", "reply", id as string], "Saturday is clear.");
      },
      { live: true },
    );
    const { channel, mingle } = current;
    const inbound = channel.receive({ text: "weather on Saturday?" });

    const live = await until(() => channel.lives[0]);
    expect(live.replyTo).toBe(inbound.platformId);
    expect(live.updates[0]).toBe("**Thinking…**");
    await until(() => live.final);
    expect(live.final).toBe("Saturday is clear.");
    expect(live.updates.some((u) => u.startsWith("**Working") && u.includes("Running a command"))).toBe(true);
    // The answer went into the live reply: no separate message.
    expect(channel.sent).toHaveLength(0);
    expect(channel.reactions).toEqual([`${inbound.platformId}:processing`, `${inbound.platformId}:done`]);
    const chat = mingle.store.agentChats(current.agentId)[0]?.id as string;
    const out = mingle.store.chatMessages(chat, 10).find((m) => m.direction === "out");
    expect(out).toMatchObject({ body: "Saturday is clear.", platformId: live.platformId, state: "sent" });
  });

  it("closes the live reply with a note when the message goes unanswered", async () => {
    current = await rig(async () => {}, { live: true });
    const { channel } = current;
    const inbound = channel.receive({ text: "hello?" });
    await until(() => channel.lives[0]?.final);
    expect(channel.lives[0]?.final).toBe("*No reply yet.*");
    expect(channel.reactions.at(-1)).toBe(`${inbound.platformId}:none`);
  });

  it("closes a follow-up as answered when the agent's one answer quoted the other message", async () => {
    // "Download the files" then "authorized": the agent answers the request and stays quiet on
    // the go-ahead, even when reminded. The go-ahead got its answer; it is not "unanswered".
    current = await rig(
      async (t) => {
        if (t.input.startsWith("[mingle] Not answered yet")) return;
        const [first] = messageIds(t.input);
        await runCli(t.options.env as Record<string, string>, ["message", "reply", first as string], "Downloaded.");
      },
      { live: true },
    );
    const { channel, mingle, agentId, turns } = current;
    channel.receive({ text: "download the files" });
    const followUp = channel.receive({ text: "authorized" });
    await until(() => channel.lives[1]?.final);
    expect(channel.lives[0]?.final).toBe("Downloaded.");
    expect(channel.lives[1]?.final).toBe("*Answered below.*");
    expect(channel.reactions.at(-1)).toBe(`${followUp.platformId}:done`);
    expect(turns).toHaveLength(2); // Reminded once, as before.
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    expect(mingle.store.messageByPlatformId(chat, followUp.platformId)?.state).toBe("replied");
  });

  it("marks the live reply answered when the agent sends to the chat instead of replying", async () => {
    current = await rig(
      async (t) => {
        const chat = /chat=(c\w+)/.exec(t.input)?.[1] as string;
        await runCli(t.options.env as Record<string, string>, ["message", "send", "--to", chat], "Here you go.");
      },
      { live: true },
    );
    const { channel } = current;
    channel.receive({ text: "anything new?" });
    await until(() => channel.lives[0]?.final);
    expect(channel.lives[0]?.final).toBe("*Answered below.*");
    expect(channel.sent.map((m) => m.text)).toEqual(["Here you go."]);
  });

  it("ends a failed turn with the reason in the live reply, without nudging the agent into it again", async () => {
    current = await rig(
      async () => {
        throw new Error("Not logged in · Please run /login");
      },
      { live: true, wrap: failingAs("auth", "Not logged in · Please run /login") },
    );
    const { channel, mingle, agentId, turns } = current;
    const inbound = channel.receive({ text: "hello?" });
    await until(() => channel.lives[0]?.final);
    expect(channel.lives[0]?.final).toBe(
      "*Claude Code is not signed in, so I can't reply. Sign in to Claude Code on the computer running Mingle, then send this again.*",
    );
    expect(channel.reactions.at(-1)).toBe(`${inbound.platformId}:error`);
    expect(channel.sent).toHaveLength(0);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    expect(mingle.store.chatMessages(chat, 10)[0]?.state).toBe("failed");
    expect(mingle.store.agent(agentId)).toMatchObject({ status: "error", statusFailure: "auth" });
    await sleep(500);
    expect(turns).toHaveLength(1);
  });

  it("sends the failure as a message where no live reply can carry it, once per burst", async () => {
    current = await rig(async () => {
      throw new Error("boom");
    });
    const { channel } = current;
    channel.receive({ text: "one" });
    await until(() => channel.sent[0]);
    expect(channel.sent[0]?.text).toBe("Something went wrong. Send it again in a moment.");
    channel.receive({ text: "two" });
    await sleep(800);
    expect(channel.sent).toHaveLength(1);
  });

  it("falls back to a plain message when the live reply cannot be finished", async () => {
    current = await rig(
      async () => {
        throw new Error("boom");
      },
      { live: true },
    );
    const { channel } = current;
    channel.finishFails = true;
    channel.receive({ text: "hello?" });
    await until(() => channel.sent[0]);
    expect(channel.sent[0]?.text).toBe("Something went wrong. Send it again in a moment.");
  });

  it("settles the reply when the session cannot even open", async () => {
    current = await rig(async () => {}, {
      live: true,
      wrap: (harness) => ({
        ...harness,
        name: () => "Codex",
        open: async () => {
          throw new HarnessError("not_installed", "codex is not installed on this computer");
        },
      }),
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "hello?" });
    await until(() => channel.lives[0]?.final);
    expect(channel.lives[0]?.final).toBe("*Codex is not installed on this computer, so I can't reply.*");
    expect(mingle.store.agent(agentId)).toMatchObject({ status: "error", statusFailure: "not_installed" });
  });
});

describe("retrying messages", () => {
  /** A harness that fails while `broken`, then answers every message, saying what it was told. */
  const answering = (state: { broken: boolean }) => async (t: Parameters<Parameters<typeof rig>[0]>[0]) => {
    if (state.broken) throw new Error("Not logged in · Please run /login");
    for (const id of messageIds(t.input)) {
      await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "Sorry for the wait: yes.");
    }
  };

  it("answers a failed message once the owner retries it, telling the agent it is late", async () => {
    const state = { broken: true };
    current = await rig(answering(state), { live: true, wrap: failingAs("auth", "Not logged in · Please run /login") });
    const { channel, mingle, agentId, turns, admin } = current;
    const inbound = channel.receive({ text: "is Saturday on?" });
    const chat = await until(() => mingle.store.agentChats(agentId)[0]?.id);
    await until(() => mingle.store.chatMessages(chat, 10)[0]?.state === "failed");
    await until(() => channel.lives[0]?.final);

    state.broken = false;
    const { json } = await admin("POST", `/v1/admin/agents/${agentId}/messages/retry`, {});
    const id = mingle.store.chatMessages(chat, 10)[0]?.id as string;
    expect(json).toEqual({ retried: [id], offline: [] });

    // A new live reply opens on the same message and becomes the answer.
    await until(() => channel.lives[1]?.final);
    expect(channel.lives[1]).toMatchObject({ replyTo: inbound.platformId, final: "Sorry for the wait: yes." });
    expect(turns.at(-1)?.input).toMatch(new RegExp(`^\\[mingle\\] Retry: ${id} was not answered`));
    expect(turns.at(-1)?.input).toContain("is Saturday on?");
    expect(mingle.store.message(id)?.state).toBe("replied");
    expect(channel.reactions.slice(-2)).toEqual([`${inbound.platformId}:processing`, `${inbound.platformId}:done`]);
    // The error clears once the turn that answered it ends.
    await until(() => mingle.store.agent(agentId)?.status === "idle");
  });

  it("retries an unanswered message, and does nothing for messages that were answered", async () => {
    const state = { ignore: true };
    current = await rig(async (t) => {
      if (state.ignore) return;
      await answering({ broken: false })(t);
    });
    const { channel, mingle, agentId, turns, admin } = current;
    channel.receive({ text: "one" });
    const chat = await until(() => mingle.store.agentChats(agentId)[0]?.id);
    await until(() => mingle.store.chatMessages(chat, 10)[0]?.state === "unanswered");
    const id = mingle.store.chatMessages(chat, 10)[0]?.id as string;

    state.ignore = false;
    expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/retry`, { ids: [id] })).json).toEqual({
      retried: [id],
      offline: [],
    });
    await until(() => mingle.store.message(id)?.state === "replied");
    expect(channel.sent.map((m) => m.text)).toEqual(["Sorry for the wait: yes."]);

    // Already answered: a second click is a no-op, with no new turn.
    const before = turns.length;
    expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/retry`, { ids: [id] })).json).toEqual({
      retried: [],
      offline: [],
    });
    await sleep(400);
    expect(turns).toHaveLength(before);
    expect((await admin("POST", "/v1/admin/agents/a_nope/messages/retry", {})).status).toBe(404);
    // A malformed ids field is a client error, not a crash.
    expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/retry`, { ids: 5 })).status).toBe(400);
    expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/retry`, { ids: [5] })).status).toBe(400);
    // A body that is not JSON at all is a client error too, on endpoints that parse one.
    const bad = await fetch(`${current.url}/v1/admin/agents`, {
      method: "POST",
      headers: { authorization: `Bearer ${current.mingle.adminToken}`, "content-type": "application/json" },
      body: "{not json",
    });
    expect(bad.status).toBe(400);
  });
});

describe("ignoring messages", () => {
  it.each(["failed", "unanswered"] as const)(
    "marks a %s message ignored without waking the agent or sending anything",
    async (state) => {
      current = await rig(
        async () => {
          if (state === "failed") throw new Error("test failure");
        },
        { live: true },
      );
      const { channel, mingle, agentId, turns, admin } = current;
      channel.receive({
        text: "is Saturday on?",
        attachments: [{ id: "att1", name: "map.png", size: 12, mime: "image/png" }],
      });
      const chat = await until(() => mingle.store.agentChats(agentId)[0]?.id);
      await until(() => mingle.store.chatMessages(chat, 10)[0]?.state === state);
      await until(() => channel.lives[0]?.final !== undefined);
      const id = mingle.store.chatMessages(chat, 10)[0]?.id as string;
      const original = mingle.store.message(id);
      const counts = {
        turns: turns.length,
        sent: channel.sent.length,
        reactions: channel.reactions.length,
        lives: channel.lives.length,
      };

      // Duplicates collapse to one; a second click is a no-op.
      expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/ignore`, { ids: [id, id] })).json).toEqual({
        ignored: [id],
      });
      expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/ignore`, { ids: [id] })).json).toEqual({
        ignored: [],
      });

      // Kept in full, just no longer needing the owner.
      expect(mingle.store.message(id)).toMatchObject({
        state: "ignored",
        body: original?.body,
        attachments: original?.attachments,
        triggers: true,
      });
      const activity = (await admin("GET", `/v1/admin/agents/${agentId}/activity`)).json as {
        id: string;
        state: string;
        triggers: boolean;
      }[];
      expect(activity.find((m) => m.id === id)).toMatchObject({ state: "ignored", triggers: true });
      const summary = (await admin("GET", "/v1/admin/summary")).json as {
        agents: { id: string; failed: number; unanswered: number }[];
      };
      expect(summary.agents.find((a) => a.id === agentId)).toMatchObject({ failed: 0, unanswered: 0 });
      expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/retry`, { ids: [id] })).json).toEqual({
        retried: [],
        offline: [],
      });

      // Nothing was delivered, sent or reacted to: ignoring only edits local records.
      await sleep(350);
      expect(turns.length).toBe(counts.turns);
      expect(channel.sent.length).toBe(counts.sent);
      expect(channel.reactions.length).toBe(counts.reactions);
      expect(channel.lives.length).toBe(counts.lives);
      if (state === "failed") expect(mingle.store.agent(agentId)?.status).toBe("error");

      // Persisted: a fresh reader on the same database sees it ignored and not retryable.
      const reader = new Store(mingle.options.paths.db);
      try {
        expect(reader.message(id)?.state).toBe("ignored");
        expect(reader.retryable(agentId)).toEqual([]);
      } finally {
        reader.close();
      }
    },
  );

  it("ignores only this agent's own failed or unanswered inbound messages, even while offline", async () => {
    current = await rig(async () => {});
    const { mingle, agentId, admin, url } = current;
    const store = mingle.store;
    const connection = await until(() => store.connections(agentId).filter((n) => n.platform !== "local")[0]);

    // A connection Mingle never connected: messages here are offline, retry cannot reach them.
    const offline = store.createConnection({ agentId, platform: "telegram", secretRef: "mingle-offline" });
    store.updateConnection(offline.id, { state: "error", botName: "@alex_bot" });

    const chat = store.upsertChat({ connectionId: connection.id, platformId: "-200", kind: "group", name: "Hikes" });
    const offlineChat = store.upsertChat({
      connectionId: offline.id,
      platformId: "-201",
      kind: "group",
      name: "Offline chat",
    });
    let seq = 0;
    const inbound = (chatId: string, state: InboundState) => {
      const message = store.insertInbound({
        chatId,
        platformId: `p${++seq}`,
        senderId: "u1",
        senderName: "Zhang San",
        body: `message ${seq}`,
        attachments: [],
        replyTo: null,
        triggers: true,
        createdAt: Date.now() + seq,
      });
      if (!message) throw new Error("insert failed");
      driveInbound(store, message.id, state);
      return message.id;
    };
    const failedId = inbound(chat.id, "failed");
    const unansweredId = inbound(chat.id, "unanswered");
    const offlineFailedId = inbound(offlineChat.id, "failed");
    const receivedId = inbound(chat.id, "received");
    const deliveredId = inbound(chat.id, "delivered");
    const repliedId = inbound(chat.id, "replied");
    const ignoredId = inbound(chat.id, "ignored");
    // Background chatter that never triggered the agent is stored ignored from the start.
    const background = store.insertInbound({
      chatId: chat.id,
      platformId: `p${++seq}`,
      senderId: "u2",
      senderName: "Li Si",
      body: "background",
      attachments: [],
      replyTo: null,
      triggers: false,
      createdAt: Date.now() + seq,
    });
    const outbound = store.insertOutbound({ chatId: chat.id, body: "outgoing", replyTo: null });
    store.setOutboundResult(outbound.id, "failed", null);

    // Another agent's failed message belongs to nobody here.
    const other = store.createAgent({ name: "Bo", slug: "bo", harness: "scripted" });
    const otherConnection = store.createConnection({ agentId: other.id, platform: "telegram", secretRef: "m-other" });
    const otherChat = store.upsertChat({ connectionId: otherConnection.id, platformId: "-202", kind: "dm" });
    const foreignId = inbound(otherChat.id, "failed");

    store.setAgentStatus(agentId, "error", "the turn failed", "unknown");

    const response = await admin("POST", `/v1/admin/agents/${agentId}/messages/ignore`, {
      ids: [
        failedId,
        failedId,
        unansweredId,
        offlineFailedId,
        receivedId,
        deliveredId,
        repliedId,
        ignoredId,
        outbound.id,
        foreignId,
        "m_nope",
      ],
    });
    expect(response.status).toBe(200);
    expect((response.json as { ignored: string[] }).ignored.sort()).toEqual(
      [failedId, unansweredId, offlineFailedId].sort(),
    );
    for (const id of [failedId, unansweredId, offlineFailedId]) expect(store.message(id)?.state).toBe("ignored");
    // Every disallowed message is untouched.
    expect(store.message(receivedId)?.state).toBe("received");
    expect(store.message(deliveredId)?.state).toBe("delivered");
    expect(store.message(repliedId)?.state).toBe("replied");
    expect(store.message(ignoredId)?.state).toBe("ignored");
    expect(store.message(background?.id ?? "")?.triggers).toBe(false);
    expect(store.message(outbound.id)?.state).toBe("failed");
    expect(store.message(foreignId)?.state).toBe("failed");
    // The agent's own error stays; ignoring never clears it.
    expect(store.agent(agentId)?.status).toBe("error");

    // An empty list is a valid no-op; malformed bodies are rejected without side effects.
    expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/ignore`, { ids: [] })).json).toEqual({
      ignored: [],
    });
    for (const body of [{}, { ids: "m1" }, { ids: [1] }, null]) {
      expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/ignore`, body)).status).toBe(400);
    }
    expect((await admin("POST", `/v1/admin/agents/${agentId}/messages/ignore`)).status).toBe(400);
    expect((await admin("POST", "/v1/admin/agents/a_nope/messages/ignore", { ids: [] })).status).toBe(404);
    const anonymous = await fetch(`${url}/v1/admin/agents/${agentId}/messages/ignore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(anonymous.status).toBe(401);
    expect(store.message(receivedId)?.state).toBe("received");
    expect(store.message(foreignId)?.state).toBe("failed");
  });
});

describe("live replies the platform stops taking", () => {
  it("closes the reply with a note before its window ends, and lets the answer go out on its own", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const frames: string[] = [];
      const connection = {
        react: async () => {},
        startLive: async (_chat: unknown, options: { initial: string }) => {
          frames.push(options.initial);
          return {
            until: 60_000,
            update: async (markdown: string) => void frames.push(markdown),
            finish: async (markdown: string) => {
              frames.push(markdown);
              return { kind: "sent" as const, platformId: "live" };
            },
          };
        },
      } as unknown as ChannelConnection;
      const replies = new LiveReplies(
        () => {},
        () => now,
      );
      replies.open({
        messageId: "m1",
        agentId: "a1",
        platform: "wecom",
        chat: { platformId: "zhangsan", kind: "dm" },
        platformMessageId: "msg1",
        senderId: "zhangsan",
        connection,
      });
      now = 10_000;
      await vi.advanceTimersByTimeAsync(5_100);
      expect(frames.at(-1)).toBe("**正在思考** · 10 秒");
      now = 61_000;
      await vi.advanceTimersByTimeAsync(5_100);
      expect(frames.at(-1)).toBe("*还在处理，完成后另发一条消息回复。*");
      const count = frames.length;
      replies.activity("a1", "tool", "Bash");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(frames).toHaveLength(count);
      // The answer is not written into the closed reply: the outbox sends it as a message.
      expect(await replies.answer("m1", "答案")).toBeUndefined();
      expect(frames).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops renders while a slow update is in flight, and the answer waits for it", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const updates: string[] = [];
      const finishes: string[] = [];
      let release = () => {};
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const connection = {
        react: async () => {},
        startLive: async () => ({
          update: async (markdown: string) => {
            updates.push(markdown);
            await hold;
          },
          finish: async (markdown: string) => {
            finishes.push(markdown);
            return { kind: "sent" as const, platformId: "live" };
          },
        }),
      } as unknown as ChannelConnection;
      const replies = new LiveReplies(
        () => {},
        () => now,
      );
      replies.open({
        messageId: "m1",
        agentId: "a1",
        platform: "slack",
        chat: { platformId: "C1", kind: "dm" },
        platformMessageId: "msg1",
        senderId: "u1",
        connection,
      });
      // The first render starts a slow update; ticks and activity behind it are dropped.
      replies.activity("a1", "tool", "Bash");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(updates).toHaveLength(1);
      now = 30_000;
      replies.activity("a1", "tool", "Read");
      await vi.advanceTimersByTimeAsync(15_000);
      replies.activity("a1", "tool", "Grep");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(updates).toHaveLength(1);
      // answer() returns only once the held update lands.
      const answered = replies.answer("m1", "答案");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finishes).toHaveLength(0);
      release();
      expect(await answered).toMatchObject({ kind: "sent" });
      expect(finishes).toEqual(["答案"]);
      // No late progress overwrites the answer: the dropped renders never went out.
      expect(updates).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles only after the in-flight update lands", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const finishes: string[] = [];
      let release = () => {};
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const connection = {
        react: async () => {},
        startLive: async () => ({
          update: async () => {
            await hold;
          },
          finish: async (markdown: string) => {
            finishes.push(markdown);
            return { kind: "sent" as const, platformId: "live" };
          },
        }),
      } as unknown as ChannelConnection;
      const replies = new LiveReplies(
        () => {},
        () => now,
      );
      replies.open({
        messageId: "m1",
        agentId: "a1",
        platform: "wecom",
        chat: { platformId: "zhangsan", kind: "dm" },
        platformMessageId: "msg1",
        senderId: "zhangsan",
        connection,
      });
      replies.activity("a1", "thinking");
      await vi.advanceTimersByTimeAsync(1_100);
      now = 20_000;
      replies.settle("m1", "stopped");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finishes).toHaveLength(0);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(finishes).toEqual(["*已叫停。*"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the answer fall back only after a held hand-over lands, without a second finish", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const finishes: string[] = [];
      let release = () => {};
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const live = {
        until: 10_000,
        update: async () => {},
        finish: async (markdown: string) => {
          finishes.push(markdown);
          await hold;
          return { kind: "sent" as const, platformId: "live" };
        },
      };
      const connection = {
        react: async () => {},
        startLive: async () => live,
      } as unknown as ChannelConnection;
      const replies = new LiveReplies(
        () => {},
        () => now,
      );
      replies.open({
        messageId: "m1",
        agentId: "a1",
        platform: "wecom",
        chat: { platformId: "zhangsan", kind: "dm" },
        platformMessageId: "msg1",
        senderId: "zhangsan",
        connection,
      });
      // Past the reply's window the next render hands over, and its finish is held.
      now = 11_000;
      replies.activity("a1", "thinking");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(finishes).toEqual(["*还在处理，完成后另发一条消息回复。*"]);
      const answered = replies.answer("m1", "答案");
      let resolved = false;
      void answered.then(() => {
        resolved = true;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      // The answer is still waiting on the hand-over; it must not finish the reply again.
      expect(resolved).toBe(false);
      expect(finishes).toHaveLength(1);
      release();
      expect(await answered).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(finishes).toEqual(["*还在处理，完成后另发一条消息回复。*"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates activity and openForScope by scope while keeping openFor agent-wide", async () => {
    vi.useFakeTimers();
    try {
      const mainUpdates: string[] = [];
      const lineUpdates: string[] = [];
      const makeConn = (target: string[]) =>
        ({
          send: async () => ({ kind: "sent", platformId: "p" }),
          react: async () => {},
          startLive: async () => ({
            update: async (md: string) => {
              target.push(md);
            },
            finish: async () => ({ kind: "sent", platformId: "p" }),
          }),
          setTyping: async () => {},
          download: async () => {},
          capabilities: () => ({
            quoteReply: true,
            reactions: true,
            typingIndicator: false,
            fileUpload: true,
            fileDownload: true,
            listMembers: true,
            mentions: true,
            threads: true,
            maxTextLength: 4000,
          }),
          close: async () => {},
        }) as unknown as ChannelConnection;

      let now = 5_000;
      const replies = new LiveReplies(
        () => {},
        () => now,
      );
      replies.open({
        messageId: "m-main",
        agentId: "a1",
        platform: "feishu",
        chat: { platformId: "oc_1", kind: "group" },
        platformMessageId: "pm1",
        senderId: "u1",
        connection: makeConn(mainUpdates),
      });
      replies.open({
        messageId: "m-line",
        agentId: "a1",
        scope: "line:t1",
        platform: "feishu",
        chat: { platformId: "oc_1:pm0", kind: "thread" },
        platformMessageId: "pm2",
        senderId: "u1",
        connection: makeConn(lineUpdates),
      });

      expect(replies.openFor("a1").sort()).toEqual(["m-line", "m-main"]);
      expect(replies.openForScope("line:t1")).toEqual(["m-line"]);

      now = 10_000;
      replies.activity("line:t1", "tool", "Bash");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(lineUpdates.at(-1)).toContain("运行命令");
      expect(mainUpdates.some((u) => u.includes("运行命令"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("chats that take no live reply", () => {
  it("leaves the answer to the outbox and stops rendering progress (MING-280)", async () => {
    vi.useFakeTimers();
    try {
      let asked = 0;
      const reactions: string[] = [];
      const connection = {
        react: async (_chat: unknown, _id: string, state: string) => void reactions.push(state),
        startLive: async () => {
          asked++;
          return undefined;
        },
      } as unknown as ChannelConnection;
      const replies = new LiveReplies();
      replies.open({
        messageId: "m1",
        agentId: "a1",
        platform: "feishu",
        chat: { platformId: "oc_1", kind: "group" },
        platformMessageId: "om_1",
        senderId: "ou_1",
        connection,
      });
      replies.activity("a1", "tool", "Bash");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(asked).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(await replies.answer("m1", "答案")).toBeUndefined();
      expect(reactions).toEqual(["processing", "done"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
