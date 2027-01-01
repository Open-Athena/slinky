# slinky

A [Cloudflare Worker] on the [Slack Events API] (+ interactivity) that keeps links clean, previews useful, and threads tidy.

- **Sanitize** — strips tracking / impression params (`utm_*`, `fbclid`, `gclid`, YouTube `si`/`is`, X `s`/`t`/`a`, any param on an Instagram link but `img_index`, …). Replies to *anyone's* message, yours included, with the cleaned URL (`(sans tracking: …)`, bot token), leaving the original as it was; or edits *your own* messages in place (`chat.update`, user token), per `SANITIZE_MODE`.
- **Media** — uploads the video from a linked X post, or the videos and photos from a linked Instagram post, into the message's thread, quoting the post's author and text, so it plays (or shows) right in Slack.
- **Enrich** — replies in-thread with a better-unfurling mirror link (X → `fixupx`). Off by default: Slack's own X previews are now better.
- **Approval** *(optional)* — instead of replying to someone's message directly, ask first in a private admin channel: a card quoting the message, with the exact reply previewed in its thread; anyone there posts it or skips it (button or ✅ / ❌). A `backfill` DM asks about older messages the same way.
- **Requests** — anyone can ask slinky to unroll a message: react with `REQUEST_EMOJI` (e.g. a `:slinky:` custom emoji), mention @Slinky in it or in its thread, or forward it to slinky.
- **Nudge** — react a trigger emoji on a reply that landed in-channel instead of in a thread; slinky DMs the author a friendly "reply in a thread" how-to, so the reminder comes from a bot, not personally from an admin.
- **Move** — re-post such a stray message into the right thread *as the original author* (customized sender) and delete the original.
- **Strip** — remove the link-preview cards from one of your own messages (all, or the ones you pick) — Slack's mobile app can't.

Move and strip act on an existing message, invoked from its **⋯ menu** (message shortcuts — desktop and mobile) or by **pasting its link into a DM to slinky**. The passive behaviors (sanitize, media, enrich) can be run the same ways on demand: the ⋯ menu's **Fetch video / clean link**, a pasted link to someone else's message, or any message **forwarded to slinky**.

Everything is idempotent and loop-safe: a clean message produces no edit, and the Worker ignores Slack retries and any message carrying a subtype or `bot_id` (so its own edits/replies/previews never re-fire). Commands are owner-gated.

## Behaviors

### Sanitize (passive, channel messages)

`SANITIZE_MODE` picks how a tracking-laden link is handled:

- `edit` — `chat.update` the owner's *own* message in place (user token; carries Slack's "(edited)" tag).
- `reply` *(default)* — a threaded `(sans tracking: <clean-url>)` note on *anyone's* message, the owner's included (bot token; no edit tag, additive). This is Ryan's manual habit made first-class. Both versions stay in the thread, and readers pick: tracking params are ubiquitous, and some may not mind sharing them.
- `both` — edit the owner's own messages, reply to everyone else's (no redundant double-touch).

The reply suppresses its own unfurl by default (`REPLY_UNFURL=false`) — the point is the clean URL text, not a second preview card. Multiple cleaned URLs in one message are listed comma-separated inside one note.

Which params go: a denylist (`utm_*`, `fbclid`, `gclid`, …, plus short names only on the hosts that use them for tracking: YouTube `si`/`is`, X `s`/`t`), and an allowlist for links whose params are all tracking but a few: Instagram (keeps only `img_index`; its share links name their param randomly, `?jplx=…`, `?evlk=…`, …), X and TikTok post links (keep none). Message text arrives with `&` as `&amp;` and pasted links labeled with a shortened copy of the URL (`<url|instagram.com/reel/…?igsh=…>`); such a label is rebuilt from the clean URL, while a label someone wrote is kept.

### Media (passive, channel messages)

Slack only plays video inline for a few providers (YouTube, Vimeo, …): an X link's preview shows a still with a play button that only enlarges the still, and an Instagram link's is usually a "Login • Instagram" card. So for each linked post, slinky replies in the message's thread with the post's media as files, which play (videos) or show (photos) in Slack, and a comment quoting it:

```
*@hellgateny*
> Looks like a bike lane is back on the menu.
```

