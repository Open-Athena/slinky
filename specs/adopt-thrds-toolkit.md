# Adopt the `@open-athena/thrds` toolkit

## Why

slinky hand-rolls a Slack transport with no retries and an `{ok, error}` result (`src/slack.ts`), plus signature checking, interaction parsing, `response_url` replies, DM opening, permalinks and profile lookup (`src/index.ts`). [`@open-athena/thrds`][thrds] 0.2.0 now ships all of these: an L0 transport (`slackApi` / `SlackApiError`, 429 and body-`ratelimited` retries, timeouts), `SlackClient` (rich `Msg` with per-message `username`/`iconUrl`, `senderFor`, cached `userInfo`, `openDm`, `openView`, `permalink`, `in(channel)`, `delete`), and a `/receiver` subpath (`slackHandler`, `verifySlackRequest`, `parseSlackBody`, `respond`, `viewValues`, `viewErrors`). The [reuse survey][reuse] mapped slinky as "L0 only, rest is receiver/modal, out of scope". That was written before `/receiver` existed. With it, slinky can adopt L0, most of L1, and the whole receiver. What stays in slinky is domain logic (sanitize, enrich, nudge copy, cards and strip specs, the DM command grammar, KV previews, the move flow itself).

Dependency: `@open-athena/thrds@^0.2.0` once `ts-v0.2.0` is tagged. Until then, use the [`ts-dist`][ts-dist] build by SHA (`4f6e8e0` = dist of `59e16e9` at time of writing). The main entry and `/receiver` use only `fetch` / `crypto.subtle` / `AbortSignal`, so they bundle under wrangler with no `node:` imports.

## Mapping

