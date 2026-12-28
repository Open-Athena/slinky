// Strip tracking / impression params from URLs found in message text.
//
// A denylist in two tiers, so we don't nuke params that are legitimate on some hosts:
//   - GLOBAL_JUNK / GLOBAL_JUNK_PREFIXES: removed on every host (utm_*, fbclid, …).
//   - HOST_JUNK: short/ambiguous names (`si`, `s`, `t`, `ref`) removed only on the
//     hosts where they're known tracking (YouTube `si`, X `s`/`t`, …).
// plus an allowlist (HOST_KEEP) for links whose every param but a few is tracking: Instagram
// names its share param randomly per link (`?jplx=…`, `?evlk=…`, … in 2026-12), so no
// denylist keeps up.
//
// Text is as Slack sends it: `&` escaped as `&amp;` (also inside URLs), links as `<url>` or
// `<url|label>`. A label that's just the URL (the composer labels pasted links with a
// shortened copy) is rebuilt from the clean URL, or it would still show the tracking.
//
// `sanitizeText` is idempotent: already-clean text returns byte-identical, which is
// what makes the Slack self-edit loop-safe (no change → no `chat.update`).

// Removed on every host (compared case-insensitively — these are conventionally lowercase).
export const GLOBAL_JUNK: ReadonlySet<string> = new Set([
  // Google / Bing / ad-network click ids
  'gclid', 'gclsrc', 'dclid', 'wbraid', 'gbraid', 'msclkid', 'yclid', 'twclid', 'ttclid',
  // Meta / Facebook / Instagram
  'fbclid', 'igshid', 'igsh', 'mibextid', 'fb_action_ids', 'fb_action_types',
  // Email marketing
  'mc_cid', 'mc_eid', 'mkt_tok', 'elqtrackid', 'elqtrack',
  '_hsenc', '_hsmi', '__hstc', '__hssc', '__hsfp', 'hsctatracking',
  'vero_id', 'vero_conv', 'oly_anon_id', 'oly_enc_id', 'ck_subscriber_id',
  // Generic campaign / analytics
  'spm', 'scm', 'ncid', 'cmpid', 'campaign_id', 'trk', 'trkcampaign',
  '_branch_match_id', '_bta_tid', '_bta_c', 'wickedid', 'guccounter',
]);

// Prefix wildcards removed on every host.
export const GLOBAL_JUNK_PREFIXES: readonly string[] = [
  'utm_', 'pk_', 'piwik_', 'matomo_', 'hsa_', 'ga_',
];

// name → list of hosts (matched as the host itself or a subdomain of it) where it's tracking.
export const HOST_JUNK: Readonly<Record<string, readonly string[]>> = {
  'youtube.com': ['si', 'is', 'feature', 'pp', 'ab_channel'],
  'youtu.be': ['si', 'is', 'feature'],
  'spotify.com': ['si', 'context', 'nd'],
  'twitter.com': ['s', 't', 'ref_src', 'ref_url', 'cxt'],
  'x.com': ['s', 't', 'ref_src', 'ref_url', 'cxt'],
  'amazon.com': ['ref', 'ref_', 'tag', 'psc', 'dib', 'dib_tag', 'pd_rd_r', 'pd_rd_w', 'pd_rd_wg', 'pf_rd_p', 'pf_rd_r', 'th', 'crid', 'sprefix', 'sr'],
};

