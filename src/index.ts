// slinky — a Cloudflare Worker on the Slack Events API (+ interactivity). Behaviors share one
// pipeline and one set of owner/loop guards:
//   (A) sanitize — strip tracking params from channel messages, in place (owner, user token)
//       and/or as a `(sans tracking: …)` reply (anyone, bot token), per SANITIZE_MODE.
//   (B) enrich   — reply in-thread with a better-unfurling mirror link for poorly-embedding
//       sites (Instagram/X/TikTok/Reddit), bot token.
//   (C) nudge    — an authorized nudger reacts NUDGE_EMOJI on a stray in-channel reply →
//       slinky DMs the author a friendly "reply in a thread" how-to.
//   (D) move     — re-post a stray top-level message into a thread as its original author
//       (customized sender) and delete the original.
//   (E) strip    — remove link-preview cards from one of your own messages (user token).
// D and E run from a message shortcut (⋯ menu → a modal), or from a DM to slinky with the
// message's link pasted in (see command.ts). A DM move is previewed + 👍-gated; the modal is
// the shortcut's confirmation.
//
// Loop-safe: passive paths skip retries, subtypes and bot_id (so our own edits/replies/
// previews never re-fire); sanitizeText is idempotent; commands are owner-gated.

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
  META_MAX,
  MOVE_SHORTCUT,
  MOVE_VIEW,
  STRIP_SHORTCUT,
  STRIP_VIEW,
  moveModal,
  stripModal,
  type ModalMeta,
} from './modals';
import { verifySlackSignature, slackApi, type SlackResponse } from './slack';
import { buildNudge, nudgers } from './nudge';

export type SanitizeMode = 'edit' | 'reply' | 'both';

export interface Env {
  SLACK_SIGNING_SECRET: string; // secret — verify incoming events
  SLACK_USER_TOKEN: string;     // secret — xoxp, edits as you / deletes as admin
  SLACK_BOT_TOKEN?: string;     // secret — xoxb, replies / previews / nudge DMs / move re-posts
  OWNER_USER_ID: string;        // var    — the app owner's Slack user id (Uxxxx)
  SANITIZE_MODE?: string;       // var    — edit | reply | both (default: both)
  REPLY_PREFIX?: string;        // var    — sanitize-reply prefix (default: "sans tracking: ")
  REPLY_UNFURL?: string;        // var    — "true" to let the sanitize reply unfurl
  ENRICH_HOSTS?: string;        // var    — comma-separated hosts to enrich
  PREVIEW_BEFORE_SEND?: string; // var    — "false" to run a DM move immediately (no 👍 gate)
  PREVIEW_TTL_SEC?: string;     // var    — pending-preview TTL in seconds (default 3600)
  NUDGE_EMOJI?: string;         // var    — reaction shortcode that triggers a thread nudge
  NUDGERS?: string;             // var    — comma-sep user ids allowed to nudge (default: owner)
  NUDGE_TEXT?: string;          // var    — override the nudge DM body ({author} interpolated)
  NUDGE_IMAGE_URLS?: string;    // var    — comma-sep screenshot URLs for the nudge DM
  PENDING?: KVNamespace;        // kv     — pending move previews (ts → action)
}

interface SlackEvent {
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

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method !== 'POST') return new Response('slinky\n', { status: 200 });

    const body = await req.text();
    if (!(await verifySlackSignature(req.headers, body, env.SLACK_SIGNING_SECRET))) {
      return new Response('bad signature', { status: 401 });
    }

    // Interactivity (shortcuts, modal submissions) arrives form-encoded as `payload=<json>`.
    if ((req.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) {
      const raw = new URLSearchParams(body).get('payload');
      if (!raw) return new Response('', { status: 200 });
      return handleInteraction(JSON.parse(raw) as Interaction, env, ctx);
    }

    const payload = JSON.parse(body) as {
      type?: string;
      challenge?: string;
      event?: SlackEvent;
    };

    // One-time Request-URL handshake when you configure event subscriptions.
    if (payload.type === 'url_verification') {
      return Response.json({ challenge: payload.challenge });
    }
    // A slow ack makes Slack retry (dup work); the idempotent guards make a retry harmless,
    // but short-circuit anyway.
    if (req.headers.get('x-slack-retry-num')) return new Response('ok', { status: 200 });

    if (payload.type === 'event_callback' && payload.event) {
      ctx.waitUntil(handleEvent(payload.event, env));
    }
    return new Response('ok', { status: 200 });
  },
};

