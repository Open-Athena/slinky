import { describe, expect, it, vi } from 'vitest';
import { SlackApiError } from '@open-athena/thrds';
import { fakeSlack, type Route } from '@open-athena/thrds/testing';
import { clients } from '../src/clients';
import type { Card, PendingAction } from '../src/command';
import type { Env } from '../src/env';
import { execute, handleEvent, strip } from '../src/handlers';
import { buildNudge } from '../src/nudge';

const env: Env = {
  SLACK_SIGNING_SECRET: 'secret',
  SLACK_USER_TOKEN: 'xoxp-user',
  SLACK_BOT_TOKEN: 'xoxb-bot',
  OWNER_USER_ID: 'U0OWNER',
};

const AS: Record<string, string> = { 'Bearer xoxp-user': 'user', 'Bearer xoxb-bot': 'bot' };

// A recording Slack: every call as `{as, http, method, body}`, `as` naming the token used.
function slack(routes: Record<string, Route>, e: Env = env) {
  const fake = fakeSlack(routes);
  const tokens: string[] = [];
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get('authorization') ?? '');
    return fake.fetch(input, init);
  }) as typeof globalThis.fetch;
  const calls = () => fake.calls.map(({ http, method, body }, i) => ({ as: AS[tokens[i]] ?? tokens[i], http, method, body }));
  return { c: clients(e, { fetch }), calls };
}

const ok = (body: Record<string, unknown> = {}) => ({ body: { ok: true, ...body } });
const fail = (error: string) => ({ body: { ok: false, error } });

describe('execute (move)', () => {
  const blocks = [{ type: 'rich_text', elements: [] }];
  const action: PendingAction = {
    op: 'move',
    source: { channel: 'C0SRC', ts: '2.000002' },
    target: { channel: 'C0DEST', thread_ts: '1.000001' },
    authorId: 'U0ANN',
    text: 'hi',
    blocks,
  };
  const ann = ok({ user: { profile: { display_name: 'Ann', real_name: 'Ann Smith', image_72: 'https://a/72.png', image_192: 'https://a/192.png' } } });
  const lookup = { as: 'bot', http: 'GET', method: 'users.info', body: { user: 'U0ANN' } };
  const repost = {
    as: 'bot', http: 'POST', method: 'chat.postMessage',
    body: { channel: 'C0DEST', text: 'hi', blocks, thread_ts: '1.000001', username: 'Ann', icon_url: 'https://a/72.png' },
  };
  const del = { as: 'user', http: 'POST', method: 'chat.delete', body: { channel: 'C0SRC', ts: '2.000002' } };

  it('re-posts as the author with the bot, then deletes with the user token', async () => {
    const { c, calls } = slack({ 'users.info': ann, 'chat.postMessage': ok({ ts: '3.000003' }), 'chat.delete': ok() });
    expect(await execute(action, c)).toEqual({ ok: true });
    expect(calls()).toEqual([lookup, repost, del]);
  });

  it("re-posts plainly when the author can't be looked up", async () => {
    const { c, calls } = slack({ 'users.info': fail('user_not_found'), 'chat.postMessage': ok({ ts: '3.000003' }), 'chat.delete': ok() });
    expect(await execute(action, c)).toEqual({ ok: true });
    expect(calls()).toEqual([
      lookup,
      { ...repost, body: { channel: 'C0DEST', text: 'hi', blocks, thread_ts: '1.000001' } },
      del,
    ]);
  });

  it('names a deactivated author, falling back to their handle', async () => {
    const gone = ok({ user: { name: 'ann', deleted: true, profile: { image_72: 'https://a/72.png' } } });
    const { c, calls } = slack({ 'users.info': gone, 'chat.postMessage': ok({ ts: '3.000003' }), 'chat.delete': ok() });
    expect(await execute(action, c)).toEqual({ ok: true });
    expect(calls()).toEqual([lookup, { ...repost, body: { ...repost.body, username: 'ann' } }, del]);
  });

  it("doesn't delete when the re-post fails", async () => {
    const { c, calls } = slack({ 'users.info': ann, 'chat.postMessage': fail('channel_not_found') });
    expect(await execute(action, c)).toEqual({ ok: false, error: 're-post failed: channel_not_found' });
    expect(calls()).toEqual([lookup, repost]);
  });

  it('reports a failed delete', async () => {
    const { c, calls } = slack({ 'users.info': ann, 'chat.postMessage': ok({ ts: '3.000003' }), 'chat.delete': fail('cant_delete_message') });
    expect(await execute(action, c)).toEqual({ ok: false, error: "re-posted, but couldn't delete original: cant_delete_message" });
    expect(calls()).toEqual([lookup, repost, del]);
  });
});

