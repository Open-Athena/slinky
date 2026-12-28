// The Slack glue behind index.ts: one request's handler (`receiver`), and the event and
// interaction handlers it routes to, acting through `Clients`.

import { decodePrivateMetadata, fitsPrivateMetadata, type UploadFile, type UploadStream } from '@open-athena/thrds';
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
  RUN_SHORTCUT,
  MOVE_VIEW,
  STRIP_SHORTCUT,
  STRIP_VIEW,
  moveModal,
  stripModal,
  type ModalMeta,
} from './modals';
import { buildNudge, nudgers } from './nudge';
import {
  fxMedia,
  vxMedia,
  instagramEmbedMedia,
  instagramShortcode,
  uploadComment,
  videoPosts,
  type PostMedia,
  type VideoPost,
} from './video';
import { attempt, clients, logged, SourceError, type Clients, type Outcome } from './clients';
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
  thread_ts?: string;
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
  options: { fetch?: typeof fetch; web?: typeof fetch; nowS?: () => number } = {},
): (req: Request) => Promise<Response> {
  const c = clients(env, { fetch: options.fetch, web: options.web });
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

  await processMessage({ ...(user ? { user } : {}), text, channel, ts, thread: event.thread_ts ?? ts }, env, c);
}

// A channel message for slinky's link handling, passively (its event) or on demand (`runOn`).
// Replies go into `thread`: the message's own thread, or its parent's for a thread reply.
export interface Target {
  user?: string;
  text: string;
  channel: string;
  ts: string;
  thread: string;
}

// What `processMessage` did. `posts` counts linked X / Instagram posts, `videos` / `images`
// the files uploaded from them; `errors` are failed Slack calls (also logged).
export interface Processed {
  edited: boolean;
  noted: boolean;
  posts: number;
  videos: number;
  images: number;
  enriched: boolean;
  errors: string[];
}

// Sanitize, video, enrich, in that order:
//   (A) sanitize tracking params: edit the owner's own message in place, and/or note the clean
//       URLs in a reply (posted after any video upload, which carries the note instead);
//   (B) upload linked posts' videos / photos, the sanitize note in the first one's comment.
//       Their comments carry the posts' text, so they need no enrich reply as well;
//   (C) enrich a poorly-embedding link with a mirror-link reply.
export async function processMessage(m: Target, env: Env, c: Clients): Promise<Processed> {
  const r: Processed = { edited: false, noted: false, posts: 0, videos: 0, images: 0, enriched: false, errors: [] };
  const step = async (what: string, f: () => Promise<unknown>): Promise<boolean> => {
    const res = await attempt(f);
    if (res.ok) return true;
    console.error(`slinky: ${what} failed: ${res.error}`);
    r.errors.push(`${what}: ${res.error}`);
    return false;
  };
  const { text, channel, ts, thread } = m;

  const mode = (env.SANITIZE_MODE || 'both') as SanitizeMode;
  const { text: cleaned, changed } = sanitizeDetailed(text);
  let note: string | null = null;
  if (changed.length > 0) {
    const isOwner = m.user === env.OWNER_USER_ID;
    if ((mode === 'edit' || mode === 'both') && isOwner) {
      r.edited = await step('sanitize edit', () => c.user.api('chat.update', { channel, ts, text: cleaned }));
    }
    const shouldReply = mode === 'reply' || (mode === 'both' && !isOwner);
    if (shouldReply) note = buildSanitizeReply(env.REPLY_PREFIX ?? 'sans tracking: ', changed);
  }

  await replyWithMedia(m, env, c, note, r, step);
  const uploaded = r.videos + r.images;
  const { bot } = c;
  if (note && uploaded === 0 && bot) {
    const unfurl = env.REPLY_UNFURL === 'true';
    r.noted = await step('sanitize reply', () => bot.in(channel).post({ text: note, unfurl }, thread));
  }
  if (uploaded > 0) return r;

  if (bot && env.ENRICH_HOSTS) {
    const hosts = env.ENRICH_HOSTS.split(',').map((s) => s.trim()).filter(Boolean);
    const preview = betterPreviewUrl(text, hosts);
    if (preview) {
      r.enriched = await step('enrich', () => bot.in(channel).post({ text: `Better preview: ${preview}`, unfurl: { links: true } }, thread));
    }
  }
  return r;
}

// On demand (the ⋯ "Fetch video / clean link" shortcut, or someone else's message pasted into
// a DM): `processMessage`, joining the channel first if it's public and slinky isn't in it
// (private channels need an invite). Returns a status line for the owner.
export async function runOn(m: Target, env: Env, c: Clients): Promise<string> {
  const { bot } = c;
  if (!bot) return '⚠️ needs SLACK_BOT_TOKEN';
  const join = await attempt(() => bot.api('conversations.join', { channel: m.channel }));
  const joined = join.ok && join.value.warning !== 'already_in_channel';
  const r = await processMessage(m, env, c);
  return runStatus(m.channel, r, joined, join.ok ? undefined : join.error);
}

