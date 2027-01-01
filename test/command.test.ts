import { describe, expect, test } from 'vitest';
import {
  COMMAND_HELP,
  attachedMessages,
  commandReady,
  mentionAuthors,
  parseCommand,
  parseStripCaption,
  permalinkThread,
  permalinkToRef,
  selectCards,
  textPermalinks,
  withoutPermalinks,
  type Card,
} from '../src/command';

const WS = 'https://ws.slack.com/archives';
const SRC_URL = `${WS}/D0SELF/p1700000000123456`;
const DEST_URL = `${WS}/C0DEST/p1700000999000001`;
const SRC_REF = { channel: 'D0SELF', ts: '1700000000.123456' };
const OWNER = 'U0OWNER';

// A pasted link, as Slack delivers it: `<url|url>` text, plus a `message_mention` block.
const pasted = (url: string) => `<${url}|${url}>`;
const mention = (channel: string, ts: string, author: string) => ({
  type: 'message_mention', channel_id: channel, message_ts: ts, author_id: author, url: 'x', text: 'x',
});
const dmBlocks = (...elements: unknown[]) => [{
  type: 'rich_text', block_id: 'b', elements: [{ type: 'rich_text_section', elements }],
}];
// The source message's rich text, and Slack's (asynchronous) unfurl of its pasted link.
const SRC_BLOCKS = [{
  type: 'rich_text', block_id: 'o', elements: [{
    type: 'rich_text_section', elements: [
      { type: 'text', text: 'mobile embed test ' },
      { type: 'link', url: 'https://ctbk.dev/', text: 'https://ctbk.dev/', from_llm: false, is_slack_url: false },
    ],
  }],
}];
const SRC_UNFURL: Card = {
  is_msg_unfurl: true, channel_id: 'D0SELF', ts: '1700000000.123456', author_id: OWNER,
  text: 'mobile embed test <https://ctbk.dev/|https://ctbk.dev/>', blocks: SRC_BLOCKS,
  from_url: SRC_URL, original_url: SRC_URL,
};
const SRC_INFO = {
  ref: SRC_REF, authorId: OWNER, text: 'mobile embed test <https://ctbk.dev/|https://ctbk.dev/>', blocks: SRC_BLOCKS,
};

describe('permalinkToRef', () => {
  test('parses a Slack archives permalink into channel + dotted ts', () => {
    expect(permalinkToRef(`${WS}/C0ABCD/p1700000000123456`)).toEqual({ channel: 'C0ABCD', ts: '1700000000.123456' });
  });

  test('returns null for a non-permalink URL', () => {
    expect(permalinkToRef('https://example.com/p/ABC')).toBe(null);
  });

  test('ignores prose punctuation after the link', () => {
    expect([`${WS}/C0ABCD/p1700000000123456.`, `${WS}/C0ABCD/p1700000000123456)`].map(permalinkToRef))
      .toEqual([{ channel: 'C0ABCD', ts: '1700000000.123456' }, { channel: 'C0ABCD', ts: '1700000000.123456' }]);
  });

  test('only takes Slack hosts, including Enterprise Grid subdomains', () => {
    expect([
      'https://example.com/archives/C0X/p1700000000123456',
      'https://org.enterprise.slack.com/archives/C0X/p1700000000123456',
    ].map(permalinkToRef)).toEqual([null, { channel: 'C0X', ts: '1700000000.123456' }]);
  });
});

describe('permalinkThread', () => {
  test("a top-level message's link is its own thread root", () => {
    expect(permalinkThread(DEST_URL)).toEqual({ channel: 'C0DEST', thread_ts: '1700000999.000001' });
  });

  test("a thread reply's link points at its parent", () => {
    expect(permalinkThread(`${WS}/C0DEST/p1700000999000777?thread_ts=1700000999.000001&cid=C0DEST`))
      .toEqual({ channel: 'C0DEST', thread_ts: '1700000999.000001' });
  });

  test('reads thread_ts from a mrkdwn-escaped query', () => {
    expect(permalinkThread(`${WS}/C0DEST/p1700000999000777?thread_ts=1700000999.000001&amp;cid=C0DEST`))
      .toEqual({ channel: 'C0DEST', thread_ts: '1700000999.000001' });
  });
});

