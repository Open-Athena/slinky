// Video replies: find X / Instagram post links in a message, and turn each source's response
// into the MP4 URLs to upload (plus the author and text for the upload's comment). Pure; the
// fetching and uploading live in handlers.ts. See specs/video-replies.md.

import { escape } from '@open-athena/thrds';

export type VideoPost =
  | { platform: 'x'; id: string }
  | { platform: 'instagram'; shortcode: string }
  | { platform: 'instagram-share'; url: string }; // `instagram.com/share/…`: resolve its redirect first

export interface PostVideos {
  author: string;   // handle, without `@`
  text: string;     // the post's text / caption
  videos: string[]; // MP4 URLs, in post order
}

const X_HOSTS = /^(?:www\.|mobile\.)?(?:x|twitter|fixupx|fxtwitter|vxtwitter)\.com$/i;
const X_PATH = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,20})(?:\/|$)/;
const IG_HOSTS = /^(?:www\.)?instagram\.com$/i;
const IG_PATH = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(?:p|reels?|tv)\/([A-Za-z0-9_-]{5,})(?:\/|$)/;

// Post links in a message's text (bare or `<url|label>`), deduped, in order. `hosts` (from
// VIDEO_HOSTS) gates each platform by its canonical host: `x.com` / `twitter.com` enable X
// (mirror hosts included), `instagram.com` enables Instagram.
export function videoPosts(text: string, hosts: readonly string[]): VideoPost[] {
  const allow = new Set(hosts.map((h) => h.toLowerCase()));
  const xOn = allow.has('x.com') || allow.has('twitter.com');
  const igOn = allow.has('instagram.com');
  const out: VideoPost[] = [];
  const seen = new Set<string>();
  for (const raw of text.match(/https?:\/\/[^\s<>|]+/g) ?? []) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    let post: VideoPost | null = null;
    if (xOn && X_HOSTS.test(u.hostname)) {
      const m = X_PATH.exec(u.pathname);
      if (m) post = { platform: 'x', id: m[1] };
    } else if (igOn && IG_HOSTS.test(u.hostname)) {
      // A share link's id isn't a shortcode (and `share/` would pass for a username below).
      const m = IG_PATH.exec(u.pathname);
      if (u.pathname.startsWith('/share/')) post = { platform: 'instagram-share', url: `https://www.instagram.com${u.pathname}` };
      else if (m) post = { platform: 'instagram', shortcode: m[1] };
    }
    if (!post) continue;
    const key = JSON.stringify(post);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(post);
  }
  return out;
}

// The shortcode an `instagram.com/share/…` redirect lands on.
export function instagramShortcode(location: string): string | null {
  try {
    const u = new URL(location, 'https://www.instagram.com');
    return IG_HOSTS.test(u.hostname) ? IG_PATH.exec(u.pathname)?.[1] ?? null : null;
  } catch {
    return null;
  }
}

export interface FxFormat {
  url: string;
  bitrate?: number;
  container?: string;
}

// X serves each video at several bitrates; `.url` is the largest (often 4K). Take the best
// MP4 at or under `maxBitrate` (default ≈ 720p), else the smallest MP4.
export function pickFormat(formats: readonly FxFormat[], maxBitrate = 2_500_000): string | null {
  const mp4s = formats.filter((f) => f.container === 'mp4' && f.url).sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0));
  if (mp4s.length === 0) return null;
  const fits = mp4s.filter((f) => (f.bitrate ?? 0) <= maxBitrate);
  return (fits.at(-1) ?? mp4s[0]).url;
}

// `GET https://api.fxtwitter.com/2/status/<id>` → the post's videos (GIFs are MP4s too).
export function fxVideos(json: unknown): PostVideos | null {
  const status = (json as { status?: FxStatus } | null)?.status;
  if (!status) return null;
  const videos = (status.media?.videos ?? [])
    .map((v) => (v.formats ? pickFormat(v.formats) : null) ?? v.url ?? null)
    .filter((u): u is string => !!u);
  return { author: status.author?.screen_name ?? '', text: status.text ?? '', videos };
}

interface FxStatus {
  text?: string;
  author?: { screen_name?: string };
  media?: { videos?: { url?: string; formats?: FxFormat[] }[] };
}

// Instagram's `/p/<shortcode>/embed/captioned/` page → the post's videos. The data is a JSON
// string (`"contextJSON":"…"`) holding `gql_data.shortcode_media`. Null when the page has no
// post data (a login wall, a removed post); `videos: []` for a photo post or a reel whose
// licensed music blocks embedding (`context.copyright_blocked`).
export function instagramEmbedVideos(html: string): PostVideos | null {
  const m = /"contextJSON":("(?:[^"\\]|\\.)*")/.exec(html);
  if (!m) return null;
  let media: IgMedia | undefined;
  try {
    media = (JSON.parse(JSON.parse(m[1]) as string) as { gql_data?: { shortcode_media?: IgMedia } }).gql_data?.shortcode_media;
  } catch {
    return null;
  }
  if (!media) return null;
  const nodes = media.edge_sidecar_to_children?.edges?.map((e) => e.node) ?? [media];
  return {
    author: media.owner?.username ?? '',
    text: media.edge_media_to_caption?.edges?.[0]?.node?.text ?? '',
    videos: nodes.filter((n) => n.is_video && n.video_url).map((n) => n.video_url!),
  };
}

interface IgNode {
  is_video?: boolean;
  video_url?: string;
}
interface IgMedia extends IgNode {
  owner?: { username?: string };
  edge_media_to_caption?: { edges?: { node?: { text?: string } }[] };
  edge_sidecar_to_children?: { edges?: { node: IgNode }[] };
}

export const COMMENT_MAX = 300;

// The upload's comment: `*@author*: text`, escaped for mrkdwn, cut at COMMENT_MAX code points.
export function uploadComment(post: Pick<PostVideos, 'author' | 'text'>): string {
  const text = post.text.replace(/\s+/g, ' ').trim();
  const cut = [...text].length > COMMENT_MAX ? `${[...text].slice(0, COMMENT_MAX - 1).join('').trimEnd()}…` : text;
  const who = post.author ? `*@${escape(post.author)}*` : '';
  return [who, escape(cut)].filter(Boolean).join(': ');
}