export function runStatus(channel: string, r: Processed, joined: boolean, joinError?: string): string {
  const s = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const lines = [
    joined ? `👋 joined <#${channel}>` : '',
    r.edited ? '✏️ removed tracking params from your message' : '',
    r.videos + r.images > 0 ? `🎬 uploaded ${[r.videos ? s(r.videos, 'video') : '', r.images ? s(r.images, 'photo') : ''].filter(Boolean).join(', ')}` : '',
    r.noted ? '🧹 replied with the clean URL' : '',
    r.enriched ? '🔗 replied with a better-preview link' : '',
    r.posts > 0 && r.videos + r.images === 0 ? `🤷 no video or photo I could get from the linked ${r.posts === 1 ? 'post' : 'posts'}` : '',
    r.errors.length > 0
      ? `⚠️ ${r.errors.join('; ')}${joinError ? ` (couldn't join <#${channel}>: ${joinError}; if it's private, \`/invite @Slinky\` there)` : ''}`
      : '',
  ].filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : '🤷 nothing to do: no tracking params, videos, or links to enrich';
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
    const { ref, text, authorId, threadTs } = cmd.source;
    // Someone else's message: strip can't touch it, so run slinky's link handling on it.
    if (authorId !== env.OWNER_USER_ID) {
      const status = await runOn({ user: authorId, text: text ?? '', channel: ref.channel, ts: ref.ts, thread: threadTs ?? ref.ts }, env, c);
      return dm(dmChannel, status, c);
    }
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
    if (p.callback_id === RUN_SHORTCUT) {
      const target = { ...(m.user ? { user: m.user } : {}), text: m.text ?? '', channel: p.channel.id, ts: m.ts, thread: m.thread_ts ?? m.ts };
      ctx.waitUntil(runOn(target, env, c).then(say));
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

// Media replies (specs/video-replies.md): for each linked post, one reply in the message's
// thread with its videos / photos (up to MAX_FILES per message) and its author and text as
// the comment; the message's first reply also carries the sanitize `note`, if any. While it
// works, slinky reacts to the message with WORKING_EMOJI. Best-effort: a post whose media
// can't be had is logged and skipped. Counts posts and uploads into `r`; a failed upload is a
// `step` error.
const MAX_FILES = 4;
const UA = 'Mozilla/5.0 (compatible; slinky/0.1)';
// Per request, for the uploads: a streamed file's POST lasts as long as its download.
const UPLOAD_TIMEOUT_MS = 25_000;

async function replyWithMedia(
  m: Target,
  env: Env,
  c: Clients,
  note: string | null,
  r: Processed,
  step: (what: string, f: () => Promise<unknown>) => Promise<boolean>,
): Promise<void> {
  const { bot } = c;
  const hosts = (env.MEDIA_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!bot || hosts.length === 0) return;
  const posts = videoPosts(m.text, hosts);
  r.posts = posts.length;
  if (posts.length === 0) return;
  const maxBytes = (Number(env.MEDIA_MAX_MB) || 25) * 1024 * 1024;
  const emoji = env.WORKING_EMOJI;
  const reaction = { channel: m.channel, timestamp: m.ts, name: emoji };
  const reacted = emoji ? (await attempt(() => bot.api('reactions.add', reaction))).ok : false;
  try {
    for (const post of posts) {
      if (r.videos + r.images >= MAX_FILES) return;
      let found: { name: string; post: PostMedia } | null;
      try {
        found = await postMedia(post, c);
      } catch (e) {
        console.error('slinky: media lookup failed:', post, e);
        continue;
      }
      if (!found || found.post.media.length === 0) continue;
      const { name, post: { author, media } } = found;
      const files: UploadFile[] = [];
      let videos = 0;
      for (const [i, { url }] of media.entries()) {
        if (r.videos + r.images + files.length >= MAX_FILES) break;
        let got: { data: Uint8Array | UploadStream; type: string } | null;
        try {
          got = await fetchMedia(url, c, maxBytes);
        } catch (e) {
          console.error('slinky: download failed:', url, e);
          continue;
        }
        if (!got) continue;
        const file = `${media.length > 1 ? `${name}-${i + 1}` : name}.${extension(got.type)}`;
        files.push({ name: file, data: got.data, ...(author ? { title: `@${author}` } : {}) });
        if (got.type.startsWith('video/')) videos++;
      }
      if (files.length === 0) continue;
      const comment = [uploadComment(found.post), r.videos + r.images === 0 ? note ?? '' : ''].filter(Boolean).join('\n');
      const done = await step(`uploading ${name}`, () => bot.with({ timeoutMs: UPLOAD_TIMEOUT_MS }).uploadFiles(files, {
        channel: m.channel, threadTs: m.thread, ...(comment ? { initialComment: comment } : {}),
      }));
      if (done) {
        r.videos += videos;
        r.images += files.length - videos;
      }
    }
  } finally {
    if (reacted) await logged('reactions.remove', bot.api('reactions.remove', reaction));
  }
}

const EXTENSIONS: Record<string, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const extension = (type: string) => EXTENSIONS[type.split(';')[0].trim()] ?? type.split('/')[1]?.split(';')[0] ?? 'bin';

// A post's media from its source, named for the upload (`x-<id>`, `instagram-<shortcode>`).
// Null when there's nothing to upload (logged when the source failed).
async function postMedia(post: VideoPost, c: Clients): Promise<{ name: string; post: PostMedia } | null> {
  const get = (url: string, init: RequestInit = {}) => c.web(url, { ...init, headers: { 'user-agent': UA } });
  if (post.platform === 'x') {
    // fxtwitter, else vxtwitter: each sometimes answers a Worker with a Cloudflare block page.
    const sources = [
      { name: 'fxtwitter', url: `https://api.fxtwitter.com/2/status/${post.id}`, parse: fxMedia },
      { name: 'vxtwitter', url: `https://api.vxtwitter.com/i/status/${post.id}`, parse: vxMedia },
    ];
    for (const { name, url, parse } of sources) {
      const res = await get(url);
      const body = await res.text();
      let found: PostMedia | null = null;
      try {
        found = res.ok ? parse(JSON.parse(body)) : null;
      } catch {
        // not JSON: a challenge page served with 200
      }
      if (found) return { name: `x-${post.id}`, post: found };
      console.error(`slinky: ${name} ${res.status} for ${post.id}: ${body.slice(0, 120).replace(/\s+/g, ' ')}`);
    }
    return null;
  }
  let shortcode: string | null;
  if (post.platform === 'instagram-share') {
    const res = await get(post.url, { redirect: 'manual' });
    shortcode = instagramShortcode(res.headers.get('location') ?? '');
    if (!shortcode) return console.error(`slinky: instagram share link ${post.url} → ${res.status}, no post`), null;
  } else {
    shortcode = post.shortcode;
  }
  const res = await get(`https://www.instagram.com/p/${shortcode}/embed/captioned/`);
  const found = res.ok ? instagramEmbedMedia(await res.text()) : null;
  if (found) return { name: `instagram-${shortcode}`, post: found };
  // No post data (a login wall, or a blocked IP): try the InstaFix mirror, which redirects to
  // the MP4 (or, for a reel it can't play, to its cover image).
  console.error(`slinky: instagram embed ${res.status} for ${shortcode}, no post data; trying the mirror`);
  return { name: `instagram-${shortcode}`, post: { author: '', text: '', media: [{ kind: 'video', url: `https://eeinstagram.com/videos/${shortcode}/1` }] } };
}

