# pi-tiny-compact

Compaction for [Pi](https://github.com/earendil-works/pi), written on the session's prompt cache.

Pi's own compaction sends a serialized transcript to a separate summarizer prompt, so the request is uncached, and you wait while it runs. This extension writes the summary instead: the summary request is the conversation itself, so it reuses the agent's prompt cache, and compactions are usually written in the background before Pi's threshold arrives. Compactions also name the session for what it is about now.

## Install

```bash
pi install git:github.com/spoj/pi-tiny-compact
```

It needs Pi 1.5.1 or later. Pi 1.8+ also counts unused summary calls in session totals. Development targets Pi 1.10.0.

## How it works

A summary replays the input of the last model request with one user message appended, asking for a summary. It uses Pi's projected conversation, including the system prompt, tools and prior summaries, and respects `images.blockImages`, `thinkingBudgets` and `transport`. With the same model and thinking level, the provider can reuse the cached prefix. The summary replaces everything before the last response; that response and everything after it stay verbatim.

When the context comes within `keepRecentTokens` of Pi's compaction threshold, the extension writes a summary in the background, and the footer shows `compact:running`, then `compact:ready`. When the threshold triggers, the ready summary applies instantly, and the conversation since it started, about `keepRecentTokens`, stays verbatim. If it is still running, compaction waits for it; Esc stops waiting, and it keeps running for the next attempt. If it failed, or there is none, compaction writes one then. A newer compaction or an edit to the projected prefix invalidates the background summary. Edits to retained messages or to raw history already replaced by a previous compaction do not change that prefix.

Summary requests that fail transiently are retried per Pi's `retry` settings. If a summary still fails, the compaction is cancelled with a warning, and Pi's own compaction never runs. At the threshold, Pi tries again on the next turn; after a context overflow, the run stops, so run `/compact`, then continue.

Summary requests skip extensions' `context`, `context_with_system` and `before_provider_request` handlers. Changes made there, a model switch, or a virtual model routing a direct request differently can cause a cache miss.

Summaries start with `Compaction <n> of this session.` and a `# <title>` line. We use [Codex's local compaction prompt](https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/compact/prompt.md) to ask for a handoff: progress, decisions, constraints, next steps and references. The model chooses the format after the title. Each summary ends with the session file's path so the agent can look up omitted details.

## Settings

Pi's own settings drive everything:

- Threshold: `contextWindow - reserveTokens` (default reserve 16,384)
- Summary starts: `keepRecentTokens` earlier (default 20,000), which is also how much recent conversation stays verbatim and how long the summary has to finish
- `enabled: false` turns off automatic compaction and background summaries
- `retry` (`enabled`, `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`) applies to summary requests as to the agent's own

For example, to compact a 1M-context model at 250,000 tokens and start its summary at 200,000:

```json
{
  "compaction": {
    "keepRecentTokens": 50000,
    "modelOverrides": {
      "anthropic/claude-opus-5-5": { "reserveTokens": 750000 }
    }
  }
}
```

## Manual compaction

`/compact` uses the ready summary, or writes one now. `/compact <focus>` always writes a fresh summary with that focus.

## Idle sessions

Providers keep a prompt cache for a few minutes, and the first request after it expires re-caches the whole context. When a session with a summary stays idle that long, the extension applies the summary first, so the next request re-caches the summary and recent messages instead.

The cache lifetime is the model's `promptCache` for the retention in use (`PI_CACHE_RETENTION`), counted from when the last request was sent or the last matching refresh finished. The extension checks again when a background summary finishes, so a late refresh still counts. For virtual models it uses the physical model that answered. A model switch cancels the old expiry. Without a known lifetime it leaves Pi's cache warming alone and skips idle compaction; a `modelOverrides` entry in `models.json` can declare one.

Pi's idle cache warming (`cacheWarming: "idle"`, the default) would keep refreshing that cache for up to 30 minutes, since it prices a miss as re-caching the whole context. Once a summary is ready, a miss costs only the summary and recent messages, so the extension stops the idle refreshes and the summary applies when the cache expires. Refreshes while the agent is working are left alone.

## Session names

`/resume` lists a session by its name, or else by its first message, which a session long enough to compact has usually drifted from. So each compaction (automatic, idle, or `/compact`) names the session with its summary's title line, which costs no extra request. The footer and terminal title show the name too.

A name you set with `/name` or `--name` is kept, even if you set it to the same text as the last automatic title. The extension renames only a session with no name or a name it set itself. It uses the recorded names and compactions to tell the difference across restarts.

## Session entries

Each saved compaction carries its summary call's `usage` once, so Pi's session totals and `notices.compactionCosts` work as usual. On Pi 1.8+, failed attempts with reported usage and completed summaries discarded without being applied get separate `pi-tiny-compact` usage entries via `pi.appendUsage`. For example, a focused `/compact` counts its own summary and the background summary it replaces. Esc while waiting does not discard a background summary.

Each compaction also records `details`:

- `compactor`: `"pi-tiny-compact"`
- `waitedMs`: how long compaction waited for the summary (`0` when it was ready)
- `sessionName`: the name the compaction gave the session, absent when it gave none

The compacted entries stay in the session file; `/tree` returns to them with the full context.

## Development

```bash
npm ci
npm run check
```

## License

The extension code is [MIT](LICENSE). The compaction prompt comes from OpenAI Codex, Copyright 2025 OpenAI, under [Apache 2.0](LICENSE-Codex). We add instructions for the title and a summary-only reply.
