// Parse the owner's commands. Two commands act on an existing message:
//   - **strip** — remove link-preview cards from one of your own messages (all of them, or
//     the ones named by number or URL/title fragment). Handy on mobile, where Slack can't.
//   - **move** — re-post a stray top-level message into a thread as its original author
//     (customized sender) and delete the original.
// Two ways to invoke them:
//   - a message shortcut ("Remove link previews" / "Move to thread…" in a message's ⋯ menu),
//     whose payload carries the whole message;
//   - a DM to slinky with the message's link pasted in: one link (plus an optional caption)
//     strips it; a second link — a message in the destination thread — moves it there.
// A message forwarded to slinky is unrolled (its linked posts' media, in its thread), or moved
// if the forward's caption links a destination thread. (Slack's forward dialog lists app DMs,
// verified 2026-12-31.)
// Pure parsers with exact-equality tests; the Slack glue lives in index.ts.
//
// A DM to slinky is a command; a channel message is passive sanitize/enrich/nudge.

import { parsePermalink, permalinksIn, withoutPermalinks } from '@open-athena/thrds';

// A Slack message reference: the channel it lives in and its `ts`.
export interface MessageRef {
  channel: string;
  ts: string;
}

// What slinky knows about a message a command acts on. A pasted link's `message_mention`
// block gives its author immediately; Slack's unfurl of the link (attached asynchronously)
// adds its text and rich-text blocks.
export interface MessageInfo {
  ref: MessageRef;
  authorId?: string;
  text?: string;
  // The original's blocks. A chat.update must re-send them: text alone makes Slack rebuild
  // the blocks from plain text, losing formatting.
  blocks?: unknown[];
  // A thread reply's parent (from a pasted link's `thread_ts=`); replies about it go there.
  threadTs?: string;
}

// A resolved move awaiting execution (immediately, or on a 👍): re-post a stray message into
// a thread as its author (bot token + customized sender) and delete the original (owner's
// admin user token).
export type PendingAction = {
  op: 'move';
  source: MessageRef;               // the stray message to remove
  target: { channel: string; thread_ts: string }; // destination thread
  authorId: string;                 // original author (for the customized sender)
  text: string;                     // original text to re-post
  blocks?: unknown[];               // original blocks, re-posted for formatting fidelity
};

// Parse a Slack message permalink → {channel, ts} (thrds' `parsePermalink`: a slack.com host,
// tolerant of prose punctuation and mrkdwn `&amp;`). Null if it isn't one.
export function permalinkToRef(url: string): MessageRef | null {
  const ref = parsePermalink(url);
  return ref && { channel: ref.channel, ts: ref.ts };
}

// The thread a permalink points into: a thread reply's link carries `thread_ts=` (the
// parent), a top-level message's link is its own thread root.
export function permalinkThread(url: string): { channel: string; thread_ts: string } | null {
  const ref = parsePermalink(url);
  return ref && { channel: ref.channel, thread_ts: ref.threadTs ?? ref.ts };
}

// Message permalinks in a DM's text, in order, deduped (Slack sends a pasted link as
// `<url|url>`, so each appears twice).
export function textPermalinks(text: string): string[] {
  return permalinksIn(text).map((p) => p.url);
}

// The DM's text with message permalinks removed — what's left is the strip caption.
export { withoutPermalinks };

// Which preview cards a **strip** caption removes: all of them (empty caption, or `all`),
// or those named by 1-based number (`2`, `1,3`) and/or URL/title fragment (`wikipedia`, or a
// pasted link — Slack wraps it as `<url>` / `<url|label>`).
export type StripSpec = { all: true } | { all: false; indices: number[]; terms: string[] };
export function parseStripCaption(caption: string): StripSpec {
  const tokens = caption
    .replace(/<([^>|]+)(?:\|[^>]*)?>/g, ' $1 ')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.length === 0 || (tokens.length === 1 && /^all$/i.test(tokens[0]))) return { all: true };
  const indices: number[] = [];
  const terms: string[] = [];
  for (const t of tokens) {
    if (/^\d+$/.test(t)) indices.push(Number(t));
    else terms.push(t.toLowerCase());
  }
  return { all: false, indices, terms };
}

// A message attachment. Link previews (unfurls) are every attachment except an embedded
// shared message (`is_share`), which stays. A pasted message link's unfurl
// (`is_msg_unfurl`) describes the linked message: `channel_id`, `ts`, `author_id`, `text`,
// and its rich-text `blocks`.
export interface Card {
  is_share?: boolean;
  is_msg_unfurl?: boolean;
  from_url?: string;
  original_url?: string;
  title_link?: string;
  title?: string;
  channel_id?: string;
  ts?: string;
  author_id?: string;
  text?: string;
  blocks?: unknown[];
  message_blocks?: { message?: { blocks?: unknown[] } }[];
  [key: string]: unknown;
}

// A card's URL. Slack drops `from_url` / `original_url` from a card re-submitted by a
// previous (selective) strip, leaving `title_link`.
export function cardUrl(card: Card): string {
  return card.from_url ?? card.original_url ?? card.title_link ?? '';
}

export function previewCards(cards: readonly Card[] | undefined): Card[] {
  return (cards ?? []).filter((c) => !c.is_share);
}

