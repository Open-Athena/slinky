import { describe, expect, test } from 'vitest';
import { betterPreviewUrl } from '../src/enrich';

const HOSTS = ['instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com'];

describe('betterPreviewUrl', () => {
  test('rewrites an Instagram link to the ddinstagram mirror', () => {
    expect(betterPreviewUrl('look https://www.instagram.com/p/ABC123/', HOSTS))
      .toBe('https://www.ddinstagram.com/p/ABC123/');
  });

  test('rewrites an x.com link to fixupx (path only, drops query)', () => {
    expect(betterPreviewUrl('<https://x.com/u/status/9?s=20>', HOSTS))
      .toBe('https://fixupx.com/u/status/9');
  });

  test('returns null when no link matches an enrich host', () => {
    expect(betterPreviewUrl('just https://example.com/page', HOSTS)).toBe(null);
  });

  test('respects the allowed-hosts allowlist', () => {
    // instagram present in text but not in the allowlist → no enrichment.
    expect(betterPreviewUrl('https://www.instagram.com/p/ABC/', ['x.com'])).toBe(null);
  });

  test('only the first matching link is enriched', () => {
    expect(betterPreviewUrl('https://x.com/a/status/1 https://x.com/b/status/2', HOSTS))
      .toBe('https://fixupx.com/a/status/1');
  });
});
