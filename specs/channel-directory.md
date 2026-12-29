# Channel directory: findable, joinable private channels

## Problem

Slack hides a private channel from everyone outside it. It has no listing, no way to request to join, and a mention of the channel shows non-members only "private channel". At HCCS, any trustee (and sometimes staff) should be able to find and join ~every private channel any of us has made, and others should be able to ask. Making those channels public would show them to the whole workspace, which is the wrong trade. Google Groups gets this right: each group says who can find it, who can join, and who can ask.

Slinky fills the gap: a directory of the private channels it's in, with per-channel rules for who can see each one, join it outright, or request to join.

## Verified facts (2026-12-28)

- **A mention carries the ID, not the name.** A message mentioning a private channel has only `<#C0123ABCDEF>` in its `text`, and `{"type": "channel", "channel_id": …}` in its blocks: Slack gives apps no name. (Test C in #slinky-test: a mention of a private channel, which the owner is in and the bot isn't.) So slinky never needs to ask which channel was meant; it lacks only the name.
- **The bot sees only private channels it's in.** `conversations.info` on that channel, as the bot, returns `channel_not_found`.
- **A member bot can invite.** [`conversations.invite`]: "The calling user must be a member of the channel." The bot scopes listed include `groups:write.invites` (narrower than `groups:write`).
- **Replies only the asker sees:** [`chat.postEphemeral`], in a channel the bot is in, to a user who is in it. Not persisted.
- **User groups** (@trustees, @staff, which HCCS has): [`usergroups.users.list`] needs `usergroups:read`; user groups exist on Standard plans and above.
- **No native request-to-join** for private channels, on any plan we could find. Prior art:
  - [iarna/private-bot] (npm `slack-private-chan-bot`, last commit 2015): channels are listed by inviting the bot; `/private join` asks the members to invite you. No groups.
  - [DataDog/slack-channel-manager] (maintained, MIT): a different model. The bot creates the channels, one "authorization" channel gates who may use it, and it needs MongoDB.
  - [Caspian]: SaaS access requests (€10/user/month); no channel directory shown.
  - ChannelHub: its domain is parked.

## Model

- **Listing = slinky is a member.** Adding slinky to a private channel (`/invite @Slinky`) lists it with the workspace's default rules. Removing slinky unlists it and deletes its record. The opt-in is per channel, members can see it ("Slinky Bot joined"), and it needs no user OAuth or stored user tokens. A channel whose existence is itself sensitive stays invisible unless its members add slinky.
- **Rules per channel**, each a list of principals:
  - `see`: who can find it in the directory (name, purpose, member count).
  - `join`: who can join outright (slinky invites them).
  - `request`: who can ask; a member approves.

  A principal is `everyone` (full members, not guests), a user group (`@trustees`), or a user. `join` and `request` imply `see`.
- **Workspace defaults** (config): HCCS `see: everyone, join: @trustees, request: everyone`, to be tuned case by case.
- **Requests** go into the private channel, with Approve / Deny buttons. Any member may decide (no single-owner bottleneck). The card then records who decided, and the requester gets a DM with the outcome. Requests expire (default 14 days).
- **Join**: slinky checks that the clicker is in a `join` principal (user groups cached briefly), then `conversations.invite`. Slack itself posts "X was added by Slinky Bot" in the channel.
- **Events kept in sync:** the bot joining (`member_joined_channel` for its own user), leaving or removal (`group_left`), `group_rename`, `group_archive` / `group_unarchive`.

## Surfaces

1. **Settings card.** On being listed, slinky posts a card in the channel showing its rules, with an Edit button that opens a modal (multi-selects of user groups and users per right). Any member can edit it. Each change is noted in the card's thread.
2. **Home tab** (the directory): channels you can join (Join), channels you can request (Request), and listed channels you're in.
3. **Pinned indexes.** In a configured channel (HCCS: #board), slinky keeps one pinned message listing the private channels a principal can join (#board: `@trustees`), each with a Join button. It edits the message in place on every change; edits don't notify anyone. When the index changed since the last digest, slinky posts a short digest in the channel ("New in the index: #a, #b"), at most weekly, from a Cron Trigger.
4. **"What channel is this?"**, a message shortcut (and maybe later a reaction). For each `<#C…>` in the message that the asker isn't in, slinky answers only the asker:
   - Listed and visible to them: the channel's name, purpose, and a Join or Request button.
   - Otherwise: "not in Slinky's directory", plus an "Ask the poster" button. That DMs the poster: "<asker> couldn't see the private channel you mentioned in #x: add @Slinky to it to list it, or invite them."

   No automatic public replies: they'd be noisy, and would show the name to everyone in the channel, including people the rules exclude.
5. **Web app** (later): `slinky.hccs.dev` / `slinky.oa.dev`, for the directory and rules with more room. Sign-in goes through the org's login broker (`login.hccs.dev` / `login.oa.dev`), and email is matched to the Slack user (`users.lookupByEmail`, `users:read.email`).

## Storage

D1: `channels` (id, name, purpose, listed_by, listed_at), `rules` (channel, right, principal), `requests` (id, channel, requester, status, decided_by, at), `indexes` (channel, principal, message ts, last digest). D1 rather than KV because of the "which listed channels can U join?" query and the web app. The `PENDING` KV stays as is.

## Slack app changes

- Bot scopes: `groups:read` (private channels' info and events), `groups:write.invites` (Join and approved requests), `usergroups:read`, `pins:write` (the indexes).
- Events: `member_joined_channel`, `group_left`, `group_rename`, `group_archive`, `group_unarchive`, `app_home_opened`.
- `app_home.home_tab_enabled: true`; a "What channel is this?" message shortcut.

## Phases

1. Listing on join, default rules, the settings card and its Edit modal, the Home tab, Join and Request / Approve.
2. Pinned indexes and digests; "What channel is this?" and the poster DM.
3. Web app.

## Testing

Unit tests against thrds' `fakeSlack` (events, invite and approve flows, rule checks, index edits). The live tests need a second HCCS account outside the test channels, to request, be approved, and join.

## Open

- Default `see`: `everyone`, or `@trustees` only?
- Where does `@staff` fit by default: join or request?
- How often to post the digest, and should it @-mention anyone?
- Archived channels: keep them listed (read-only), or drop them?

[`conversations.invite`]: https://docs.slack.dev/reference/methods/conversations.invite
[`chat.postEphemeral`]: https://docs.slack.dev/reference/methods/chat.postEphemeral
[`usergroups.users.list`]: https://docs.slack.dev/reference/methods/usergroups.users.list
[iarna/private-bot]: https://github.com/iarna/private-bot
[DataDog/slack-channel-manager]: https://github.com/DataDog/slack-channel-manager
[Caspian]: https://getcaspian.io/resources/request-access-private-slack-channel-or-app