// Split a message's attachments into the ones to keep and the previews to remove. Numbers
// index the previews (1-based, in display order); terms match a preview's URL or title,
// case-insensitively. Naming a missing number, or matching nothing, is an error rather than
// a silent no-op.
export function selectCards(cards: readonly Card[], spec: StripSpec): { keep: Card[]; removed: Card[] } | { error: string } {
  const previews = previewCards(cards);
  if (previews.length === 0) return { error: 'that message has no link previews' };
  if (spec.all) return { keep: cards.filter((c) => c.is_share), removed: previews };
  const bad = spec.indices.filter((i) => i < 1 || i > previews.length);
  if (bad.length > 0) {
    return { error: `no preview #${bad.join(', #')} (message has ${previews.length})` };
  }
  const drop = new Set<Card>(spec.indices.map((i) => previews[i - 1]));
  for (const c of previews) {
    const hay = `${cardUrl(c)} ${c.title ?? ''}`.toLowerCase();
    if (spec.terms.some((t) => hay.includes(t))) drop.add(c);
  }
  if (drop.size === 0) return { error: `no preview matched ${spec.terms.map((t) => `"${t}"`).join(', ')}` };
  return { keep: cards.filter((c) => !drop.has(c)), removed: previews.filter((c) => drop.has(c)) };
}

// Messages described by a DM's attachments: unfurls of pasted message links
// (`is_msg_unfurl`), or a forwarded message (`is_share`; also `is_msg_unfurl`, and arrives with
// the DM, whose own text is the forward's caption).
export function attachedMessages(cards: readonly Card[] | undefined): MessageInfo[] {
  const out: MessageInfo[] = [];
  for (const c of cards ?? []) {
    if (!c.is_msg_unfurl && !c.is_share) continue;
    const ref = c.channel_id && c.ts
      ? { channel: c.channel_id, ts: c.ts }
      : c.from_url ? permalinkToRef(c.from_url) : null;
    if (!ref) continue;
    const blocks = c.message_blocks?.[0]?.message?.blocks ?? c.blocks;
    // A forwarded thread reply's `from_url` carries its parent's `thread_ts=`.
    const thread = c.from_url ? permalinkThread(c.from_url)?.thread_ts : undefined;
    out.push({
      ref,
      ...(thread && thread !== ref.ts ? { threadTs: thread } : {}),
      ...(c.author_id ? { authorId: c.author_id } : {}),
      text: c.text ?? '',
      ...(blocks && blocks.length > 0 ? { blocks } : {}),
    });
  }
  return out;
}

// Authors of pasted message links, from the DM's own `message_mention` rich-text elements
// (present as soon as the DM is sent, before Slack unfurls the link).
export function mentionAuthors(blocks: readonly unknown[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (n.type === 'message_mention' && typeof n.channel_id === 'string' && typeof n.message_ts === 'string' && typeof n.author_id === 'string') {
      out.set(`${n.channel_id}/${n.message_ts}`, n.author_id);
    }
    walk(n.elements);
  };
  walk(blocks);
  return out;
}

export type Command =
  | { op: 'unroll'; source: MessageInfo }
  | { op: 'strip'; source: MessageInfo; spec: StripSpec }
  | { op: 'move'; source: MessageInfo; target: { channel: string; thread_ts: string } }
  | { error: string };

export const COMMAND_HELP = 'forward me a message to unroll it, paste a message link to remove its link previews (add `2`, `1,3`, or a URL/title fragment to remove only some), or paste a stray message\'s link followed by a link into the destination thread to move it there';

// Parse a DM to slinky. The first referenced message (a forwarded one, else the first pasted
// link) is the source; a further pasted link makes it a move into that link's thread.
// Otherwise a forwarded message is unrolled, and a pasted one stripped, the rest of the text
// being the strip caption.
export function parseCommand(msg: { text?: string; attachments?: Card[]; blocks?: unknown[] }): Command {
  const text = msg.text ?? '';
  const attached = attachedMessages(msg.attachments);
  const links = textPermalinks(text);
  const share = attached.find((m) => !links.some((u) => sameRef(permalinkToRef(u)!, m.ref)));
  const refs: MessageRef[] = [...(share ? [share.ref] : []), ...links.map((u) => permalinkToRef(u)!)];
  if (refs.length === 0) return { error: COMMAND_HELP };

  const authors = mentionAuthors(msg.blocks);
  const src = refs[0];
  const info = attached.find((m) => sameRef(m.ref, src));
  const authorId = info?.authorId ?? authors.get(`${src.channel}/${src.ts}`);
  const thread = share ? undefined : permalinkThread(links[0])?.thread_ts;
  const source: MessageInfo = {
    ...info, ref: src,
    ...(authorId ? { authorId } : {}),
    ...(thread && thread !== src.ts ? { threadTs: thread } : {}),
  };

  const targetUrl = share ? links[0] : links[1];
  if (targetUrl) return { op: 'move', source, target: permalinkThread(targetUrl)! };
  if (share) return { op: 'unroll', source };
  return { op: 'strip', source, spec: parseStripCaption(withoutPermalinks(text)) };
}

// Whether slinky has what it needs to run a command: the source's content (a strip re-sends
// it with the edit, a move re-posts it, an unroll reads its links) and, but for an unroll, its
// author (strip refuses others' messages; move re-posts as them). The content arrives with
// Slack's unfurl of the pasted link, which may land after the DM itself.
export function commandReady(cmd: Command): boolean {
  if ('error' in cmd) return false;
  return cmd.source.text !== undefined && (cmd.op === 'unroll' || !!cmd.source.authorId);
}

function sameRef(a: MessageRef, b: MessageRef): boolean {
  return a.channel === b.channel && a.ts === b.ts;
}