describe('textPermalinks', () => {
  test('finds message links in order, deduping the <url|url> label', () => {
    expect(textPermalinks(`${pasted(SRC_URL)} to <https://example.com> ${pasted(DEST_URL)}`))
      .toEqual([SRC_URL, DEST_URL]);
  });
});

describe('withoutPermalinks', () => {
  test('drops message links, keeps the caption and other links', () => {
    expect(withoutPermalinks(`${pasted(SRC_URL)} 2 <https://en.wikipedia.org/wiki/X>`))
      .toBe('2 <https://en.wikipedia.org/wiki/X>');
  });
});

describe('parseStripCaption', () => {
  test('empty caption or "all" strips every preview', () => {
    expect(parseStripCaption('')).toEqual({ all: true });
    expect(parseStripCaption('  ')).toEqual({ all: true });
    expect(parseStripCaption('All')).toEqual({ all: true });
  });

  test('numbers and fragments, comma- or space-separated', () => {
    expect(parseStripCaption('1, 3 Wikipedia')).toEqual({ all: false, indices: [1, 3], terms: ['wikipedia'] });
  });

  test('a pasted link is unwrapped to its URL', () => {
    expect(parseStripCaption('<https://en.wikipedia.org/wiki/Cloudflare|Cloudflare>')).toEqual({
      all: false, indices: [], terms: ['https://en.wikipedia.org/wiki/cloudflare'],
    });
  });
});

describe('selectCards', () => {
  const cf: Card = { from_url: 'https://en.wikipedia.org/wiki/Cloudflare', title: 'Cloudflare' };
  const sl: Card = { from_url: 'https://en.wikipedia.org/wiki/Slack_(software)', title: 'Slack (software)' };
  const gh: Card = { title_link: 'https://github.com/cloudflare/workerd', title: 'workerd' };
  const share: Card = { is_share: true, text: 'a shared message' };

  test('all removes every preview but keeps a shared message', () => {
    expect(selectCards([cf, share, sl], { all: true })).toEqual({ keep: [share], removed: [cf, sl] });
  });

  test('numbers index previews only, skipping shares', () => {
    expect(selectCards([share, cf, sl], { all: false, indices: [2], terms: [] }))
      .toEqual({ keep: [share, cf], removed: [sl] });
  });

  test('terms match URL or title, including a title_link-only card', () => {
    expect(selectCards([cf, sl, gh], { all: false, indices: [], terms: ['slack', 'github'] }))
      .toEqual({ keep: [cf], removed: [sl, gh] });
  });

  test('an out-of-range number is an error', () => {
    expect(selectCards([cf, sl], { all: false, indices: [3], terms: [] }))
      .toEqual({ error: 'no preview #3 (message has 2)' });
  });

  test('a term matching nothing is an error', () => {
    expect(selectCards([cf, sl], { all: false, indices: [], terms: ['youtube'] }))
      .toEqual({ error: 'no preview matched "youtube"' });
  });

  test('a message with no previews is an error', () => {
    expect(selectCards([share], { all: true })).toEqual({ error: 'that message has no link previews' });
  });
});

describe('attachedMessages', () => {
  test("a pasted link's unfurl describes the linked message", () => {
    expect(attachedMessages([SRC_UNFURL])).toEqual([SRC_INFO]);
  });

  test("a forwarded message's blocks come from message_blocks", () => {
    expect(attachedMessages([{
      is_share: true, channel_id: 'C0ABCD', ts: '1700000000.123456', text: 'hi', author_id: OWNER,
      message_blocks: [{ message: { blocks: SRC_BLOCKS } }],
    }])).toEqual([{ ref: { channel: 'C0ABCD', ts: '1700000000.123456' }, authorId: OWNER, text: 'hi', blocks: SRC_BLOCKS }]);
  });

  test('ordinary link previews are ignored', () => {
    expect(attachedMessages([{ from_url: 'https://ctbk.dev/', title: 'ctbk' }, { text: 'x' }])).toEqual([]);
    expect(attachedMessages(undefined)).toEqual([]);
  });
});

