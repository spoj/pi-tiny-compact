import assert from "node:assert/strict";
import test from "node:test";
import tinyCompact, { INSTRUCTION } from "../index.ts";

const usage = { input: 10, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 60, cost: { total: 0.01 } };
const flush = () => new Promise((resolve) => setImmediate(resolve));
// codex: 272,000 window - 16,384 default reserve - 50,000 keepRecentTokens
const PRECOMPUTE_AT = 205_616;

const entry = (id: string, role: string) => ({
  sourceEntry: { id, type: "message", message: { role } },
  messages: [{ role, content: id, timestamp: 0 }],
});
// The last model request: everything before its response, a2.
const lastRequest = [entry("s", "system"), entry("u", "user"), entry("a1", "assistant"), entry("r1", "toolResult")];

// file: the session file's entries, which outlive the extension across restarts.
const session = (file: any[] = [], hasAppendUsage = true) => {
  const handlers: Record<string, (event: any, ctx: any) => any> = {};
  const settings: Record<string, any> = { compaction: { keepRecentTokens: 50_000 } };
  tinyCompact({
    on: (name: string, handler: (event: any, ctx: any) => any) => { handlers[name] = handler; },
    getSettings: () => settings,
    getThinkingLevel: () => "high",
    setSessionName: (name: string) => { file.push({ type: "session_info", name }); },
    appendUsage: hasAppendUsage ? (record: object) => { file.push({ type: "usage", ...record }); } : undefined,
  } as never);

  const requests: Array<{ model: unknown; context: any; options: any; finish: (response: unknown) => void }> = [];
  const entries = [...lastRequest, entry("a2", "assistant"), entry("r2", "toolResult")];
  const state = {
    tokens: 0,
    entries: entries as any[],
    branch: entries.map(({ sourceEntry }) => sourceEntry) as any[],
    idle: true,
    status: undefined as string | undefined,
    notes: [] as string[],
    compactions: 0,
  };
  const ctx = {
    model: { provider: "openai-codex", id: "gpt", promptCache: { short: 300, long: 3600 } },
    sessionManager: {
      buildSessionProjection: () => ({ entries: state.entries }),
      getBranch: () => state.branch,
      getSessionId: () => "session-1",
      getSessionFile: () => "/sessions/s.jsonl",
      getEntries: () => file,
      getSessionName: () => file.findLast((entry) => entry.type === "session_info")?.name,
    },
    getContextUsage: () => ({ tokens: state.tokens, contextWindow: 272_000 }),
    modelRegistry: {
      streamSimple: (model: unknown, context: unknown, options: unknown) => {
        let finish!: (response: unknown) => void;
        const result = new Promise((resolve) => { finish = resolve; });
        requests.push({ model, context, options, finish });
        return { result: () => result };
      },
    },
    ui: {
      setStatus: (_key: string, text: string | undefined) => { state.status = text; },
      notify: (message: string) => state.notes.push(message),
    },
    isIdle: () => state.idle,
    compact: () => { state.compactions++; },
  };

  const prepare = (event: Record<string, unknown> = {}) => handlers.session_before_compact({
    reason: "threshold",
    signal: new AbortController().signal,
    preparation: { tokensBefore: 260_000 },
    branchEntries: state.branch,
    ...event,
  }, ctx);
  return {
    handlers, settings, state, ctx, requests, prepare, file,
    turnEnd: (tokens: number, outcome = "completed", entries: unknown[] = []) => {
      state.tokens = tokens;
      return handlers.turn_end({ outcome, entries, messageEntryId: "a2" }, ctx);
    },
    // As in Pi, a compaction is saved before session_compact fires.
    compact: async (event: Record<string, unknown> = {}) => {
      const result = await prepare(event);
      if (result.compaction) {
        const compactionEntry = { type: "compaction", ...result.compaction };
        file.push(compactionEntry);
        handlers.session_compact({ compactionEntry }, ctx);
      }
      return result;
    },
    reply: async (text: string, stopReason = "stop", errorMessage?: string, extra: object = {}) => {
      requests.at(-1)!.finish({
        provider: "openai-codex", model: "gpt", content: [{ type: "text", text }], stopReason, usage, errorMessage, ...extra,
      });
      await flush();
    },
  };
};