async function handleEvent(event: SlackEvent, env: Env): Promise<void> {
  if (event.type === 'reaction_added') return handleReaction(event, env);
  if (event.type !== 'message') return;

  // A DM to slinky from the owner is a command. Slack attaches the unfurl of a pasted link
  // asynchronously, as a `message_changed`, so a command may only become runnable then.
  if (event.channel_type === 'im') {
    if (event.user === env.OWNER_USER_ID && !event.bot_id && !event.subtype) {
      return handleCommand(event, undefined, env);
    }
    const msg = event.message;
    if (event.subtype === 'message_changed' && msg && msg.user === env.OWNER_USER_ID && !msg.bot_id) {
      return handleCommand({ ...msg, channel: event.channel }, event.previous_message, env);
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
      await slackApi('chat.update', env.SLACK_USER_TOKEN, { channel, ts, text: cleaned });
    }
    const shouldReply = mode === 'reply' || (mode === 'both' && !isOwner);
    if (shouldReply && env.SLACK_BOT_TOKEN) {
      const replyBody = buildSanitizeReply(env.REPLY_PREFIX ?? 'sans tracking: ', changed);
      if (replyBody) {
        const unfurl = env.REPLY_UNFURL === 'true';
        await slackApi('chat.postMessage', env.SLACK_BOT_TOKEN, {
          channel, thread_ts: ts, text: replyBody, unfurl_links: unfurl, unfurl_media: unfurl,
        });
      }
    }
  }

  // (B) Enrich a poorly-embedding link (from anyone) as a threaded bot reply.
  if (env.SLACK_BOT_TOKEN && env.ENRICH_HOSTS) {
    const hosts = env.ENRICH_HOSTS.split(',').map((s) => s.trim()).filter(Boolean);
    const preview = betterPreviewUrl(text, hosts);
    if (preview) {
      await slackApi('chat.postMessage', env.SLACK_BOT_TOKEN, {
        channel, thread_ts: ts, text: `Better preview: ${preview}`, unfurl_links: true,
      });
    }
  }
}

// Run a DM command exactly once: when it first becomes runnable — on the DM itself, or on the
// `message_changed` that attaches the missing unfurl (`prev` = the DM before that change).
async function handleCommand(msg: SlackEvent, prev: SlackEvent | undefined, env: Env): Promise<void> {
  const dmChannel = msg.channel!;
  const cmd = parseCommand(msg);
  if ('error' in cmd) {
    if (!prev) await dm(dmChannel, `⚠️ ${cmd.error}`, env);
    return;
  }
  if (!commandReady(cmd)) return;
  if (prev && commandReady(parseCommand(prev))) return; // already ran on an earlier version

  if (cmd.op === 'strip') {
    return dm(dmChannel, await strip(cmd.source, cmd.spec, env), env);
  }
  await previewOrSend({
    op: 'move',
    source: cmd.source.ref,
    target: cmd.target,
    authorId: cmd.source.authorId!,
    text: cmd.source.text!,
    ...(cmd.source.blocks ? { blocks: cmd.source.blocks } : {}),
  }, dmChannel, env);
}

// (E) Remove link-preview cards from the owner's message (user token); returns a status line.
//
// chat.update replaces the attachments you pass and keeps them if you omit them. It must also
// re-send the message's content: its blocks if it has any — Slack then derives the text from
// them, as for a message typed in a client — else its text. (Text alone makes Slack rebuild
// the blocks from plain text, losing formatting; an attachments-only update blanks the text.)
// A no-op update (same content) returns the current cards — the only way to read them with
// just `chat:write` — unless the caller already has them (a shortcut payload carries them).
async function strip(src: MessageInfo & { cards?: Card[] }, spec: StripSpec, env: Env): Promise<string> {
  if (src.authorId !== env.OWNER_USER_ID) return '⚠️ can only remove previews from your own messages';
  const { channel, ts } = src.ref;
  const content = { channel, ts, ...(src.blocks ? { blocks: src.blocks } : { text: src.text ?? '' }) };
  let cards = src.cards;
  if (!cards) {
    const read = await slackApi('chat.update', env.SLACK_USER_TOKEN, content);
    if (!read.ok) return `⚠️ ${read.error}`;
    cards = ((read.message as { attachments?: Card[] } | undefined)?.attachments) ?? [];
  }
  const sel = selectCards(cards, spec);
  if ('error' in sel) return `⚠️ ${sel.error}`;

  const res = await slackApi('chat.update', env.SLACK_USER_TOKEN, { ...content, attachments: sel.keep });
  if (!res.ok) return `⚠️ ${res.error}`;
  const names = sel.removed.map((c) => c.title || cardUrl(c) || 'untitled').join(', ');
  return `🧹 removed ${sel.removed.length} preview${sel.removed.length === 1 ? '' : 's'}: ${names}`;
}

