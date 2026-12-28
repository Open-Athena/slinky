// The Slack glue behind index.ts: one request's handler (`receiver`), and the event and
// interaction handlers it routes to, acting through `Clients`.

import { decodePrivateMetadata, fitsPrivateMetadata } from '@open-athena/thrds';
import {
  isMessageAction,
  isViewSubmission,
  slackHandler,
  viewErrors,
  viewValues,
  type HandlerContext,
  type HandlerReply,
  type Interaction,
} from '@open-athena/thrds/receiver';
import { sanitizeDetailed, buildSanitizeReply } from './sanitize';
import { betterPreviewUrl } from './enrich';
import {
  cardUrl,
  commandReady,
  parseCommand,
  permalinkThread,
  previewCards,
  selectCards,
  textPermalinks,
  type Card,
  type MessageInfo,
  type PendingAction,
  type StripSpec,
} from './command';
import {
  MOVE_SHORTCUT,
  MOVE_VIEW,
  STRIP_SHORTCUT,
  STRIP_VIEW,
  moveModal,
  stripModal,
  type ModalMeta,
} from './modals';
import { buildNudge, nudgers } from './nudge';
import { attempt, clients, logged, type Clients, type Outcome } from './clients';
import type { Env, SanitizeMode } from './env';

export interface SlackEvent {
  type?: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  text?: string;
  channel?: string;
  channel_type?: string;
  ts?: string;
  blocks?: unknown[];
  attachments?: Card[];
  // message_changed:
  message?: SlackEvent;
  previous_message?: SlackEvent;
  // reaction_added:
  reaction?: string;
  item?: { type?: string; channel?: string; ts?: string };
  item_user?: string; // author of the message that was reacted to
}

// Handle one Slack request (events and interactivity share the URL). `slackHandler` verifies
// the signature, answers `url_verification`, drops Slack's event retries, acks events and runs
// them via `waitUntil`. `fetch` and `nowS` are test seams.
export function receiver(
  env: Env,
  waitUntil: (p: Promise<unknown>) => void,
  options: { fetch?: typeof fetch; nowS?: () => number } = {},
): (req: Request) => Promise<Response> {
  const c = clients(env, { fetch: options.fetch });
  return slackHandler({
    signingSecret: env.SLACK_SIGNING_SECRET,
    waitUntil,
    ...(options.nowS ? { nowS: options.nowS } : {}),
    onEvent: ({ event }) => handleEvent(event as SlackEvent, env, c),
    onInteraction: (p, ctx) => handleInteraction(p, env, c, ctx),
  });
}

export async function handleEvent(event: SlackEvent, env: Env, c: Clients): Promise<void> {
  if (event.type === 'reaction_added') return handleReaction(event, env, c);
  if (event.type !== 'message') return;

  // A DM to slinky from the owner is a command. Slack attaches the unfurl of a pasted link
  // asynchronously, as a `message_changed`, so a command may only become runnable then.
  if (event.channel_type === 'im') {
    if (event.user === env.OWNER_USER_ID && !event.bot_id && !event.subtype) {
      return handleCommand(event, undefined, env, c);
    }
    const msg = event.message;
    if (event.subtype === 'message_changed' && msg && msg.user === env.OWNER_USER_ID && !msg.bot_id) {
      return handleCommand({ ...msg, channel: event.channel }, event.previous_message, env, c);
    }
  }

  // Passive channel paths: subtype = edits/deletes/joins/bot posts; bot_id = any bot → skip.
  if (event.subtype || event.bot_id) return;
  const { user, text, channel, ts } = event;
  if (!text || !channel || !ts) return;

  // (A) Sanitize tracking params.
  const mode = (env.SANITIZE_MODE || 'both') as SanitizeMode;
  const { text: cleaned, changed } = sanitizeDetailed(text);
  if (changed.length > 0) {
    const isOwner = user === env.OWNER_USER_ID;
    if ((mode === 'edit' || mode === 'both') && isOwner) {
      await logged('sanitize edit', c.user.api('chat.update', { channel, ts, text: cleaned }));
    }
    const shouldReply = mode === 'reply' || (mode === 'both' && !isOwner);
    if (shouldReply && c.bot) {
      const replyBody = buildSanitizeReply(env.REPLY_PREFIX ?? 'sans tracking: ', changed);
      if (replyBody) {
        const unfurl = env.REPLY_UNFURL === 'true';
        await logged('sanitize reply', c.bot.in(channel).post({ text: replyBody, unfurl }, ts));
      }
    }
  }

  // (B) Enrich a poorly-embedding link (from anyone) as a threaded bot reply.
  if (c.bot && env.ENRICH_HOSTS) {
    const hosts = env.ENRICH_HOSTS.split(',').map((s) => s.trim()).filter(Boolean);
    const preview = betterPreviewUrl(text, hosts);
    if (preview) {
      await logged('enrich', c.bot.in(channel).post({ text: `Better preview: ${preview}`, unfurl: { links: true } }, ts));
    }
  }
}

