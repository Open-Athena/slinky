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
// previews never re-fire); sanitizeText is idempotent; commands are owner-gated.

import { clients } from './clients';
import type { Env } from './env';
import { handleEvent, handleInteraction, type Interaction, type SlackEvent } from './handlers';
import { verifySlackSignature } from './slack';

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method !== 'POST') return new Response('slinky\n', { status: 200 });

    const body = await req.text();
    if (!(await verifySlackSignature(req.headers, body, env.SLACK_SIGNING_SECRET))) {
      return new Response('bad signature', { status: 401 });
    }

    // Interactivity (shortcuts, modal submissions) arrives form-encoded as `payload=<json>`.
    if ((req.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) {
      const raw = new URLSearchParams(body).get('payload');
      if (!raw) return new Response('', { status: 200 });
      return handleInteraction(JSON.parse(raw) as Interaction, env, clients(env), ctx);
    }

    const payload = JSON.parse(body) as {
      type?: string;
      challenge?: string;
      event?: SlackEvent;
    };

    // One-time Request-URL handshake when you configure event subscriptions.
    if (payload.type === 'url_verification') {
      return Response.json({ challenge: payload.challenge });
    }
    // A slow ack makes Slack retry (dup work); the idempotent guards make a retry harmless,
    // but short-circuit anyway.
    if (req.headers.get('x-slack-retry-num')) return new Response('ok', { status: 200 });

    if (payload.type === 'event_callback' && payload.event) {
      ctx.waitUntil(handleEvent(payload.event, env, clients(env)));
    }
    return new Response('ok', { status: 200 });
  },
};