describe('mentionAuthors', () => {
  test("maps each pasted message link to its author", () => {
    expect(mentionAuthors(dmBlocks(mention('D0SELF', '1700000000.123456', OWNER), { type: 'text', text: ' 2' })))
      .toEqual(new Map([['D0SELF/1700000000.123456', OWNER]]));
  });
});

describe('parseCommand', () => {
  const srcMention = mention('D0SELF', '1700000000.123456', OWNER);

  test('a lone pasted link strips all previews, once the unfurl brings its content', () => {
    const msg = { text: pasted(SRC_URL), blocks: dmBlocks(srcMention) };
    const before = parseCommand(msg);
    expect(before).toEqual({ op: 'strip', source: { ref: SRC_REF, authorId: OWNER }, spec: { all: true } });
    expect(commandReady(before)).toBe(false);

    const after = parseCommand({ ...msg, attachments: [SRC_UNFURL] });
    expect(after).toEqual({ op: 'strip', source: SRC_INFO, spec: { all: true } });
    expect(commandReady(after)).toBe(true);
  });

  test('a caption selects previews', () => {
    const msg = { text: `${pasted(SRC_URL)} 2`, blocks: dmBlocks(srcMention, { type: 'text', text: ' 2' }) };
    const before = parseCommand(msg);
    expect(before).toEqual({
      op: 'strip', source: { ref: SRC_REF, authorId: OWNER }, spec: { all: false, indices: [2], terms: [] },
    });
    expect(commandReady(before)).toBe(false);

    const after = parseCommand({ ...msg, attachments: [SRC_UNFURL] });
    expect(after).toEqual({ op: 'strip', source: SRC_INFO, spec: { all: false, indices: [2], terms: [] } });
    expect(commandReady(after)).toBe(true);
  });

  test('a second link moves the first message into its thread, once the text arrives', () => {
    const msg = { text: `${pasted(SRC_URL)} ${pasted(DEST_URL)}`, blocks: dmBlocks(srcMention) };
    const before = parseCommand(msg);
    expect(before).toEqual({
      op: 'move', source: { ref: SRC_REF, authorId: OWNER }, target: { channel: 'C0DEST', thread_ts: '1700000999.000001' },
    });
    expect(commandReady(before)).toBe(false);

    const after = parseCommand({ ...msg, attachments: [SRC_UNFURL] });
    expect(after).toEqual({ op: 'move', source: SRC_INFO, target: { channel: 'C0DEST', thread_ts: '1700000999.000001' } });
    expect(commandReady(after)).toBe(true);
  });

  test('a forwarded message plus one link moves the forwarded message', () => {
    const share: Card = { is_share: true, channel_id: 'C0ABCD', ts: '1700000000.555555', text: 'stray', author_id: 'U0ALICE' };
    expect(parseCommand({ text: pasted(DEST_URL), attachments: [share] })).toEqual({
      op: 'move',
      source: { ref: { channel: 'C0ABCD', ts: '1700000000.555555' }, authorId: 'U0ALICE', text: 'stray' },
      target: { channel: 'C0DEST', thread_ts: '1700000999.000001' },
    });
  });

  test('a forwarded message alone is unrolled, ready without its author; a forwarded reply, in its thread', () => {
    const share: Card = {
      is_share: true, is_msg_unfurl: true, channel_id: 'C0ABCD', ts: '1700000000.666666', text: 'https://x.com/a/status/1',
      from_url: 'https://hccs.slack.com/archives/C0ABCD/p1700000000666666?thread_ts=1700000000.555555&cid=C0ABCD',
    };
    const cmd = parseCommand({ text: '', attachments: [share] });
    expect(cmd).toEqual({
      op: 'unroll',
      source: { ref: { channel: 'C0ABCD', ts: '1700000000.666666' }, threadTs: '1700000000.555555', text: 'https://x.com/a/status/1' },
    });
    expect(commandReady(cmd)).toBe(true);
  });

  test('a DM with no message link is an error', () => {
    expect(parseCommand({ text: 'hi slinky' })).toEqual({ error: COMMAND_HELP });
  });
});