| slinky (file:line) | Replacement | Notes |
|---|---|---|
| `slack.ts:1-38` `verifySlackSignature` | `/receiver` (via `slackHandler`) | Same v0 HMAC, 300 s window, constant-time compare. Differences: the toolkit rejects a non-integer timestamp as `stale`; it does **not** guard an empty secret (gap 7). |
| `slack.ts:40-61` `slackApi` / `SlackResponse` | `SlackClient#api` / `#post` etc. | Calls now **throw** `SlackApiError` instead of returning `{ok:false}`. A local `attempt()` maps `e.code` back into today's `⚠️ …` strings. |
| `index.ts:88-122` `fetch` (verify, form/JSON split, `url_verification`, retry drop, `waitUntil`) | `slackHandler({signingSecret, onEvent, onInteraction, waitUntil, onError})`, built per request | Kept outside it: the `GET` → `slinky\n` health reply (the handler 405s non-POST) and an empty-secret → 401 guard. |
| `index.ts:151` sanitize edit (user token `chat.update`, text only) | `user.api("chat.update", {channel, ts, text})` | Not `edit()`, which would add `unfurl_links`/`unfurl_media` to a user's message. Using `api` keeps the request byte-identical. |
| `index.ts:158` sanitize reply, `:170` enrich | `bot.in(ch).post(text, ts)` / `botUnfurl.in(ch).post(…)` | Unfurl is set per client (gap 2). Choose `botUnfurl` when `REPLY_UNFURL=true`. Enrich always uses it and also sends `unfurl_media: true`, which is Slack's default anyway. |
| `index.ts:210-227` strip (no-op `chat.update` to read cards, then `chat.update` with `attachments`) | `user.api("chat.update", …)` directly | `SlackClient#edit` can't do this. It never sends `attachments`, it returns `Message` and not Slack's `message` (which the no-op read needs), and with blocks it would stamp `thrds` metadata onto the owner's message (gaps 1, 3). |
| `index.ts:235-246` preview post, `:243`/`:270-280` `PENDING` KV | `bot.in(dm).post({text})` → `.id`. KV **stays** in slinky | `/kv`'s `kvStore` is a `SlotStore` with no TTL API. Raw `env.PENDING` with `expirationTtl` fits better. |
| `index.ts:290-297` `users.info` → `display_name \|\| real_name`, `image_72 \|\| image_192` | `bot.senderFor(authorId)`, wrapped best-effort | Changes: falls back to the `name` handle, uses `image_192`, caches per isolate, returns `null` for **deleted** users (today their name is still used), and throws on non-`users_not_found` errors (wrap it to keep the "falls back to plain re-post" behavior). |
| `index.ts:299-307` re-post (bot token, `username`/`icon_url`, `blocks`) | `botUnfurl.in(target.channel).post({text, blocks, ...sender}, target.thread_ts)` | The per-message sender wins over the client default. Since blocks are present, the toolkit adds `metadata: {event_type: "thrds", event_payload: {thrds_hash}}` (gap 3). Today no unfurl flags are sent; the closest match is the unfurling client (gap 2). |
| `index.ts:309-313` `chat.delete` (user token) | `user.in(source.channel).delete(source.ts, {orphansOk: true})` | **`orphansOk: true` is required.** The default guard calls `conversations.replies` with the user token, which has only `chat:write`, so it fails `missing_scope` *after* the re-post and leaves a duplicate (gap 4). |
| `index.ts:323-336` `Interaction` | toolkit `Interaction` plus a slinky-local `MessageAction` narrowing type | The toolkit's `message` is `{ts, text?, [k]: unknown}`, so `user`/`blocks`/`attachments` need a cast (gap 5). |
| `index.ts:378` `JSON.parse(private_metadata ?? '{}')`; `modals.ts:33,50` `JSON.stringify(meta)` | `decodePrivateMetadata<ModalMeta>()` (null → plain ack), `encodePrivateMetadata(meta)` | The size prechecks at `index.ts:358,366-367` (`META_MAX`) **stay**: they degrade gracefully (drop blocks, or point to the DM path), where `encodePrivateMetadata` throws. |
| `index.ts:379-391` `state.values.cards.pick…`, `values.dest.link.value`, `{response_action:'errors'}` | `viewValues(p)` → `{pick: string[], link: string \| null}`; `viewErrors({cards: …})` | Flattened by action id (`pick`, `link`, which are unique). Error keys stay block ids. |
| `index.ts:403-406` `views.open` | `bot.openView(triggerId, view)` | Awaited inline, so it must finish before the 3 s trigger expires (gap 9). |
| `index.ts:409-415` `ephemeral` | `respond(responseUrl, text)` | Same body (`{response_type:'ephemeral', text}`). Now throws on non-2xx; inside `ctx.waitUntil` that reaches `onError`. |
| `index.ts:424-425` `chat.getPermalink` | `bot.in(channel).permalink(ts)`, try/catch → `undefined` | Best-effort, as today. |
| `index.ts:433-453` `dm` / `dmUser` | `bot.in(ch).post({text})`; `bot.openDm(user)` then `.in(id).post({text, blocks})` | `openDm` throws where slinky returned silently. Nudge DMs gain `thrds` metadata (gap 3). |
| `command.ts:49-53` `permalinkToRef` | Thin wrapper over `parsePermalink` (trims trailing punctuation first) | See permalink notes below. |
| `command.ts:57-62` `permalinkThread` | **Stays**, as `{channel, thread_ts: ref.threadTs ?? ref.ts}` | `parsePermalink` omits `threadTs` when it equals `ts`, which matches slinky's root-of-itself rule. |
| `command.ts:64-88` `textPermalinks` / `withoutPermalinks`; the rest of `command.ts`, `modals.ts`, `nudge.ts`, `sanitize.ts`, `enrich.ts` | **Stay** | Domain logic. The toolkit has no in-text permalink finder (gap 10). The mrkdwn builders (`section` caps at 3000, `bound` counts code points) would subtly change exactly-tested output for no gain. |

**Permalink parsers compared.** slinky: an unanchored regex. It accepts any host, requires a `[CGD]` channel and exactly 16 digits followed by `\b` (so trailing `)` / `.` / `|label` are fine), and requires `thread_ts` to match `\d+\.\d+`. Toolkit: `new URL` parsing. It requires a `slack.com` host or subdomain, accepts any `[A-Z0-9]+` channel and ≥7 digits, and needs the path to end at `p<digits>/?`. So a trailing `.` or `)` gives null, which matters for the move modal's plain-text input where nothing linkifies. It takes `thread_ts` from `searchParams` unvalidated. Neither unescapes mrkdwn `&amp;`. Both work only because Slack puts `thread_ts` first in the query. Net: the toolkit is stricter on host (good: no false positives on `example.com/archives/C…/p…`) and looser on digits and channel. The wrapper trims `[.,;:!?)\]]+$` to keep today's tolerance.

