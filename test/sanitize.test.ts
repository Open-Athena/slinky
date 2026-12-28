import { describe, expect, test } from 'vitest';
import { sanitizeText, sanitizeDetailed, buildSanitizeReply, stripTrackingParams } from '../src/sanitize';

describe('stripTrackingParams', () => {
  test('strips utm_* and keeps real params, order preserved', () => {
    expect(stripTrackingParams('https://ex.com/p?id=7&utm_source=nl&utm_medium=email&q=hi'))
      .toBe('https://ex.com/p?id=7&q=hi');
  });

  test('drops the whole query when only junk remains', () => {
    expect(stripTrackingParams('https://ex.com/p?utm_campaign=x&fbclid=abc'))
      .toBe('https://ex.com/p');
  });

  test('global click ids are removed on any host', () => {
    expect(stripTrackingParams('https://shop.example.org/x?gclid=1&igshid=2&mc_eid=3&keep=y'))
      .toBe('https://shop.example.org/x?keep=y');
  });

  test('host-specific junk: youtube si removed, video id kept', () => {
    expect(stripTrackingParams('https://youtu.be/dQw4w9WgXcQ?si=abcd1234'))
      .toBe('https://youtu.be/dQw4w9WgXcQ');
    expect(stripTrackingParams('https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=abcd'))
      .toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  });

  test('host-specific junk: x.com s/t removed', () => {
    expect(stripTrackingParams('https://x.com/user/status/123?s=20&t=abcXYZ'))
      .toBe('https://x.com/user/status/123');
  });

  test('short names are NOT stripped on unrelated hosts', () => {
    // `s` and `t` are tracking on x.com but legitimate here — must survive.
    expect(stripTrackingParams('https://search.example.com/?s=query&t=all'))
      .toBe('https://search.example.com/?s=query&t=all');
  });

  test('unchanged URL is returned identical (no re-encoding churn)', () => {
    expect(stripTrackingParams('https://ex.com/a/b?id=1&q=two'))
      .toBe('https://ex.com/a/b?id=1&q=two');
  });

  test('non-URL input is returned unchanged', () => {
    expect(stripTrackingParams('not a url')).toBe('not a url');
  });
});

describe('sanitizeText', () => {
  test('rewrites a Slack-wrapped link, preserving the label', () => {
    expect(sanitizeText('see <https://ex.com/p?utm_source=slack|the report> now'))
      .toBe('see <https://ex.com/p|the report> now');
  });

  test('rewrites a Slack-wrapped bare link', () => {
    expect(sanitizeText('<https://ex.com/p?fbclid=xyz&id=9>'))
      .toBe('<https://ex.com/p?id=9>');
  });

  test('rewrites a bare (unwrapped) URL', () => {
    expect(sanitizeText('link: https://ex.com/p?utm_medium=x&ok=1 end'))
      .toBe('link: https://ex.com/p?ok=1 end');
  });

  test('leaves URLs inside inline code untouched', () => {
    expect(sanitizeText('run `curl https://ex.com/p?utm_source=x` here'))
      .toBe('run `curl https://ex.com/p?utm_source=x` here');
  });

  test('leaves URLs inside a fenced block untouched', () => {
    const input = 'before\n```\nhttps://ex.com/p?utm_source=x\n```\nafter https://ex.com/q?gclid=1';
    expect(sanitizeText(input))
      .toBe('before\n```\nhttps://ex.com/p?utm_source=x\n```\nafter https://ex.com/q');
  });

  test('idempotent: already-clean text is byte-identical', () => {
    const clean = 'see <https://ex.com/p|the report> and https://ex.com/q?id=1';
    expect(sanitizeText(clean)).toBe(clean);
  });

  test('handles two links in one message', () => {
    expect(sanitizeText('<https://a.com/1?utm_source=x> and <https://b.com/2?igshid=y>'))
      .toBe('<https://a.com/1> and <https://b.com/2>');
  });
});

describe('sanitizeDetailed', () => {
  test('reports each changed URL as before/after', () => {
    expect(sanitizeDetailed('<https://a.com/1?utm_source=x> and https://b.com/2?igshid=y'))
      .toEqual({
        text: '<https://a.com/1> and https://b.com/2',
        changed: [
          { before: 'https://a.com/1?utm_source=x', after: 'https://a.com/1' },
          { before: 'https://b.com/2?igshid=y', after: 'https://b.com/2' },
        ],
      });
  });

  test('clean text reports no changes and identical text', () => {
    const clean = 'see <https://ex.com/p|the report> and https://ex.com/q?id=1';
    expect(sanitizeDetailed(clean)).toEqual({ text: clean, changed: [] });
  });

  test('URLs inside code are neither rewritten nor reported', () => {
    expect(sanitizeDetailed('run `curl https://ex.com/p?utm_source=x` end'))
      .toEqual({ text: 'run `curl https://ex.com/p?utm_source=x` end', changed: [] });
  });
});

describe('buildSanitizeReply', () => {
  test('one cleaned URL renders the parenthesized note', () => {
    expect(buildSanitizeReply('sans tracking: ', [
      { before: 'https://ex.com/p?utm_source=x', after: 'https://ex.com/p' },
    ])).toBe('(sans tracking: https://ex.com/p)');
  });

  test('multiple cleaned URLs are comma-separated, de-duped in order', () => {
    expect(buildSanitizeReply('sans tracking: ', [
      { before: 'https://a.com/1?s=1', after: 'https://a.com/1' },
      { before: 'https://b.com/2?t=2', after: 'https://b.com/2' },
      { before: 'https://a.com/1?u=3', after: 'https://a.com/1' },
    ])).toBe('(sans tracking: https://a.com/1, https://b.com/2)');
  });

  test('a custom prefix is used verbatim', () => {
    expect(buildSanitizeReply('cleaned → ', [
      { before: 'https://ex.com/p?fbclid=z', after: 'https://ex.com/p' },
    ])).toBe('(cleaned → https://ex.com/p)');
  });

  test('no changes returns null (no reply posted)', () => {
    expect(buildSanitizeReply('sans tracking: ', [])).toBe(null);
  });
});