// A video or image to upload, and its type; null if it's neither, or is over `maxBytes`
// (logged). With a `Content-Length` it's streamed: this GET only checks the type and size, and
// each upload attempt fetches it again, so only one download is open at a time (a Worker
// invocation has 6 connections) and a failed POST can be retried. Without one it's read into
// memory here, up to `maxBytes`.
async function fetchMedia(url: string, c: Clients, maxBytes: number): Promise<{ data: Uint8Array | UploadStream; type: string } | null> {
  const get = () => c.web(url, { headers: { 'user-agent': UA } });
  const res = await get();
  const type = res.headers.get('content-type') ?? '';
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (!res.ok || !/^(video|image)\//.test(type) || declared > maxBytes || !res.body) {
    await res.body?.cancel();
    console.error(`slinky: skipping ${url}: ${res.status} ${type} ${declared} bytes`);
    return null;
  }
  if (Number.isSafeInteger(declared)) {
    await res.body.cancel();
    // Its own failures aren't retried (thrds rethrows them): the same URL answered a moment ago.
    const stream = async () => {
      const again = await get().catch((e: unknown) => {
        throw new SourceError(`refetching ${url}: ${e instanceof Error ? e.message : e}`, { cause: e });
      });
      if (!again.ok || !again.body) {
        await again.body?.cancel();
        throw new SourceError(`refetching ${url}: ${again.status}`);
      }
      return again.body;
    };
    return { data: { stream, length: declared }, type };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      console.error(`slinky: skipping ${url}: over ${maxBytes} bytes`);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { data: bytes, type };
}
