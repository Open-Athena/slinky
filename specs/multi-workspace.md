# Multi-workspace slinky (distributed app)

## Motivation

Today slinky is a single-tenant tool: one Slack app per workspace (created from `manifest.create.yml`), its tokens pasted into the Worker as secrets, and one `OWNER_USER_ID` whose user token does the "as you" work. The longer-term goal is one slinky that many workspaces — including third parties — install with an "Add to Slack" button, served by one Worker in the RAC Cloudflare account.

## What changes

| | now (single-tenant) | distributed |
| --- | --- | --- |
| Slack app | one per workspace | one app, [public distribution] enabled |
| install | create from manifest, copy tokens | "Add to Slack" → [OAuth v2] → `oauth.v2.access` |
| bot token | `SLACK_BOT_TOKEN` secret | per team, stored |
| user token | `SLACK_USER_TOKEN` secret (owner's) | per (team, user), for each user who connects |
| signing secret | per app, secret | one, still a secret (+ `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET`) |
| who may command | `OWNER_USER_ID` | any user who connected their account |
| settings | `wrangler.toml` `[vars]` | per workspace (+ a few per user), stored |

Every Events payload carries `team_id` (and `authorizations`), and every interactivity payload carries `team.id`, so routing is a lookup: request → team → installation → tokens + settings.

## Principle: a user token only acts for its own user

Each user token is used only for actions its user triggered, on their behalf. slinky never borrows one user's token to act for another. Concretely:

- **Sanitize-edit / strip**: only the author's own messages, with the author's own token — so only for users who connected. Everyone else still gets sanitize's reply mode (bot token).
- **Move**: re-posts with the bot token, but deletes the original with the *invoking* user's token. That works when they can delete it in Slack anyway: their own message, or any message if they're a workspace admin/owner. A non-admin moving someone else's message gets `cant_delete_message` → slinky reports it and undoes its re-post (see below). No "admin connected once, everyone can delete" escalation.
- There's no cheap way to ask "may this user delete that message" up front, so move needs a failure path. Either (a) attempt the delete first and re-post only on success (risk: re-post fails after delete → message lost), or (b) keep re-post-then-delete and, on delete failure, delete our re-post. (b) is safer; the cost is a brief duplicate.

## Storage

**D1** (recommended) over KV: KV is eventually consistent (a write can take ~60s to be visible elsewhere), which bites right after an install or connect, when the next request needs the token. D1 is also the natural fit for three small relations:

```sql
create table installs (   -- one per workspace
  team_id text primary key,
  team_name text,
  bot_token text not null,       -- encrypted
  bot_user_id text not null,
  installer_id text not null,    -- becomes the workspace's first settings admin
  settings text not null default '{}',  -- JSON: sanitize_mode, enrich_hosts, nudge_*, …
  installed_at integer not null
);
create table users (      -- one per connected user
  team_id text not null,
  user_id text not null,
  user_token text not null,      -- encrypted
  scopes text not null,
  settings text not null default '{}',  -- JSON: e.g. sanitize-edit opt-in
  connected_at integer not null,
  primary key (team_id, user_id)
);
```

Pending move previews stay in KV (`PENDING`): TTL'd, keyed by the preview's `ts`, written and read by the same flow. Key them `pending:<team>:<ts>` since `ts` is only unique per channel.

**Encrypt tokens at rest** (AES-GCM via WebCrypto, key in a `TOKEN_KEY` Worker secret). A leaked D1 export or backup then leaks nothing usable. Cheap to do from the start, annoying to retrofit.

## Flows

1. **Install** — `GET /slack/install` → redirect to `slack.com/oauth/v2/authorize` with the bot scopes, the user scopes, and a signed `state`. `GET /slack/oauth` → verify `state` → `oauth.v2.access` → upsert `installs` row (and `users` row for the installer, who approved the user scopes too) → a "you're set" page / App Home.
2. **Connect** (other users) — the same authorize URL with only `user_scope`. Surfaced where it's needed: when an unconnected user runs a shortcut or DMs a command, reply ephemerally with a "connect your account" button; also on the App Home tab.
3. **Uninstall / revoke** — subscribe to `app_uninstalled` and `tokens_revoked`; delete the `installs` row (and its `users`), or the revoked `users` rows.
4. **Settings** — the App Home tab (`home_tab_enabled: true`, `app_home_opened` event, `views.publish`): workspace settings editable by settings admins (installer + workspace admins), per-user settings by each user. Replaces the `[vars]` table; its current defaults become the defaults for a new install.

Token rotation (expiring tokens + refresh) is optional in Slack and adds a refresh path to every call; leave it off at first.

## Code shape

- `src/store.ts` — D1 access + token encryption; `installFor(team)`, `userToken(team, user)`, settings get/set.
- A per-request `Ctx { team, botToken, settings, userToken(userId) }` replaces the `Env` token/var reads. Handlers take `ctx` + the invoking user; the `=== env.OWNER_USER_ID` checks become "has this user connected" (and, for move, the delete's own permission check).
- `src/oauth.ts` — install/connect/callback routes, `state` signing.
- Pure parsers (`command.ts`, `modals.ts`, `sanitize.ts`, `enrich.ts`, `nudge.ts`) don't change.
- Local dev: seed a local D1 with the HCCS tokens (a `pnpm` script) and keep replaying signed payloads through `wrangler dev`, as now.

## Phases

1. **Store + `Ctx`** — D1 schema, encryption, refactor handlers onto `Ctx`; seed HCCS by script. Behavior unchanged; single workspace, still deployable.
2. **OAuth** — install / connect / uninstall; enable distribution; the "connect" prompts. HCCS reinstalls through the button; the seed script is retired.
3. **App Home settings** — per-workspace and per-user settings.
4. **Public-facing** — landing page with the Add to Slack button, privacy policy (what's read, what's stored: tokens + settings, pending moves for ≤ `PREVIEW_TTL_SEC`; no message content persisted), support contact. Optionally a [Slack Marketplace] listing (reviewed; not needed for unlisted distribution).

## Cost / limits

- Workers free tier is 100k requests/day; every message in every channel slinky is in is a request. A handful of active workspaces can exceed it → Workers Paid ($5/mo). D1's free tier is ample for this.
- Slack rate limits are per workspace per method (e.g. `chat.postMessage` ~1/s/channel), so tenants don't contend.

## Open questions

- **Which workspace owns the distributed app?** A Slack app lives in a "development workspace". Options: promote the existing HCCS app (keeps its install), or create a fresh app in a RAC-controlled workspace (cleaner ownership for a 3P-facing app; HCCS reinstalls). Leaning fresh, since the app's owner-workspace admins control it.
- **Enterprise Grid / org-wide installs** — out of scope (`org_deploy_enabled: false`) until someone asks.
- **Move for non-admins** — worth offering at all for other people's messages (it would always fail), or hide the shortcut's move option / explain up front?

[public distribution]: https://docs.slack.dev/distribution/
[OAuth v2]: https://docs.slack.dev/authentication/installing-with-oauth
[Slack Marketplace]: https://docs.slack.dev/slack-marketplace/slack-marketplace-review-guide