test("starts keepRecentTokens before Pi's threshold, as the last model request plus one message", () => {
  const s = session();
  s.turnEnd(PRECOMPUTE_AT);
  s.turnEnd(PRECOMPUTE_AT + 1, "error");
  assert.equal(s.requests.length, 0);

  s.turnEnd(PRECOMPUTE_AT + 1);
  assert.equal(s.requests.length, 1);
  const { context, options } = s.requests[0];
  assert.deepEqual(context.messages.slice(0, -1), lastRequest.flatMap((entry) => entry.messages));
  assert.equal(context.messages.at(-1).role, "user");
  assert.equal(context.messages.at(-1).content, INSTRUCTION);
  assert.equal(options.reasoning, "high");
  assert.equal(options.sessionId, "session-1");
  assert.equal(options.disableContinuation, true);
  assert.equal(s.state.status, "compact:running");

  s.turnEnd(250_000);
  assert.equal(s.requests.length, 1);
});

test("replays Pi's blocked-image placeholders and thinking budgets without changing the session", () => {
  const s = session();
  s.settings.images = { blockImages: true };
  s.settings.thinkingBudgets = { high: 12_000 };
  s.settings.transport = "sse";
  const image = { type: "image", data: "secret", mimeType: "image/png" };
  const text = { type: "text", text: "look" };
  for (const i of [1, 3]) {
    s.state.entries[i] = { ...lastRequest[i], messages: [{ ...lastRequest[i].messages[0], content: [text, image, image] }] };
  }
  s.turnEnd(210_000);
  const { context, options } = s.requests[0];
  assert.deepEqual(options.thinkingBudgets, { high: 12_000 });
  assert.equal(options.transport, "sse");
  for (const i of [1, 3]) {
    assert.deepEqual(context.messages[i].content, [text, { type: "text", text: "Image reading is disabled." }]);
    assert.deepEqual(s.state.entries[i].messages[0].content, [text, image, image]);
  }
});

test("starts the background summary without appending a message to the conversation", () => {
  const s = session();
  const other = { type: "custom", customType: "other" };
  assert.equal(s.turnEnd(PRECOMPUTE_AT + 1, "completed", [other]), undefined);
  assert.equal(s.requests.length, 1);
});

test("follows Pi's per-model compaction settings", () => {
  const s = session();
  s.settings.compaction.modelOverrides = { "openai-codex/gpt": { reserveTokens: 22_000 } };
  s.turnEnd(200_000);
  assert.equal(s.requests.length, 0);
  s.turnEnd(200_001);
  assert.equal(s.requests.length, 1);

  const disabled = session();
  disabled.settings.compaction.enabled = false;
  disabled.turnEnd(271_000);
  assert.equal(disabled.requests.length, 0);
});

test("the threshold applies the ready summary instantly and keeps everything from the last response it saw", async () => {
  const s = session();
  s.state.branch = [{ type: "compaction" }];
  s.turnEnd(210_000);
  await s.reply("## Goal\nShip it");
  assert.equal(s.state.status, "compact:ready");

  s.state.entries.push(entry("a3", "assistant"), entry("r3", "toolResult"));
  const { compaction } = await s.compact();
  assert.equal(s.requests.length, 1);
  assert.equal(compaction.summary, "Compaction 2 of this session.\n\n## Goal\nShip it\n\nFull transcript before this summary: /sessions/s.jsonl");
  assert.equal(compaction.firstKeptEntryId, "a2");
  assert.equal(compaction.tokensBefore, 260_000);
  assert.deepEqual(compaction.usage, usage);
  assert.deepEqual(s.file.map((entry) => entry.type), ["compaction"]);
  assert.equal(compaction.details.compactor, "pi-tiny-compact");
  assert.ok(compaction.details.waitedMs < 1_000);
  assert.equal(s.state.status, undefined);
});

test("an edit to the summarized prefix discards the old summary and replays the edited projection", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("Outdated");
  s.state.branch.push({ type: "context_edit", targetId: "u", replacement: null });
  s.state.entries[1] = { ...s.state.entries[1], messages: [] };
  const compacting = s.compact();
  assert.equal(s.requests.length, 2);
  assert.ok(!s.requests[1].context.messages.some((m: any) => m.content === "u"));
  await s.reply("Updated");
  assert.match((await compacting).compaction.summary, /Updated/);
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage", "compaction"]);
});

test("a stale summary does not block precomputation on the next completed turn", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("Outdated");
  s.state.branch.push({ type: "context_edit", targetId: "u", replacement: null });
  s.state.entries[1] = { ...s.state.entries[1], messages: [] };
  s.turnEnd(210_000);
  assert.equal(s.requests.length, 2);
  assert.equal(s.state.status, "compact:running");
  await s.reply("Current");
  assert.match((await s.compact()).compaction.summary, /Current/);
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage", "compaction"]);
});

