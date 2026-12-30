// Media replies: find X / Instagram post links in a message, and turn each source's response
// into the files to upload (an X post's videos; an Instagram post's videos and photos) plus
// the author and text for the upload's comment. Pure; the fetching and uploading live in
// handlers.ts. See specs/video-replies.md.

import { escape } from '@open-athena/thrds';

export type VideoPost =
  | { platform: 'x'; id: string }
  | { platform: 'instagram'; shortcode: string }
  | { platform: 'instagram-share'; url: string }; // `instagram.com/share/…`: resolve its redirect first

export interface Media {
  kind: 'video' | 'image';
  url: string;
}

export interface PostMedia {
  author: string;   // handle, without `@`
  profile?: string; // the author's profile URL
  text: string;     // the post's text / caption
  media: Media[];   // in post order
  withheld?: boolean; // a video Instagram won't serve (a reel with licensed music): its cover stands in
}

const xProfile = (handle: string) => (handle ? { profile: `https://x.com/${handle}` } : {});

const video = (url: string): Media => ({ kind: 'video', url });

const X_HOSTS = /^(?:www\.|mobile\.)?(?:x|twitter|fixupx|fxtwitter|vxtwitter)\.com$/i;
const X_PATH = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,20})(?:\/|$)/;
const IG_HOSTS = /^(?:www\.)?instagram\.com$/i;
const IG_PATH = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(?:p|reels?|tv)\/([A-Za-z0-9_-]{5,})(?:\/|$)/;

// Post links in a message's text (bare or `<url|label>`), deduped, in order. `hosts` (from
// MEDIA_HOSTS) gates each platform by its canonical host: `x.com` / `twitter.com` enable X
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

// `GET https://api.fxtwitter.com/2/status/<id>` → the post's videos (GIFs are MP4s too). Not
// its photos: Slack's own preview of an X link shows those.
export function fxMedia(json: unknown): PostMedia | null {
  const status = (json as { status?: FxStatus } | null)?.status;
  if (!status) return null;
  const media = (status.media?.videos ?? [])
    .map((v) => (v.formats ? pickFormat(v.formats) : null) ?? v.url ?? null)
    .filter((u): u is string => !!u)
    .map(video);
  const author = status.author?.screen_name ?? '';
  return { author, ...xProfile(author), text: status.text ?? '', media };
}

// The vxtwitter API (`api.vxtwitter.com/i/status/<id>`), the fallback when fxtwitter refuses
// (both sit behind Cloudflare, which sometimes blocks a Worker's request): `media_extended`
// lists each item with one MP4 `url` for a video or GIF.
export function vxMedia(json: unknown): PostMedia | null {
  const t = json as { user_screen_name?: string; text?: string; media_extended?: { type?: string; url?: string }[] } | null;
  if (!t?.user_screen_name) return null;
  const media = (t.media_extended ?? [])
    .filter((m) => m.type === 'video' || m.type === 'gif')
    .map((m) => m.url)
    .filter((u): u is string => !!u)
    .map(video);
  return { author: t.user_screen_name, ...xProfile(t.user_screen_name), text: t.text ?? '', media };
}

interface FxStatus {
  text?: string;
  author?: { screen_name?: string };
  media?: { videos?: { url?: string; formats?: FxFormat[] }[] };
}

// Instagram's `/p/<shortcode>/embed/captioned/` page → the post's media: each video, and each
// photo (Slack's own preview of an Instagram link is usually a login wall). The data is a JSON
// string (`"contextJSON":"…"`) holding `gql_data.shortcode_media`. A reel whose licensed music
// blocks embedding (`context.copyright_blocked`) has no `video_url`: its cover image stands in,
// marked `withheld`. Instagram serves that video only to a logged-out session that passes for a
// browser, so slinky doesn't try. Null when the page has no post data (a login wall, a removed
// post).
export function instagramEmbedMedia(html: string): PostMedia | null {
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
  const author = media.owner?.username ?? '';
  const withheld = nodes.some((n) => n.is_video && !n.video_url);
  return {
    author,
    ...(author ? { profile: `https://www.instagram.com/${author}/` } : {}),
    ...(withheld ? { withheld } : {}),
    text: media.edge_media_to_caption?.edges?.[0]?.node?.text ?? '',
    media: nodes.flatMap((n): Media[] =>
      n.is_video && n.video_url ? [video(n.video_url)] : n.display_url ? [{ kind: 'image', url: n.display_url }] : []),
  };
}

interface IgNode {
  is_video?: boolean;
  video_url?: string;
  display_url?: string;
}
interface IgMedia extends IgNode {
  owner?: { username?: string };
  edge_media_to_caption?: { edges?: { node?: { text?: string } }[] };
  edge_sidecar_to_children?: { edges?: { node: IgNode }[] };
}

export const COMMENT_MAX = 300;
const COMMENT_LINES = 6;

export const WITHHELD_NOTE = "_Only the reel's cover: Instagram doesn't share this reel's video (it has licensed music)._";

// The upload's comment: `*@author*` (linked to their profile: a link in an upload's comment
// doesn't unfurl, verified 2026-12-28), then the post's text as a `>` quote (escaped for
// mrkdwn; runs of blank lines collapsed; cut at COMMENT_LINES lines and COMMENT_MAX code points),
// then WITHHELD_NOTE if the post's video was withheld.
export function uploadComment(post: Pick<PostMedia, 'author' | 'profile' | 'text' | 'withheld'>): string {
  let lines = post.text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l, i, all) => l || (i > 0 && all[i - 1]));
  while (lines.at(-1) === '') lines.pop();
  let cut = lines.length > COMMENT_LINES;
  lines = lines.slice(0, COMMENT_LINES);
  let text = lines.join('\n');
  if ([...text].length > COMMENT_MAX) {
    text = [...text].slice(0, COMMENT_MAX - 1).join('').trimEnd();
    cut = true;
  }
  if (cut) text = `${text}…`;
  const handle = `@${escape(post.author)}`;
  const who = post.author ? `*${post.profile ? `<${post.profile}|${handle}>` : handle}*` : '';
  const quote = text ? escape(text).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') : '';
  return [who, quote, post.withheld ? WITHHELD_NOTE : ''].filter(Boolean).join('\n');
}