describe('strip', () => {
  const wiki: Card = { from_url: 'https://en.wikipedia.org/wiki/Cloudflare', title: 'Cloudflare - Wikipedia' };
  const gh: Card = { from_url: 'https://github.com/cloudflare/workerd', title: 'cloudflare/workerd' };
  const src = { ref: { channel: 'C0CH', ts: '5.000005' }, authorId: 'U0OWNER', text: 'two links' };
  const content = { channel: 'C0CH', ts: '5.000005', text: 'two links' };

  it('reads the cards with a no-op update, then re-submits the kept ones', async () => {
    const { c, calls } = slack({ 'chat.update': [ok({ message: { attachments: [wiki, gh] } }), ok()] });
    expect(await strip(src, { all: false, indices: [2], terms: [] }, env, c)).toEqual('🧹 removed 1 preview: cloudflare/workerd');
    expect(calls()).toEqual([
      { as: 'user', http: 'POST', method: 'chat.update', body: content },
      { as: 'user', http: 'POST', method: 'chat.update', body: { ...content, attachments: [wiki] } },
    ]);
  });

  it("uses the shortcut payload's cards, and re-sends blocks rather than text", async () => {
    const blocks = [{ type: 'rich_text', elements: [] }];
    const { c, calls } = slack({ 'chat.update': ok() });
    expect(await strip({ ...src, blocks, cards: [wiki, gh] }, { all: true }, env, c)).toEqual(
      '🧹 removed 2 previews: Cloudflare - Wikipedia, cloudflare/workerd',
    );
    expect(calls()).toEqual([
      { as: 'user', http: 'POST', method: 'chat.update', body: { channel: 'C0CH', ts: '5.000005', blocks, attachments: [] } },
    ]);
  });

  it("refuses someone else's message without calling Slack", async () => {
    const { c, calls } = slack({});
    expect(await strip({ ...src, authorId: 'U0ANN' }, { all: true }, env, c)).toEqual('⚠️ can only remove previews from your own messages');
    expect(calls()).toEqual([]);
  });

  it("reports Slack's error", async () => {
    const { c } = slack({ 'chat.update': fail('message_not_found') });
    expect(await strip(src, { all: true }, env, c)).toEqual('⚠️ message_not_found');
  });
});