// Run a DM command exactly once: when it first becomes runnable — on the DM itself, or on the
// `message_changed` that attaches the missing unfurl (`prev` = the DM before that change).
async function handleCommand(msg: SlackEvent, prev: SlackEvent | undefined, env: Env, c: Clients): Promise<void> {
  const dmChannel = msg.channel!;
  const cmd = parseCommand(msg);
  if ('error' in cmd) {
    if (!prev) await dm(dmChannel, `⚠️ ${cmd.error}`, c);
    return;
  }
  if (!commandReady(cmd)) return;
  if (prev && commandReady(parseCommand(prev))) return; // already ran on an earlier version

  if (cmd.op === 'strip') {
    return dm(dmChannel, await strip(cmd.source, cmd.spec, env, c), c);
  }
  await previewOrSend({
    op: 'move',
    source: cmd.source.ref,
    target: cmd.target,
    authorId: cmd.source.authorId!,
    text: cmd.source.text!,
    ...(cmd.source.blocks ? { blocks: cmd.source.blocks } : {}),
  }, dmChannel, env, c);
}

// (E) Remove link-preview cards from the owner's message (user token); returns a status line.
//
// chat.update replaces the attachments you pass and keeps them if you omit them. It must also
// re-send the message's content: its blocks if it has any — Slack then derives the text from
// them, as for a message typed in a client — else its text. (Text alone makes Slack rebuild
// the blocks from plain text, losing formatting; an attachments-only update blanks the text.)
// A no-op update (same content) returns the current cards — the only way to read them with
// just `chat:write` — unless the caller already has them (a shortcut payload carries them).
// Both updates go through `api`: `SlackClient#edit` doesn't return Slack's `message`.
export async function strip(src: MessageInfo & { cards?: Card[] }, spec: StripSpec, env: Env, c: Clients): Promise<string> {
  if (src.authorId !== env.OWNER_USER_ID) return '⚠️ can only remove previews from your own messages';
  const { channel, ts } = src.ref;
  const content = { channel, ts, ...(src.blocks ? { blocks: src.blocks } : { text: src.text ?? '' }) };
  let cards = src.cards;
  if (!cards) {
    const read = await attempt(() => c.user.api('chat.update', content));
    if (!read.ok) return `⚠️ ${read.error}`;
    cards = ((read.value.message as { attachments?: Card[] } | undefined)?.attachments) ?? [];
  }
  const sel = selectCards(cards, spec);
  if ('error' in sel) return `⚠️ ${sel.error}`;

  const res = await attempt(() => c.user.api('chat.update', { ...content, attachments: sel.keep }));
  if (!res.ok) return `⚠️ ${res.error}`;
  const names = sel.removed.map((card) => card.title || cardUrl(card) || 'untitled').join(', ');
  return `🧹 removed ${sel.removed.length} preview${sel.removed.length === 1 ? '' : 's'}: ${names}`;
}

// Preview in the DM and stash the action under the preview's ts (execute on 👍), or — when
// preview is off, or no bot token / KV to drive it — run immediately.
async function previewOrSend(action: PendingAction, dmChannel: string, env: Env, c: Clients): Promise<void> {
  const wantPreview = env.PREVIEW_BEFORE_SEND !== 'false';
  const { bot } = c;
  if (wantPreview && bot && env.PENDING) {
    const quoted = action.text ? action.text.split('\n').map((l) => `> ${l}`).join('\n') : '_(empty)_';
    const text = `Move — 👍 to send, 👎 to cancel:\n${quoted}\n\n_${describeTarget(action)}_`;
    const res = await attempt(() => bot.in(dmChannel).post(text));
    if (res.ok) {
      const ttl = Math.max(60, Number(env.PREVIEW_TTL_SEC ?? '3600') || 3600);
      await env.PENDING.put(`pending:${res.value.id}`, JSON.stringify(action), { expirationTtl: ttl });
    } else {
      await dm(dmChannel, `⚠️ couldn't post preview: ${res.error}`, c);
    }
    return;
  }
  const res = await execute(action, c);
  await dm(dmChannel, res.ok ? '✅ moved' : `⚠️ ${res.error}`, c);
}