// Preview in the DM and stash the action under the preview's ts (execute on 👍), or — when
// preview is off, or no bot token / KV to drive it — run immediately.
async function previewOrSend(action: PendingAction, dmChannel: string, env: Env): Promise<void> {
  const wantPreview = env.PREVIEW_BEFORE_SEND !== 'false';
  if (wantPreview && env.SLACK_BOT_TOKEN && env.PENDING) {
    const quoted = action.text ? action.text.split('\n').map((l) => `> ${l}`).join('\n') : '_(empty)_';
    const res = await slackApi('chat.postMessage', env.SLACK_BOT_TOKEN, {
      channel: dmChannel,
      text: `Move — 👍 to send, 👎 to cancel:\n${quoted}\n\n_${describeTarget(action)}_`,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (res.ok && typeof res.ts === 'string') {
      const ttl = Math.max(60, Number(env.PREVIEW_TTL_SEC ?? '3600') || 3600);
      await env.PENDING.put(`pending:${res.ts}`, JSON.stringify(action), { expirationTtl: ttl });
    } else {
      await dm(dmChannel, `⚠️ couldn't post preview: ${res.error ?? 'unknown error'}`, env);
    }
    return;
  }
  const res = await execute(action, env);
  await dm(dmChannel, res.ok ? '✅ moved' : `⚠️ ${res.error}`, env);
}

async function handleReaction(event: SlackEvent, env: Env): Promise<void> {
  // Thread nudge: an authorized nudger reacts with NUDGE_EMOJI on a message → DM its author.
  if (
    env.NUDGE_EMOJI &&
    event.reaction === env.NUDGE_EMOJI &&
    event.item?.type === 'message' &&
    event.item_user &&
    event.user &&
    nudgers(env.NUDGERS, env.OWNER_USER_ID).has(event.user)
  ) {
    return handleNudge(event, env);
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
    const res = await execute(JSON.parse(raw) as PendingAction, env);
    await dm(dmChannel, res.ok ? '✅ moved' : `⚠️ ${res.error}`, env);
  } else if (event.reaction === '-1' || event.reaction === 'thumbsdown') {
    await env.PENDING.delete(key);
    await dm(dmChannel, '🚫 cancelled', env);
  }
}

// Execute a move: re-post the original into the target thread as its author (bot token +
// customized sender), then delete the original (owner's admin user token). Only deletes on a
// successful re-post, to avoid losing the message if the post fails.
async function execute(action: PendingAction, env: Env): Promise<SlackResponse> {
  if (!env.SLACK_BOT_TOKEN) return { ok: false, error: 'move needs SLACK_BOT_TOKEN (customized sender)' };

  // Author identity for the customized sender (best-effort; falls back to a plain re-post).
  let username: string | undefined;
  let icon_url: string | undefined;
  if (action.authorId) {
    const info = await slackApi('users.info', env.SLACK_BOT_TOKEN, { user: action.authorId });
    const profile = (info.user as { profile?: Record<string, string> } | undefined)?.profile;
    username = profile?.display_name || profile?.real_name || undefined;
    icon_url = profile?.image_72 || profile?.image_192 || undefined;
  }

  const posted = await slackApi('chat.postMessage', env.SLACK_BOT_TOKEN, {
    channel: action.target.channel,
    thread_ts: action.target.thread_ts,
    text: action.text,
    blocks: action.blocks,
    username,
    icon_url,
  });
  if (!posted.ok) return { ok: false, error: `re-post failed: ${posted.error}` };

  const del = await slackApi('chat.delete', env.SLACK_USER_TOKEN, {
    channel: action.source.channel,
    ts: action.source.ts,
  });
  if (!del.ok) return { ok: false, error: `re-posted, but couldn't delete original: ${del.error}` };
  return { ok: true };
}

function describeTarget(action: PendingAction): string {
  const who = action.authorId ? `<@${action.authorId}>` : 'its author';
  return `re-post as ${who} into the thread in <#${action.target.channel}> and delete the original`;
}

// Message shortcuts (⋯ menu on a message) and the modals they open.
interface Interaction {
  type: string;
  callback_id?: string;
  trigger_id?: string;
  response_url?: string;
  user?: { id: string };
  channel?: { id: string };
  message?: { ts: string; user?: string; text?: string; blocks?: unknown[]; attachments?: Card[] };
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: { values: Record<string, Record<string, { selected_options?: { value: string }[]; value?: string }>> };
  };
}

async function handleInteraction(p: Interaction, env: Env, ctx: ExecutionContext): Promise<Response> {
  const ok = new Response('', { status: 200 });
  if (p.user?.id !== env.OWNER_USER_ID) {
    if (p.response_url) ctx.waitUntil(ephemeral(p.response_url, '⚠️ slinky only takes commands from its owner'));
    return ok;
  }

  if (p.type === 'message_action' && p.message && p.channel) {
    const m = p.message;
    const meta: ModalMeta = {
      ref: { channel: p.channel.id, ts: m.ts },
      ...(m.user ? { authorId: m.user } : {}),
      text: m.text ?? '',
      ...(m.blocks ? { blocks: m.blocks } : {}),
    };
    const say = (text: string) => (p.response_url ? ephemeral(p.response_url, text) : Promise.resolve());

    if (p.callback_id === STRIP_SHORTCUT) {
      const previews = previewCards(m.attachments);
      // One preview (or a message too big to carry into a modal): remove all, no questions.
      if (previews.length <= 1 || JSON.stringify(meta).length > META_MAX) {
        ctx.waitUntil(strip({ ...meta, cards: m.attachments ?? [] }, { all: true }, env).then(say));
        return ok;
      }
      await openModal(p.trigger_id!, stripModal(previews, meta), env);
      return ok;
    }
    if (p.callback_id === MOVE_SHORTCUT) {
      const small = JSON.stringify(meta).length <= META_MAX ? meta : { ...meta, blocks: undefined };
      if (JSON.stringify(small).length > META_MAX) {
        ctx.waitUntil(say('⚠️ that message is too long to move with the shortcut — paste its link into a DM to slinky instead'));
        return ok;
      }
      await openModal(p.trigger_id!, moveModal(small), env);
      return ok;
    }
    return ok;
  }

  if (p.type === 'view_submission' && p.view) {
    const meta = JSON.parse(p.view.private_metadata ?? '{}') as ModalMeta;
    const values = p.view.state?.values ?? {};
    const owner = env.OWNER_USER_ID;

    if (p.view.callback_id === STRIP_VIEW) {
      const chosen = (values.cards?.pick?.selected_options ?? []).map((o) => Number(o.value));
      if (chosen.length === 0) return Response.json({ response_action: 'errors', errors: { cards: 'pick at least one preview' } });
      ctx.waitUntil(strip(meta, { all: false, indices: chosen, terms: [] }, env).then((t) => dmUser(owner, { text: t }, env)));
      return ok;
    }
    if (p.view.callback_id === MOVE_VIEW) {
      const url = textPermalinks(values.dest?.link?.value ?? '')[0];
      const target = url ? permalinkThread(url) : null;
      if (!target) return Response.json({ response_action: 'errors', errors: { dest: 'paste a link to a message in the destination thread' } });
      const action: PendingAction = {
        op: 'move', source: meta.ref, target, authorId: meta.authorId ?? '', text: meta.text,
        ...(meta.blocks ? { blocks: meta.blocks } : {}),
      };
      ctx.waitUntil(execute(action, env).then((r) => dmUser(owner, { text: r.ok ? '✅ moved' : `⚠️ ${r.error}` }, env)));
      return ok;
    }
  }
  return ok;
}

async function openModal(triggerId: string, view: Record<string, unknown>, env: Env): Promise<void> {
  if (!env.SLACK_BOT_TOKEN) return;
  await slackApi('views.open', env.SLACK_BOT_TOKEN, { trigger_id: triggerId, view });
}

// Reply privately to the shortcut's user, in the conversation it was used in.
async function ephemeral(responseUrl: string, text: string): Promise<void> {
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', text }),
  });
}