## Receiver: adopt `slackHandler` wholesale

slinky's routing already has the handler's shape. It uses one URL for events and interactivity, has no slash commands, acks events and runs them in `waitUntil`, drops event retries, and replies to interactions inline: a plain ack, `{response_action:'errors'}`, or after an awaited `views.open`. Keeping only `verifySlackRequest` + `parseSlackBody` would just re-write the handler's switch. Shape:

```ts
fetch(req, env, ctx) {
  if (req.method !== 'POST') return new Response('slinky\n');
  if (!env.SLACK_SIGNING_SECRET) return new Response('bad signature', { status: 401 });
  const c = clients(env);  // { bot, botUnfurl, user }
  return slackHandler({
    signingSecret: env.SLACK_SIGNING_SECRET,
    waitUntil: (p) => ctx.waitUntil(p),
    onError: (e) => console.error(e),  // required: unset = silently swallowed (gap 6)
    onEvent: ({ event }) => handleEvent(event as SlackEvent, env, c),
    onInteraction: (p, hctx) => handleInteraction(p, env, c, hctx),
  })(req);
}
```

`clients(env, {fetch?})` builds three `SlackClient`s: `bot` (bot token, default `suppressUnfurls: true`), `botUnfurl` (bot token, `suppressUnfurls: false`) and `user` (user token). Each gets `retries: 2, timeoutMs: 10_000`, so a body-`ratelimited` retry (30 s fallback) can't outlive the Worker's 30 s `waitUntil`. The `fetch` option is the test seam.

## Steps (one commit each; `pnpm test && pnpm typecheck` green after each)

