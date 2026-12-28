// Block Kit modals opened by slinky's message shortcuts (⋯ menu on a message). Pure builders,
// tested for exact output; handlers.ts opens them (views.open) and handles their submissions.
import { encodePrivateMetadata } from '@open-athena/thrds';
import { cardUrl, type Card } from './command';

// Message-shortcut callback ids, as declared in manifest.yml.
export const STRIP_SHORTCUT = 'strip_previews';
export const MOVE_SHORTCUT = 'move_to_thread';
export const RUN_SHORTCUT = 'fetch_video';
// Modal callback ids.
export const STRIP_VIEW = 'strip_select';
export const MOVE_VIEW = 'move_select';

// What a modal carries from the shortcut to its submission, in `private_metadata` (Slack
// caps it at 3000 chars; callers check `fitsPrivateMetadata` first).
export interface ModalMeta {
  ref: { channel: string; ts: string };
  authorId?: string;
  text: string;
  blocks?: unknown[];
}

// Checkboxes, one per preview (value = its 1-based index), all pre-checked.
export function stripModal(previews: readonly Card[], meta: ModalMeta): Record<string, unknown> {
  const options = previews.map((c, i) => ({
    text: { type: 'plain_text', text: trunc(c.title || cardUrl(c) || `preview ${i + 1}`, 75) },
    description: { type: 'plain_text', text: trunc(cardUrl(c) || ' ', 75) },
    value: String(i + 1),
  }));
  return {
    type: 'modal',
    callback_id: STRIP_VIEW,
    private_metadata: encodePrivateMetadata(meta),
    title: { type: 'plain_text', text: 'Remove link previews' },
    submit: { type: 'plain_text', text: 'Remove' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [{
      type: 'input',
      block_id: 'cards',
      label: { type: 'plain_text', text: 'Previews to remove' },
      element: { type: 'checkboxes', action_id: 'pick', options, initial_options: options },
    }],
  };
}

export function moveModal(meta: ModalMeta): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: MOVE_VIEW,
    private_metadata: encodePrivateMetadata(meta),
    title: { type: 'plain_text', text: 'Move to thread' },
    submit: { type: 'plain_text', text: 'Move' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: 'dest',
        label: { type: 'plain_text', text: 'Link to a message in the destination thread' },
        element: { type: 'plain_text_input', action_id: 'link', placeholder: { type: 'plain_text', text: 'https://…slack.com/archives/…' } },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: 'slinky re-posts the message there as its author, then deletes the original.' }],
      },
    ],
  };
}

export function trunc(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
