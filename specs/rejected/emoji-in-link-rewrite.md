# Emoji-in-link rewrite / compose

> **REJECTED (2026-09-17) — premise refuted by live Slack testing.** Both load-bearing
> claims below are false in current Slack:
> 1. *"Slack renders a raw Unicode emoji inside a link label."* — It does **not**. Slack
>    extracts any emoji **image** (a pictographic codepoint like 🧵/👍/🎉, or a
>    variation-selector sequence like `↗️` = `U+2197 U+FE0F`) out of a `<url|label>` label and
>    renders it *adjacent* to the link, never inside the clickable anchor. Mid-label, it
>    **splits** the link in two around the emoji. Only **text-presentation** Unicode symbols
>    (`↗`=`U+2197`, `✓`=`U+2713`, `★`, `→`) stay in the anchor — because they're rendered as
>    text glyphs, not emoji. The thrds compat matrix's footnote ⁵ actually said exactly this
>    ("a raw Unicode character renders — *it's just text in the label*"); this spec over-read it.
> 2. *"the Slack composer UI won't let you author that."* — For text-presentation symbols the
>    composer's Edit-link dialog accepts them fine (verified). So there is nothing a bot adds:
>    text symbols the UI already does, and true emoji are impossible for everyone.
>
> Verified live in HCCS on 2026-09-17 (see the #slinky-test experiment). The implementation
> (`render.ts`, `emoji-map.ts`, `modal.ts`, the compose/edit commands, `/link` slash +
> interactivity) was removed. The reusable forward-to-DM + preview/👍 + KV scaffolding was
> **kept** and repurposed for the **move** feature ([[reply-with-cleaned-url]] is the other
> spec from this batch; move is documented in the README). Original spec preserved below.

## Background — why this needs a bot at all

Slack renders a **raw Unicode** emoji inside a link label (`<url|👍 label>`) but the Slack **composer UI won't let you author that** — its rich-text link editor strips emoji out of the visible label. So the only way to get `👍 label → url` as one rendered link is to post via the API. slinky is that bridge: you hand it `[👍 label](url)` markdown, it emits Slack mrkdwn `<url|👍 label>`, which renders.

Hard limit from the compat work (see thrds README matrix): **`:shortcode:` never renders inside a Slack link** — only raw Unicode does. Standard shortcodes (`:thumbsup:`) can be mapped to Unicode (👍) and will then render. **Custom emoji have no Unicode form, so they physically cannot render in a link label** — slinky must *error* on a custom shortcode in a label, not silently ship a broken link.

## Core transform (shared by all entrypoints)

`renderLinks(markdown) -> { mrkdwn, links: [...], errors: [...] }`

- Find `[label](url)` spans (reuse thrds' `_MASKED_LINK_RE` shape).
- Emit Slack mrkdwn `<url|label>`, escaping `&`/`<`/`>` in `label` per Slack rules.
- In `label`, convert standard `:shortcode:` → raw Unicode (bundle a standard emoji map). Leave already-raw Unicode as-is.
- **Error** (don't emit) if: a label contains a **custom** `:shortcode:` (no Unicode form → can't render); link syntax is malformed (unbalanced `[]`/`()`); or the input contains **no** `[label](url)` that needs rendering (nothing to do → user likely messed up).

This is a pure function with exact-equality tests, same as `sanitize.ts` / `enrich.ts`.

## Entrypoint 1 — edit an existing message (sed-style)

Forward one of **your own** messages to slinky's DM with a caption:

```
s/find/repl/
```

- `find` selects a link (or text) in the original; `repl` is the emoji-labeled replacement (may contain `[label 👍](url)`).
- **Single-link shortcut**: if the original has exactly **one** link, allow just the `repl` (no `s///` needed) — slinky applies it to the sole link.
- Resolve the original message's `channel` + `ts` from the forward payload (the forwarded-message attachment carries the permalink / channel+ts).
- Apply the substitution, run `renderLinks`, `chat.update` via the **user token** (it's your own message).
- **This carries Slack's "(edited)" badge** — unavoidable for an in-place edit. That's the motivation for entrypoint 2.

Errors: `find` matches 0 or >1 links (and it wasn't the single-link shortcut); forwarded message isn't yours (can't edit others' messages); resolve fails.

## Entrypoint 2 — compose fresh (no edit badge)

DM slinky the message you want posted, naming a target, using `[label](url)` syntax:

```
#some-channel: heads up, see [the thread 🧵](https://…)
```
or a reply target (paste a message permalink / "reply to <permalink>: …").

- slinky runs `renderLinks`, then `chat.postMessage` (`thread_ts` set if replying).
- **Post as *you* via the user token** (`xoxp`, `chat:write`) so it looks native and has **no "(edited)" badge** — this is the whole point of the mode. (Alternative: post as the bot; note in README, but user-token/as-you is the default.)

Errors: target channel/permalink unresolvable, or you're not a member of the target channel; plus all `renderLinks` errors.

## Preview + 👍-to-send (applies to both modes)

To avoid firing a wrong edit/post:

1. slinky replies **in the DM** with the rendered result — ideally the actual mrkdwn so you see the real link rendering, plus a one-line "target: #chan / edit of <permalink>".
2. Owner reacts **👍** on that preview message → slinky performs the edit/post. **👎** (or no reaction within a TTL) → cancel.
3. Needs `reactions:read` + the `reaction_added` event; gate on `user === OWNER_USER_ID` and the reaction being on slinky's own preview message (track preview `ts` → pending action, in KV or an in-memory map keyed by `ts`).

Make preview a `[vars]` toggle (`PREVIEW_BEFORE_SEND`, default **on** for compose, maybe off for the single-link edit shortcut where intent is unambiguous).

## Slash-command UX (optional, phase 2)

`/link` (or `/slinky`) opening a **modal**: a multiline text field for the markdown, a channel picker (`conversations_select`), an optional "reply to ts" field, and a rendered preview block. Submit → post/edit.

- Pro: discoverable, no DM-forwarding dance, ephemeral errors.
- Con: needs the **interactivity** endpoint (view submissions / block actions), which is more Worker surface than the events-only flow. So: **land the DM flow first**, add the slash/modal once the DM flow is solid.
- A lighter slash variant: `/link #chan heads up [see this 👍](url)` — inline args, no modal, reply ephemerally with a preview + "run `/link … !send` to confirm" (or auto-preview→👍). Modal is the nicer UX if we invest.

## Relationship to existing slinky

Three self-edit/compose behaviors now share the events pipeline and the owner/loop guards in `src/index.ts`:

- **sanitize** (built) — strip tracking params.
- **sanitize-reply** (spec: `reply-with-cleaned-url.md`) — reply with cleaned URL.
- **emoji-link** (this spec) — render `[label](url)` (+emoji) via edit or fresh compose.

All key off the same event handler; the emoji-link modes are **triggered by DM to slinky** (forward or compose), distinct from the passive channel-scanning of sanitize. Keep the trigger routing explicit: a DM to slinky = a command; a channel message = passive sanitize/enrich.

## Loop safety / validation summary

- Owner-gate every edit/compose on `OWNER_USER_ID`; skip `bot_id`/subtype so slinky's own preview + posts never re-trigger.
- **Fail loud** on any ambiguous or malformed input (pattern miss, bad link syntax, no renderable link, custom emoji in label, unresolvable target). DM the error back (ephemeral for slash). Never silently post a broken or half-transformed message.
