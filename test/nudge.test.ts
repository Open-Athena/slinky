import { describe, expect, test } from 'vitest';
import { buildNudge, nudgers, DEFAULT_NUDGE_BODY } from '../src/nudge';

describe('buildNudge', () => {
  test('default body: {author} interpolated in place, single section block, fallback text', () => {
    const { text, blocks } = buildNudge({ authorId: 'U9' });
    expect(text).toBe('Heads-up: reply in a thread next time 🧵');
    expect(blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: DEFAULT_NUDGE_BODY.replaceAll('{author}', '<@U9>') } },
    ]);
  });

  test('an empty body (unset var arrives as "") falls back to the default, not a bare mention', () => {
    expect(buildNudge({ authorId: 'U9', body: '' }).blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: DEFAULT_NUDGE_BODY.replaceAll('{author}', '<@U9>') } },
    ]);
  });

  test('custom body with {author} is interpolated (not prepended)', () => {
    expect(buildNudge({ authorId: 'U9', body: 'hey {author}, please thread 🧵' }).blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: 'hey <@U9>, please thread 🧵' } },
    ]);
  });

  test('image urls append image blocks; permalink appends a context block', () => {
    const { blocks } = buildNudge({
      authorId: 'U9',
      body: 'thread pls',
      imageUrls: ['https://img/one.png', 'https://img/two.png'],
      permalink: 'https://ws.slack.com/archives/C1/p1',
    });
    expect(blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: '<@U9> thread pls' } },
      { type: 'image', image_url: 'https://img/one.png', alt_text: 'How to reply in a thread' },
      { type: 'image', image_url: 'https://img/two.png', alt_text: 'How to reply in a thread' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Your message: <https://ws.slack.com/archives/C1/p1|view>' }] },
    ]);
  });
});

describe('nudgers', () => {
  test('empty list falls back to the owner', () => {
    expect(nudgers('', 'U0OWNER')).toEqual(new Set(['U0OWNER']));
    expect(nudgers(undefined, 'U0OWNER')).toEqual(new Set(['U0OWNER']));
  });

  test('parses and trims a comma-separated list', () => {
    expect(nudgers('U1, U2 ,U3', 'U0OWNER')).toEqual(new Set(['U1', 'U2', 'U3']));
  });
});