// host → the params kept on links whose path matches; every other param is dropped.
export const HOST_KEEP: Readonly<Record<string, { path: RegExp; keep: readonly string[] }>> = {
  'instagram.com': { path: /^\//, keep: ['img_index'] }, // img_index: a carousel slide
  'x.com': { path: /\/status\/\d/, keep: [] },
  'twitter.com': { path: /\/status\/\d/, keep: [] },
  'tiktok.com': { path: /\/(video|photo)\/\d/, keep: [] },
};

function hostMatches(hostname: string, base: string): boolean {
  return hostname === base || hostname.endsWith('.' + base);
}

function isJunkParam(name: string, u: URL): boolean {
  const { hostname } = u;
  const lower = name.toLowerCase();
  for (const [base, { path, keep }] of Object.entries(HOST_KEEP)) {
    if (hostMatches(hostname, base) && path.test(u.pathname)) return !keep.includes(lower);
  }
  if (GLOBAL_JUNK.has(lower)) return true;
  if (GLOBAL_JUNK_PREFIXES.some((p) => lower.startsWith(p))) return true;
  for (const [base, names] of Object.entries(HOST_JUNK)) {
    if (hostMatches(hostname, base) && names.includes(lower)) return true;
  }
  return false;
}

// Return `url` with tracking params removed. Unparseable input is returned unchanged.
export function stripTrackingParams(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const keep: [string, string][] = [];
  for (const [name, value] of u.searchParams) {
    if (!isJunkParam(name, u)) keep.push([name, value]);
  }
  if (keep.length === [...u.searchParams].length) return url; // nothing stripped — avoid churn
  const params = new URLSearchParams();
  for (const [name, value] of keep) params.append(name, value);
  u.search = params.toString();
  return u.toString();
}

// A Slack-formatted link, `<url>` or `<url|label>`, or else a bare URL (one Slack didn't
// wrap, e.g. in text from an earlier edit). One pattern, so a link's label isn't re-scanned.
const URL_RE = /<(https?:\/\/[^>|\s]+)(?:\|([^>]*))?>|https?:\/\/[^\s<>()|]+/g;

const unescapeAmp = (s: string) => s.replace(/&amp;/g, '&');
const escapeAmp = (s: string) => s.replace(/&/g, '&amp;');
const bareHost = (s: string) => s.replace(/^https?:\/\//i, '').replace(/^www\./i, '');

// Whether a link's label is just its URL (as the composer writes them: the whole URL, or a
// shortened copy without the scheme / `www.`, `…` for the middle), not words someone chose.
function isUrlLabel(label: string, url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return bareHost(label).toLowerCase().startsWith(bareHost(host).toLowerCase());
}

// The label for a clean URL, in the style of the one it replaces: the whole URL if that had
// the scheme, else without the scheme, `www.` and a trailing `/` (as the composer shows it).
function urlLabel(url: string, like: string): string {
  return /^https?:\/\//i.test(like) ? url : bareHost(url).replace(/\/$/, '');
}

// Split `text` into alternating (outside-code, code) runs so we never rewrite inside
// ``` fences or `inline code`. Even indices are outside code, odd are code (left as-is).
function splitOnCode(text: string): string[] {
  // Fenced blocks first, then inline spans, via a single alternation.
  return text.split(/(```[\s\S]*?```|`[^`\n]*`)/);
}

// One URL that `sanitizeText`/`sanitizeDetailed` actually rewrote (unescaped: plain `&`).
export interface UrlChange {
  before: string;
  after: string;
}

// Sanitize every URL in `text`, preserving link labels you wrote and skipping code spans.
// Returns the rewritten text plus the list of URLs that changed (for the reply mode,
// which lists just the cleaned URLs rather than re-diffing). `changed` is empty iff the
// text is byte-identical — that emptiness is what keeps both Slack modes loop-safe.
export function sanitizeDetailed(text: string): { text: string; changed: UrlChange[] } {
  const changed: UrlChange[] = [];
  const parts = splitOnCode(text).map((part, i) => {
    if (i % 2 === 1) return part; // code span — leave untouched
    return part.replace(URL_RE, (m, wrapped: string | undefined, label: string | undefined) => {
      const before = unescapeAmp(wrapped ?? m);
      const after = stripTrackingParams(before);
      if (after === before) return m;
      changed.push({ before, after });
      if (wrapped === undefined) return escapeAmp(after);
      if (label === undefined) return `<${escapeAmp(after)}>`;
      const shown = isUrlLabel(unescapeAmp(label), before) ? escapeAmp(urlLabel(after, unescapeAmp(label))) : label;
      return `<${escapeAmp(after)}|${shown}>`;
    });
  });
  return { text: parts.join(''), changed };
}

// Sanitize every URL in `text`, preserving Slack link labels and skipping code spans.
export function sanitizeText(text: string): string {
  return sanitizeDetailed(text).text;
}

// Build the body of a "reply with the cleaned URL(s)" message (mode B) from the set of
// changed URLs, e.g. `(sans tracking: https://ex.com/p)`. De-dupes while preserving order
// (the same URL can appear twice in one message). Returns null when nothing changed.
// Multiple cleaned URLs are comma-separated inside one parenthesized note.
export function buildSanitizeReply(prefix: string, changed: readonly UrlChange[]): string | null {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const { after } of changed) {
    if (!seen.has(after)) {
      seen.add(after);
      urls.push(after);
    }
  }
  if (urls.length === 0) return null;
  return `(${prefix}${urls.map(escapeAmp).join(', ')})`;
}