// DM the reacted message's author a friendly thread-reply how-to (as the bot).
async function handleNudge(event: SlackEvent, env: Env): Promise<void> {
  if (!env.SLACK_BOT_TOKEN) return;
  const author = event.item_user!;
  const { channel, ts } = event.item!;
  let permalink: string | undefined;
  if (channel && ts) {
    const link = await slackApi('chat.getPermalink', env.SLACK_BOT_TOKEN, { channel, message_ts: ts });
    if (link.ok && typeof link.permalink === 'string') permalink = link.permalink;
  }
  const imageUrls = (env.NUDGE_IMAGE_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const { text, blocks } = buildNudge({ authorId: author, body: env.NUDGE_TEXT, permalink, imageUrls });
  await dmUser(author, { text, blocks }, env);
}

// Post a short status note back into the command DM (needs the bot token).
async function dm(channel: string, text: string, env: Env): Promise<void> {
  if (!env.SLACK_BOT_TOKEN) return;
  await slackApi('chat.postMessage', env.SLACK_BOT_TOKEN, {
    channel, text, unfurl_links: false, unfurl_media: false,
  });
}

// Open (or reuse) a DM with a user and post to it (needs the bot token + im:write).
async function dmUser(
  userId: string,
  msg: { text: string; blocks?: unknown[] },
  env: Env,
): Promise<void> {
  if (!env.SLACK_BOT_TOKEN) return;
  const opened = await slackApi('conversations.open', env.SLACK_BOT_TOKEN, { users: userId });
  const channel = (opened.channel as { id?: string } | undefined)?.id;
  if (!opened.ok || !channel) return;
  await slackApi('chat.postMessage', env.SLACK_BOT_TOKEN, {
    channel, text: msg.text, blocks: msg.blocks, unfurl_links: false, unfurl_media: false,
  });
}