test("edits to the retained suffix, including recovery omissions, leave a summary reusable", async () => {
  const s = session();
  s.turnEnd(210_000);
  s.state.branch.push({ type: "context_edit", targetId: "r2", replacement: null });
  await s.reply("Still current");
  assert.match((await s.compact({ reason: "overflow" })).compaction.summary, /Still current/);
  assert.equal(s.requests.length, 1);
});

test("edits to already compacted raw entries do not discard a reusable summary", async () => {
  const s = session();
  const previous = { type: "compaction", id: "old", summary: "Older history" };
  s.state.branch.splice(4, 0, previous);
  s.state.entries.splice(0, 2, { sourceEntry: previous, messages: [{ role: "compactionSummary", summary: previous.summary }] });
  s.turnEnd(210_000);
  await s.reply("Keep this");
  s.state.branch.push({ type: "context_edit", targetId: "u", replacement: null });
  assert.match((await s.compact()).compaction.summary, /Keep this/);
  assert.equal(s.requests.length, 1);
});

test("restoring a previously omitted prefix entry invalidates the background summary", async () => {
  const s = session();
  s.state.entries[1] = { ...lastRequest[1], messages: [] };
  s.state.branch.push({ type: "context_edit", targetId: "u", replacement: null });
  s.turnEnd(210_000);
  await s.reply("Without the user message");

  s.state.entries[1] = lastRequest[1];
  s.state.branch.push({ type: "context_edit", targetId: "u", replacement: { content: "u" } });
  const compacting = s.compact();
  assert.equal(s.requests.length, 2);
  await s.reply("With the user message");
  assert.match((await compacting).compaction.summary, /With the user message/);
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage", "compaction"]);
});

test("an intervening boundary compaction cancels stale work without waiting for it", async () => {
  const s = session();
  s.turnEnd(210_000);
  const compaction = { type: "compaction", id: "c", summary: "Other summary" };
  const next = entry("a3", "assistant");
  s.state.branch.push(compaction, next.sourceEntry);
  s.state.entries = [{ sourceEntry: compaction, messages: [{ role: "compactionSummary", summary: compaction.summary }] }, next];
  const compacting = s.compact();
  assert.equal(s.requests[0].options.signal.aborted, true);
  assert.equal(s.requests.length, 2);
  await s.reply("New prefix");
  assert.equal((await compacting).compaction.firstKeptEntryId, "a3");
});

test("a compaction names the session with the summary's title line, which stays in the summary", async () => {
  const s = session();
  const compacting = s.compact();
  await s.reply("# Auth flow\n## Goal\nShip it");
  const { compaction } = await compacting;
  assert.equal(compaction.summary, "Compaction 1 of this session.\n\n# Auth flow\n## Goal\nShip it\n\nFull transcript before this summary: /sessions/s.jsonl");
  assert.equal(compaction.details.sessionName, "Auth flow");
  assert.equal(s.ctx.sessionManager.getSessionName(), "Auth flow");
});

test("renames only a session with no name or the name it set last, also after restarts", async () => {
  // Each compaction runs in a new extension on the same session file.
  const compact = async (file: any[], reply: string) => {
    const s = session(file);
    const compacting = s.compact();
    await s.reply(reply);
    await compacting;
    return s.ctx.sessionManager.getSessionName();
  };
  const file: any[] = [];
  assert.equal(await compact(file, "# Auth flow\n## Goal"), "Auth flow");
  assert.equal(await compact(file, "## Goal"), "Auth flow");
  assert.equal(await compact(file, "# Login bug\n## Goal"), "Login bug");
  file.push({ type: "session_info", name: "Mine" });
  assert.equal(await compact(file, "# Token refresh\n## Goal"), "Mine");
  assert.deepEqual(
    file.filter((entry) => entry.type === "compaction").map((entry) => entry.details.sessionName),
    ["Auth flow", undefined, "Login bug", undefined],
  );

  assert.equal(await compact([{ type: "session_info", name: "From --name" }], "# Auth flow\n## Goal"), "From --name");

  const reaffirmed: any[] = [];
  assert.equal(await compact(reaffirmed, "# Auth flow"), "Auth flow");
  reaffirmed.push({ type: "session_info", name: "Auth flow" });
  assert.equal(await compact(reaffirmed, "# Login bug"), "Auth flow");
});

