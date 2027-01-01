export type SanitizeMode = 'edit' | 'reply' | 'both';

export interface Env {
  SLACK_SIGNING_SECRET: string; // secret — verify incoming events
  SLACK_USER_TOKEN: string;     // secret — xoxp, edits as you / deletes as admin
  SLACK_BOT_TOKEN?: string;     // secret — xoxb, replies / previews / nudge DMs / move re-posts
  OWNER_USER_ID: string;        // var    — the app owner's Slack user id (Uxxxx)
  SANITIZE_MODE?: string;       // var    — edit | reply | both (default: reply)
  REPLY_PREFIX?: string;        // var    — sanitize-reply prefix (default: "sans tracking: ")
  REPLY_UNFURL?: string;        // var    — "true" to let the sanitize reply unfurl
  ENRICH_HOSTS?: string;        // var    — comma-separated hosts to enrich
  MEDIA_HOSTS?: string;         // var    — x.com / twitter.com / instagram.com: upload linked posts' videos (+ Instagram photos)
  MEDIA_MAX_MB?: string;        // var    — per-file cap for those uploads (default 25)
  WORKING_EMOJI?: string;       // var    — reaction shown on a message while slinky fetches its media (empty ⇒ none)
  PREVIEW_BEFORE_SEND?: string; // var    — "false" to run a DM move immediately (no 👍 gate)
  PREVIEW_TTL_SEC?: string;     // var    — pending-preview TTL in seconds (default 3600)
  NUDGE_EMOJI?: string;         // var    — reaction shortcode that triggers a thread nudge
  NUDGERS?: string;             // var    — comma-sep user ids allowed to nudge (default: owner)
  NUDGE_TEXT?: string;          // var    — override the nudge DM body ({author} interpolated)
  NUDGE_IMAGE_URLS?: string;    // var    — comma-sep screenshot URLs for the nudge DM
  APPROVAL_CHANNEL?: string;    // var    — private channel id: ask there before replying to others' messages (empty ⇒ reply directly)
  AUTO_CHANNELS?: string;       // var    — comma-sep channel ids where slinky replies without asking anyway
  APPROVAL_TTL_SEC?: string;    // var    — how long an approval card waits (default 7 days)
  BACKFILL_MAX?: string;        // var    — most cards one `backfill` DM posts (default 15)
  REQUEST_EMOJI?: string;       // var    — reaction shortcode with which anyone asks slinky to unroll a message (empty ⇒ off)
  PENDING?: KVNamespace;        // kv     — pending move previews (ts → action), approval jobs
}
