import { describe, expect, it, vi } from 'vitest';
import { fakeSleep, type Route } from '@open-athena/thrds/testing';
import { clients } from '../src/clients';
import type { Card, PendingAction } from '../src/command';
import type { Env } from '../src/env';
import { execute, handleEvent, runOn, strip } from '../src/handlers';
import { buildNudge } from '../src/nudge';
import { env, fail, fakeWeb, ok, recording } from './fake';

// Clients over a recording Slack.
// Retry waits are recorded (`waits`), not slept.
function slack(routes: Record<string, Route>, e: Env = env, web?: typeof fetch) {
  const { fetch, calls } = recording(routes);
  const { sleep, waits } = fakeSleep();
  return { c: clients(e, { fetch, web, sleep }), calls, waits };
}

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

  it("replies to the owner's own message too, by default, leaving it as it was", async () => {
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000008' }) });
    await handleEvent(msg('U0OWNER', tracked), env, c);
    expect(calls()).toEqual([
      {
        as: 'bot', http: 'POST', method: 'chat.postMessage',
        body: { channel: 'C0CH', text: '(sans tracking: https://example.com/a?id=1)', unfurl_links: false, unfurl_media: false, thread_ts: '7.000007' },
      },
    ]);
  });

  it("with SANITIZE_MODE both, edits the owner's own message in place (text only)", async () => {
    const e = { ...env, SANITIZE_MODE: 'both' };
    const { c, calls } = slack({ 'chat.update': ok() });
    await handleEvent(msg('U0OWNER', tracked), e, c);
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
    expect(errors.mock.calls).toEqual([['slinky: sanitize reply failed: not_in_channel']]);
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

describe('media replies', () => {
  const e = { ...env, MEDIA_HOSTS: 'x.com,instagram.com', ENRICH_HOSTS: 'x.com,instagram.com' };
  const msg = (text: string) => ({ type: 'message', user: 'U0ANN', text, channel: 'C0CH', ts: '7.000007' });
  const file = (body: string, type = 'video/mp4') => () =>
    new Response(body, { headers: { 'content-type': type, 'content-length': String(body.length) } });
  const UPLOAD = 'https://files.slack.com/upload/v1/';
  // Each getUploadURLExternal hands out the next file id (F01, F02, …) and its upload URL.
  const uploads = (n: number) => ({
    'files.getUploadURLExternal': Array.from({ length: n }, (_, i) => ok({ upload_url: `${UPLOAD}${i + 1}`, file_id: `F0${i + 1}` })),
    upload_url: { body: 'OK' },
    'files.completeUploadExternal': ok({ files: [] }),
  });
  const nasa = () => Response.json({
    status: { text: 'Liftoff!', author: { screen_name: 'nasa' }, media: { videos: [{ url: 'https://video.twimg.com/4k.mp4', formats: [{ url: 'https://video.twimg.com/720.mp4', bitrate: 2_000_000, container: 'mp4' }] }] } },
  });

  it("uploads an X post's video into the thread, quoting its text, with the sanitize note instead of a separate reply; ⏳ while working", async () => {
    const web = fakeWeb({ 'https://api.fxtwitter.com/2/status/123': nasa, 'https://video.twimg.com/720.mp4': file('MP4DATA') });
    const ew = { ...e, WORKING_EMOJI: 'hourglass_flowing_sand' };
    const { c, calls } = slack({ 'reactions.add': ok(), 'reactions.remove': ok(), ...uploads(1) }, ew, web.fetch);
    await handleEvent(msg('<https://x.com/nasa/status/123?s=20|x.com/nasa/status/123>'), ew, c);
    // The video is fetched to check its type and size, then again as the upload's stream.
    expect(web.urls()).toEqual(['https://api.fxtwitter.com/2/status/123', 'https://video.twimg.com/720.mp4', 'https://video.twimg.com/720.mp4']);
    const reaction = { channel: 'C0CH', timestamp: '7.000007', name: 'hourglass_flowing_sand' };
    expect(calls()).toEqual([
      { as: 'bot', http: 'POST', method: 'reactions.add', body: reaction },
      { as: 'bot', http: 'POST', method: 'files.getUploadURLExternal', body: { filename: 'x-123.mp4', length: '7' } },
      // Streamed: sent with its `Content-Length`.
      { as: 'none', http: 'POST', method: 'upload_url', body: {}, bytes: 'MP4DATA', length: 7 },
      {
        as: 'bot', http: 'POST', method: 'files.completeUploadExternal',
        body: {
          files: [{ id: 'F01', title: '@nasa' }], channel_id: 'C0CH', thread_ts: '7.000007',
          initial_comment: '*<https://x.com/nasa|@nasa>*\n(sans tracking: https://x.com/nasa/status/123)\n>>> Liftoff!',
        },
      },
      { as: 'bot', http: 'POST', method: 'reactions.remove', body: reaction },
    ]);
  });

  it('falls back to vxtwitter when fxtwitter refuses', async () => {
    const blocked = () => new Response('<!DOCTYPE html><title>Attention Required! | Cloudflare</title>', { status: 403, headers: { 'content-type': 'text/html' } });
    const web = fakeWeb({
      'https://api.fxtwitter.com/2/status/123': blocked,
      'https://api.vxtwitter.com/i/status/123': () => Response.json({ user_screen_name: 'nasa', text: 'Liftoff!', media_extended: [{ type: 'video', url: 'https://video.twimg.com/v.mp4' }] }),
      'https://video.twimg.com/v.mp4': file('MP4'),
    });
    const { c, calls } = slack(uploads(1), e, web.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('https://x.com/nasa/status/123'), e, c);
    expect(errors.mock.calls).toEqual([['slinky: fxtwitter 403 for 123: <!DOCTYPE html><title>Attention Required! | Cloudflare</title>']]);
    errors.mockRestore();
    expect(calls().map(({ method, body, bytes }) => [method, body.files ?? body.filename ?? bytes])).toEqual([
      ['files.getUploadURLExternal', 'x-123.mp4'],
      ['upload_url', 'MP4'],
      ['files.completeUploadExternal', [{ id: 'F01', title: '@nasa' }]],
    ]);
  });

  it("uploads an Instagram carousel's photos together, as one reply", async () => {
    const ctx = {
      gql_data: { shortcode_media: {
        owner: { username: 'hellgateny' },
        edge_media_to_caption: { edges: [{ node: { text: 'Looks like a bike lane is back on the menu.' } }] },
        edge_sidecar_to_children: { edges: [1, 2, 3].map((i) => ({ node: { is_video: false, display_url: `https://cdn/${i}.jpg` } })) },
      } },
    };
    const web = fakeWeb({
      'https://www.instagram.com/p/Dgxy5HPjTsw/embed/captioned/': () => new Response(`{"contextJSON":${JSON.stringify(JSON.stringify(ctx))}}`),
      'https://cdn/1.jpg': file('JPG1', 'image/jpeg'),
      'https://cdn/2.jpg': file('JPG2', 'image/jpeg'),
      'https://cdn/3.jpg': file('JPG3', 'image/jpeg'),
    });
    const { c, calls } = slack(uploads(3), e, web.fetch);
    expect(await runOn({ text: '<https://www.instagram.com/p/Dgxy5HPjTsw/?img_index=3>', channel: 'C0CH', ts: '7.000007', thread: '7.000007' }, { ...e, ENRICH_HOSTS: '' }, c))
      .toBe('🎬 uploaded 3 photos');
    expect(calls().filter(({ method }) => method !== 'conversations.join').map(({ method, body, bytes }) => [method, body.filename ?? bytes ?? body])).toEqual([
      ['files.getUploadURLExternal', 'instagram-Dgxy5HPjTsw-1.jpg'],
      ['upload_url', 'JPG1'],
      ['files.getUploadURLExternal', 'instagram-Dgxy5HPjTsw-2.jpg'],
      ['upload_url', 'JPG2'],
      ['files.getUploadURLExternal', 'instagram-Dgxy5HPjTsw-3.jpg'],
      ['upload_url', 'JPG3'],
      ['files.completeUploadExternal', {
        files: [1, 2, 3].map((i) => ({ id: `F0${i}`, title: '@hellgateny' })), channel_id: 'C0CH', thread_ts: '7.000007',
        initial_comment: '*<https://www.instagram.com/hellgateny/|@hellgateny>*\n>>> Looks like a bike lane is back on the menu.',
      }],
    ]);
  });

  it("falls back to the mirror without embed data, and skips what's neither video nor image (then enriches as before)", async () => {
    const web = fakeWeb({
      'https://www.instagram.com/p/DgAnElDTnDQ/embed/captioned/': () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }),
      'https://eeinstagram.com/videos/DgAnElDTnDQ/1': file('<html>', 'text/html'),
    });
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000008' }) }, { ...e, ENRICH_HOSTS: 'x.com' }, web.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('https://www.instagram.com/reel/DgAnElDTnDQ/ and https://x.com/nasa/status/9'), { ...e, MEDIA_HOSTS: 'instagram.com', ENRICH_HOSTS: 'x.com' }, c);
    errors.mockRestore();
    expect(web.urls()).toEqual(['https://www.instagram.com/p/DgAnElDTnDQ/embed/captioned/', 'https://eeinstagram.com/videos/DgAnElDTnDQ/1']);
    expect(calls().map(({ method, body }) => [method, body.text])).toEqual([['chat.postMessage', 'Better preview: https://fixupx.com/nasa/status/9']]);
  });

  // The video checks out, then fails (or changes) when it's fetched again as the upload's stream.
  const flaky = (again: () => Response) => {
    let gets = 0;
    return fakeWeb({
      'https://api.fxtwitter.com/2/status/123': nasa,
      'https://video.twimg.com/720.mp4': () => (gets++ === 0 ? file('MP4DATA')() : again()),
    });
  };

  it('shares nothing when the re-fetch fails (logged with the status, not retried)', async () => {
    const web = flaky(() => new Response('gone', { status: 404 }));
    const { c, calls, waits } = slack(uploads(1), e, web.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('https://x.com/nasa/status/123'), { ...e, ENRICH_HOSTS: '' }, c);
    expect(errors.mock.calls).toEqual([['slinky: uploading x-123 failed: refetching https://video.twimg.com/720.mp4: 404']]);
    errors.mockRestore();
    expect(web.urls()).toEqual(['https://api.fxtwitter.com/2/status/123', ...Array(2).fill('https://video.twimg.com/720.mp4')]);
    expect(waits).toEqual([]);
    expect(calls().map(({ method }) => method)).toEqual(['files.getUploadURLExternal']);
  });

  it("shares nothing when the re-fetch can't connect (logged with the cause, not retried)", async () => {
    const web = flaky(() => { throw new TypeError('Network connection lost.'); });
    const { c, calls, waits } = slack(uploads(1), e, web.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('https://x.com/nasa/status/123'), { ...e, ENRICH_HOSTS: '' }, c);
    expect(errors.mock.calls).toEqual([['slinky: uploading x-123 failed: refetching https://video.twimg.com/720.mp4: Network connection lost.']]);
    errors.mockRestore();
    expect(waits).toEqual([]);
    expect(calls().map(({ method }) => method)).toEqual(['files.getUploadURLExternal']);
  });

  it("shares nothing when the video's size changed between the check and the upload (logged, not retried)", async () => {
    const web = flaky(() => new Response('MP4DATA+MORE', { headers: { 'content-type': 'video/mp4' } }));
    const { c, calls, waits } = slack(uploads(1), e, web.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('https://x.com/nasa/status/123'), { ...e, ENRICH_HOSTS: '' }, c);
    expect(errors.mock.calls).toEqual([['slinky: uploading x-123 failed: upload: the stream yielded more than 7 bytes']]);
    errors.mockRestore();
    expect(waits).toEqual([]);
    // The POST failed while sending (the fake records none), and nothing was shared.
    expect(calls().map(({ method }) => method)).toEqual(['files.getUploadURLExternal']);
  });

  it('skips a video over MEDIA_MAX_MB without reading it', async () => {
    const big = () => new Response('x', { headers: { 'content-type': 'video/mp4', 'content-length': String(2 * 1024 * 1024) } });
    const web = fakeWeb({
      'https://api.fxtwitter.com/2/status/123': () => Response.json({ status: { text: 't', author: { screen_name: 'a' }, media: { videos: [{ url: 'https://video.twimg.com/v.mp4' }] } } }),
      'https://video.twimg.com/v.mp4': big,
    });
    const { c, calls } = slack({}, { ...e, ENRICH_HOSTS: '' }, web.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleEvent(msg('https://x.com/a/status/123'), { ...e, ENRICH_HOSTS: '', MEDIA_MAX_MB: '1' }, c);
    expect(errors.mock.calls).toEqual([['slinky: skipping https://video.twimg.com/v.mp4: 200 video/mp4 2097152 bytes']]);
    errors.mockRestore();
    expect(calls()).toEqual([]);
  });
});

describe('runOn (the "Fetch video / clean link" shortcut, or a pasted link to someone else\'s message)', () => {
  const e = { ...env, MEDIA_HOSTS: 'x.com', ENRICH_HOSTS: '' };
  const fx = (videos: unknown[]) => () => Response.json({ status: { text: 'Liftoff!', author: { screen_name: 'nasa' }, media: { videos } } });
  const join = { as: 'bot', http: 'POST', method: 'conversations.join', body: { channel: 'C0CH' } };
  const reply = { user: 'U0ANN', text: 'https://x.com/nasa/status/123', channel: 'C0CH', ts: '7.000009', thread: '7.000007' };

  it("joins a public channel it isn't in, and uploads into the message's thread", async () => {
    const web = fakeWeb({
      'https://api.fxtwitter.com/2/status/123': fx([{ url: 'https://video.twimg.com/v.mp4' }]),
      'https://video.twimg.com/v.mp4': () => new Response('MP4', { headers: { 'content-type': 'video/mp4' } }),
    });
    const { c, calls } = slack({
      'conversations.join': ok({ channel: { id: 'C0CH' } }),
      'files.getUploadURLExternal': ok({ upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F0VID' }),
      upload_url: { body: 'OK' },
      'files.completeUploadExternal': ok({ files: [{ id: 'F0VID' }] }),
    }, e, web.fetch);
    expect(await runOn(reply, e, c)).toBe('👋 joined <#C0CH>\n🎬 uploaded 1 video');
    expect(calls().map(({ method, body }) => [method, body.thread_ts])).toEqual([
      ['conversations.join', undefined],
      ['files.getUploadURLExternal', undefined],
      ['upload_url', undefined],
      ['files.completeUploadExternal', '7.000007'],
    ]);
    expect(calls()[0]).toEqual(join);
    // Without a `Content-Length` the video is read into memory: fetched once, and its POST
    // isn't streamed (no `length`).
    expect(web.urls()).toEqual(['https://api.fxtwitter.com/2/status/123', 'https://video.twimg.com/v.mp4']);
    expect(calls()[2]).toEqual({ as: 'none', http: 'POST', method: 'upload_url', body: {}, bytes: 'MP4' });
  });

  it('says when a linked post has no video, or there was nothing to do', async () => {
    const web = fakeWeb({ 'https://api.fxtwitter.com/2/status/123': fx([]) });
    const { c } = slack({ 'conversations.join': ok({ warning: 'already_in_channel' }) }, e, web.fetch);
    expect([
      await runOn(reply, e, c),
      await runOn({ ...reply, text: 'no links here' }, e, c),
    ]).toEqual([
      '🤷 no video or photo I could get from the linked post',
      '🤷 nothing to do: no tracking params, videos, or links to enrich',
    ]);
  });

  it("explains a private channel it can't join", async () => {
    const { c, calls } = slack({
      'conversations.join': fail('method_not_supported_for_channel_type'),
      'chat.postMessage': fail('not_in_channel'),
    }, e);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const status = await runOn({ ...reply, channel: 'C0PRIV', text: 'https://example.com/?utm_source=x' }, e, c);
    errors.mockRestore();
    expect(status).toBe("⚠️ sanitize reply: not_in_channel (couldn't join <#C0PRIV>: method_not_supported_for_channel_type; if it's private, `/invite @Slinky` there)");
    expect(calls().map(({ method, body }) => [method, body.thread_ts])).toEqual([['conversations.join', undefined], ['chat.postMessage', '7.000007']]);
  });
});

describe('a DM with a link to someone else\'s message', () => {
  it("runs slinky's link handling on it (strip only works on the owner's own), replying in its thread", async () => {
    const link = 'https://hccs.slack.com/archives/C0CH/p7000009?thread_ts=7.000007&cid=C0CH';
    const dmMsg = {
      type: 'message', channel_type: 'im', channel: 'D0DM', user: 'U0OWNER', ts: '9.000001', text: `<${link}>`,
      attachments: [{ is_msg_unfurl: true, channel_id: 'C0CH', ts: '7.000009', author_id: 'U0ANN', text: 'https://example.com/?utm_source=x', from_url: link }],
    };
    const { c, calls } = slack({
      'conversations.join': ok({ warning: 'already_in_channel' }),
      'chat.postMessage': ok({ ts: '8.000008' }),
    });
    await handleEvent(dmMsg, env, c);
    expect(calls().map(({ method, body }) => [method, body.channel, body.thread_ts ?? null, body.text ?? null])).toEqual([
      ['conversations.join', 'C0CH', null, null],
      ['chat.postMessage', 'C0CH', '7.000007', '(sans tracking: https://example.com/)'],
      ['chat.postMessage', 'D0DM', null, '🧹 replied with the clean URL'],
    ]);
  });
});