async function handleReaction(event: SlackEvent, env: Env, c: Clients): Promise<void> {
  // Thread nudge: an authorized nudger reacts with NUDGE_EMOJI on a message → DM its author.
  if (
    env.NUDGE_EMOJI &&
    event.reaction === env.NUDGE_EMOJI &&
    event.item?.type === 'message' &&
    event.item_user &&
    event.user &&
    nudgers(env.NUDGERS, env.OWNER_USER_ID).has(event.user)
  ) {
    return handleNudge(event, env, c);
  }

  // Move preview confirm/cancel (owner only).
  if (event.user !== env.OWNER_USER_ID || !env.PENDING) return;
  if (!event.item || event.item.type !== 'message' || !event.item.ts) return;
  const key = `pending:${event.item.ts}`;
  const raw = await env.PENDING.get(key);
  if (!raw) return; // reaction on some other message — not one of our previews
  const dmChannel = event.item.channel!;
  if (event.reaction === '+1' || event.reaction === 'thumbsup') {
    await env.PENDING.delete(key);
    const res = await execute(JSON.parse(raw) as PendingAction, c);
    await dm(dmChannel, res.ok ? '✅ moved' : `⚠️ ${res.error}`, c);
  } else if (event.reaction === '-1' || event.reaction === 'thumbsdown') {
    await env.PENDING.delete(key);
    await dm(dmChannel, '🚫 cancelled', c);
  }
}

// Execute a move: re-post the original into the target thread as its author (bot token +
// customized sender), then delete the original (owner's admin user token). Only deletes on a
// successful re-post, to avoid losing the message if the post fails.
export async function execute(action: PendingAction, c: Clients): Promise<Outcome> {
  const { bot, user } = c;
  if (!bot) return { ok: false, error: 'move needs SLACK_BOT_TOKEN (customized sender)' };

  // Author identity for the customized sender: their display name (or real name, or handle)
  // and 72px photo, deactivated users included. Best-effort: a failed lookup re-posts plainly.
  const found = action.authorId
    ? await attempt(() => bot.senderFor(action.authorId, { imageSize: '72', includeDeleted: true }))
    : null;
  const sender = found?.ok ? found.value : null;

  // `unfurl: {}` sends no unfurl flags: Slack's defaults, as for the original.
  const posted = await attempt(() => bot.in(action.target.channel).post({
    text: action.text,
    ...(action.blocks ? { blocks: action.blocks } : {}),
    ...sender,
    unfurl: {},
  }, action.target.thread_ts));
  if (!posted.ok) return { ok: false, error: `re-post failed: ${posted.error}` };

  // `orphansOk`: the toolkit's replies check needs a history scope, which the user token lacks.
  const del = await attempt(() => user.in(action.source.channel).delete(action.source.ts, { orphansOk: true }));
  if (!del.ok) return { ok: false, error: `re-posted, but couldn't delete original: ${del.error}` };
  return { ok: true };
}

function describeTarget(action: PendingAction): string {
  const who = action.authorId ? `<@${action.authorId}>` : 'its author';
  return `re-post as ${who} into the thread in <#${action.target.channel}> and delete the original`;
}

