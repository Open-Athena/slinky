// Enrich poorly-embedding links. Instagram/X/TikTok/Reddit serve login walls or
// bot-hostile pages, so scraping OG tags from a Worker is unreliable. The robust
// trick the fediverse settled on is to rewrite the URL to a drop-in mirror that
// exposes proper OpenGraph — Slack then unfurls *that* into a real preview.
//
// These mirror domains drift/rot over time; keep the table easy to edit (or lift
// it into a `[vars]` / KV entry later). Each entry maps a source host to a builder. As of
// 2026-12 the Instagram (ddinstagram), TikTok (vxtiktok) and Reddit (rxddit) mirrors are gone;
// Instagram videos are uploaded instead (video.ts).

interface Mirror {
  test: RegExp; // matched against the URL hostname
  build: (u: URL) => string;
}

const MIRRORS: readonly Mirror[] = [
  { test: /(^|\.)(twitter|x)\.com$/i, build: (u) => `https://fixupx.com${u.pathname}` },
];

// If `text` contains a link to a poorly-embedding host (restricted to `allowedHosts`,
// e.g. from ENRICH_HOSTS), return a better-unfurling mirror URL to post as a reply.
// Returns null when nothing matches. Only the first matching link is handled.
export function betterPreviewUrl(text: string, allowedHosts: readonly string[]): string | null {
  const urls = text.match(/https?:\/\/[^\s<>()|]+/g) ?? [];
  for (const raw of urls) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    const allowed = allowedHosts.some((h) => host === h || host.endsWith('.' + h));
    if (!allowed) continue;
    const mirror = MIRRORS.find((m) => m.test.test(host));
    if (mirror) return mirror.build(u);
  }
  return null;
}
