# Approval channel and backfill

## Why

Slinky replies in threads under other people's messages. In a channel it has just joined, or in a workspace that hasn't seen it yet, a person should be able to check each reply before it goes out. The same check makes it safe to catch up on links posted before slinky joined.

## Approval

Config: `APPROVAL_CHANNEL`, a private channel's ID (HCCS: #slinky-admin) with slinky in it. When set, a reply to someone else's message (the media upload, the "sans tracking" note, an enrich link) is not posted. Slinky asks in that channel first:

1. **The card.** A message in #slinky-admin: the source channel, the poster, a link to the message, and its text quoted. It has two buttons, **Post reply** and **Skip**, and the hint "✅ / 👍 posts, ❌ / 👎 skips".
2. **The preview.** In the card's thread, the reply exactly as it would be posted: the same files and the same comment.
3. **The decision.** Any member of #slinky-admin can decide, with a button or a reaction on the card. Post runs the reply under the original message. The card then shows who decided and what happened, and loses its buttons.

Not gated:
- the owner's own messages (the in-place edit, and replies to them);
- channels in `AUTO_CHANNELS` (comma-separated IDs, e.g. #slinky-test);
- what the owner asks for directly (the ⋯ "Fetch video / clean link" shortcut, a pasted link in a DM).

A card waits `APPROVAL_TTL_SEC` (default 7 days) and then expires, along with its buttons.

### Mechanics

- The job is stored in KV (`PENDING`) under `approval:<channel>:<ts>`, the message's own key: the message, the planned reply, the card's text, and once decided, the outcome (kept 30 days, so nothing is asked about or replied to twice). The card's buttons carry that key; `card:<card ts>` maps a card back to it for reactions.
- The card is posted with unfurling on, and links the message instead of quoting it: Slack unfurls the permalink into the message as it looks in its channel, its own link previews included (verified 2026-12-29). A reviewer sees what a YouTube link is, or that an Instagram link's preview is a login wall. Slack shows a message unfurl only to those who can see its channel, so a card for a private channel's message doesn't show its text to others. Quoting it as well showed everything twice. Without a permalink the card quotes the message.
- The preview is made on the card's own `message` event, not in the call that posts the card. Each card then gets its own Worker invocation for its downloads and uploads, so a backfill of many cards doesn't have to fit in one 30 s `waitUntil`. The job is written before the card is posted; a read that misses it is retried once after 1.5 s.
- A decision claims the job (`⏳ posting`) before posting, so a second click or reaction finds it decided. Two at the same instant could still both post: KV has no compare-and-swap.
- Buttons are `block_actions` from the approval channel; they're accepted from anyone there, before the owner-only check that guards the other interactions.

## Requests

Anyone in a channel slinky is in can ask it to unroll a message, with no approval needed, since someone in the channel asked:

- **`REQUEST_EMOJI`** (HCCS: `:slinky:`, the app icon as a custom emoji) as a reaction on the message. A `reaction_added` event carries no text, so slinky reads the message (`conversations.history`, or its thread for a reply).
- **@Slinky** in a message. Slinky handles that message itself, and in a thread reply also the thread's parent. People may learn to cc Slinky in the message that shares the link. Slinky sees every message in channels it's in (`message.channels` / `message.groups`), so this needs no `app_mentions:read`.
- **A forward to slinky** (or the message's link pasted in a DM). Slack's forward dialog lists app DMs (verified 2026-12-31). The DM arrives with empty text and the message as an attachment (`is_share`, `is_msg_unfurl`, `channel_id`, `ts`, `author_id`, `text`, `from_url`, whose `thread_ts=` gives a reply's parent). Slinky reads the message's thread (`conversations.replies`), which also tells it whether it's in the channel (there's no `groups:read` for `conversations.info`). If it is, it replies there and DMs back a link to the thread; if not, it replies under the forward in the DM. The owner's forward joins a public channel first, as the ⋯ shortcut does, and overrides a skipped card; anyone else's respects it.

The request and slinky's reply both stay in the thread: deleting someone's "cc" would need the owner's admin token, and the exchange shows others how to ask. A request on a message with a pending card decides the card ("✅ Requested by …"). A message slinky already replied to is left alone: every posted reply is recorded under its `jobKey`, and a reply from before that (or one whose record expired) is found in the thread.

DMs from anyone but the owner never take the channel paths (which asked in the approval channel about a DM'd link). A DM with its own links is answered in the DM; any other gets a hint naming the `MEDIA_HOSTS` sites.

## Backfill

A DM to slinky from the owner: `backfill #channel [7d | 2026-12-01]` (default 7 days). Slinky:

1. joins the channel if it's public and slinky isn't in it (a private one needs `/invite @Slinky`);
2. reads its history since then (`conversations.history`, top-level messages);
3. keeps messages with something to reply with (a linked X / Instagram post, or tracking params). It skips bots, messages already asked about, messages slinky already replied to, and linked posts someone already unrolled by hand (it checks the threads of messages that have replies: a reply from slinky, or for a linked post, any reply with a file);
4. posts a card for each, oldest first, up to `BACKFILL_MAX` (default 15). Then it DMs back what it did, and how many remain. Sending the same command again continues, since the cards already posted are marked as asked.

Backfill always goes through approval, whatever `AUTO_CHANNELS` says, and needs `APPROVAL_CHANNEL`.

## Not now

- Approving edits to the owner's own messages (they're the owner's).
- Thread replies in backfill (`conversations.history` returns top-level messages only).
