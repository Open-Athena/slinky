# Media replies: upload a linked post's video (or Instagram photos) into the thread

## Why

Teammates share X and Instagram links that others can't or won't click through: no account, a login wall, or just not wanting to leave Slack. In OA it's mostly X; in HCCS mostly Instagram, with tracking params. Slack only plays video inline for a few providers (YouTube, Vimeo, …). An X link's preview shows a still with a play button that, clicked, only enlarges the still (verified 2026-12-28); an Instagram link's preview is usually "Login • Instagram" (Instagram serves Slack's fetcher a login wall for most posts, tracking params or not). To play in Slack, the MP4 itself has to be uploaded; for an Instagram photo post, the photos.

## Behavior

On a channel message (anyone's) that links to an X or Instagram post, slinky replies in its thread with one message per post: the post's media as uploaded files, and a comment quoting the post:

```
*@hellgateny*
>>> Looks like a bike lane is back on the menu.
```

(escaped; line breaks kept, runs of blank lines collapsed; cut at 6 lines / 300 code points). The quote is a `>>>` one, which quotes the rest of the message, so any notes (withheld video, sanitize) go above it. With a `>` per line, Slack's conversion to rich text starts every line after the first with a space, which shows as an indent (verified 2026-12-31). The handle links to the author's profile (`x.com/<handle>`, `instagram.com/<handle>/`): links in an upload's comment don't unfurl (verified 2026-12-28: no preview after 40 s, for an Instagram and an X profile link, while the same links in a `chat.postMessage` with unfurls off then given the file by `chat.update` `file_ids` didn't either). Hosts are configured by `MEDIA_HOSTS`, which is empty (off) by default.

- **What's uploaded.** X: a post's videos and GIFs (MP4s), not its photos, which Slack's own preview shows. Instagram: its videos and photos, a carousel's items in order; a reel with licensed music (no `video_url`) gets its cover photo, and the comment says the video was withheld (`WITHHELD_NOTE`). Getting that video would mean posing as a browser to Instagram's logged-out GraphQL endpoint (as yt-dlp does, with TLS impersonation); slinky doesn't.
- **Size.** At most 4 files per message, each capped at `MEDIA_MAX_MB` (default 25). For X, the variant is chosen by bitrate (`pickFormat`: the highest MP4 at or under 2.5 Mbps, about 720p, else the lowest), since `.url` is the 4K file. The download checks `Content-Length` before reading the body, and the type (`video/*` or `image/*`).
- **Working reaction.** While slinky fetches a message's media, the message carries a `WORKING_EMOJI` reaction (`hourglass_flowing_sand` in `wrangler.toml`; a custom emoji's name works too), removed when done. Needs `reactions:write`.
- **Enrich.** A message that got media gets no enrich mirror reply as well: the comment already carries the text. Enrich is off by default now anyway (`ENRICH_HOSTS = ""`): its Instagram, TikTok and Reddit mirrors are dead (ddinstagram doesn't resolve, vxtiktok was shut down after a legal request, rxddit returns 502), and Slack's own X preview beats fixupx's card, which adds its branding and nothing else.
- **Failures** (login wall, a blocked source, too big) are logged and otherwise silent. The on-demand runs (`runOn`) report them.
- **Sanitize**: when a message gets media, sanitize's `(sans tracking: …)` note goes on its own line of the first reply's comment, above the quote, rather than in a separate reply. X share links nearly always carry `?s=…&t=…`, so separate replies would double up on most X links. With `SANITIZE_MODE = both`, the owner's own messages are edited in place instead; the default, `reply`, treats them like anyone's.

## Sources (researched 2026-12-28; raw responses in `tmp/video-research/`)

- **X: FxTwitter API, else vxTwitter.** `GET https://api.fxtwitter.com/2/status/<id>` (no username needed) → `status.media.videos[].formats[]` as `{url, bitrate, container, codec}`, plus `status.author.screen_name` and `status.text`. The `video.twimg.com` MP4s need no cookies, aren't signed, and send `Content-Length`. Documented limit: 1000 requests/min per IP. Both APIs sit behind Cloudflare: the first live X link got a 403 from fxtwitter, while a probe Worker on Cloudflare's edge got 200s from both minutes later. So a refusal falls back to `GET https://api.vxtwitter.com/i/status/<id>` → `media_extended[]` `{type: video|gif|image, url}`, `user_screen_name`, `text`, and the refusal's first 120 bytes are logged. X's own syndication endpoint returns 403.
- **Instagram: its own embed page.** `GET https://www.instagram.com/p/<shortcode>/embed/captioned/` with a generic User-Agent (a browser UA gets the login-walled app). `"contextJSON":"…"` is a JSON string holding `gql_data.shortcode_media`, with `video_url`, `is_video`, `display_url`, `owner.username`, `edge_media_to_caption.edges[0].node.text`, and for a carousel `edge_sidecar_to_children.edges[].node`. Reels with licensed music have no `video_url` (`context.copyright_blocked: true`). Works from Cloudflare's egress (verified live 2026-12-28).
  - Fallback: the InstaFix fork `https://eeinstagram.com/videos/<shortcode>/1` → 302 to the CDN MP4 (or, for a music-blocked reel, its cover), used when the embed page yields nothing. It's third-party and could vanish like ddinstagram.
- **Not now:** TikTok (tikwm / tnktok work; later), Reddit (split audio needs muxing).

URL shapes: X `x.com|twitter.com|mobile.twitter.com|fixupx.com|fxtwitter.com|vxtwitter.com` `/<user>/status/<id>` and `/i/status/<id>` (also `/i/web/status/<id>`), optionally followed by `/video/<n>` or `/photo/<n>`. Instagram `/(p|reel|reels|tv)/<sc>` and `/<user>/(p|reel)/<sc>`. `instagram.com/share/…` links are resolved by following their redirect.

## Code

- `src/video.ts` (pure, exact tests): `videoPosts(text, hosts)` finds post links; `fxMedia(json)`, `vxMedia(json)` and `instagramEmbedMedia(html)` parse the sources into `{author, text, media: {kind, url}[]}`; `pickFormat(formats)`; `uploadComment(post)`.
- `src/handlers.ts`: `replyWithMedia` fetches each source (`postMedia`, through `Clients.web`, the non-Slack test seam) and, per post, checks each file (`fetchMedia`: a GET for its type and `Content-Length`, body cancelled), then shares them all with one thrds `uploadFiles` call: one file message in the thread, with the comment (one `files.completeUploadExternal`). A file with a `Content-Length` is an `UploadStream` whose function GETs it again, so it's streamed, not held in memory, only one download is open at a time (a Worker invocation has 6 connections), and thrds can retry a failed POST. One without is read into memory (capped). If any file fails, nothing is shared for that post (logged, with the cause). Not `Msg.files`, which is a post plus an edit. No `files:read` needed.
- Bot scopes `files:write` and `reactions:write`, in both manifests.

## Limits

- A Worker's `waitUntil` gets 30 s after the ack. Live, a 19 MB reel took about 6 s from the post to the reply. Files near the cap on a slow source might not fit; if that happens, move the job to a Queue consumer (15 min).
- Live run 2026-12-28 (8 real links, pasted in #slinky-test): 2 reels (4.9, 19.5 MB), carousels of 3 and 4 photos (one reply each), a music-blocked reel's cover, an X video (fxtwitter answered), an X text post and a YouTube post cleaned in place with no reply. The owner-edited YouTube link kept its preview (in the first run, before labels were rebuilt, an edit had lost one).
- Files with a `Content-Length` (every source seen so far) are streamed, so memory doesn't bound the cap; one without is buffered (128 MB of isolate memory). The upload client's per-request timeout is 25 s (`UPLOAD_TIMEOUT_MS`): a streamed POST lasts as long as its download.
- A re-fetch that fails (a bad status, or no connection) isn't retried, since the same URL answered a moment before: that post gets no reply, and the log says why (`SourceError`). A connection to Slack that drops mid-upload is still retried by thrds, re-fetching the file each time.
- The free plan's 10 ms CPU limit: JSON-parsing a ~150 KB embed page and copying a few MB should fit; watch `wrangler tail` for `exceededCpu`.

## Open

- A screenshot of the post (e.g. for X text posts, quote posts) would need a headless browser (Cloudflare Browser Rendering); the quote + media covers most of it.
- TikTok.

## YouTube community posts (added 2026-12-29)

Slack's preview of a `youtube.com/post/<id>` link shows the post's text but not its image, which is usually the point (e.g. a meme). With `youtube.com` in `MEDIA_HOSTS`, slinky uploads the post's images with its author and text, like an Instagram post. The post page (`GET https://www.youtube.com/post/<id>`, a plain fetch) embeds `var ytInitialData = {…};`, whose `backstagePostRenderer` has `authorText` (with the `/@handle` in its `canonicalBaseUrl`), `contentText.runs`, and `backstageAttachment`: a `backstageImageRenderer` (one image) or `postMultiImageRenderer.images[]`, each with `image.thumbnails[]` up to full size (1080 wide, PNG). A video or poll attachment has no images. Channel `/community?lb=<id>` links name the same posts.