0. **Baseline.** The repo has no commits. Commit the current tree plus this spec first, so every later step is a reviewable diff.
1. **Dependency.** `pnpm add` the `ts-dist` SHA. Verify that `pnpm typecheck` passes alongside `@cloudflare/workers-types`, and that `wrangler deploy --dry-run --outdir tmp/dry` bundles.
2. **Transport + test harness.** Add `clients(env, {fetch})` and `attempt()`. Swap every `slackApi` call per the table (sender lookup unchanged in this step). Delete `slackApi` / `SlackResponse` from `slack.ts`. Add `test/glue.test.ts`, which drives `handleEvent` / `execute` / `strip` against a recording `fetch` that returns scripted JSON. It asserts the **exact** call list, e.g. `expect(calls).toEqual([{ method: 'chat.postMessage', body: {channel: 'C0DEST', text: 'hi', unfurl_links: true, unfurl_media: true, thread_ts: '1.000001', username: 'Ann', icon_url: 'https://…/72.png'} }, { method: 'chat.delete', body: {channel: 'C0SRC', ts: '2.000002'} }])`. Also cover the strip no-op read then update, sanitize edit (body exactly `{channel, ts, text}`), and failure strings (`expect(await execute(…)).toEqual({ok: false, error: 're-post failed: channel_not_found'})`).
3. **Sender + Slack helpers.** `senderFor` (best-effort wrapper), `openDm`, `permalink`, `openView`, and `orphansOk: true`. Update the glue tests: `users.info` becomes a GET with query `user=U0ANN`, `icon_url` becomes `image_192`, and a deleted author gives a re-post with no `username`/`icon_url` (exact bodies).
4. **Receiver.** Move `fetch` onto `slackHandler`; `ephemeral` → `respond`; `viewValues` / `viewErrors` / `{en,de}codePrivateMetadata`. Delete `slack.ts`. Add `test/receiver.test.ts`, which signs requests with `slackSignature` at a fixed `nowS` and asserts exact `{status, body}` pairs. Cases: `GET` → `[200, 'slinky\n']`, bad signature → `[401, 'invalid request (bad_signature)\n']`, empty secret → `[401, 'bad signature']`, `url_verification` → `[200, '{"challenge":"c"}']`, a retried event → `[200, '']` plus zero recorded calls, an empty move link → `[200, '{"response_action":"errors","errors":{"dest":"paste a link to a message in the destination thread"}}']`. Update `modals.test.ts` if `private_metadata` changes (it shouldn't: `encodePrivateMetadata` is `JSON.stringify`).
5. **Permalinks.** `permalinkToRef` wraps `parsePermalink`. Add exact-equality cases to `command.test.ts`: a trailing `.` and `)` still parse, `https://example.com/archives/C0X/p1700000000123456` → `null` (**changed**: was a ref), `https://org.enterprise.slack.com/…` parses, and `?thread_ts=…&amp;cid=…` gives the right `thread_ts`.
6. **Docs.** README "Develop" (`src/slack.ts` is gone; the glue tests exist), the reuse spec's slinky adoption row (in thrds, via a note to that session), then move this spec to `specs/done/`.

Live-verify after step 4 on HCCS with `wrangler tail` running: (a) the move shortcut, including a message with blocks and links, (b) a DM move with the 👍 gate, (c) strip, single and multi-preview, (d) a sanitize edit on your own message keeps its preview card, (e) a nudge.

## Risks / behavior changes

- **Errors throw now.** Any call site missed in step 2 turns a quiet `{ok:false}` into a rejection. Under `slackHandler` that reaches `onError`, but only if `onError` is set.
- **Unfurls:** the move re-post goes from Slack's defaults to explicit `unfurl_links: true, unfurl_media: true`, so text-link unfurls may appear where Slack's default wouldn't show them. DMs and previews stay suppressed (same as today).
- **`thrds` metadata** on re-posts and nudge DMs. Only visible via the API, but it's an attributed copy of a person's message carrying a foreign `event_type`.
- **Deleted authors** are re-posted under the bot's own name, and the avatar is 192 px instead of 72 px.
- **Retries:** a rate-limited move now waits and succeeds where today it failed fast. Retries cover only 429/`ratelimited` (`retryServerErrors` stays off), so no double re-post. A 5xx still fails the step and leaves the original in place.
- **Pre-existing, not introduced:** the sanitize edit (`index.ts:151`) sends text only, so Slack rebuilds the owner's blocks from plain text. That's the formatting loss strip's comment warns about. It's out of scope here; flag it for a follow-up.
- Unsigned `POST`s with an unknown content type now get 400 instead of a JSON-parse 500. A form body with no `payload` now gets 400 instead of 200.

## Gaps in the toolkit (for thrds)

1. **`edit` can't carry `attachments`, and returns no response.** `Msg` has no `attachments`, and `SlackClient#edit` never sends them. It returns `Message` and drops `chat.update`'s `message` (slinky's only way to read cards with `chat:write`). Proposal: `Msg.attachments?: unknown[]`, sent by `post`/`edit` when present (`[]` clears), plus an `edit` variant that returns the raw updated message.
2. **Unfurl control is a per-client boolean that always sends both flags.** There's no per-message override, no "omit flags → Slack defaults" mode, and `in(channel)` can't change it. slinky needs suppressed, unfurled and config-driven posts, so it needs two bot clients, which don't share the `userInfo` cache. Proposal: `Msg.unfurl?: boolean | {links?, media?}`, `suppressUnfurls: "omit"`, or a cache-sharing `with(options)`.
3. **`post`/`edit` stamp `metadata.thrds_hash` on every rich message, even outside `sync`.** One-off posts (a re-post-as-author, a DM with blocks) get `event_type: "thrds"`. Proposal: stamp only from `sync`/`syncSlots`, or allow `metadata: null` to opt out.
4. **`delete()`'s orphan guard needs history scope on the same token, and runs too late.** It calls `conversations.replies` with the deleting token, and a user token with only `chat:write` fails `missing_scope`. In re-post-then-delete flows it fires after the re-post. Proposal: document the scope, expose `replyCount(ts)` for a pre-flight check with another token (slinky's bot has `*:history`), and turn `missing_scope` in the guard into an explicit error.
5. **Interaction payloads are barely typed.** `Interaction.message` is `{ts, text?, [k]: unknown}`, with no `user`/`blocks`/`attachments`/`thread_ts`/`bot_id`, and there's no union discriminated on `type` (`message_action` with required `callback_id`/`channel`/`message`/`trigger_id`/`response_url`; `view_submission` with required `view`). `viewValues` returns `Record<string, unknown>`. Proposal: per-type payload interfaces and a generic `viewValues<T>()`.
6. **`slackHandler` swallows errors when `onError` is unset.** The `waitUntil` guard is `p.catch((e) => onError?.(e))`, so an unconfigured handler drops every failure, not even logging it. Default to `console.error`.
7. **An empty signing secret throws instead of failing verification.** `crypto.subtle.importKey` rejects a zero-length HMAC key (verified on Node: `DataError: Zero-length key is not supported`; slinky's comment says the same of Workers), so `slackHandler` 500s on misconfig. Return `{ok:false, reason:"missing_secret"}`.
8. **`slackHandler` is POST-only and request-blind.** It 405s every non-POST (no health route), and the callbacks get no `Request`/URL. Workers must build it per request to close over `env`/`ctx`. Fine, but the README should show that idiom.
9. **There are no per-call transport overrides.** `api()`/`openView()` accept only `{get}`. A trigger-bound `views.open` (3 s) inherits the client's retries and timeout, and a 429 `Retry-After` or the 30 s body-`ratelimited` fallback outlives both the trigger and a Worker's 30 s `waitUntil`. Proposal: per-call `TransportOptions` and a total-deadline (`maxTotalMs`) cap.
10. **`parsePermalink` is strict, and there's no in-text finder.** It returns null on trailing punctuation (`…/p1700000000123456.`), doesn't unescape mrkdwn `&amp;` (it only works because Slack orders `thread_ts` first), and rejects non-`slack.com` hosts (e.g. `slack-gov.com`). There's no `permalinksIn(text)` that handles `<url|label>`, dedupes by ref and strips links, so slinky keeps `textPermalinks`/`withoutPermalinks`.
11. **`senderFor` has fixed policies.** It returns `null` for deleted users, offers only `image_192` unless the caller passes `iconUrl`, and throws on lookup errors other than not-found. Proposal: `includeDeleted?` and `imageSize?` options.
12. **Slack's 3000-char `private_metadata` cap isn't exported, and there's no non-throwing check.** slinky keeps its own `META_MAX` precheck to degrade gracefully. Export `PRIVATE_METADATA_MAX` and a `fitsPrivateMetadata(value)`.

[thrds]: https://github.com/Open-Athena/thrds
[ts-dist]: https://github.com/Open-Athena/thrds/tree/ts-dist
[reuse]: https://github.com/Open-Athena/thrds/blob/ts/specs/slack-toolkit-reuse.md

## Toolkit status (2026-11-18)

Gaps above, as resolved in thrds `ts` (`b1a1731`, `a6a190c`). Pin `"github:Open-Athena/thrds#30c4ecf"` (`ts-dist` = `0.2.0-dist.0d6869f`) or later, or `@open-athena/thrds@^0.2.0` once tagged. The `4f6e8e0` build cited above predates these fixes.

| # | Status |
|---|---|
| 1 | `Msg.attachments` (sent by `post`/`edit`; `[]` clears). For Slack's raw `message` reply, keep calling `user.api("chat.update", …)`, as planned. |
| 2 | Done: per-message `Msg.unfurl` (`boolean \| {links, media}`), client `unfurl: "omit"`, and `client.with({ unfurl: true })`, which shares caches. One bot client is enough now. |
| 3 | Done: `Msg.stamp: false`, or client-wide `stamp: false`. |
| 4 | Done: `replyCount(ts)` for a pre-flight with the bot client; a `missing_scope` in the guard now throws an explanatory error. Still pass `orphansOk` on the user-token delete. |
| 5 | Done: `MessageActionPayload` / `BlockActionsPayload` / `ViewSubmissionPayload` / `ShortcutPayload`, guards `isMessageAction` and friends, and `viewValues<T>()`. |
| 6 | Done: `onError` defaults to `console.error`. |
| 7 | Done: an empty secret returns `{ ok: false, reason: "missing_secret" }` (401), not a throw. |
| 8 | `ctx.request` added. Non-POST still gets a 405, so keep the GET health reply outside the handler. The README shows the build-per-request idiom. |
| 9 | Done: per-call `CallOptions` on `api` / `openView` / …; `maxRetryWaitMs`, `deadlineMs`. |
| 10 | Done: `parsePermalink` trims prose punctuation, unescapes `&amp;`, and accepts slack-gov.com. `permalinksIn(text)` / `withoutPermalinks(text)` replace `textPermalinks` / `withoutPermalinks`. Still differs: any channel prefix and ≥ 7 digits accepted (slinky's regex is `[CGD]` and exactly 16). |
| 11 | Done: `senderFor(idOrEmail, { includeDeleted, imageSize })`. |
| 12 | Done: `PRIVATE_METADATA_MAX`, `fitsPrivateMetadata`. |

## While migrating: toolkit gaps go back to thrds

Work against the pinned dist SHA; `@open-athena/thrds@^0.2.0` on npm comes only after every consumer runs on a dist SHA. If the toolkit is missing something or gets something wrong, don't patch `node_modules` or fork its code here. Write `specs/<this-project>-<topic>.md` in the thrds TS worktree (`~/c/thrds/wt/ts/specs/`) with the case and a repro (a `fakeChannel` test is ideal); the thrds session fixes it and pushes a new `ts-dist` SHA to bump to. A small local workaround meanwhile is fine; list it in this spec so it gets removed later.

## Progress

- **Step 0** — baseline committed.
- **Step 1** — pinned `github:Open-Athena/thrds#9d82618` (`ts-dist` = `0.2.0-dist.627e24b`, 2026-12-28).
  - Repinned to `#a4ea0b2` (`0.2.0-dist.1dea235`, 2026-12-28): no API changes for slinky; `react` (an optional peer) is no longer installed.
  - Repinned to `#38a75c9` (`0.2.0-dist.d919465`, 2026-12-28) for `uploadFiles` (several files in one message, streamed), which replaced slinky's own `uploadBytes` + `files.completeUploadExternal`. Its `UploadLengthError` is typed as exported but missing from the JS, so `attempt` matches it by name.
  - Repinned to `#b200115` (`0.2.0-dist.71d8b39`, 2026-12-28): `UploadLengthError` is exported at runtime (`attempt` uses `instanceof` again), and an upload stream function's own error is rethrown as-is, not retried as a `transport_error`; `fetchMedia`'s re-fetch throws a `SourceError` that `attempt` reports as a failure.
- **Step 2** — done, with these departures from the plan above (the toolkit gaps it worked around are fixed):
  - One bot client, not `bot` + `botUnfurl`: unfurls are per message (`Msg.unfurl`). `clients(env)` sets `stamp: false` client-wide, so no slinky post carries `thrds` metadata.
  - The move re-post passes `unfurl: {}`, which sends no unfurl flags: Slack's defaults, as before. The "Unfurls" risk below doesn't apply.
  - The handlers moved from `index.ts` to `src/handlers.ts` (so tests can import them), with `Env` in `src/env.ts` and `clients` / `attempt` / `logged` in `src/clients.ts`. `index.ts` is the entry point only.
  - Best-effort calls (sanitize edit/reply, enrich, status DMs, `views.open`) now log failures via `logged`, rather than dropping them silently.
  - `vitest.config.ts` limits tests to `test/`.
- **Step 3** — done. `senderFor(author, {imageSize: '72', includeDeleted: true})` keeps today's 72px photo and still names deactivated authors (the plan above expected them to lose their name); it now falls back to the handle when there's no display or real name. `openView` uses `{retries: 0, timeoutMs: 2500}` to fit the 3 s trigger. Glue tests cover a deactivated author and the nudge DM.
- **Step 4** — done. `receiver(env, waitUntil, {fetch, nowS})` in `handlers.ts` builds the `slackHandler`; `index.ts` keeps only the `GET` health reply. The empty-secret guard is gone: the toolkit answers `401 invalid request (missing_secret)` (gap 7). `respond` goes through `Clients.say`, so tests capture it. `META_MAX` gave way to `fitsPrivateMetadata` and the modals use `encodePrivateMetadata`. `src/slack.ts` is deleted. `test/receiver.test.ts` signs requests at a fixed `nowS` and asserts the exact `{status, body, calls, said}`; the shared recording fake is `test/fake.ts`. Smoke-tested under `wrangler dev` (GET, challenge, bad signature, a bot message).
- **Step 5** — done. `permalinkToRef` / `permalinkThread` wrap `parsePermalink`, `textPermalinks` maps `permalinksIn`, and `withoutPermalinks` is the toolkit's (re-exported). The old exact-output tests pass unchanged. New cases: trailing `.` / `)`, a non-Slack host (`null`, a change), an Enterprise Grid host, and `&amp;` before `cid`.
- **Step 6** — README "Develop" updated. Left: the live verify on HCCS (needs a deploy), then move this spec to `specs/done/`.

