# Sanitize via reply, not (only) self-edit

> **DONE (2026-09-17).** Implemented as `SANITIZE_MODE = edit | reply | both` (default
> `both`: edit the owner's own messages, reply to everyone else's; `reply` since 2026-12-31, so the
> owner's messages get the same reply as anyone's, both versions left for readers). `sanitizeDetailed`
> returns the changed URLs; `buildSanitizeReply` renders the `(sans tracking: …)` note
> (`REPLY_PREFIX`); unfurl suppressed by default (`REPLY_UNFURL`). Verified live in HCCS.

## Motivation

The current sanitize path edits *your own* message in place (`chat.update`, user token). That has two limits Ryan hit in practice:

- It only works on **your own** messages — you can't clean someone else's tracking-laden link.
- Every self-edit carries Slack's "(edited)" tag + a brief flash.

Ryan already does the more general thing **manually**: reply to *any* message that has a tracking-param URL with a short note giving the cleaned URL, e.g.:

> (sans tracking: https://example.com/p/ABC123/)

So slinky should offer this as a first-class mode: **reply with the cleaned URL** (works on anyone's message, bot token), alongside — or instead of — the in-place self-edit.

## Behavior

1. On a `message` event, run `sanitizeText` (already built, `src/sanitize.ts`) over the text.
2. If it changed (i.e. tracking params were stripped), post a **threaded reply** (`chat.postMessage`, `thread_ts` = the parent's `ts`) with the cleaned URL(s), in the `(sans tracking: <url>)` shape.
   - Preserve Ryan's exact phrasing knob — make the prefix (`sans tracking: `) a `[vars]` config so it's easy to tweak.
   - If more than one URL was cleaned, list each (one per line, or comma-separated — pick and note in README).

## Embed / unfurl suppression

Key nuance from Ryan: **"no embed, if the parent already included embed."**

- If the **parent message already unfurled** the link (Slack showed a preview card), the reply should **not** trigger a second, duplicate embed. Post the reply with `unfurl_links: false` and `unfurl_media: false`.
- Only when the parent did **not** unfurl (no preview) is a fresh embed on the cleaned URL arguably useful — but default to **suppressing** unfurl on the reply regardless, since the point is the clean URL text, not a card. Make it a `[vars]` toggle (`REPLY_UNFURL` default `false`) if we want the other behavior later.
- Note: Slack unfurls angle-bracketed `<url>` too, so wrapping isn't a reliable suppressor — use the `unfurl_links`/`unfurl_media: false` params on `chat.postMessage`.

## Relationship to the existing self-edit mode

Two independent modes, both keying off the same `sanitizeText` diff:

- **A. self-edit** (existing) — `chat.update`, user token, owner's own messages only. In-place, "(edited)" tag.
- **B. reply** (this spec) — `chat.postMessage` threaded, bot token, any author. No edit tag, additive.

Let them be independently toggleable (`SANITIZE_MODE = edit | reply | both`, or two flags). Ryan's manual habit is B, so **B is the higher-value default**; A is nice-to-have for owner messages where an in-place clean reads better than a reply.

## Loop safety

Same guards already in `src/index.ts`: skip retries, skip `subtype`/`bot_id` messages (so slinky's own reply — a bot message — never triggers another reply). `sanitizeText` idempotence means a cleaned URL re-scanned is a no-op, but the `bot_id` skip is the real guard for replies.

## Reuse

`sanitizeText` and `stripTrackingParams` (`src/sanitize.ts`) already return the cleaned text; the reply body can be built from the *set of URLs that changed*. Consider having `sanitizeText` (or a sibling) return `{ text, changedUrls: [{before, after}] }` so the reply can list just the cleaned URLs rather than re-diffing.
