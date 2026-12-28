export type SanitizeMode = 'edit' | 'reply' | 'both';

export interface Env {
  SLACK_SIGNING_SECRET: string; // secret — verify incoming events
  SLACK_USER_TOKEN: string;     // secret — xoxp, edits as you / deletes as admin
  SLACK_BOT_TOKEN?: string;     // secret — xoxb, replies / previews / nudge DMs / move re-posts
  OWNER_USER_ID: string;        // var    — the app owner's Slack user id (Uxxxx)
  SANITIZE_MODE?: string;       // var    — edit | reply | both (default: both)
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
  PENDING?: KVNamespace;        // kv     — pending move previews (ts → action)
}
