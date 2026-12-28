// Thread-reply nudges. An authorized "nudger" reacts with a trigger emoji (🧵 = the
// `thread` shortcode in HCCS, `redthread` in OA) on a message that landed in-channel instead
// of in a thread; slinky DMs the author a friendly, boilerplate how-to — so the reminder
// comes from a bot, not personally from an admin. The `reaction_added` event already carries
// `item_user` (the author), so no history read is needed.
//
// Pure message builders here; index.ts does the Slack glue (open DM, postMessage).

// Default DM body (mrkdwn). `{author}` is substituted with the author mention; a custom
// NUDGE_TEXT may include `{author}` too (else the mention is prepended).
export const DEFAULT_NUDGE_BODY =
  "Hi {author}! 👋 Friendly heads-up from the bot (not a person 🙂) — it looks like a reply " +
  "landed in the main channel instead of inside a thread. Threading keeps each conversation " +
  "together and easier to follow.\n\n" +
  "*To reply in a thread:* hover the message you're replying to → click the 💬 *Reply in " +
  "thread* icon → type in the panel that opens on the right. Leave the *Also send to " +
  "#channel* box unchecked unless you really want it in both places.\n\n" +
  "No worries at all — just for next time. Thanks! 🧵";

export interface NudgeArgs {
  authorId: string;
  body?: string;         // override for DEFAULT_NUDGE_BODY
  permalink?: string;    // link back to the offending message
  imageUrls?: string[];  // screenshot URLs → image blocks
}

// Build the DM: `text` is the notification fallback; `blocks` is the rich body.
export function buildNudge(args: NudgeArgs): { text: string; blocks: Record<string, unknown>[] } {
  const mention = `<@${args.authorId}>`;
  // Treat an empty/whitespace override as absent — unset wrangler vars arrive as "" (not
  // undefined), so `?? DEFAULT` alone would leave only the prepended mention.
  const template = args.body && args.body.trim() ? args.body : DEFAULT_NUDGE_BODY;
  const body = template.includes('{author}')
    ? template.replaceAll('{author}', mention)
    : `${mention} ${template}`;

  const blocks: Record<string, unknown>[] = [
    { type: 'section', text: { type: 'mrkdwn', text: body } },
  ];
  for (const url of args.imageUrls ?? []) {
    blocks.push({ type: 'image', image_url: url, alt_text: 'How to reply in a thread' });
  }
  if (args.permalink) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `Your message: <${args.permalink}|view>` }],
    });
  }
  return { text: 'Heads-up: reply in a thread next time 🧵', blocks };
}

// Who may trigger a nudge: the comma-separated NUDGERS list, defaulting to the owner.
export function nudgers(nudgersCsv: string | undefined, ownerId: string): Set<string> {
  const ids = (nudgersCsv ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return new Set(ids.length ? ids : [ownerId]);
}
