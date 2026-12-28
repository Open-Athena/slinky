import { describe, expect, test } from 'vitest';
import { betterPreviewUrl } from '../src/enrich';

const HOSTS = ['instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com'];

describe('betterPreviewUrl', () => {
  test('has no mirror for Instagram, TikTok or Reddit (theirs are gone)', () => {
    expect([
      'https://www.instagram.com/p/ABC123/',
      'https://www.tiktok.com/@a/video/1',
      'https://www.reddit.com/r/a/comments/b/c/',
    ].map((u) => betterPreviewUrl(u, HOSTS))).toEqual([null, null, null]);
  });

  test('rewrites an x.com link to fixupx (path only, drops query)', () => {
    expect(betterPreviewUrl('<https://x.com/u/status/9?s=20>', HOSTS))
      .toBe('https://fixupx.com/u/status/9');
  });

  test('returns null when no link matches an enrich host', () => {
    expect(betterPreviewUrl('just https://example.com/page', HOSTS)).toBe(null);
  });

  test('respects the allowed-hosts allowlist', () => {
    // x.com present in text but not in the allowlist → no enrichment.
    expect(betterPreviewUrl('https://x.com/a/status/1', ['twitter.com'])).toBe(null);
  });

  test('only the first matching link is enriched', () => {
    expect(betterPreviewUrl('https://x.com/a/status/1 https://x.com/b/status/2', HOSTS))
      .toBe('https://fixupx.com/a/status/1');
  });
});
