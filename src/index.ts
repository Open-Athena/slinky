// slinky — a Cloudflare Worker on the Slack Events API (+ interactivity). Behaviors share one
// pipeline and one set of owner/loop guards:
//   (A) sanitize — strip tracking params from channel messages, in place (owner, user token)
//       and/or as a `(sans tracking: …)` reply (anyone, bot token), per SANITIZE_MODE.
//   (B) enrich   — reply in-thread with a better-unfurling mirror link for poorly-embedding
//       sites (Instagram/X/TikTok/Reddit), bot token.
//   (C) nudge    — an authorized nudger reacts NUDGE_EMOJI on a stray in-channel reply →
//       slinky DMs the author a friendly "reply in a thread" how-to.
//   (D) move     — re-post a stray top-level message into a thread as its original author
//       (customized sender) and delete the original.
//   (E) strip    — remove link-preview cards from one of your own messages (user token).
// D and E run from a message shortcut (⋯ menu → a modal), or from a DM to slinky with the
// message's link pasted in (see command.ts). A DM move is previewed + 👍-gated; the modal is
// the shortcut's confirmation.
//
// Loop-safe: passive paths skip retries, subtypes and bot_id (so our own edits/replies/
// previews never re-fire); sanitizeText is idempotent; commands are owner-gated. The logic is
// in handlers.ts; this is the Worker entry point.

import type { Env } from './env';
import { receiver } from './handlers';

export default {
  // `GET` is a health check; Slack's requests (events, shortcuts, modal submissions) are POSTs.
  fetch(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    if (req.method !== 'POST') return new Response('slinky\n');
    return receiver(env, (p) => ctx.waitUntil(p))(req);
  },
};
