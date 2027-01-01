import { describe, expect, it } from 'vitest';
import {
  cardBlocks,
  cardFallback,
  cardJobKey,
  cardText,
  describeReply,
  dmHint,
  parseBackfill,
  quote,
  reactionDecision,
  type Reply,
  type Target,
} from '../src/approval';

const NOW = Date.parse('2026-12-29T12:00:00Z') / 1000;

describe('parseBackfill', () => {
  it('defaults to the last 7 days', () => {
    expect(parseBackfill('backfill <#C030RF5FZNF|random>', NOW)).toEqual({ channel: 'C030RF5FZNF', oldest: NOW - 7 * 86_400 });
  });

  it('takes a number of days, or a date (UTC midnight)', () => {
    expect(parseBackfill('backfill <#C030RF5FZNF|random> 30d', NOW)).toEqual({ channel: 'C030RF5FZNF', oldest: NOW - 30 * 86_400 });
    expect(parseBackfill('Backfill <#C030RF5FZNF> 2026-12-01', NOW)).toEqual({ channel: 'C030RF5FZNF', oldest: Date.parse('2026-12-01T00:00:00Z') / 1000 });
  });

  it("ignores the footer of a message sent through Slack's MCP server", () => {
    expect(parseBackfill('backfill <#C030RF5FZNF> 3d *Sent using* Claude', NOW)).toEqual({ channel: 'C030RF5FZNF', oldest: NOW - 3 * 86_400 });
  });

  it('explains its usage when the arguments are off', () => {
    const usage = { error: 'usage: `backfill #channel [7d | 2026-12-01]`' };
    expect(parseBackfill('backfill', NOW)).toEqual(usage);
    expect(parseBackfill('backfill random', NOW)).toEqual(usage);
    expect(parseBackfill('backfill <#C030RF5FZNF> lately', NOW)).toEqual(usage);
    expect(parseBackfill('backfill <#C030RF5FZNF> 2026-13-45', NOW)).toEqual(usage);
  });

  it("isn't a backfill command otherwise", () => {
    expect(parseBackfill('https://hccs.slack.com/archives/C0CH/p1700000000000100', NOW)).toEqual(null);
    expect(parseBackfill('backfilling soon', NOW)).toEqual(null);
  });
});

describe('quote', () => {
  it('quotes each line', () => {
    expect(quote('look\nhttps://x.com/a/status/1')).toEqual('> look\n> https://x.com/a/status/1');
  });

  it('cuts long messages', () => {
    expect(quote(Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n'))).toEqual('> l0\n> l1\n> l2\n> l3\n> l4\n> l5\n> l6\n> l7…');
    expect(quote('a'.repeat(600))).toEqual(`> ${'a'.repeat(499)}…`);
  });
});

const target: Target = { user: 'U0ANN', text: 'lol https://www.instagram.com/reel/DhNg41FOW03/?hvrq=x', channel: 'C0CH', ts: '7.000007', thread: '7.000007' };
const reel: Reply = { note: '(sans tracking: https://www.instagram.com/reel/DhNg41FOW03/)', posts: [{ platform: 'instagram', shortcode: 'DhNg41FOW03' }], enrich: null };

describe('the card', () => {
  it('describes what the reply would be', () => {
    expect(describeReply(reel)).toEqual("the linked post's video or photos, and the link without tracking params");
    expect(describeReply({ ...reel, note: null, posts: [...reel.posts, { platform: 'x', id: '1' }] })).toEqual("2 linked posts' videos or photos");
    expect(describeReply({ ...reel, posts: [] })).toEqual('the link without its tracking params');
    expect(describeReply({ note: null, posts: [], enrich: 'https://fixupx.com/a/status/1' })).toEqual('a better-preview link');
  });

  it("says where the message is and who posted it, and links it (Slack's unfurl shows it)", () => {
    expect(cardText(target, reel, 'https://hccs.slack.com/archives/C0CH/p7000007')).toEqual(
      '<#C0CH> · <@U0ANN> · <https://hccs.slack.com/archives/C0CH/p7000007|message>\n'
      + "_Would reply with the linked post's video or photos, and the link without tracking params._",
    );
  });

  it('quotes the message without a permalink', () => {
    expect(cardText({ ...target, user: undefined }, reel, null)).toEqual(
      '<#C0CH>\n'
      + '> lol https://www.instagram.com/reel/DhNg41FOW03/?hvrq=x\n'
      + "_Would reply with the linked post's video or photos, and the link without tracking params._",
    );
    expect(cardFallback(target)).toEqual("Reply to <@U0ANN>'s message in <#C0CH>?");
  });

  it('has Post / Skip buttons carrying the job key, until decided', () => {
    const key = 'approval:C0CH:7.000007';
    expect(cardBlocks('TEXT', key)).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: 'TEXT' } },
      {
        type: 'actions',
        block_id: 'slinky_approval',
        elements: [
          { type: 'button', action_id: 'approval_post', text: { type: 'plain_text', text: 'Post reply' }, style: 'primary', value: key },
          { type: 'button', action_id: 'approval_skip', text: { type: 'plain_text', text: 'Skip' }, value: key },
        ],
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Preview in the thread. ✅ or 👍 posts it, ❌ or 👎 skips.' }] },
    ]);
    expect(cardJobKey(cardBlocks('TEXT', key))).toEqual(key);
    expect(cardBlocks('TEXT', key, '⏭ Skipped by <@U0BOB>')).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: 'TEXT' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '⏭ Skipped by <@U0BOB>' }] },
    ]);
    expect(cardJobKey(cardBlocks('TEXT', key, 'done'))).toEqual(null);
    expect(cardJobKey([{ type: 'rich_text', elements: [] }])).toEqual(null);
    expect(cardJobKey(undefined)).toEqual(null);
  });

  it('is decided by ✅ / 👍 or ❌ / 👎', () => {
    expect(['white_check_mark', 'heavy_check_mark', '+1', 'thumbsup', 'x', '-1', 'thumbsdown', 'eyes'].map(reactionDecision)).toEqual(
      ['post', 'post', 'post', 'post', 'skip', 'skip', 'skip', null],
    );
  });
});

describe('dmHint', () => {
  it('names the sites slinky fetches posts from, once each', () => {
    expect(dmHint(['x.com', 'twitter.com', 'instagram.com', 'youtube.com'])).toBe(
      "👋 Forward me a message with a link to a post on X, Instagram or YouTube, and I'll reply in its thread with the post's video or photos. Or send me the link, and I'll reply here.",
    );
    expect(dmHint(['x.com'])).toBe(
      "👋 Forward me a message with a link to a post on X, and I'll reply in its thread with the post's video or photos. Or send me the link, and I'll reply here.",
    );
  });

  it('without media hosts, offers clean links', () => {
    expect(dmHint([])).toBe("👋 Forward me a message, and I'll reply in its thread with its links minus their tracking params. Or send me a link, and I'll reply here.");
  });
});