test("without a background summary, writes one now the same way, which fits even after an overflow", async () => {
  const s = session();
  s.turnEnd(100_000);
  const compacting = s.compact({ reason: "overflow" });
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].context.messages.slice(0, -1), lastRequest.flatMap((entry) => entry.messages));

  await s.reply("Summary\n\nFull transcript before this summary: /sessions/s.jsonl");
  const { compaction } = await compacting;
  assert.equal(compaction.firstKeptEntryId, "a2");
  assert.equal(compaction.summary.match(/s\.jsonl/g)?.length, 1);
});

test("a failed background summary is dropped quietly, and compaction writes its own", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("", "error", "invalid request");
  assert.equal(s.state.status, undefined);
  assert.deepEqual(s.state.notes, []);

  const compacting = s.compact();
  assert.equal(s.requests.length, 2);
  await s.reply("Summary");
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage", "compaction"]);
  assert.match((await compacting).compaction.summary, /^Compaction 1 of this session\.\n\nSummary/);
});

test("retries per Pi's retry settings, then cancels with a warning instead of running Pi's compaction", async () => {
  const s = session();
  s.settings.retry = { maxRetries: 1, baseDelayMs: 1 };
  const compacting = s.compact({ reason: "manual" });
  await s.reply("", "error", "rate limited");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.requests.length, 2);
  await s.reply("", "error", "rate limited");
  assert.deepEqual(await compacting, { cancel: true });
  assert.deepEqual(s.state.notes, ["Compaction failed: rate limited"]);

  s.state.entries = [entry("s", "system"), entry("u", "user")];
  assert.deepEqual(await s.compact({ reason: "overflow" }), { cancel: true });
  assert.equal(s.requests.length, 2);
  assert.equal(s.state.notes[1], "Compaction failed: there is no model response to summarize up to");
});

test("empty usage adds no entry; an unusable paid response does", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("", "error", "invalid request", { usage: { totalTokens: 0, cost: { total: 0 } } });
  assert.equal(s.file.length, 0);
  const compacting = s.compact();
  await s.reply("Incomplete", "length");
  assert.deepEqual(await compacting, { cancel: true });
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage"]);
});

test("a retry stays on the original model and records only the failed attempt separately", async () => {
  const s = session();
  s.settings.retry = { maxRetries: 1, baseDelayMs: 1 };
  const compacting = s.compact();
  s.ctx.model = { ...s.ctx.model, id: "other" };
  await s.reply("", "error", "rate limited", { responseModel: "served" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.requests[1].model, s.requests[0].model);
  await s.reply("Summary");
  await compacting;
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage", "compaction"]);
  assert.equal(s.file[0].model, "served");
  assert.equal(s.file[0].provider, "openai-codex");
  assert.equal(s.file[0].usage, usage);
});

test("a rejected foreground summary counts once; a rejected background summary is reusable", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("Background");
  await s.prepare();
  s.handlers.session_compact_failed({}, s.ctx);
  assert.equal(s.file.length, 0);
  const focused = s.prepare({ customInstructions: "focus" });
  await s.reply("Foreground");
  await focused;
  s.handlers.session_compact_failed({}, s.ctx);
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage"]);
  assert.match((await s.compact()).compaction.summary, /Background/);
  assert.deepEqual(s.file.map((entry) => entry.type), ["usage", "compaction"]);
});

test("a successful compaction from another extension counts both unused calls without renaming", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("Background");
  const focused = s.prepare({ customInstructions: "focus" });
  await s.reply("Foreground");
  await focused;
  s.handlers.session_compact({ compactionEntry: { details: { sessionName: "Not ours" } } }, s.ctx);
  assert.deepEqual(s.file.map((entry) => entry.note), ["discarded background summary", "unsaved summary"]);
  assert.equal(s.state.status, undefined);
  assert.equal(s.ctx.sessionManager.getSessionName(), undefined);
});

test("waits for a running summary; Esc stops waiting but keeps it running", async () => {
  const s = session();
  s.turnEnd(210_000);
  const esc = new AbortController();
  const waiting = s.compact({ signal: esc.signal });
  esc.abort();
  assert.deepEqual(await waiting, { cancel: true });
  assert.equal(s.requests[0].options.signal.aborted, false);
  assert.deepEqual(s.state.notes, []);

  const waitingAgain = s.compact();
  await s.reply("Summary");
  assert.match((await waitingAgain).compaction.summary, /^Compaction 1 of this session\.\n\nSummary/);
  assert.equal(s.requests.length, 1);
});

