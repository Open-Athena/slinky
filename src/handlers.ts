// The Slack glue behind index.ts: one request's handler (`receiver`), and the event and
// interaction handlers it routes to, acting through `Clients`.

import { decodePrivateMetadata, fitsPrivateMetadata, type UploadFile, type UploadStream } from '@open-athena/thrds';
import {
  isBlockActions,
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
import {
  POST_ACTION,
  SKIP_ACTION,
  cardBlocks,
  cardFallback,
  cardJobKey,
  cardKey,
  cardText,
  dmHint,
  hasReply,
  jobKey,
  parseBackfill,
  reactionDecision,
  type Job,
  type Reply,
  type Target,
} from './approval';
import { betterPreviewUrl } from './enrich';
import {
  attachedMessages,
  cardUrl,
  commandReady,
  parseCommand,
  permalinkThread,
  permalinkToRef,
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
  youtubePostMedia,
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
  // Anyone else's DM is a request (`handleDM`). A DM never takes the channel paths below.
  if (event.channel_type === 'im') {
    if (event.user === env.OWNER_USER_ID && !event.bot_id && !event.subtype) {
      return handleCommand(event, undefined, env, c);
    }
    const msg = event.message;
    if (event.subtype === 'message_changed' && msg && msg.user === env.OWNER_USER_ID && !msg.bot_id) {
      return handleCommand({ ...msg, channel: event.channel }, event.previous_message, env, c);
    }
    if (event.user && !event.bot_id && !event.subtype) return handleDM(event, env, c);
    return;
  }

  // Slinky's own approval card, just posted: make its preview, in this invocation of its own.
  if (env.APPROVAL_CHANNEL && event.channel === env.APPROVAL_CHANNEL && event.bot_id) {
    const key = cardJobKey(event.blocks);
    if (key && event.ts && (!event.subtype || event.subtype === 'bot_message')) return previewCard(key, event.ts, env, c);
    return;
  }

  // Passive channel paths: subtype = edits/deletes/joins/bot posts; bot_id = any bot → skip.
  if (event.subtype || event.bot_id) return;
  const { user, text, channel, ts } = event;
  if (!text || !channel || !ts) return;
  const target: Target = { ...(user ? { user } : {}), text, channel, ts, thread: event.thread_ts ?? ts };

  // @Slinky in a message is a request: handle the message itself without asking, and in a
  // thread reply, its thread's parent too.
  if (text.includes('<@') && (await mentionsMe(text, c))) {
    await processMessage(target, env, c, { direct: true });
    if (event.thread_ts && event.thread_ts !== ts && user) await request(channel, event.thread_ts, user, env, c);
    return;
  }
  await processMessage(target, env, c);
}

// Whether `text` mentions slinky's bot user (`auth.test`, once per isolate).
let botIdentity: Promise<{ userId: string; botId: string } | null> | null = null;
function me(c: Clients): Promise<{ userId: string; botId: string } | null> {
  const { bot } = c;
  if (!bot) return Promise.resolve(null);
  botIdentity ??= attempt(() => bot.api('auth.test', {})).then((r) => {
    if (!r.ok) {
      botIdentity = null;
      return null;
    }
    return { userId: String(r.value.user_id), botId: String(r.value.bot_id) };
  });
  return botIdentity;
}
export const forgetIdentity = () => { botIdentity = null; };

async function mentionsMe(text: string, c: Clients): Promise<boolean> {
  const id = await me(c);
  return !!id && text.includes(`<@${id.userId}>`);
}

export type { Target } from './approval';

// What `processMessage` did. `posts` counts linked X / Instagram posts, `videos` / `images`
// the files uploaded from them; `asked` is a card posted in the approval channel instead of a
// reply; `errors` are failed Slack calls (also logged).
export interface Processed {
  edited: boolean;
  noted: boolean;
  asked: boolean;
  posts: number;
  videos: number;
  images: number;
  enriched: boolean;
  errors: string[];
}

const processed = (): Processed => ({ edited: false, noted: false, asked: false, posts: 0, videos: 0, images: 0, enriched: false, errors: [] });

type Step = (what: string, f: () => Promise<unknown>) => Promise<boolean>;

// A `Step` that records a failed Slack call in `r.errors` (and logs it) instead of throwing.
function stepper(r: Processed): Step {
  return async (what, f) => {
    const res = await attempt(f);
    if (res.ok) return true;
    console.error(`slinky: ${what} failed: ${res.error}`);
    r.errors.push(`${what}: ${res.error}`);
    return false;
  };
}

// What slinky would do about a message: `edit` is the owner's own message with its tracking
// params stripped (in place); `reply` is what goes in its thread.
export function planReply(m: Target, env: Env): { edit: string | null; reply: Reply } {
  const mode = (env.SANITIZE_MODE || 'reply') as SanitizeMode;
  const { text: cleaned, changed } = sanitizeDetailed(m.text);
  const isOwner = m.user === env.OWNER_USER_ID;
  const edit = changed.length > 0 && (mode === 'edit' || mode === 'both') && isOwner ? cleaned : null;
  const shouldReply = mode === 'reply' || (mode === 'both' && !isOwner);
  const note = changed.length > 0 && shouldReply ? buildSanitizeReply(env.REPLY_PREFIX ?? 'sans tracking: ', changed) : null;
  const hosts = list(env.MEDIA_HOSTS);
  const posts = hosts.length > 0 ? videoPosts(m.text, hosts) : [];
  const enrichHosts = list(env.ENRICH_HOSTS);
  const enrich = enrichHosts.length > 0 ? betterPreviewUrl(m.text, enrichHosts) : null;
  return { edit, reply: { note, posts, enrich } };
}

const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

// Sanitize, video, enrich, in that order:
//   (A) sanitize tracking params: edit the owner's own message in place, and/or note the clean
//       URLs in a reply (posted after any video upload, which carries the note instead);
//   (B) upload linked posts' videos / photos, the sanitize note in the first one's comment.
//       Their comments carry the posts' text, so they need no enrich reply as well;
//   (C) enrich a poorly-embedding link with a mirror-link reply.
// With an approval channel, a reply to someone else's message is asked about there instead
// (`ask`); `direct` skips that, for what the owner asks for themselves.
export async function processMessage(m: Target, env: Env, c: Clients, options: { direct?: boolean } = {}): Promise<Processed> {
  const r = processed();
  const step = stepper(r);
  const { edit, reply } = planReply(m, env);
  if (edit !== null) {
    r.edited = await step('sanitize edit', () => c.user.api('chat.update', { channel: m.channel, ts: m.ts, text: edit }));
  }
  if (!hasReply(reply)) return r;
  if (!options.direct && needsApproval(m, env, c)) {
    r.asked = await ask(m, reply, env, c, step);
    return r;
  }
  await deliver(reply, { channel: m.channel, thread: m.thread }, { channel: m.channel, ts: m.ts }, env, c, r, step);
  if (env.PENDING && delivered(r)) await putJob(env.PENDING, jobKey(m.channel, m.ts), { target: m, reply, text: '', decided: 'posted' }, DONE_TTL);
  return r;
}

const delivered = (r: Processed): boolean => r.videos + r.images > 0 || r.noted || r.enriched;

// Post `reply` into `dest`'s thread: the linked posts' media (the note in the first one's
// comment), else the note, then (if nothing was uploaded) the enrich link. `workingOn` is the
// message to react to with WORKING_EMOJI while fetching media (none for a preview).
async function deliver(
  reply: Reply,
  dest: { channel: string; thread: string },
  workingOn: { channel: string; ts: string } | null,
  env: Env,
  c: Clients,
  r: Processed,
  step: Step,
): Promise<void> {
  const { bot } = c;
  if (!bot) return;
  await replyWithMedia(reply.posts, dest, workingOn, env, c, reply.note, r, step);
  if (r.videos + r.images > 0) return;
  if (reply.note) {
    const unfurl = env.REPLY_UNFURL === 'true';
    r.noted = await step('sanitize reply', () => bot.in(dest.channel).post({ text: reply.note!, unfurl }, dest.thread));
  }
  if (reply.enrich) {
    r.enriched = await step('enrich', () => bot.in(dest.channel).post({ text: `Better preview: ${reply.enrich}`, unfurl: { links: true } }, dest.thread));
  }
}

// --- Approval, requests, backfill (specs/approval-and-backfill.md) ---

const DONE_TTL = 30 * 86_400; // how long a decided job is remembered (so nothing is asked about twice)
const approvalTtl = (env: Env) => Math.max(60, Number(env.APPROVAL_TTL_SEC ?? '') || 7 * 86_400);

async function getJob(kv: KVNamespace, key: string): Promise<Job | null> {
  const raw = await kv.get(key);
  return raw ? (JSON.parse(raw) as Job) : null;
}
const putJob = (kv: KVNamespace, key: string, job: Job, ttl: number) => kv.put(key, JSON.stringify(job), { expirationTtl: ttl });

// Whether a reply to `m` waits for approval: there's an approval channel, and `m` is someone
// else's message in a channel that isn't exempt.
function needsApproval(m: Target, env: Env, c: Clients): boolean {
  return !!(env.APPROVAL_CHANNEL && env.PENDING && c.bot)
    && m.user !== env.OWNER_USER_ID
    && m.channel !== env.APPROVAL_CHANNEL
    && !list(env.AUTO_CHANNELS).includes(m.channel);
}

// Post a card asking whether to reply to `m` with `reply`, and keep the job under its key. The
// card unfurls the message's links, as they look in its channel. Its preview comes when the
// card's own `message` event arrives (`previewCard`). False if it was
// asked about (or decided) already, or the card couldn't be posted.
async function ask(m: Target, reply: Reply, env: Env, c: Clients, step: Step): Promise<boolean> {
  const kv = env.PENDING!;
  const bot = c.bot!;
  const admin = env.APPROVAL_CHANNEL!;
  const key = jobKey(m.channel, m.ts);
  if (await kv.get(key)) return false;
  const link = await attempt(() => bot.in(m.channel).permalink(m.ts));
  const text = cardText(m, reply, link.ok ? link.value : null);
  const ttl = approvalTtl(env);
  await putJob(kv, key, { target: m, reply, text }, ttl);
  let card: string | undefined;
  const ok = await step('approval card', async () => {
    card = (await bot.in(admin).post({ text: cardFallback(m), blocks: cardBlocks(text, key), unfurl: true })).id;
  });
  if (!ok || !card) {
    await kv.delete(key);
    return false;
  }
  await kv.put(cardKey(card), key, { expirationTtl: ttl });
  return true;
}

// A card was posted: put the reply it asks about in its thread, exactly as it would be posted.
// The job is written just before the card, so a read that misses it is retried once.
async function previewCard(key: string, cardTs: string, env: Env, c: Clients): Promise<void> {
  const kv = env.PENDING;
  if (!kv || !c.bot || !env.APPROVAL_CHANNEL) return;
  let job = await getJob(kv, key);
  if (!job) {
    await new Promise((r) => setTimeout(r, 1500));
    job = await getJob(kv, key);
  }
  if (!job || job.previewed || job.decided) return;
  await putJob(kv, key, { ...job, card: cardTs, previewed: true }, approvalTtl(env));
  const r = processed();
  await deliver(job.reply, { channel: env.APPROVAL_CHANNEL, thread: cardTs }, null, env, c, r, stepper(r));
  if (!delivered(r)) {
    await close({ ...job, card: cardTs }, key, '🤷 Nothing to post: no video or photo could be had from the linked post.', env, c);
  }
}

// Decide a pending job: post its reply (`post`) or not (`skip`), then show the outcome on its
// card. `how` says who asked for it. False if there's no pending job (expired, or decided).
async function decide(key: string, by: string, verdict: 'post' | 'skip', env: Env, c: Clients, how = 'Posted by'): Promise<boolean> {
  const kv = env.PENDING;
  if (!kv) return false;
  const job = await getJob(kv, key);
  if (!job || job.decided) return false;
  // Claim it before posting, so a second click or reaction finds it decided.
  await putJob(kv, key, { ...job, decided: `⏳ posting (<@${by}>)` }, DONE_TTL);
  let outcome = `⏭ Skipped by <@${by}>`;
  if (verdict === 'post') {
    const t = job.target;
    const r = processed();
    await deliver(job.reply, { channel: t.channel, thread: t.thread }, { channel: t.channel, ts: t.ts }, env, c, r, stepper(r));
    outcome = r.errors.length > 0
      ? `⚠️ ${how} <@${by}>, but: ${r.errors.join('; ')}`
      : delivered(r) ? `✅ ${how} <@${by}>` : `🤷 ${how} <@${by}>, but there was nothing to post`;
  }
  await close(job, key, outcome, env, c);
  return true;
}

// Record a job's outcome, and redraw its card with the outcome in place of the buttons.
async function close(job: Job, key: string, outcome: string, env: Env, c: Clients): Promise<void> {
  await putJob(env.PENDING!, key, { ...job, decided: outcome }, DONE_TTL);
  if (!job.card || !c.bot || !env.APPROVAL_CHANNEL) return;
  await logged('card update', c.bot.api('chat.update', {
    channel: env.APPROVAL_CHANNEL, ts: job.card, text: cardFallback(job.target), blocks: cardBlocks(job.text, key, outcome),
  }));
}

// Someone asked for a message to be unrolled (REQUEST_EMOJI on it, or @Slinky in its thread):
// reply now, without asking, since someone in the channel asked. A pending card for it is
// decided as posted; a message slinky already replied to (recorded, or in its thread) is left
// alone.
async function request(channel: string, ts: string, by: string, env: Env, c: Clients): Promise<void> {
  if (channel === env.APPROVAL_CHANNEL) return;
  const kv = env.PENDING;
  const key = jobKey(channel, ts);
  const job = kv ? await getJob(kv, key) : null;
  if (job?.decided) return;
  if (job) {
    await decide(key, by, 'post', env, c, 'Requested by');
    return;
  }
  const m = await fetchMessage(channel, ts, c);
  if (!m) return;
  if ((m.replyCount ?? 0) > 0 && (await repliedIn((await threadOf(channel, ts, c)).replies, c))) return;
  await processMessage(m, env, c, { direct: true });
}

// A message forwarded to slinky (or its link pasted, by anyone but the owner): unroll it in its
// thread, as a request would, unless that's been done or decided; a pending card is decided as
// requested. The owner's forward joins a public channel first, as the ⋯ shortcut does, and
// overrides a skip. If slinky can't read the channel, it replies under the DM'd message
// (`here`) instead. Returns a status line for the DM.
async function unrollForwarded(m: Target, by: string, here: { channel: string; ts: string }, env: Env, c: Clients): Promise<string> {
  const { bot } = c;
  if (!bot) return '⚠️ needs SLACK_BOT_TOKEN';
  const owner = by === env.OWNER_USER_ID;
  const { edit, reply } = planReply(m, env);
  if (!hasReply(reply) && edit === null) return NOTHING_TO_DO;
  const kv = env.PENDING;
  const key = jobKey(m.channel, m.ts);
  const job = kv ? await getJob(kv, key) : null;
  const skipped = !!job?.decided?.startsWith('⏭');
  if (job?.decided && !(owner && skipped)) {
    return skipped ? "⏭ that one was skipped in the approval channel, so I won't reply to it" : `✔️ already unrolled in ${await threadLink(m, c)}`;
  }
  let joined = false;
  if (owner) {
    const j = await attempt(() => bot.api('conversations.join', { channel: m.channel }));
    joined = j.ok && j.value.warning !== 'already_in_channel';
  }
  const thread = await threadOf(m.channel, m.thread, c);
  if (!thread.readable) {
    const r = processed();
    const step = stepper(r);
    if (edit !== null) r.edited = await step('sanitize edit', () => c.user.api('chat.update', { channel: m.channel, ts: m.ts, text: edit }));
    if (hasReply(reply)) await deliver(reply, { channel: here.channel, thread: here.ts }, here, env, c, r, step);
    const dmSource = m.channel.startsWith('D');
    const hint = owner && !dmSource ? ` (\`/invite @Slinky\` there to reply in its thread)` : '';
    const why = dmSource ? "that's from a DM I'm not in" : `I'm not in <#${m.channel}>`;
    return [delivered(r) ? `📬 ${why}, so I replied here${hint}` : '', runStatus(here.channel, r, false)].filter(Boolean).join('\n');
  }
  if (m.thread === m.ts && (await repliedIn(thread.replies, c))) return `✔️ already unrolled in ${await threadLink(m, c)}`;
  if (kv && job && !job.decided) {
    await decide(key, by, 'post', env, c, 'Requested by');
    const outcome = (await getJob(kv, key))?.decided ?? '';
    return outcome.startsWith('✅') ? `✅ replied in ${await threadLink(m, c)}` : outcome;
  }
  const r = await processMessage(m, env, c, { direct: true });
  return [delivered(r) ? `✅ replied in ${await threadLink(m, c)}` : '', runStatus(m.channel, r, joined)].filter(Boolean).join('\n');
}

const NOTHING_TO_DO = '🤷 nothing to do: no tracking params, videos, or links to enrich';

// `<permalink|its thread>`, or just "its thread".
async function threadLink(m: Target, c: Clients): Promise<string> {
  const link = c.bot ? await attempt(() => c.bot!.in(m.channel).permalink(m.thread)) : null;
  return link?.ok ? `<${link.value}|its thread>` : 'its thread';
}

// A message by its ts: a top-level one from history, else (a thread reply) from its thread.
interface HistoryMessage { ts: string; user?: string; text?: string; thread_ts?: string; subtype?: string; bot_id?: string; reply_count?: number; files?: unknown[] }
async function fetchMessage(channel: string, ts: string, c: Clients): Promise<(Target & { replyCount?: number }) | null> {
  const { bot } = c;
  if (!bot) return null;
  const at = { channel, latest: ts, oldest: ts, inclusive: true, limit: 1 };
  const h = await attempt(() => bot.api('conversations.history', at));
  let msg = h.ok ? (h.value.messages as HistoryMessage[] | undefined)?.find((x) => x.ts === ts) : undefined;
  if (!msg) {
    const t = await attempt(() => bot.api('conversations.replies', { ...at, ts }));
    msg = t.ok ? (t.value.messages as HistoryMessage[] | undefined)?.find((x) => x.ts === ts) : undefined;
  }
  if (!msg?.text) return null;
  return {
    ...(msg.user ? { user: msg.user } : {}), text: msg.text, channel, ts, thread: msg.thread_ts ?? ts,
    ...(msg.reply_count ? { replyCount: msg.reply_count } : {}),
  };
}

// A thread's replies. Reading it fails if slinky isn't in the channel, so `readable` also says
// whether slinky can reply there.
async function threadOf(channel: string, ts: string, c: Clients): Promise<{ readable: boolean; replies: HistoryMessage[] }> {
  const rs = await attempt(() => c.bot!.api('conversations.replies', { channel, ts, limit: 200 }));
  if (!rs.ok) return { readable: false, replies: [] };
  return { readable: true, replies: ((rs.value.messages as HistoryMessage[] | undefined) ?? []).filter((x) => x.ts !== ts) };
}

const repliedIn = async (replies: readonly HistoryMessage[], c: Clients): Promise<boolean> => {
  const mine = (await me(c))?.botId;
  return !!mine && replies.some((x) => x.bot_id === mine);
};

// `backfill #channel [since]`: ask about each message since then that slinky would reply to
// and hasn't (oldest first, up to BACKFILL_MAX). Returns a status line for the owner's DM.
export async function backfill(channel: string, oldest: number, env: Env, c: Clients): Promise<string> {
  const { bot } = c;
  const kv = env.PENDING;
  if (!bot || !kv || !env.APPROVAL_CHANNEL) return '⚠️ backfill needs APPROVAL_CHANNEL (and the PENDING KV), to ask before replying';
  // Joins a public channel; a private one says so, and history then fails with not_in_channel.
  await attempt(() => bot.api('conversations.join', { channel }));
  const msgs: HistoryMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const h = await attempt(() => bot.api('conversations.history', { channel, oldest: String(oldest), limit: 200, ...(cursor ? { cursor } : {}) }));
    if (!h.ok) {
      const hint = h.error === 'not_in_channel' ? " (if it's private, `/invite @Slinky` there first)" : '';
      return `⚠️ couldn't read <#${channel}>: ${h.error}${hint}`;
    }
    msgs.push(...((h.value.messages as HistoryMessage[] | undefined) ?? []));
    cursor = (h.value.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined;
    if (!cursor) break;
  }
  msgs.sort((a, b) => Number(a.ts) - Number(b.ts));
  let already = 0;
  let replied = 0;
  let unrolled = 0;
  const todo: [Target, Reply][] = [];
  for (const msg of msgs) {
    if (msg.subtype || msg.bot_id || !msg.text) continue;
    const t: Target = { ...(msg.user ? { user: msg.user } : {}), text: msg.text, channel, ts: msg.ts, thread: msg.ts };
    const { reply } = planReply(t, env);
    if (!hasReply(reply)) continue;
    if (await kv.get(jobKey(channel, msg.ts))) {
      already++;
      continue;
    }
    // Its thread: slinky already replied, or (for a linked post) someone already posted its media.
    if ((msg.reply_count ?? 0) > 0) {
      const { replies } = await threadOf(channel, msg.ts, c);
      if (await repliedIn(replies, c)) {
        replied++;
        continue;
      }
      if (reply.posts.length > 0 && replies.some((x) => (x.files?.length ?? 0) > 0)) {
        unrolled++;
        continue;
      }
    }
    todo.push([t, reply]);
  }
  const max = Math.max(1, Number(env.BACKFILL_MAX ?? '') || 15);
  let asked = 0;
  const errors: string[] = [];
  for (const [t, reply] of todo.slice(0, max)) {
    const r = processed();
    if (await ask(t, reply, env, c, stepper(r))) asked++;
    errors.push(...r.errors);
  }
  const left = Math.max(0, todo.length - max);
  const s = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const lines = [
    asked > 0 ? `📋 asked about ${s(asked, 'message')} from <#${channel}> in <#${env.APPROVAL_CHANNEL}>` : `🤷 nothing new to ask about in <#${channel}>`,
    already + replied + unrolled > 0
      ? `skipped ${[
        already ? `${already} already asked about` : '',
        replied ? `${replied} already replied to` : '',
        unrolled ? `${unrolled} already unrolled (a reply in its thread has a file)` : '',
      ].filter(Boolean).join(', ')}`
      : '',
    left > 0 ? `${left} more: send the same command again to continue` : '',
    errors.length > 0 ? `⚠️ ${errors.join('; ')}` : '',
  ].filter(Boolean);
  return lines.join('\n');
}

// On demand (the ⋯ "Fetch video / clean link" shortcut, or someone else's message pasted into
// a DM): `processMessage`, joining the channel first if it's public and slinky isn't in it
// (private channels need an invite). Returns a status line for the owner.
export async function runOn(m: Target, env: Env, c: Clients): Promise<string> {
  const { bot } = c;
  if (!bot) return '⚠️ needs SLACK_BOT_TOKEN';
  const join = await attempt(() => bot.api('conversations.join', { channel: m.channel }));
  const joined = join.ok && join.value.warning !== 'already_in_channel';
  const r = await processMessage(m, env, c, { direct: true });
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
  return lines.length > 0 ? lines.join('\n') : NOTHING_TO_DO;
}

// A DM to slinky from anyone but the owner (only the owner has commands): a forwarded message,
// or a pasted message link, is unrolled in its thread (`unrollForwarded`); the DM's own links
// are unrolled in the DM; anything else gets a hint.
async function handleDM(event: SlackEvent, env: Env, c: Clients): Promise<void> {
  const here = { channel: event.channel!, ts: event.ts! };
  const text = event.text ?? '';
  const fwd = attachedMessages(event.attachments)[0];
  const link = fwd ? undefined : textPermalinks(text)[0];
  let m: Target | null = null;
  if (fwd) {
    m = { ...(fwd.authorId ? { user: fwd.authorId } : {}), text: fwd.text ?? '', channel: fwd.ref.channel, ts: fwd.ref.ts, thread: fwd.threadTs ?? fwd.ref.ts };
  } else if (link) {
    const ref = permalinkToRef(link)!;
    m = await fetchMessage(ref.channel, ref.ts, c);
    if (!m) return dm(here.channel, "⚠️ I can't see that message: I'm not in its channel", c);
  }
  if (m) return dm(here.channel, await unrollForwarded(m, event.user!, here, env, c), c);
  const mine: Target = { user: event.user!, text, channel: here.channel, ts: here.ts, thread: here.ts };
  if (hasReply(planReply(mine, env).reply)) {
    await processMessage(mine, env, c, { direct: true });
    return;
  }
  return dm(here.channel, dmHint(list(env.MEDIA_HOSTS)), c);
}

// Run a DM command exactly once: when it first becomes runnable — on the DM itself, or on the
// `message_changed` that attaches the missing unfurl (`prev` = the DM before that change).
async function handleCommand(msg: SlackEvent, prev: SlackEvent | undefined, env: Env, c: Clients): Promise<void> {
  const dmChannel = msg.channel!;
  const bf = parseBackfill(msg.text ?? '', Date.now() / 1000);
  if (bf) {
    if (prev) return;
    return dm(dmChannel, 'error' in bf ? `⚠️ ${bf.error}` : await backfill(bf.channel, bf.oldest, env, c), c);
  }
  const cmd = parseCommand(msg);
  if ('error' in cmd) {
    if (prev) return;
    // No message to act on: the DM's own links are unrolled in the DM.
    const mine: Target = { ...(msg.user ? { user: msg.user } : {}), text: msg.text ?? '', channel: dmChannel, ts: msg.ts!, thread: msg.ts! };
    if (hasReply(planReply(mine, env).reply)) {
      await processMessage(mine, env, c, { direct: true });
      return;
    }
    return dm(dmChannel, `⚠️ ${cmd.error}`, c);
  }
  if (!commandReady(cmd)) return;
  if (prev && commandReady(parseCommand(prev))) return; // already ran on an earlier version

  if (cmd.op === 'unroll') {
    const { ref, text, authorId, threadTs } = cmd.source;
    const m: Target = { ...(authorId ? { user: authorId } : {}), text: text ?? '', channel: ref.channel, ts: ref.ts, thread: threadTs ?? ref.ts };
    return dm(dmChannel, await unrollForwarded(m, msg.user!, { channel: dmChannel, ts: msg.ts! }, env, c), c);
  }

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

  // A ✅ / ❌ on an approval card, from anyone in the approval channel.
  const item = event.item;
  if (env.APPROVAL_CHANNEL && env.PENDING && item?.channel === env.APPROVAL_CHANNEL && item.ts && event.user) {
    const verdict = reactionDecision(event.reaction ?? '');
    const key = verdict ? await env.PENDING.get(cardKey(item.ts)) : null;
    if (verdict && key) await decide(key, event.user, verdict, env, c);
    return;
  }

  // REQUEST_EMOJI on a message, from anyone: unroll it.
  if (env.REQUEST_EMOJI && event.reaction === env.REQUEST_EMOJI && item?.type === 'message' && item.channel && item.ts && event.user) {
    return request(item.channel, item.ts, event.user, env, c);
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
  // Post / Skip on an approval card: anyone in the (private) approval channel may decide.
  if (isBlockActions(p) && env.APPROVAL_CHANNEL && p.channel?.id === env.APPROVAL_CHANNEL) {
    const a = p.actions[0];
    if (a && (a.action_id === POST_ACTION || a.action_id === SKIP_ACTION) && a.value) {
      const verdict = a.action_id === POST_ACTION ? 'post' : 'skip';
      ctx.waitUntil(decide(a.value, p.user.id, verdict, env, c).then(async (done) => {
        if (!done && p.response_url) await c.say(p.response_url, 'That one was already decided, or it expired.');
      }));
    }
    return;
  }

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

// Media replies (specs/video-replies.md): for each linked post, one reply in `dest`'s thread
// with its videos / photos (up to MAX_FILES per message) and its author and text as the
// comment; the first reply also carries the sanitize `note`, if any. While it works, slinky
// reacts to `workingOn` (the message, not a preview's card) with WORKING_EMOJI. Best-effort: a post whose media
// can't be had is logged and skipped. Counts posts and uploads into `r`; a failed upload is a
// `step` error.
const MAX_FILES = 4;
const UA = 'Mozilla/5.0 (compatible; slinky/0.1)';
// Per request, for the uploads: a streamed file's POST lasts as long as its download.
const UPLOAD_TIMEOUT_MS = 25_000;

async function replyWithMedia(
  posts: readonly VideoPost[],
  dest: { channel: string; thread: string },
  workingOn: { channel: string; ts: string } | null,
  env: Env,
  c: Clients,
  note: string | null,
  r: Processed,
  step: Step,
): Promise<void> {
  const { bot } = c;
  r.posts = posts.length;
  if (!bot || posts.length === 0) return;
  const maxBytes = (Number(env.MEDIA_MAX_MB) || 25) * 1024 * 1024;
  const emoji = workingOn ? env.WORKING_EMOJI : undefined;
  const reaction = workingOn ? { channel: workingOn.channel, timestamp: workingOn.ts, name: emoji } : null;
  const reacted = emoji && reaction ? (await attempt(() => bot.api('reactions.add', reaction))).ok : false;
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
      const comment = uploadComment(found.post, r.videos + r.images === 0 && note ? [note] : []);
      const done = await step(`uploading ${name}`, () => bot.with({ timeoutMs: UPLOAD_TIMEOUT_MS }).uploadFiles(files, {
        channel: dest.channel, threadTs: dest.thread, ...(comment ? { initialComment: comment } : {}),
      }));
      if (done) {
        r.videos += videos;
        r.images += files.length - videos;
      }
    }
  } finally {
    if (reacted && reaction) await logged('reactions.remove', bot.api('reactions.remove', reaction));
  }
}

const EXTENSIONS: Record<string, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const extension = (type: string) => EXTENSIONS[type.split(';')[0].trim()] ?? type.split('/')[1]?.split(';')[0] ?? 'bin';

// A post's media from its source, named for the upload (`x-<id>`, `instagram-<shortcode>`,
// `youtube-<id>`).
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
  if (post.platform === 'youtube-post') {
    const res = await c.web(`https://www.youtube.com/post/${post.id}`, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } });
    const found = res.ok ? youtubePostMedia(await res.text()) : null;
    if (!found) console.error(`slinky: youtube post ${post.id}: ${res.status}, no post data`);
    return found ? { name: `youtube-${post.id}`, post: found } : null;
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
