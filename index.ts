import { getPromptCacheTtlMs, retryAssistantCall, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { convertToLlm, DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";

// Pi's built-in retry defaults.
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 2_000;

export const INSTRUCTION = `Summarize the conversation above for context compaction.

Start the summary with a title line, \`# <title>\`, that names in a few words what the conversation is about now.

Reply with only the summary: no tool calls, no further work, no preamble, nothing about this request or its rules.

If what you summarize includes an earlier summary, carry forward what still matters, fold in what happened since, and drop what is obsolete.

Use these sections and omit empty ones:

## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context

Quote the user's instructions and preferences verbatim where wording matters. Preserve exact file paths, commands, identifiers, and error messages. Be concise.`;

type Call = Pick<AssistantMessage, "provider" | "model" | "responseModel" | "usage">;

interface Summary extends Call {
  text: string;
  firstKeptEntryId: string;
}

interface Job {
  summary: Promise<Summary | undefined>;
  controller: AbortController;
  isStale(branch: SessionEntry[]): boolean;
  ready?: Summary;
}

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

const untilAborted = (signal: AbortSignal) =>
  new Promise<undefined>((resolve) => {
    if (signal.aborted) resolve(undefined);
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });

export default function tinyCompact(pi: ExtensionAPI) {
  let job: Job | undefined;
  let proposed: Summary | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Pi already counts saved compactions. Only record calls that won't appear on one (Pi 1.8+).
  const recordUnused = ({ provider, model, responseModel, usage }: Call, note: string) => {
    if (usage.totalTokens || usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost?.total) {
      pi.appendUsage?.({ kind: "pi-tiny-compact", provider, model: responseModel ?? model, usage, note });
    }
  };

  // The last model request's input plus one user message, with the agent's model and thinking level: the prompt
  // cache covers all but that message, and the request fits the context window because the last one did.
  // The last response stays verbatim.
  const summarize = async (ctx: ExtensionContext, focus: string | undefined, signal: AbortSignal): Promise<Summary> => {
    const selected = ctx.model;
    if (!selected) throw new Error("no model selected");
    const { retry, thinkingBudgets, transport, images } = pi.getSettings();
    const { entries } = ctx.sessionManager.buildSessionProjection();
    const cut = entries.findLastIndex((entry) => entry.messages.some((message) => message.role === "assistant"));
    if (cut < 0) throw new Error("there is no model response to summarize up to");
    const content = focus ? `${INSTRUCTION}\n\nFocus the summary on: ${focus}` : INSTRUCTION;
    const input = convertToLlm(entries.slice(0, cut).flatMap((entry) => entry.messages));
    const messages = images?.blockImages ? input.map(blockImages) : input;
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
      {
        enabled: retry?.enabled ?? true,
        maxRetries: retry?.maxRetries ?? DEFAULT_MAX_RETRIES,
        baseDelayMs: retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
        maxAgentDelayMs: retry?.maxAgentDelayMs,
      },
      signal,
    );
    signal.throwIfAborted();
    const text = response.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
    if (response.stopReason !== "stop" || !text) {
      if (response.stopReason !== "error") recordUnused(response, "unusable summary");
      throw new Error(response.errorMessage ?? `the model stopped with "${response.stopReason}"`);
    }
    const { provider, model, responseModel, usage } = response;
    return { text, provider, model, responseModel, usage, firstKeptEntryId: entries[cut].sourceEntry.id };
  };

  // Best effort: when this fails, compaction writes the summary itself.
  const start = (ctx: ExtensionContext, firstKeptEntryId: string): Job => {
    const controller = new AbortController();
    // Pi commits boundary drafts after turn_end. An edit to the summarized prefix or a new
    // compaction changes what we must replay; edits to retained messages don't.
    const seen = ctx.sessionManager.getBranch().length;
    const started: Job = {
      controller,
      isStale(branch) {
        const edited = new Set<string>();
        for (const entry of branch.slice(seen)) {
          if (entry.type === "compaction") return true;
          if (entry.type === "context_edit") edited.add(entry.targetId);
        }
        if (!edited.size) return false;
        const cut = branch.findLastIndex((entry) => entry.id === firstKeptEntryId);
        return cut < 0 || branch.slice(0, cut).some((entry) => edited.has(entry.id));
      },
      summary: summarize(ctx, undefined, controller.signal).then(
        (summary) => {
          if (job !== started) return undefined;
          started.ready = summary;
          ctx.ui.setStatus("compact", "compact:ready");
          applyWhenCacheExpires(ctx);
          return summary;
        },
        () => {
          if (job !== started) return undefined;
          job = undefined;
          ctx.ui.setStatus("compact", undefined);
          return undefined;
        },
      ),
    };
    ctx.ui.setStatus("compact", "compact:running");
    return started;
  };

  const reset = (ctx: ExtensionContext, saved?: Summary) => {
    clearTimeout(timer);
    const ready = job?.ready;
    job?.controller.abort();
    job = undefined;
    proposed = undefined;
    ctx.ui.setStatus("compact", undefined);
    if (ready && ready !== saved) recordUnused(ready, "discarded background summary");
  };

  // Pi compacts above contextWindow - reserveTokens. Starting keepRecentTokens earlier leaves that much
  // conversation to keep verbatim, and that much time for the summary to finish.
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || job || !ctx.model) return;
    const settings = pi.getSettings().compaction;
    if (settings?.enabled === false) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null) return;
    const override = settings?.modelOverrides?.[`${ctx.model.provider}/${ctx.model.id}`];
    const reserve = override?.reserveTokens ?? settings?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
    const keep = override?.keepRecentTokens ?? settings?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
    const threshold = usage.contextWindow - reserve;
    if (usage.tokens <= threshold - keep) return;
    job = start(ctx, event.messageEntryId);
  });

  // Every compaction is written here; returning nothing would run Pi's own.
  pi.on("session_before_compact", async (event, ctx) => {
    const focus = event.customInstructions?.trim();
    const waitStart = Date.now();
    if (job?.isStale(event.branchEntries)) reset(ctx);
    // Esc stops waiting; the background summary keeps running for the next attempt.
    let summary = job && !focus ? await Promise.race([job.summary, untilAborted(event.signal)]) : undefined;
    if (!summary && !event.signal.aborted) {
      summary = await summarize(ctx, focus, event.signal).catch((error: Error) => {
        if (!event.signal.aborted) ctx.ui.notify(`Compaction failed: ${error.message}`, "warning");
        return undefined;
      });
    }
    if (!summary || event.signal.aborted) return { cancel: true };

    // Rename only a session with no name or the name this extension set last, never one the user set.
    // Its compaction entries, on any branch, record the names it sets, so this survives restarts.
    const title = summary.text.match(/^# (.+)/)?.[1].trim();
    const name = ctx.sessionManager.getSessionName();
    const lastSet = ctx.sessionManager.getEntries()
      .map((entry) => entry.type === "compaction" && (entry.details as { sessionName?: string } | undefined)?.sessionName)
      .findLast(Boolean);
    const file = ctx.sessionManager.getSessionFile();
    const pointer = `Full transcript before this summary: ${file}`;
    const text = `Compaction ${ctx.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length + 1} of this session.\n\n${summary.text}`;
    proposed = summary;
    return {
      compaction: {
        summary: file && !text.includes(pointer) ? `${text}\n\n${pointer}` : text,
        firstKeptEntryId: summary.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: summary.usage,
        details: {
          compactor: "pi-tiny-compact",
          waitedMs: Date.now() - waitStart,
          sessionName: title && (!name || name === lastSet) ? title : undefined,
        },
      },
    };
  });

  // Stop idle warming only when we can apply the summary as that same prompt cache expires.
  const idleCacheExpiry = (ctx: ExtensionContext) => {
    const selected = ctx.model;
    if (!job?.ready || !ctx.isIdle() || pi.getSettings().compaction?.enabled === false || !selected) return;
    const branch = ctx.sessionManager.getBranch();
    if (job.isStale(branch)) return;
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
    const usedAt = warm ? Date.parse(warm.timestamp) : timestamp;
    return usedAt + ttl;
  };

  const applyWhenCacheExpires = (ctx: ExtensionContext) => {
    clearTimeout(timer);
    // A refresh may finish while the summary is running. Check again when it's ready.
    const expiry = idleCacheExpiry(ctx);
    if (expiry === undefined) return;
    const wait = expiry - Date.now();
    if (wait > 0) {
      timer = setTimeout(() => applyWhenCacheExpires(ctx), wait);
      timer.unref();
      return;
    }
    ctx.compact({ onComplete: () => ctx.ui.notify("Compacted the idle session because its prompt cache expired", "info") });
  };

  pi.on("agent_settled", (_event, ctx) => applyWhenCacheExpires(ctx));
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (idleCacheExpiry(ctx) !== undefined) return { action: "stop" };
  });
  // A cancelled compaction can reuse the background summary, but not a fresh foreground one.
  const notSaved = () => {
    if (proposed && proposed !== job?.ready) recordUnused(proposed, "unsaved summary");
    proposed = undefined;
  };
  pi.on("session_compact_failed", notSaved);
  // Rename once Pi has saved the compaction, so every name this extension sets is on record.
  pi.on("session_compact", (event, ctx) => {
    const details = event.compactionEntry.details as { compactor?: string; sessionName?: string } | undefined;
    const ours = details?.compactor === "pi-tiny-compact";
    if (!ours) notSaved();
    reset(ctx, proposed);
    if (ours && details.sessionName) pi.setSessionName(details.sessionName);
  });
  pi.on("session_tree", (_event, ctx) => reset(ctx));
  pi.on("session_shutdown", (_event, ctx) => reset(ctx));
}
