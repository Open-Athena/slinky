# Video replies: upload a linked post's video into the thread

## Why

Teammates share X and Instagram links that others can't or won't click through: no account, a login wall, or just not wanting to leave Slack. In OA it's mostly X; in HCCS mostly Instagram, often with `igsh` tracking. Slack only plays video inline for a few providers (YouTube, Vimeo, …). Links to anything else get at most a thumbnail card, and enrich's mirror links (`fixupx`, `ddinstagram`, …) only improve that card. To play in Slack, the MP4 itself has to be uploaded.

## Behavior

On a channel message (anyone's) that links to an X or Instagram post with video, slinky replies in its thread with the video as an uploaded file. The file message's comment carries the post's author and text, so the gist is readable without opening anything: `*@SpaceX*: Mechazilla catches Starship!` (escaped, cut at 300 characters). A post with several videos gets up to 4 uploads. Hosts are configured by `VIDEO_HOSTS`, which is empty (off) by default.

- **Size.** Each file is capped at `VIDEO_MAX_MB` (default 25). For X, the variant is chosen by bitrate (`pickFormat`: the highest MP4 at or under 2.5 Mbps, about 720p, else the lowest), since `.url` is the 4K file. The download checks `Content-Length` before reading the body.
- **Enrich.** A message whose video was uploaded gets no enrich mirror reply as well: the upload's comment already carries the text.
- **Failures** (no video, login wall, music-blocked reel, too big) are logged and otherwise silent. A plain photo or text post falls through to enrich as before. Enrich's Instagram, TikTok and Reddit mirrors are dead (ddinstagram doesn't resolve, vxtiktok was shut down after a legal request, rxddit returns 502), so they were dropped and `ENRICH_HOSTS` defaults to X only.
- **Sanitize**: when a message gets a video, sanitize's `(sans tracking: …)` note goes on a second line of the first upload's comment, rather than in a separate reply. X share links nearly always carry `?s=…&t=…`, so separate replies would double up on most X links. The owner's own messages are still edited in place, as before.

## Sources (researched 2026-12-28; raw responses in `tmp/video-research/`)

- **X: FxTwitter API.** `GET https://api.fxtwitter.com/2/status/<id>` (no username needed) → `status.media.videos[].formats[]` as `{url, bitrate, container, codec}`, plus `status.author.screen_name` and `status.text`. The `video.twimg.com` MP4s need no cookies, aren't signed, and send `Content-Length`. Documented limit: 1000 requests/min per IP. X's own syndication endpoint now returns 403.
- **Instagram: its own embed page.** `GET https://www.instagram.com/p/<shortcode>/embed/captioned/` with a generic User-Agent (a browser UA gets the login-walled app). `"contextJSON":"…"` is a JSON string holding `gql_data.shortcode_media`, with `video_url`, `is_video`, `owner.username`, `edge_media_to_caption.edges[0].node.text`, and for a carousel `edge_sidecar_to_children.edges[].node`. Reels with licensed music have no `video_url` (`context.copyright_blocked: true`). Verified from a home IP only. **Unverified from Cloudflare's egress IPs**, which Instagram may treat differently.
  - Fallback: the InstaFix fork `https://eeinstagram.com/videos/<shortcode>/1` → 302 to the CDN MP4, used when the embed page yields nothing. For a music-blocked reel it redirects to the thumbnail, so `Content-Type` is checked. It's third-party and could vanish like ddinstagram.
- **Not now:** TikTok (tikwm / tnktok work; later), Reddit (split audio needs muxing).

URL shapes: X `x.com|twitter.com|mobile.twitter.com|fixupx.com|fxtwitter.com|vxtwitter.com` `/<user>/status/<id>` and `/i/status/<id>` (also `/i/web/status/<id>`), optionally followed by `/video/<n>` or `/photo/<n>`. Instagram `/(p|reel|reels|tv)/<sc>` and `/<user>/(p|reel)/<sc>`. `instagram.com/share/…` links are resolved by following their redirect.

## Code

- `src/video.ts` (pure, exact tests): `videoPosts(text, hosts)` finds post links; `fxVideos(json)` and `instagramEmbedVideos(html)` parse the sources into `{author, text, videos: string[]}`; `pickFormat(formats)`; `uploadComment(media)`.
- `src/handlers.ts`: `replyWithVideos` fetches each source (through `Clients.web`, the non-Slack test seam), downloads under the cap, and uploads with `bot.upload(name, bytes, {channel, threadTs, initialComment, processed: false})`. `processed: false` avoids needing `files:read`; the upload is shared into the thread by `files.completeUploadExternal`.
- Bot scope `files:write`, in both manifests. The live app needs a reinstall.

## Limits

- A Worker's `waitUntil` gets 30 s after the ack. A few-MB clip (API call, download, 3 Slack calls) fits easily; files near the cap on a slow source might not. If that happens, move the job to a Queue consumer (15 min).
- `SlackClient.upload` buffers the file (128 MB of isolate memory is plenty at 25 MB). Streaming would need a thrds change (noted to that session).
- The free plan's 10 ms CPU limit: JSON-parsing a ~150 KB embed page and copying a few MB should fit; watch `wrangler tail` for `exceededCpu`.

## Open

- Does Instagram's embed page answer Cloudflare's IPs? Check with `wrangler tail` on the first live Instagram link.
- Does an API-uploaded MP4 play inline on desktop and mobile? It should (Slack transcodes uploaded video), but it's unverified.
- Does a link in a file comment (the sanitize note's clean URL) unfurl? If it does, suppress it.
- Instagram photos and carousels (enrich's Instagram mirror is dead, so they currently get nothing), and TikTok.