test("a focused /compact writes a fresh summary with that focus", async () => {
  const s = session();
  s.turnEnd(210_000);
  await s.reply("Background summary", "stop", undefined, { responseModel: "served" });

  const focused = s.compact({ reason: "manual", customInstructions: " the auth flow " });
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[1].context.messages.at(-1).content, `${INSTRUCTION}\n\nFocus the summary on: the auth flow`);
  await s.reply("Auth summary");
  assert.match((await focused).compaction.summary, /^Compaction 1 of this session\.\n\nAuth summary/);
  assert.deepEqual(s.file.map((entry) => entry.type), ["compaction", "usage"]);
  assert.equal(s.file[1].kind, "pi-tiny-compact");
  assert.equal(s.file[1].model, "served");
});

test("without pi.appendUsage a focused compaction still saves its own usage", async () => {
  const s = session([], false);
  s.turnEnd(210_000);
  await s.reply("Background");
  const focused = s.compact({ customInstructions: "focus" });
  await s.reply("Focused");
  assert.equal((await focused).compaction.usage, usage);
  assert.deepEqual(s.file.map((entry) => entry.type), ["compaction"]);
});

test("only a completed, unused background summary is charged on tree navigation or shutdown", async () => {
  for (const event of ["session_tree", "session_shutdown"]) {
    const s = session();
    s.turnEnd(210_000);
    await s.reply("Discard me");
    s.handlers[event]({}, s.ctx);
    s.handlers.session_shutdown({}, s.ctx);
    assert.deepEqual(s.file.map((entry) => entry.type), ["usage"]);
    assert.equal(s.file[0].model, "gpt");

    const late = session();
    late.turnEnd(210_000);
    late.handlers[event]({}, late.ctx);
    await late.reply("Too late");
    assert.deepEqual(late.file, []);
  }
});

test("tree navigation discards the background summary until the next turn", () => {
  const s = session();
  s.turnEnd(210_000);
  s.handlers.session_tree({}, s.ctx);
  assert.equal(s.requests[0].options.signal.aborted, true);
  assert.equal(s.state.status, undefined);

  s.turnEnd(210_000);
  assert.equal(s.requests.length, 2);
});

const idle = (t: any) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const s = session();
  s.ctx.model.promptCache.long = 300; // Keep the clock deterministic even with PI_CACHE_RETENTION=long.
  // The last request was sent at 0, and its response finished a minute later.
  const message = { role: "assistant", provider: "openai-codex", model: "gpt", responseModel: "served", timestamp: 0 };
  s.state.branch = [{ id: "a", type: "message", message, timestamp: new Date(60_000).toISOString() }];
  s.turnEnd(210_000);
  return s;
};

