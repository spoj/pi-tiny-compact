import { aborted } from "node:util";
import { getPromptCacheTtlMs, retryAssistantCall, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { convertToLlm, SettingsManager, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";

// OpenAI Codex, Copyright 2025 OpenAI (Apache-2.0, see LICENSE-Codex).
// We append the last two instructions for session naming and summary-only replies.
export const INSTRUCTION = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.

Start with a title line, \`# <title>\`, naming what the conversation is about now.

Reply with only the summary. No tool calls or further work.`;

const COMPACTOR = "pi-tiny-compact";
type Call = Pick<AssistantMessage, "provider" | "model" | "responseModel" | "usage">;
type Summary = Call & { text: string; firstKeptEntryId: string };
type Details = { compactor: string; waitedMs: number; sessionName?: string };

type Background = {
  result: Promise<Summary | undefined> | Summary;
  controller: AbortController;
  isStale(branch: SessionEntry[]): boolean;
};

// Match Pi's request-time image filter, which runs after convertToLlm. Never edit stored messages.
function blockImages(message: Message): Message {
  if (message.role !== "user" && message.role !== "toolResult") return message;
  if (!Array.isArray(message.content) || !message.content.some((part) => part.type === "image")) return message;
  const placeholder = "Image reading is disabled.";
  const content = message.content
    .map((part) => part.type === "image" ? { type: "text" as const, text: placeholder } : part)
    .filter((part, i, parts) => part.text !== placeholder || parts[i - 1]?.text !== placeholder);
  return { ...message, content };
}

// The latest response starts the verbatim suffix. Replay only its input so the provider can reuse the cache.
function replayPrefix(ctx: ExtensionContext) {
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const cut = entries.findLastIndex((entry) => entry.messages.some((message) => message.role === "assistant"));
  if (cut < 0) return;
  return { firstKeptEntryId: entries[cut].sourceEntry.id, prefix: entries.slice(0, cut) };
}

export default function tinyCompact(pi: ExtensionAPI) {
  let background: Background | undefined;
  let foreground: Call | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Pi already counts saved compactions. Only record calls that won't appear on one (Pi 1.8+).
  const recordUnused = ({ provider, model, responseModel, usage }: Call, note: string) => {
    if (usage.totalTokens || usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost?.total) {
      pi.appendUsage?.({ kind: COMPACTOR, provider, model: responseModel ?? model, usage, note });
    }
  };

  const summarize = async (ctx: ExtensionContext, signal: AbortSignal, focus?: string, replay = replayPrefix(ctx)): Promise<Summary> => {
    const selected = ctx.model;
    if (!selected) throw new Error("no model selected");
    if (!replay) throw new Error("there is no model response to summarize up to");
    const { retry, thinkingBudgets, transport, images } = pi.getSettings();
    const input = convertToLlm(replay.prefix.flatMap((entry) => entry.messages));
    const messages = images?.blockImages ? input.map(blockImages) : input;
    const content = focus ? `${INSTRUCTION}\n\nFocus the summary on: ${focus}` : INSTRUCTION;
    messages.push({ role: "user", content, timestamp: Date.now() });
    const level = pi.getThinkingLevel();
    const options = {
      reasoning: level === "off" ? undefined : level,
      thinkingBudgets,
      transport,
      sessionId: ctx.sessionManager.getSessionId(),
      // As for Pi's cache warming: the agent's next request continues its own last reply, not this one.
      disableContinuation: true,
      signal,
    };
    const response = await retryAssistantCall(
      async () => {
        const attempt = await ctx.modelRegistry.streamSimple(selected, { messages }, options).result();
        if (attempt.stopReason === "error" && !signal.aborted) recordUnused(attempt, "failed request");
        return attempt;
      },
      SettingsManager.inMemory({ retry }).getRetrySettings(),
      signal,
    );
    signal.throwIfAborted();
    const text = response.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
    if (response.stopReason !== "stop" || !text) {
      if (response.stopReason !== "error") recordUnused(response, "unusable summary");
      throw new Error(response.errorMessage ?? `the model stopped with "${response.stopReason}"`);
    }
    const { provider, model, responseModel, usage } = response;
    return { text, provider, model, responseModel, usage, firstKeptEntryId: replay.firstKeptEntryId };
  };

  const clearBackground = (ctx: ExtensionContext, used = false) => {
    clearTimeout(timer);
    if (!background) return;
    const { result, controller } = background;
    background = undefined;
    if (result instanceof Promise) controller.abort();
    else if (!used) recordUnused(result, "discarded background summary");
    ctx.ui.setStatus("compact", undefined);
  };

  const currentBackground = (ctx: ExtensionContext, branch?: SessionEntry[]) => {
    if (background?.isStale(branch ?? ctx.sessionManager.getBranch())) clearBackground(ctx);
    return background?.result;
  };

  // Pi compacts above contextWindow - reserveTokens. Starting keepRecentTokens earlier leaves that much
  // conversation to keep verbatim, and that much time for the summary to finish.
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || !ctx.model || currentBackground(ctx)) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null) return;
    const { enabled, reserveTokens, keepRecentTokens } = SettingsManager.inMemory({ compaction: pi.getSettings().compaction }).getCompactionSettings(ctx.model);
    if (!enabled || usage.tokens <= usage.contextWindow - reserveTokens - keepRecentTokens) return;
    const replay = replayPrefix(ctx);
    if (!replay) return;

    // Boundary drafts commit after turn_end. Only a new compaction or an edit within this exact prefix invalidates it.
    const prefix = new Set(replay.prefix.map(({ sourceEntry }) => sourceEntry.id));
    const seen = ctx.sessionManager.getBranch().length;
    const controller = new AbortController();
    background = {
      controller,
      isStale: (branch) => branch.slice(seen).some((entry) => entry.type === "compaction" ||
        (entry.type === "context_edit" && prefix.has(entry.targetId))),
      result: summarize(ctx, controller.signal, undefined, replay).then((summary) => {
        if (background?.controller !== controller) return;
        background.result = summary;
        ctx.ui.setStatus("compact", "compact:ready");
        scheduleIdleCompaction(ctx);
        return summary;
      }, () => {
        if (background?.controller === controller) clearBackground(ctx);
        return undefined;
      }),
    };
    ctx.ui.setStatus("compact", "compact:running");
  });

  // Every compaction is written here; returning nothing would run Pi's own.
  pi.on("session_before_compact", async (event, ctx) => {
    const { branchEntries, signal } = event;
    const focus = event.customInstructions?.trim();
    const waitStart = Date.now();
    const candidate = currentBackground(ctx, branchEntries);
    let summary = focus ? undefined : candidate;
    // Esc stops waiting; the background summary keeps running for the next attempt.
    if (summary instanceof Promise) summary = await Promise.race([summary, aborted(signal, signal).then(() => undefined)]);
    if (!summary && !signal.aborted) {
      summary = await summarize(ctx, signal, focus).catch((error: unknown) => {
        if (!signal.aborted) ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : error}`, "warning");
        return undefined;
      });
      foreground = summary;
    }
    if (!summary || signal.aborted) return { cancel: true };

    // Rename only a session with no name or the name this extension set last, never one the user set.
    // Its compaction entries, on any branch, record the names it sets, so this survives restarts.
    const title = summary.text.match(/^# (.+)/)?.[1].trim();
    const name = ctx.sessionManager.getSessionName();
    const names = ctx.sessionManager.getEntries().filter((entry) => {
      if (entry.type === "session_info") return true;
      const details = entry.type === "compaction" ? entry.details as Details | undefined : undefined;
      return details?.compactor === COMPACTOR && details.sessionName;
    });
    const prior = names.at(-2);
    const ownsName = names.at(-1)?.type === "session_info" && prior?.type === "compaction" && (prior.details as Details).sessionName === name;
    const file = ctx.sessionManager.getSessionFile();
    const pointer = `Full transcript before this summary: ${file}`;
    const number = branchEntries.filter((entry) => entry.type === "compaction").length + 1;
    const text = `Compaction ${number} of this session.\n\n${summary.text}`;
    return {
      compaction: {
        summary: file && !text.includes(pointer) ? `${text}\n\n${pointer}` : text,
        firstKeptEntryId: summary.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: summary.usage,
        details: {
          compactor: COMPACTOR,
          waitedMs: Date.now() - waitStart,
          sessionName: title && (!name || ownsName) ? title : undefined,
        } satisfies Details,
      },
    };
  });

  // Remaining ms until the idle prompt cache expires, or undefined if idle compaction does not apply.
  const idleCompactionWait = (ctx: ExtensionContext): number | undefined => {
    const selected = ctx.model;
    if (!background || !ctx.isIdle() || pi.getSettings().compaction?.enabled === false || !selected) return;
    const branch = ctx.sessionManager.getBranch();
    const result = currentBackground(ctx, branch);
    if (!result || result instanceof Promise) return;
    const last = branch.findLastIndex((entry) => entry.type === "model_change" ||
      (entry.type === "message" && entry.message.role === "assistant"));
    const request = branch[last];
    if (request?.type !== "message" || request.message.role !== "assistant") return;
    const { provider, model, responseModel, timestamp } = request.message;
    // A virtual selection routes to a physical model. The latter owns the cache.
    const physical = selected.api === "pi-virtual" ? ctx.modelRegistry.find(provider, model) : selected;
    if (!physical || physical.provider !== provider || physical.id !== model) return;
    const ttl = getPromptCacheTtlMs(physical, undefined);
    if (ttl === undefined) return;
    // Pi records refreshes under the served model ID, which may differ from the selected one.
    const warm = branch.slice(last + 1).findLast((entry) => entry.type === "usage" && entry.kind === "cache_warm" &&
      entry.provider === provider && entry.model === (responseModel ?? model));
    return (warm ? Date.parse(warm.timestamp) : timestamp) + ttl - Date.now();
  };

  // Both expiry and the decision to stop warming depend on an applicable summary and a known cache lifetime.
  const scheduleIdleCompaction = (ctx: ExtensionContext, immediate = true) => {
    clearTimeout(timer);
    const wait = idleCompactionWait(ctx);
    if (wait === undefined) return false;
    if (wait > 0 || !immediate) timer = setTimeout(() => scheduleIdleCompaction(ctx), Math.max(0, wait)).unref();
    else ctx.compact({ onComplete: () => ctx.ui.notify("Compacted the idle session because its prompt cache expired", "info") });
    return true;
  };

  pi.on("agent_settled", (_event, ctx) => { scheduleIdleCompaction(ctx); });
  pi.on("cache_warming_decision", (_event, ctx) => {
    // Never fire ctx.compact() synchronously inside Pi's warming decision; arm the timer instead.
    if (scheduleIdleCompaction(ctx, false)) return { action: "stop" };
  });
  // Only a fresh, unsaved call needs separate accounting on failure. A background summary remains reusable.
  const accountForeground = (saved = false) => {
    if (!saved && foreground) recordUnused(foreground, "unsaved summary");
    foreground = undefined;
  };
  pi.on("session_compact_failed", () => accountForeground());
  pi.on("session_compact", (event, ctx) => {
    const details = event.compactionEntry.details as Details | undefined;
    const ours = details?.compactor === COMPACTOR;
    clearBackground(ctx, ours && !foreground);
    accountForeground(ours);
    // Rename once Pi has saved the compaction, so every name this extension sets is on record.
    if (ours && details.sessionName) pi.setSessionName(details.sessionName);
  });
  pi.on("session_tree", (_event, ctx) => clearBackground(ctx));
  pi.on("session_shutdown", (_event, ctx) => clearBackground(ctx));
}
