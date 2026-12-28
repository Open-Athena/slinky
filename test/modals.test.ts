import { describe, expect, test } from 'vitest';
import { moveModal, stripModal, trunc, type ModalMeta } from '../src/modals';

const META: ModalMeta = { ref: { channel: 'C0ABCD', ts: '1700000000.123456' }, authorId: 'U0OWNER', text: 'hi' };

describe('stripModal', () => {
  test('one pre-checked option per preview, valued by 1-based index', () => {
    const cf = { from_url: 'https://en.wikipedia.org/wiki/Cloudflare', title: 'Cloudflare' };
    const bare = { title_link: 'https://ctbk.dev/' };
    const options = [
      {
        text: { type: 'plain_text', text: 'Cloudflare' },
        description: { type: 'plain_text', text: 'https://en.wikipedia.org/wiki/Cloudflare' },
        value: '1',
      },
      {
        text: { type: 'plain_text', text: 'https://ctbk.dev/' },
        description: { type: 'plain_text', text: 'https://ctbk.dev/' },
        value: '2',
      },
    ];
    expect(stripModal([cf, bare], META)).toEqual({
      type: 'modal',
      callback_id: 'strip_select',
      private_metadata: JSON.stringify(META),
      title: { type: 'plain_text', text: 'Remove link previews' },
      submit: { type: 'plain_text', text: 'Remove' },
      close: { type: 'plain_text', text: 'Cancel' },
      blocks: [{
        type: 'input',
        block_id: 'cards',
        label: { type: 'plain_text', text: 'Previews to remove' },
        element: { type: 'checkboxes', action_id: 'pick', options, initial_options: options },
      }],
    });
  });
});

describe('moveModal', () => {
  test('asks for a link into the destination thread, carrying the message in metadata', () => {
    expect(moveModal(META)).toEqual({
      type: 'modal',
      callback_id: 'move_select',
      private_metadata: JSON.stringify(META),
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
    });
  });
});

describe('trunc', () => {
  test('leaves short strings, ellipsizes long ones to the limit', () => {
    expect(trunc('abc', 5)).toBe('abc');
    expect(trunc('abcdefgh', 5)).toBe('abcd…');
  });
});
