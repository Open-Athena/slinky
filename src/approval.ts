// The approval channel, requests and backfill (specs/approval-and-backfill.md): the pure parts
// (what a reply is, the card, the job kept in KV, which reactions decide, the `backfill` DM
// command), tested with exact equality. The Slack glue is in handlers.ts.

import type { VideoPost } from './video';

// What slinky replies to a message with, in its thread.
export interface Reply {
  note: string | null;   // the sanitize note: the message's links without tracking params
  posts: VideoPost[];    // linked X / Instagram posts, whose videos / photos get uploaded
  enrich: string | null; // a better-unfurling mirror link
}

export const hasReply = (r: Reply): boolean => r.note !== null || r.posts.length > 0 || r.enrich !== null;

// A message slinky replies to: the message, and the thread its replies go in (its own, or its
// parent's for a thread reply).
export interface Target {
  user?: string;
  text: string;
  channel: string;
  ts: string;
  thread: string;
}

// What slinky knows about a message it has dealt with, under `jobKey` in KV: a pending card
// (`card` once posted), or the outcome (`decided`), which also stops it being asked about or
// replied to twice.
export interface Job {
  target: Target;
  reply: Reply;
  text: string;          // the card's text, kept to redraw the card once decided
  card?: string;         // the card's ts in the approval channel
  previewed?: boolean;
  decided?: string;      // the outcome line
}

export const jobKey = (channel: string, ts: string): string => `approval:${channel}:${ts}`;
// A card's ts → its job's key (for a reaction on the card, which only names the card).
export const cardKey = (cardTs: string): string => `card:${cardTs}`;

export const POST_ACTION = 'approval_post';
export const SKIP_ACTION = 'approval_skip';
export const ACTIONS_BLOCK = 'slinky_approval';

const POST_REACTIONS = new Set(['white_check_mark', 'heavy_check_mark', '+1', 'thumbsup']);
const SKIP_REACTIONS = new Set(['x', '-1', 'thumbsdown']);

// What a reaction on a card decides, if anything.
export function reactionDecision(name: string): 'post' | 'skip' | null {
  return POST_REACTIONS.has(name) ? 'post' : SKIP_REACTIONS.has(name) ? 'skip' : null;
}

const QUOTE_LINES = 8;
const QUOTE_CHARS = 500;

// The message quoted, as mrkdwn: its first lines, cut at QUOTE_CHARS.
export function quote(text: string): string {
  let lines = text.split('\n');
  let cut = lines.length > QUOTE_LINES;
  lines = lines.slice(0, QUOTE_LINES);
  let body = lines.join('\n');
  if ([...body].length > QUOTE_CHARS) {
    body = [...body].slice(0, QUOTE_CHARS - 1).join('').trimEnd();
    cut = true;
  }
  if (cut) body += '…';
  return body.split('\n').map((l) => `> ${l}`).join('\n');
}

// What the reply would be, for the card.
export function describeReply(r: Reply): string {
  const n = r.posts.length;
  if (n > 0) {
    const media = n === 1 ? "the linked post's video or photos" : `${n} linked posts' videos or photos`;
    return r.note ? `${media}, and the link without tracking params` : media;
  }
  if (r.note) return 'the link without its tracking params';
  return 'a better-preview link';
}

// The card's text: where the message is, who posted it, a link to it, and what slinky would
// reply with. The card is posted with unfurling on, so Slack shows the linked message as it looks
// in its channel (its own link previews included), and only to those who can see that channel.
// Without a permalink, the message is quoted instead.
export function cardText(t: Target, reply: Reply, permalink: string | null): string {
  const where = [`<#${t.channel}>`, t.user ? `<@${t.user}>` : null, permalink ? `<${permalink}|message>` : null]
    .filter(Boolean).join(' · ');
  const would = `_Would reply with ${describeReply(reply)}._`;
  return permalink ? `${where}\n${would}` : `${where}\n${quote(t.text)}\n${would}`;
}

// The card's notification text.
export const cardFallback = (t: Target): string =>
  `Reply to ${t.user ? `<@${t.user}>'s message` : 'a message'} in <#${t.channel}>?`;

// The card: its text, then Post / Skip buttons (carrying the job's key) and a hint; once
// decided, the outcome in place of both.
export function cardBlocks(text: string, key: string, decided?: string): unknown[] {
  const section = { type: 'section', text: { type: 'mrkdwn', text } };
  if (decided) return [section, { type: 'context', elements: [{ type: 'mrkdwn', text: decided }] }];
  return [
    section,
    {
      type: 'actions',
      block_id: ACTIONS_BLOCK,
      elements: [
        { type: 'button', action_id: POST_ACTION, text: { type: 'plain_text', text: 'Post reply' }, style: 'primary', value: key },
        { type: 'button', action_id: SKIP_ACTION, text: { type: 'plain_text', text: 'Skip' }, value: key },
      ],
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: 'Preview in the thread. ✅ or 👍 posts it, ❌ or 👎 skips.' }] },
  ];
}

// The job key a card carries in its buttons, read from the card's blocks (as in its own
// `message` event). Null for any other message.
export function cardJobKey(blocks: unknown[] | undefined): string | null {
  for (const b of blocks ?? []) {
    const block = b as { block_id?: string; elements?: { action_id?: string; value?: string }[] };
    if (block.block_id !== ACTIONS_BLOCK) continue;
    const post = block.elements?.find((e) => e.action_id === POST_ACTION);
    if (post?.value?.startsWith('approval:')) return post.value;
  }
  return null;
}

// `backfill #channel [7d | 2026-12-01]` (default 7 days back): the channel, and the earliest
// message time to look at (Unix seconds). Null if the text isn't a backfill command at all.
export type Backfill = { channel: string; oldest: number } | { error: string };

const BACKFILL_USAGE = 'usage: `backfill #channel [7d | 2026-12-01]`';

// A message sent through Slack's MCP server (e.g. by Claude, as the owner) ends with this.
const SENT_USING = /\s*\*Sent using\*\s+\S[^\n]*$/;

export function parseBackfill(text: string, nowS: number): Backfill | null {
  const m = /^\s*backfill\b([\s\S]*)$/i.exec(text.replace(SENT_USING, ''));
  if (!m) return null;
  const args = /^\s*<#([CG][A-Z0-9]+)(?:\|[^>]*)?>\s*(\S+)?\s*$/.exec(m[1]);
  if (!args) return { error: BACKFILL_USAGE };
  const [, channel, since = '7d'] = args;
  const days = /^(\d+)d$/.exec(since);
  if (days) return { channel, oldest: Math.floor(nowS - Number(days[1]) * 86_400) };
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    const ms = Date.parse(`${since}T00:00:00Z`);
    if (!Number.isNaN(ms)) return { channel, oldest: ms / 1000 };
  }
  return { error: BACKFILL_USAGE };
}

// The reply to a DM from anyone but the owner that slinky can't act on: what to send it.
const SITES: Record<string, string> = { 'x.com': 'X', 'twitter.com': 'X', 'instagram.com': 'Instagram', 'youtube.com': 'YouTube' };
export function dmHint(mediaHosts: readonly string[]): string {
  const names = [...new Set(mediaHosts.map((h) => SITES[h] ?? h))];
  if (names.length === 0) return "👋 Forward me a message, and I'll reply in its thread with its links minus their tracking params. Or send me a link, and I'll reply here.";
  const on = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0];
  return `👋 Forward me a message with a link to a post on ${on}, and I'll reply in its thread with the post's video or photos. Or send me the link, and I'll reply here.`;
}
