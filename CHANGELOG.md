# Changelog

## [0.10.4]

- Separate idle cache-expiry calculation from triggering compaction so `cache_warming_decision` defers an expired compaction to a timer instead of invoking `ctx.compact()` synchronously.

## [0.10.3]

- Use Codex's handoff prompt instead of requiring fixed summary sections. Session titles and transcript links stay the same.
- Track background summaries by their replayed prefix; edits to already compacted history no longer discard them. Idle warming stops only alongside scheduling the ready summary for cache expiry.
- Preserve explicitly set session names even when they match the last automatic title.

## [0.10.2]

- Use Pi's own retry settings and per-model token thresholds. Replace stale background work on the next completed turn.

## [0.10.1]

- Invalidate background summaries after edits to the summarized history or a newer compaction.
- Only stop cache warming when the ready summary can be applied on expiry. Use the responding model's cache lifetime for virtual selections.

## [0.10.0]

- Summary requests respect Pi's blocked-image setting, thinking budgets and transport.
- Idle compaction honors late cache refreshes and ignores refreshes for other models.
- Pi 1.8+ counts failed and discarded summary calls with reported usage without double-counting saved compactions.