test("applies the summary when the idle prompt cache expires, after cache-warming refreshes", async (t) => {
  const s = idle(t);
  await s.reply("Summary");
  s.handlers.agent_settled({}, s.ctx);
  t.mock.timers.tick(270_000);
  s.state.branch.push({ type: "usage", kind: "cache_warm", provider: "openai-codex", model: "served", timestamp: new Date().toISOString() });
  t.mock.timers.tick(299_999);
  await flush();
  assert.equal(s.state.compactions, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(s.state.compactions, 1);
});

test("a late cache warm while waiting for a summary postpones idle compaction; other usage does not", async (t) => {
  const s = idle(t);
  s.handlers.agent_settled({}, s.ctx);
  t.mock.timers.tick(301_000);
  s.state.branch.push({ type: "usage", kind: "cache_warm", provider: "openai-codex", model: "served", timestamp: new Date().toISOString() });
  t.mock.timers.tick(1_000);
  s.state.branch.push({ type: "usage", kind: "cache_warm", provider: "openai-codex", model: "other", timestamp: new Date().toISOString() });
  s.state.branch.push({ type: "usage", kind: "pi-tiny-compact", provider: "openai-codex", model: "served", timestamp: new Date().toISOString() });
  await s.reply("Summary");
  assert.equal(s.state.compactions, 0);
  t.mock.timers.tick(299_000);
  await flush();
  assert.equal(s.state.compactions, 1);
});

test("stops Pi's idle cache warming once a summary is ready to apply", async (t) => {
  const s = idle(t);
  const decide = () => s.handlers.cache_warming_decision({ action: "warm" }, s.ctx);
  assert.equal(decide(), undefined);
  await s.reply("Summary");
  assert.deepEqual(decide(), { action: "stop" });

  s.state.idle = false;
  assert.equal(decide(), undefined);
  s.state.idle = true;
  s.settings.compaction.enabled = false;
  assert.equal(decide(), undefined);
});

test("stopping idle warming also schedules compaction at expiry", async (t) => {
  const s = idle(t);
  s.state.idle = false;
  await s.reply("Summary");
  s.state.idle = true;
  assert.deepEqual(s.handlers.cache_warming_decision({}, s.ctx), { action: "stop" });
  t.mock.timers.tick(299_999);
  assert.equal(s.state.compactions, 0);
  t.mock.timers.tick(1);
  assert.equal(s.state.compactions, 1);
});

test("stopping idle warming after expiry defers compaction until after the decision returns", async (t) => {
  const s = idle(t);
  s.state.idle = false;
  await s.reply("Summary");
  t.mock.timers.tick(300_000);
  s.state.idle = true;
  assert.deepEqual(s.handlers.cache_warming_decision({}, s.ctx), { action: "stop" });
  assert.equal(s.state.compactions, 0);
  t.mock.timers.tick(0);
  assert.equal(s.state.compactions, 1);
});

test("times the idle prompt cache from when the last request was sent, not when its response finished", async (t) => {
  const s = idle(t);
  await s.reply("Summary");
  t.mock.timers.tick(60_000);
  s.handlers.agent_settled({}, s.ctx);
  t.mock.timers.tick(239_999);
  await flush();
  assert.equal(s.state.compactions, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(s.state.compactions, 1);
});

test("keeps warming rather than requesting idle compaction with a stale summary", async (t) => {
  const s = idle(t);
  await s.reply("Summary");
  s.state.branch.push({ type: "compaction" });
  assert.equal(s.handlers.cache_warming_decision({}, s.ctx), undefined);
  t.mock.timers.tick(300_000);
  assert.equal(s.state.compactions, 0);
});

test("uses the routed model's cache lifetime for a virtual selection", async (t) => {
  const s = idle(t);
  const physical = s.ctx.model;
  s.ctx.model = { provider: "router", id: "auto", api: "pi-virtual" } as any;
  Object.assign(s.ctx.modelRegistry, { find: (provider: string, model: string) =>
    provider === physical.provider && model === physical.id ? physical : undefined });
  await s.reply("Summary");
  assert.deepEqual(s.handlers.cache_warming_decision({}, s.ctx), { action: "stop" });
  t.mock.timers.tick(299_999);
  assert.equal(s.state.compactions, 0);
  t.mock.timers.tick(1);
  assert.equal(s.state.compactions, 1);
});

test("a switch to a virtual model leaves the previous model's cache alone", async (t) => {
  const s = idle(t);
  await s.reply("Summary");
  s.ctx.model = { provider: "router", id: "auto", api: "pi-virtual" } as any;
  s.state.branch.push({ type: "model_change", provider: "router", modelId: "auto" });
  assert.equal(s.handlers.cache_warming_decision({}, s.ctx), undefined);
  t.mock.timers.tick(300_000);
  assert.equal(s.state.compactions, 0);
});

test("switching models does not apply the old cache's idle timer to the new model", async (t) => {
  const s = idle(t);
  await s.reply("Summary");
  s.handlers.agent_settled({}, s.ctx);
  s.ctx.model = { ...s.ctx.model, id: "other" };
  assert.equal(s.handlers.cache_warming_decision({}, s.ctx), undefined);
  t.mock.timers.tick(300_000);
  await flush();
  assert.equal(s.state.compactions, 0);
});

test("leaves idle sessions alone on models without a prompt cache lifetime", async (t) => {
  const s = idle(t);
  s.ctx.model = { provider: "openai-codex", id: "gpt" } as any;
  await s.reply("Summary");
  s.handlers.agent_settled({}, s.ctx);
  assert.equal(s.handlers.cache_warming_decision({}, s.ctx), undefined);
  t.mock.timers.tick(3_600_000);
  await flush();
  assert.equal(s.state.compactions, 0);
});

test("idle compaction waits for a running summary and skips busy sessions", async (t) => {
  const s = idle(t);
  s.handlers.agent_settled({}, s.ctx);
  t.mock.timers.tick(300_000);
  await flush();
  assert.equal(s.state.compactions, 0);
  await s.reply("Summary");
  assert.equal(s.state.compactions, 1);

  t.mock.timers.reset();
  const busy = idle(t);
  await busy.reply("Summary");
  busy.handlers.agent_settled({}, busy.ctx);
  busy.state.idle = false;
  t.mock.timers.tick(300_000);
  await flush();
  assert.equal(busy.state.compactions, 0);
});