// Message shortcuts (⋯ menu on a message) and the modals they open. Replies inline: a plain
// ack, a modal's field errors, or (after an awaited `views.open`) an ack within Slack's 3 s.
export async function handleInteraction(p: Interaction, env: Env, c: Clients, ctx: HandlerContext): Promise<HandlerReply> {
  if (p.user?.id !== env.OWNER_USER_ID) {
    if (p.response_url) ctx.waitUntil(c.say(p.response_url, '⚠️ slinky only takes commands from its owner'));
    return;
  }

  if (isMessageAction(p)) {
    const m = p.message;
    const cards = m.attachments as Card[] | undefined;
    const meta: ModalMeta = {
      ref: { channel: p.channel.id, ts: m.ts },
      ...(m.user ? { authorId: m.user } : {}),
      text: m.text ?? '',
      ...(m.blocks ? { blocks: m.blocks } : {}),
    };
    const say = (text: string) => c.say(p.response_url, text);

    if (p.callback_id === STRIP_SHORTCUT) {
      const previews = previewCards(cards);
      // One preview (or a message too big to carry into a modal): remove all, no questions.
      if (previews.length <= 1 || !fitsPrivateMetadata(meta)) {
        ctx.waitUntil(strip({ ...meta, cards: cards ?? [] }, { all: true }, env, c).then(say));
        return;
      }
      await openModal(p.trigger_id, stripModal(previews, meta), c);
      return;
    }
    if (p.callback_id === MOVE_SHORTCUT) {
      const small = fitsPrivateMetadata(meta) ? meta : { ...meta, blocks: undefined };
      if (!fitsPrivateMetadata(small)) {
        ctx.waitUntil(say('⚠️ that message is too long to move with the shortcut — paste its link into a DM to slinky instead'));
        return;
      }
      await openModal(p.trigger_id, moveModal(small), c);
    }
    return;
  }

  if (isViewSubmission(p)) {
    const meta = decodePrivateMetadata<ModalMeta>(p.view.private_metadata);
    if (!meta) return;
    const { pick, link } = viewValues<{ pick?: string[] | null; link?: string | null }>(p);
    const owner = env.OWNER_USER_ID;

    if (p.view.callback_id === STRIP_VIEW) {
      const chosen = (pick ?? []).map(Number);
      if (chosen.length === 0) return viewErrors({ cards: 'pick at least one preview' });
      ctx.waitUntil(strip(meta, { all: false, indices: chosen, terms: [] }, env, c).then((t) => dmUser(owner, { text: t }, c)));
      return;
    }
    if (p.view.callback_id === MOVE_VIEW) {
      const url = textPermalinks(link ?? '')[0];
      const target = url ? permalinkThread(url) : null;
      if (!target) return viewErrors({ dest: 'paste a link to a message in the destination thread' });
      const action: PendingAction = {
        op: 'move', source: meta.ref, target, authorId: meta.authorId ?? '', text: meta.text,
        ...(meta.blocks ? { blocks: meta.blocks } : {}),
      };
      ctx.waitUntil(execute(action, c).then((r) => dmUser(owner, { text: r.ok ? '✅ moved' : `⚠️ ${r.error}` }, c)));
    }
  }
}

async function openModal(triggerId: string, view: Record<string, unknown>, c: Clients): Promise<void> {
  if (!c.bot) return;
  // The trigger expires 3 s after the click, so no retries and a short timeout.
  await logged('views.open', c.bot.openView(triggerId, view, { retries: 0, timeoutMs: 2_500 }));
}

// DM the reacted message's author a friendly thread-reply how-to (as the bot).
async function handleNudge(event: SlackEvent, env: Env, c: Clients): Promise<void> {
  const { bot } = c;
  if (!bot) return;
  const author = event.item_user!;
  const { channel, ts } = event.item!;
  let permalink: string | undefined;
  if (channel && ts) {
    const link = await attempt(() => bot.in(channel).permalink(ts));
    if (link.ok) permalink = link.value;
  }
  const imageUrls = (env.NUDGE_IMAGE_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const { text, blocks } = buildNudge({ authorId: author, body: env.NUDGE_TEXT, permalink, imageUrls });
  await dmUser(author, { text, blocks }, c);
}

// Post a short status note back into the command DM (needs the bot token).
async function dm(channel: string, text: string, c: Clients): Promise<void> {
  if (!c.bot) return;
  await logged('DM', c.bot.in(channel).post(text));
}

// Open (or reuse) a DM with a user and post to it (needs the bot token + im:write).
async function dmUser(userId: string, msg: { text: string; blocks?: unknown[] }, c: Clients): Promise<void> {
  const { bot } = c;
  if (!bot) return;
  const opened = await attempt(() => bot.openDm(userId));
  if (!opened.ok) return console.error(`slinky: opening a DM with ${userId} failed: ${opened.error}`);
  await logged('DM', bot.in(opened.value).post({ text: msg.text, ...(msg.blocks ? { blocks: msg.blocks } : {}) }));
}