describe('handleEvent (passive)', () => {
  const msg = (user: string, text: string) => ({ type: 'message', user, text, channel: 'C0CH', ts: '7.000007' });
  const tracked = 'see https://example.com/a?utm_source=x&id=1';

  it("edits the owner's own message in place (text only)", async () => {
    const { c, calls } = slack({ 'chat.update': ok() });
    await handleEvent(msg('U0OWNER', tracked), env, c);
    expect(calls()).toEqual([
      { as: 'user', http: 'POST', method: 'chat.update', body: { channel: 'C0CH', ts: '7.000007', text: 'see https://example.com/a?id=1' } },
    ]);
  });

  it("replies to someone else's, with unfurls suppressed", async () => {
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000008' }) });
    await handleEvent(msg('U0ANN', tracked), env, c);
    expect(calls()).toEqual([
      {
        as: 'bot', http: 'POST', method: 'chat.postMessage',
        body: { channel: 'C0CH', text: '(sans tracking: https://example.com/a?id=1)', unfurl_links: false, unfurl_media: false, thread_ts: '7.000007' },
      },
    ]);
  });

  it('enriches with a mirror link, unfurling links', async () => {
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000008' }) }, { ...env, ENRICH_HOSTS: 'x.com' });
    await handleEvent(msg('U0ANN', 'look https://x.com/nasa/status/123'), { ...env, ENRICH_HOSTS: 'x.com' }, c);
    expect(calls()).toEqual([
      {
        as: 'bot', http: 'POST', method: 'chat.postMessage',
        body: { channel: 'C0CH', text: 'Better preview: https://fixupx.com/nasa/status/123', unfurl_links: true, thread_ts: '7.000007' },
      },
    ]);
  });

  it('carries on to enrich after a failed sanitize reply', async () => {
    const e = { ...env, ENRICH_HOSTS: 'x.com' };
    const { c, calls } = slack({ 'chat.postMessage': [fail('not_in_channel'), ok({ ts: '8.000008' })] }, e);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('U0ANN', 'https://x.com/nasa/status/123?s=20'), e, c);
    expect(errors.mock.calls.map(([what, err]) => [what, (err as SlackApiError).code])).toEqual([
      ['slinky: sanitize reply failed:', 'not_in_channel'],
    ]);
    errors.mockRestore();
    expect(calls().map(({ body }) => body.text)).toEqual([
      '(sans tracking: https://x.com/nasa/status/123)',
      'Better preview: https://fixupx.com/nasa/status/123',
    ]);
  });

  it('ignores bot messages and edits', async () => {
    const { c, calls } = slack({});
    await handleEvent({ ...msg('U0ANN', tracked), bot_id: 'B0' }, env, c);
    await handleEvent({ ...msg('U0ANN', tracked), subtype: 'message_changed' }, env, c);
    expect(calls()).toEqual([]);
  });
});

describe('nudge', () => {
  it("DMs the reacted message's author a how-to linking back to it", async () => {
    const e = { ...env, NUDGE_EMOJI: 'thread' };
    const permalink = 'https://hccs.slack.com/archives/C0CH/p7000007';
    const { c, calls } = slack({
      'chat.getPermalink': ok({ permalink }),
      'conversations.open': ok({ channel: { id: 'D0ANN' } }),
      'chat.postMessage': ok({ ts: '9.000009' }),
    }, e);
    const reaction = { type: 'reaction_added', user: 'U0OWNER', reaction: 'thread', item: { type: 'message', channel: 'C0CH', ts: '7.000007' }, item_user: 'U0ANN' };
    await handleEvent(reaction, e, c);
    const { text, blocks } = buildNudge({ authorId: 'U0ANN', body: undefined, permalink, imageUrls: [] });
    expect(calls()).toEqual([
      { as: 'bot', http: 'GET', method: 'chat.getPermalink', body: { channel: 'C0CH', message_ts: '7.000007' } },
      { as: 'bot', http: 'POST', method: 'conversations.open', body: { users: 'U0ANN' } },
      { as: 'bot', http: 'POST', method: 'chat.postMessage', body: { channel: 'D0ANN', text, blocks, unfurl_links: false, unfurl_media: false } },
    ]);
  });

  it("ignores the trigger emoji from someone who isn't a nudger", async () => {
    const e = { ...env, NUDGE_EMOJI: 'thread' };
    const { c, calls } = slack({}, e);
    await handleEvent({ type: 'reaction_added', user: 'U0ANN', reaction: 'thread', item: { type: 'message', channel: 'C0CH', ts: '7.000007' }, item_user: 'U0BOB' }, e, c);
    expect(calls()).toEqual([]);
  });
});
