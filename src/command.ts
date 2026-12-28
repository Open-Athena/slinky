// Parse the owner's commands. Two commands act on an existing message:
//   - **strip** — remove link-preview cards from one of your own messages (all of them, or
//     the ones named by number or URL/title fragment). Handy on mobile, where Slack can't.
//   - **move** — re-post a stray top-level message into a thread as its original author
//     (customized sender) and delete the original.
// Two ways to invoke them:
//   - a message shortcut ("Remove link previews" / "Move to thread…" in a message's ⋯ menu),
//     whose payload carries the whole message;
//   - a DM to slinky with the message's link pasted in: one link (plus an optional caption)
//     strips it; a second link — a message in the destination thread — moves it there. (Slack's
//     forward dialog doesn't list app DMs, so pasting a link is the DM path.)
// Pure parsers with exact-equality tests; the Slack glue lives in index.ts.
//
// A DM to slinky is a command; a channel message is passive sanitize/enrich/nudge.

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

// Parse a Slack archives permalink → {channel, ts}. Slack's `p<16-digits>` fragment is
// `<10-digit seconds><6-digit micros>`, which maps back to the `<sec>.<micro>` ts.
// Returns null if the URL isn't a recognizable message permalink.
export function permalinkToRef(url: string): MessageRef | null {
  const m = url.match(/\/archives\/([CGD][A-Z0-9]+)\/p(\d{10})(\d{6})\b/);
  if (!m) return null;
  return { channel: m[1], ts: `${m[2]}.${m[3]}` };
}

// The thread a permalink points into: a thread reply's link carries `thread_ts=` (the
// parent), a top-level message's link is its own thread root.
export function permalinkThread(url: string): { channel: string; thread_ts: string } | null {
  const ref = permalinkToRef(url);
  if (!ref) return null;
  const parent = url.match(/[?&]thread_ts=(\d+\.\d+)/);
  return { channel: ref.channel, thread_ts: parent ? parent[1] : ref.ts };
}

const URL_RE = /https?:\/\/[^\s<>|]+/g;

// Message permalinks in a DM's text, in order, deduped (Slack sends a pasted link as
// `<url|url>`, so each appears twice).
export function textPermalinks(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of text.match(URL_RE) ?? []) {
    const ref = permalinkToRef(url);
    if (!ref) continue;
    const key = `${ref.channel}/${ref.ts}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

// The DM's text with message permalinks removed — what's left is the strip caption.
export function withoutPermalinks(text: string): string {
  return text
    .replace(/<([^>|]+)(?:\|[^>]*)?>/g, (m, url: string) => (permalinkToRef(url) ? ' ' : m))
    .replace(URL_RE, (url) => (permalinkToRef(url) ? ' ' : url))
    .trim();
}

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
// (`is_msg_unfurl`), or a forwarded message (`is_share`, if Slack ever delivers one).
export function attachedMessages(cards: readonly Card[] | undefined): MessageInfo[] {
  const out: MessageInfo[] = [];
  for (const c of cards ?? []) {
    if (!c.is_msg_unfurl && !c.is_share) continue;
    const ref = c.channel_id && c.ts
      ? { channel: c.channel_id, ts: c.ts }
      : c.from_url ? permalinkToRef(c.from_url) : null;
    if (!ref) continue;
    const blocks = c.message_blocks?.[0]?.message?.blocks ?? c.blocks;
    out.push({
      ref,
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
  | { op: 'strip'; source: MessageInfo; spec: StripSpec }
  | { op: 'move'; source: MessageInfo; target: { channel: string; thread_ts: string } }
  | { error: string };

export const COMMAND_HELP = 'paste a message link to remove its link previews (add `2`, `1,3`, or a URL/title fragment to remove only some), or paste a stray message\'s link followed by a link into the destination thread to move it there';

// Parse a DM to slinky. The first referenced message (a forwarded one, else the first pasted
// link) is the source; a further pasted link makes it a move into that link's thread,
// otherwise it's a strip and the rest of the text is the strip caption.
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
  const source: MessageInfo = { ...info, ref: src, ...(authorId ? { authorId } : {}) };

  const targetUrl = share ? links[0] : links[1];
  if (targetUrl) return { op: 'move', source, target: permalinkThread(targetUrl)! };
  return { op: 'strip', source, spec: parseStripCaption(withoutPermalinks(text)) };
}

// Whether slinky has what it needs to run a command: the source's author (strip refuses others'
// messages; move re-posts as them) and its content (a strip re-sends it with the edit, a move
// re-posts it). The content arrives with Slack's unfurl of the pasted link, which may land
// after the DM itself.
export function commandReady(cmd: Command): boolean {
  if ('error' in cmd) return false;
  return cmd.source.text !== undefined && !!cmd.source.authorId;
}

function sameRef(a: MessageRef, b: MessageRef): boolean {
  return a.channel === b.channel && a.ts === b.ts;
}