(the handle links to the author's profile, with no preview: links in an upload's comment don't unfurl; the text cut at 6 lines / 300 characters). If sanitize also has a `(sans tracking: …)` note for the message, it goes in the same comment rather than a separate reply. While slinky works, the message carries a `WORKING_EMOJI` reaction (default ⏳; needs `reactions:write`).

- **X**: videos only (Slack's own preview shows the photos), via the [FxTwitter API][fxtwitter], else the [vxTwitter API][vxtwitter] (each sometimes answers a Worker with a Cloudflare block page); the ≈720p MP4 (the highest bitrate ≤ 2.5 Mbps), not the 4K one.
- **Instagram**: videos and photos (a carousel's items in order), via the post's own embed page (`/p/<code>/embed/captioned/`), falling back to the InstaFix mirror `eeinstagram.com`. A reel with licensed music can't be embedded: its cover photo stands in, and the comment says the video was withheld. (Instagram serves that video only to a logged-out session that passes for a browser, so slinky doesn't try.) `instagram.com/share/…` links are resolved first.
- **YouTube community posts** (`youtube.com/post/<id>`, a channel's `/community?lb=<id>`): their images (a multi-image post's in order, each at full size), from the post page's `ytInitialData`. Slack's own preview of such a post shows only its text. YouTube videos aren't touched: Slack's preview plays them.
- One reply per post, at most 4 files per message, each at most `MEDIA_MAX_MB`. A message that got media gets no enrich reply as well. Failures are logged (`wrangler tail`) and otherwise silent.

`MEDIA_HOSTS` enables it per platform (`x.com` / `twitter.com`, `instagram.com`, `youtube.com`). It needs the bot's `files:write` scope. Design notes and the sources' details are in [`specs/video-replies.md`](specs/video-replies.md).

### On demand: "Fetch video / clean link"

The passive behaviors only see channels slinky is in. To run them on any message, use its ⋯ menu's **Fetch video / clean link**, forward it to slinky, or paste a link to it into a DM to slinky (a pasted link to one of *your* messages is a strip command instead). Slinky joins the channel first if it's public and slinky isn't in it (`channels:join`), then sanitizes / uploads media / enriches as it would have passively, replying in the message's thread. It tells you what it did (an ephemeral note for the shortcut, a DM reply for a forward or pasted link), including why it did nothing. A private channel still needs `/invite @Slinky`.

Joining is permanent: from then on slinky handles that channel's messages passively too. There's no auto-join of every public channel yet; `channels:read` is granted for that.

### Enrich (passive, channel messages)

A link to a host in `ENRICH_HOSTS` gets a threaded bot reply with a mirror URL that unfurls properly. Only the first matching link per message is enriched. Only X has a working mirror (`fixupx`) as of 2026-12: ddinstagram, vxtiktok and rxddit are gone. It's off by default (`ENRICH_HOSTS = ""`): Slack's own preview of an X link now shows the post's author, text and image, and fixupx's card adds its branding without adding anything else.

### Approval (optional)

With `APPROVAL_CHANNEL` set to a private channel's id (slinky must be in it: `/invite @Slinky`), slinky asks there before replying to anyone else's message. Each card shows the channel, poster and a link to the message, which Slack unfurls into the message as it looks in its channel (link previews included, and only for those who can see that channel), with **Post reply** / **Skip** buttons; the reply it would post (videos, photos, the sans-tracking note) appears in the card's thread, exactly as it would be posted. Anyone in the channel decides, by button or by reacting ✅ / 👍 (post) or ❌ / 👎 (skip) on the card, which then says who decided. A card waits `APPROVAL_TTL_SEC` (default 7 days).

Not gated: the owner's own messages, channels in `AUTO_CHANNELS` (e.g. a test channel), and what the owner or anyone else explicitly asks for (the ⋯ shortcut, a pasted link, a request). Every reply posted is remembered for 30 days, so a message is never asked about or replied to twice.

**Backfill**: DM slinky `backfill #channel [7d | 2026-12-01]` (default the last 7 days). It joins the channel if it's public, reads its top-level messages since then, and posts a card for each it would have replied to and hasn't (nor has anyone else: a linked post whose thread already has an upload counts as unrolled), oldest first, up to `BACKFILL_MAX` (default 15) per run. It DMs back what it did and how many remain; send the same command again to continue.

### Requests

Anyone in a channel slinky is in can ask it to unroll a message, with no approval needed:

- react with `REQUEST_EMOJI` on the message (HCCS: `:slinky:`, the app icon as a custom emoji);
- mention @Slinky in the message ("cc @Slinky"), or in a reply in its thread: slinky handles the message, and for a thread reply, the thread's parent too;
- forward the message to slinky (Slack's forward dialog lists it as **Slinky Bot**), or paste its link in a DM to slinky. Slinky replies in the message's thread and DMs back where; if it isn't in that channel, it replies in the DM instead.

The request stays where it is, and slinky's reply joins it in the thread, so others see how to ask. A request on a message with a pending approval card posts it ("✅ Requested by …"); a message slinky already replied to (or whose card was skipped) is left alone. Mentioning @Slinky in a channel it isn't in makes Slack offer to invite it.

A DM to slinky with links of its own gets its reply in the DM; any other DM gets a hint. Only the owner's DMs are commands (below); the owner's forward also joins a public channel first, and overrides a skipped card.

### Nudge (passive, reaction-triggered)

In big/less-savvy workspaces, replies often land in the channel instead of a thread. An authorized *nudger* reacts with `NUDGE_EMOJI` (🧵 = the `thread` shortcode; OA's custom `redthread`) on the stray message, and slinky **DMs the author** a friendly, boilerplate how-to. The `reaction_added` event carries the author (`item_user`), so no history read is needed; the DM links back to the message. The body (`NUDGE_TEXT`, `{author}` interpolated) and screenshot images (`NUDGE_IMAGE_URLS`) are configurable; who may nudge is `NUDGERS` (default: the owner). Leave `NUDGE_EMOJI` empty to disable.

### Move (command)

Turn a stray top-level message into a proper threaded reply. Either:

- **⋯ → Move to thread…** on the stray message, and paste a link to any message in the destination thread into the modal; or
- **DM slinky** the stray message's link, followed by a link to any message in the destination thread.

(A link to a thread *reply* resolves to its parent via the link's `thread_ts`.) slinky:

1. re-posts the original text into the thread **as its author** — `chat.postMessage` with `username` + `icon_url` set from the author's profile (`chat:write.customize` + `users:read`); Slack still shows a small **APP** badge, but the name/avatar match;
2. deletes the original with the owner's **admin user token** (`chat.delete`) — bot tokens can only delete their own messages, so this needs you to be a workspace admin, and only fires *after* a successful re-post.

The re-post carries the original's blocks too, so formatting survives.

**Confirmation**: the shortcut's modal *is* the confirmation. For the DM path (default on, `PREVIEW_BEFORE_SEND`), slinky first DMs a preview (the quoted message + what it will do); react **👍** to run, **👎** (or let it expire after `PREVIEW_TTL_SEC`) to cancel. Needs the bot token + a KV namespace + `reactions:read`.

> Move is **lossy by nature** — Slack has no "move" API, so it's delete + re-post. Reactions, files, and any child replies on the original don't come along, and it can't truly recreate the message (the re-post is an attributed copy). Best for plain text-only strays; the preview lets you bail before anything is deleted.

### Strip (command)

Remove link-preview cards from one of **your own** messages. Either:

- **⋯ → Remove link previews** on the message: with one preview it's removed right away; with several, a modal lists them (all pre-checked) to pick from; or
- **DM slinky** the message's link, optionally with a caption saying which previews to remove:

| caption | removes |
| --- | --- |
| *(none)* or `all` | every preview |
| `2`, `1,3` | previews by position (1-based, top to bottom) |
| `wikipedia`, or a pasted link | previews whose URL or title contains it |

slinky edits the message with your user token (`chat.update`), so it gets Slack's "(edited)" tag; the links stay in the text, and slinky replies with what it removed. No 👍 gate — it only touches your own message.

The "(edited)" tag is unavoidable (verified live): the client shows it after *any* `chat.update` of a message typed in a Slack client, even one that changes nothing visible (API-posted messages never show it). Slack's own ✕ on a preview avoids the tag by calling the undocumented `chat.deleteAttachment` instead — which rejects app tokens (`not_allowed_token_type` for both the user and bot token); it only takes the client's own session token.

How it works (each point verified live): passing `attachments` replaces the cards, omitting it keeps them, and `[]` clears them for good (no re-unfurl). The update must re-send the message's content: its `blocks` if it has any — Slack then derives the text from them, just as for a message typed in a client — else its text (text alone makes Slack rebuild the blocks from plain text, dropping formatting; an attachments-only update blanks the text). A shortcut's payload carries the whole message; for a pasted link, Slack's unfurl of it carries the original's text + `blocks` — attached asynchronously, via a `message_changed` event, so a DM command runs once when that lands. With the content in hand, a no-op update (same content) *reads* the current cards with only `chat:write`. A card kept by a selective strip is re-submitted, and Slack stores it as a plain attachment (same title/text/image, minus the site icon).

## Setup

Slack live-verifies the Events request URL the moment it's set, so the app and the Worker have to come up in a specific order (create bare → deploy → wire URL):

1. **Create a bare app** from [`manifest.create.yml`](manifest.create.yml) (api.slack.com/apps → "From an app manifest" → pick the workspace). It has no request URL, so nothing needs to be live yet. **Install** it; from *OAuth & Permissions* grab the **Bot** (`xoxb`) and **User** (`xoxp`) tokens, and from *Basic Information* the **Signing Secret**. (The manifest enables *App Home → Messages Tab* with messaging allowed, so you can DM slinky.) On *Basic Information → Display Information*, upload [`assets/icon.png`](assets/icon.png) as the app icon (it's also the bot's avatar).
2. **Worker config**: `cp wrangler.example.toml wrangler.toml` (untracked) and fill in the Cloudflare account id, the custom domain (`slinky.<org-domain>`) and `OWNER_USER_ID`. Then KV (for the move preview flow):

   ```bash
   wrangler kv namespace create PENDING   # paste the printed id into wrangler.toml
   ```

3. **Config + secrets + deploy**

   ```bash
   pnpm install
   # other config in wrangler.toml [vars]: SANITIZE_MODE, MEDIA_HOSTS, …
   wrangler secret put SLACK_SIGNING_SECRET
   wrangler secret put SLACK_USER_TOKEN
   wrangler secret put SLACK_BOT_TOKEN     # replies / enrich / previews / nudge + move
   pnpm run deploy                         # note the printed Worker URL (bare `pnpm deploy` is pnpm's own command)
   ```

4. **Wire the URL**: on the app's *App Manifest* tab, paste [`manifest.yml`](manifest.yml) with every `WORKER_URL` replaced by your deployed origin (e.g. `slinky.<org-domain>`). Saving it sets the Events + Interactivity request URLs (one Worker endpoint serves both) and adds the ⋯-menu shortcuts; Slack sends the one-time `url_verification` challenge to the now-live Worker, which echoes it. **Reinstall** if prompted (new scopes/events).
5. **Add the app** to each channel you want covered (Slack only sends events for channels the app is in).

Each workspace gets its own app and Worker, from its own checkout of this repo: its own `wrangler.toml`, and an `.envrc` with a `CLOUDFLARE_API_TOKEN` for that org's Cloudflare account. Separate tokens, signing secret, and `OWNER_USER_ID`.

## Config (`wrangler.toml` `[vars]`)

| var | default | meaning |
| --- | --- | --- |
| `OWNER_USER_ID` | — | your Slack user id (`Uxxxx`); whose messages self-edit, and who may drive commands |
| `SANITIZE_MODE` | `reply` | `edit` \| `reply` \| `both` |
| `REPLY_PREFIX` | `sans tracking: ` | prefix inside the sanitize reply's parens |
| `REPLY_UNFURL` | `false` | `true` lets the sanitize reply unfurl its URL |
| `ENRICH_HOSTS` | — (off) | comma-separated hosts to enrich (`x.com,twitter.com`) |
| `MEDIA_HOSTS` | — (off) | `x.com` / `twitter.com` / `instagram.com` / `youtube.com` (community posts): upload linked posts' media |
| `MEDIA_MAX_MB` | `25` | per-file cap for media uploads |
| `WORKING_EMOJI` | — (none) | reaction on a message while its media is fetched (e.g. `hourglass_flowing_sand`) |
| `PREVIEW_BEFORE_SEND` | `true` | `false` runs move immediately (no 👍 gate) |
| `PREVIEW_TTL_SEC` | `3600` | how long a pending move preview waits for a reaction |
| `APPROVAL_CHANNEL` | — (off) | private channel id: ask there before replying to others' messages |
| `AUTO_CHANNELS` | — | comma-sep channel ids that skip approval |
| `APPROVAL_TTL_SEC` | `604800` | how long an approval card waits (7 days) |
| `BACKFILL_MAX` | `15` | most cards one `backfill` DM posts |
| `REQUEST_EMOJI` | — (off) | reaction shortcode with which anyone asks slinky to unroll a message (e.g. `slinky`) |
| `NUDGE_EMOJI` | — (off) | reaction shortcode that triggers a thread-nudge DM (e.g. `thread`) |
| `NUDGERS` | owner | comma-sep user ids allowed to nudge |
| `NUDGE_TEXT` | built-in | override the nudge DM body (`{author}` interpolated) |
| `NUDGE_IMAGE_URLS` | — | comma-sep screenshot URLs for the nudge DM |

Secrets (`wrangler secret put …`): `SLACK_SIGNING_SECRET`, `SLACK_USER_TOKEN`, `SLACK_BOT_TOKEN` (optional; required for reply/media/enrich/preview/nudge/move).

## Why a Worker (not Socket Mode)

Slack delivers events two ways: it POSTs each event to a public URL (**Events API** — serverless-friendly), or your app holds a WebSocket open (**Socket Mode** — needs an always-on process). A Worker wants the former: Slack calls the Worker's URL, it verifies the signature, does the work in `waitUntil`, and returns `200` fast.

## Develop

```bash
pnpm dev         # wrangler dev on :8931 (secrets via a gitignored .dev.vars)
pnpm test        # vitest — pure logic, no live Slack round-trip
pnpm typecheck
```

The pure logic has exact-equality tests: `src/sanitize.ts` (strip params), `src/enrich.ts` (mirror URLs), `src/command.ts` (parse pasted-link DM commands, pick preview cards), `src/modals.ts` (the shortcut modals), `src/nudge.ts` (build the thread-nudge DM).

The Slack side is built on [`@open-athena/thrds`][thrds]: its `slackHandler` verifies and routes each request, and its `SlackClient`s (`src/clients.ts`: the bot, and your user token) make the calls. `src/handlers.ts` holds the event and interaction handlers; `src/index.ts` is just the Worker entry point. Those are tested end to end against a recording fake Slack (`test/fake.ts`): `test/glue.test.ts` drives the handlers, `test/receiver.test.ts` sends signed requests, and both assert every Slack call exactly (token, HTTP verb, method, body).

## Tuning

- **Tracking params** — `src/sanitize.ts`: a global denylist + `utm_`-style prefixes, plus a per-host table for short names (`si`, `s`, `t`, `ref`) that are only tracking on specific sites — so a legitimate `?s=query` elsewhere survives.
- **Mirror domains** — `src/enrich.ts`. They rot over time; edit the table (or lift it into `[vars]` / KV).
- **Media sources** — `src/video.ts` (parsing) and `replyWithMedia` / `postMedia` in `src/handlers.ts` (fetching). Third-party sources rot too; `wrangler tail` shows which step failed.
- **Nudge copy / screenshots** — `NUDGE_TEXT` / `NUDGE_IMAGE_URLS` vars, or the default body in `src/nudge.ts`.

## Caveats

- Self-edit (sanitize `edit` mode, strip) is user-token-only and only your *own* messages — sanitize's reply mode covers anyone; edits carry Slack's "(edited)" tag.
- Move requires you to be a workspace **admin** (to delete others' messages) and is lossy — see the note above.
- You **can't** put an emoji *inside* a Slack link's clickable text: Slack extracts any emoji image (raw pictographic like 🧵/👍, or a variation-selector sequence) out of a `<url|label>` label and renders it adjacent. Only text-presentation Unicode symbols (`↗ ✓ ★ →`) stay in the anchor — and the composer authors those fine, so there's nothing for a bot to add. (An earlier "emoji-in-link" feature was cut once this was confirmed live; see `specs/rejected/`.)
- Coverage is per-channel (wherever the app is added); there's no workspace-wide feed without membership. On-demand runs join public channels as needed; private ones need an invite.

[Cloudflare Worker]: https://developers.cloudflare.com/workers/
[Slack Events API]: https://docs.slack.dev/apis/events-api/
[thrds]: https://github.com/Open-Athena/thrds
[fxtwitter]: https://github.com/FxEmbed/FxEmbed
[vxtwitter]: https://github.com/dylanpdx/BetterTwitFix
