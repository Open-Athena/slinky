import { beforeEach, describe, expect, it } from 'vitest';
import { fakeSleep, type Route } from '@open-athena/thrds/testing';
import type { HandlerContext } from '@open-athena/thrds/receiver';
import { cardBlocks, dmHint, type Job } from '../src/approval';
import { clients } from '../src/clients';
import type { Env } from '../src/env';
import { backfill, forgetIdentity, handleEvent, handleInteraction } from '../src/handlers';
import { RESPONSE_URL, env as base, fail, fakeKV, ok, recording } from './fake';

function slack(routes: Record<string, Route>, e: Env) {
  const { fetch, calls, said } = recording(routes);
  const { sleep } = fakeSleep();
  return { c: clients(e, { fetch, sleep }), calls, said };
}

// A context whose `waitUntil` work can be awaited.
function context() {
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void work.push(p) } as unknown as HandlerContext;
  return { ctx, settled: () => Promise.all(work) };
}

const tracked = 'see https://example.com/a?utm_source=x&id=1';
const note = '(sans tracking: https://example.com/a?id=1)';
const msg = { type: 'message', user: 'U0ANN', text: tracked, channel: 'C0CH', ts: '7.000007' };
const target = { user: 'U0ANN', text: tracked, channel: 'C0CH', ts: '7.000007', thread: '7.000007' };
const reply = { note, posts: [], enrich: null };
const key = 'approval:C0CH:7.000007';
const permalink = 'https://hccs.slack.com/archives/C0CH/p7000007';
const text = `<#C0CH> · <@U0ANN> · <${permalink}|message>\n_Would reply with the link without its tracking params._`;
const fallback = "Reply to <@U0ANN>'s message in <#C0CH>?";
const job: Job = { target, reply, text };
const WEEK = 7 * 86_400;
const MONTH = 30 * 86_400;

const noteIn = (channel: string, thread: string) => ({
  as: 'bot', http: 'POST', method: 'chat.postMessage',
  body: { channel, text: note, unfurl_links: false, unfurl_media: false, thread_ts: thread },
});
const cardUpdate = (decided: string) => ({
  as: 'bot', http: 'POST', method: 'chat.update',
  body: { channel: 'C0ADMIN', ts: '9.000009', text: fallback, blocks: cardBlocks(text, key, decided) },
});

beforeEach(() => forgetIdentity());

describe('approval', () => {
  const withKV = (initial: Record<string, unknown> = {}) => {
    const { kv, entries } = fakeKV(initial);
    return { e: { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv } as Env, entries };
  };

  it("asks in the approval channel instead of replying to someone else's message", async () => {
    const { e, entries } = withKV();
    const { c, calls } = slack({ 'chat.getPermalink': ok({ permalink }), 'chat.postMessage': ok({ ts: '9.000009' }) }, e);
    await handleEvent(msg, e, c);
    expect(calls()).toEqual([
      { as: 'bot', http: 'GET', method: 'chat.getPermalink', body: { channel: 'C0CH', message_ts: '7.000007' } },
      {
        as: 'bot', http: 'POST', method: 'chat.postMessage',
        body: { channel: 'C0ADMIN', text: fallback, blocks: cardBlocks(text, key), unfurl_links: true, unfurl_media: true },
      },
    ]);
    expect(entries()).toEqual({ [key]: { value: job, ttl: WEEK }, 'card:9.000009': { value: key, ttl: WEEK } });
  });

  it("doesn't ask about the owner's own messages, or in AUTO_CHANNELS", async () => {
    const { e, entries } = withKV();
    const { c, calls } = slack({ 'chat.update': ok(), 'chat.postMessage': ok({ ts: '8.000008' }) }, { ...e, AUTO_CHANNELS: 'C0TEST' });
    await handleEvent({ ...msg, user: 'U0OWNER' }, e, c);
    await handleEvent({ ...msg, channel: 'C0TEST' }, { ...e, AUTO_CHANNELS: 'C0TEST' }, c);
    expect(calls()).toEqual([noteIn('C0CH', '7.000007'), noteIn('C0TEST', '7.000007')]);
    expect(entries()).toEqual({
      [key]: { value: { target: { ...target, user: 'U0OWNER' }, reply, text: '', decided: 'posted' }, ttl: MONTH },
      'approval:C0TEST:7.000007': { value: { target: { ...target, channel: 'C0TEST' }, reply, text: '', decided: 'posted' }, ttl: MONTH },
    });
  });

  it("previews the reply in the card's thread when the card's own event arrives", async () => {
    const { e, entries } = withKV({ [key]: job });
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '9.000010' }) }, e);
    const card = { type: 'message', channel: 'C0ADMIN', bot_id: 'B0SLINKY', user: 'U0SLINKY', ts: '9.000009', text: fallback, blocks: cardBlocks(text, key) };
    await handleEvent(card, e, c);
    // Its other messages there (the previews themselves) are ignored.
    await handleEvent({ ...card, ts: '9.000010', text: note, blocks: undefined, thread_ts: '9.000009' }, e, c);
    expect(calls()).toEqual([noteIn('C0ADMIN', '9.000009')]);
    expect(entries()).toEqual({ [key]: { value: { ...job, card: '9.000009', previewed: true }, ttl: WEEK } });
  });

  it('posts the reply on "Post reply", from anyone in the approval channel, and redraws the card', async () => {
    const { e, entries } = withKV({ [key]: { ...job, card: '9.000009', previewed: true } });
    const { c, calls, said } = slack({ 'chat.postMessage': ok({ ts: '7.000008' }), 'chat.update': ok() }, e);
    const click = {
      type: 'block_actions', user: { id: 'U0BOB' }, channel: { id: 'C0ADMIN' }, trigger_id: 't', response_url: RESPONSE_URL,
      container: { message_ts: '9.000009' }, actions: [{ type: 'button', action_id: 'approval_post', value: key }],
    };
    const { ctx, settled } = context();
    await handleInteraction(click, e, c, ctx);
    await settled();
    expect(calls()).toEqual([noteIn('C0CH', '7.000007'), cardUpdate('✅ Posted by <@U0BOB>')]);
    expect(entries()).toEqual({ [key]: { value: { ...job, card: '9.000009', previewed: true, decided: '✅ Posted by <@U0BOB>' }, ttl: MONTH } });

    // A second click finds it decided.
    const again = context();
    await handleInteraction(click, e, c, again.ctx);
    await again.settled();
    expect(said()).toEqual([{ response_type: 'ephemeral', text: 'That one was already decided, or it expired.' }]);
  });

  it('skips on ❌ on the card', async () => {
    const { e, entries } = withKV({ [key]: { ...job, card: '9.000009' }, 'card:9.000009': key });
    const { c, calls } = slack({ 'chat.update': ok() }, e);
    await handleEvent({ type: 'reaction_added', user: 'U0BOB', reaction: 'x', item: { type: 'message', channel: 'C0ADMIN', ts: '9.000009' } }, e, c);
    expect(calls()).toEqual([cardUpdate('⏭ Skipped by <@U0BOB>')]);
    expect(entries()).toEqual({
      [key]: { value: { ...job, card: '9.000009', decided: '⏭ Skipped by <@U0BOB>' }, ttl: MONTH },
      'card:9.000009': { value: key },
    });
  });
});

describe('requests', () => {
  const history = ok({ messages: [{ ts: '7.000007', user: 'U0ANN', text: tracked }] });

  it('unrolls a message on REQUEST_EMOJI, without asking', async () => {
    const { kv, entries } = fakeKV();
    const e = { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv, REQUEST_EMOJI: 'slinky' } as Env;
    const { c, calls } = slack({ 'conversations.history': history, 'chat.postMessage': ok({ ts: '7.000008' }) }, e);
    await handleEvent({ type: 'reaction_added', user: 'U0BOB', reaction: 'slinky', item: { type: 'message', channel: 'C0CH', ts: '7.000007' } }, e, c);
    expect(calls()).toEqual([
      { as: 'bot', http: 'GET', method: 'conversations.history', body: { channel: 'C0CH', latest: '7.000007', oldest: '7.000007', inclusive: 'true', limit: '1' } },
      noteIn('C0CH', '7.000007'),
    ]);
    expect(entries()).toEqual({ [key]: { value: { target, reply, text: '', decided: 'posted' }, ttl: MONTH } });
  });

  it('decides a pending card as requested', async () => {
    const { kv, entries } = fakeKV({ [key]: { ...job, card: '9.000009' } });
    const e = { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv, REQUEST_EMOJI: 'slinky' } as Env;
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '7.000008' }), 'chat.update': ok() }, e);
    await handleEvent({ type: 'reaction_added', user: 'U0BOB', reaction: 'slinky', item: { type: 'message', channel: 'C0CH', ts: '7.000007' } }, e, c);
    expect(calls()).toEqual([noteIn('C0CH', '7.000007'), cardUpdate('✅ Requested by <@U0BOB>')]);
    expect(entries()).toEqual({ [key]: { value: { ...job, card: '9.000009', decided: '✅ Requested by <@U0BOB>' }, ttl: MONTH } });
  });

  it('leaves alone a message it already replied to', async () => {
    const { kv } = fakeKV({ [key]: { target, reply, text: '', decided: 'posted' } });
    const e = { ...base, PENDING: kv, REQUEST_EMOJI: 'slinky' } as Env;
    const { c, calls } = slack({}, e);
    await handleEvent({ type: 'reaction_added', user: 'U0BOB', reaction: 'slinky', item: { type: 'message', channel: 'C0CH', ts: '7.000007' } }, e, c);
    expect(calls()).toEqual([]);
  });

  it('leaves alone a message whose thread has its reply, with no record of it', async () => {
    const { kv } = fakeKV();
    const e = { ...base, PENDING: kv, REQUEST_EMOJI: 'slinky' } as Env;
    const { c, calls } = slack({
      'conversations.history': ok({ messages: [{ ts: '7.000007', user: 'U0ANN', text: tracked, reply_count: 1 }] }),
      'conversations.replies': ok({ messages: [{ ts: '7.000007', user: 'U0ANN' }, { ts: '7.000008', bot_id: 'B0SLINKY' }] }),
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
    }, e);
    await handleEvent({ type: 'reaction_added', user: 'U0BOB', reaction: 'slinky', item: { type: 'message', channel: 'C0CH', ts: '7.000007' } }, e, c);
    expect(calls().map((x) => x.method)).toEqual(['conversations.history', 'conversations.replies', 'auth.test']);
  });

  it("unrolls a thread's parent when a reply mentions @Slinky", async () => {
    const { kv } = fakeKV();
    const e = { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv } as Env;
    const { c, calls } = slack({
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }), 'conversations.history': history, 'chat.postMessage': ok({ ts: '7.000009' }),
    }, e);
    await handleEvent({ type: 'message', user: 'U0BOB', text: 'cc <@U0SLINKY>', channel: 'C0CH', ts: '7.000008', thread_ts: '7.000007' }, e, c);
    expect(calls()).toEqual([
      { as: 'bot', http: 'POST', method: 'auth.test', body: {} },
      { as: 'bot', http: 'GET', method: 'conversations.history', body: { channel: 'C0CH', latest: '7.000007', oldest: '7.000007', inclusive: 'true', limit: '1' } },
      noteIn('C0CH', '7.000007'),
    ]);
  });
});

describe('DMs from anyone but the owner', () => {
  const dmMsg = { type: 'message', channel_type: 'im', channel: 'D0ANN', user: 'U0ANN', ts: '8.000001' };
  const share = { is_share: true, is_msg_unfurl: true, channel_id: 'C0CH', ts: '7.000007', author_id: 'U0ANN', text: tracked };
  const withKV = (initial: Record<string, unknown> = {}) => {
    const { kv, entries } = fakeKV(initial);
    return { e: { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv } as Env, entries };
  };
  const status = (text: string) => ({ as: 'bot', http: 'POST', method: 'chat.postMessage', body: { channel: 'D0ANN', text, unfurl_links: false, unfurl_media: false } });
  const getPermalink = { as: 'bot', http: 'GET', method: 'chat.getPermalink', body: { channel: 'C0CH', message_ts: '7.000007' } };
  const readThread = { as: 'bot', http: 'GET', method: 'conversations.replies', body: { channel: 'C0CH', ts: '7.000007', limit: '200' } };

  it('unrolls a link DM\'d to it in the DM, without asking', async () => {
    const { e, entries } = withKV();
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000002' }) }, e);
    await handleEvent({ ...dmMsg, text: tracked }, e, c);
    expect(calls()).toEqual([noteIn('D0ANN', '8.000001')]);
    expect(Object.keys(entries())).toEqual(['approval:D0ANN:8.000001']);
  });

  it('answers anything else with a hint', async () => {
    const { e } = withKV();
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000002' }) }, e);
    await handleEvent({ ...dmMsg, text: 'hi slinky' }, e, c);
    expect(calls()).toEqual([status(dmHint([]))]);
  });

  it('unrolls a forwarded message in its thread, and says where', async () => {
    const { e, entries } = withKV();
    const { c, calls } = slack({
      'conversations.replies': ok({ messages: [{ ts: '7.000007', user: 'U0ANN' }] }),
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
      'chat.postMessage': ok({ ts: '7.000008' }),
      'chat.getPermalink': ok({ permalink }),
    }, e);
    await handleEvent({ ...dmMsg, text: '', attachments: [share] }, e, c);
    expect(calls()).toEqual([
      readThread,
      { as: 'bot', http: 'POST', method: 'auth.test', body: {} },
      noteIn('C0CH', '7.000007'),
      getPermalink,
      status(`✅ replied in <${permalink}|its thread>\n🧹 replied with the clean URL`),
    ]);
    expect(entries()).toEqual({ [key]: { value: { target, reply, text: '', decided: 'posted' }, ttl: MONTH } });
  });

  it("unrolls a forwarded message in the DM when it can't read its channel", async () => {
    const { e } = withKV();
    const { c, calls } = slack({ 'conversations.replies': fail('not_in_channel'), 'chat.postMessage': ok({ ts: '8.000002' }) }, e);
    await handleEvent({ ...dmMsg, text: '', attachments: [share] }, e, c);
    expect(calls()).toEqual([
      readThread,
      noteIn('D0ANN', '8.000001'),
      status("📬 I'm not in <#C0CH>, so I replied here\n🧹 replied with the clean URL"),
    ]);
  });

  it('leaves alone a forwarded message it already replied to, in its thread', async () => {
    const { e } = withKV();
    const { c, calls } = slack({
      'conversations.replies': ok({ messages: [{ ts: '7.000007', user: 'U0ANN' }, { ts: '7.000008', bot_id: 'B0SLINKY' }] }),
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
      'chat.postMessage': ok({ ts: '8.000002' }),
      'chat.getPermalink': ok({ permalink }),
    }, e);
    await handleEvent({ ...dmMsg, text: '', attachments: [share] }, e, c);
    expect(calls()).toEqual([
      readThread,
      { as: 'bot', http: 'POST', method: 'auth.test', body: {} },
      getPermalink,
      status(`✔️ already unrolled in <${permalink}|its thread>`),
    ]);
  });

  it("won't unroll a forwarded message that was skipped", async () => {
    const { e } = withKV({ [key]: { ...job, decided: '⏭ Skipped by <@U0OWNER>' } });
    const { c, calls } = slack({ 'chat.postMessage': ok({ ts: '8.000002' }) }, e);
    await handleEvent({ ...dmMsg, text: '', attachments: [share] }, e, c);
    expect(calls()).toEqual([status("⏭ that one was skipped in the approval channel, so I won't reply to it")]);
  });

  it("decides a forwarded message's pending card as requested", async () => {
    const { e, entries } = withKV({ [key]: { ...job, card: '9.000009' } });
    const { c, calls } = slack({
      'conversations.replies': ok({ messages: [{ ts: '7.000007', user: 'U0ANN' }] }),
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
      'chat.postMessage': ok({ ts: '7.000008' }),
      'chat.update': ok(),
      'chat.getPermalink': ok({ permalink }),
    }, e);
    await handleEvent({ ...dmMsg, text: '', attachments: [share] }, e, c);
    expect(calls()).toEqual([
      readThread,
      { as: 'bot', http: 'POST', method: 'auth.test', body: {} },
      noteIn('C0CH', '7.000007'),
      cardUpdate('✅ Requested by <@U0ANN>'),
      getPermalink,
      status(`✅ replied in <${permalink}|its thread>`),
    ]);
    expect(entries()[key]).toEqual({ value: { ...job, card: '9.000009', decided: '✅ Requested by <@U0ANN>' }, ttl: MONTH });
  });
});

describe("the owner's forwards", () => {
  const forwardFrom = (author: string) => ({
    type: 'message', channel_type: 'im', channel: 'D0OWN', user: 'U0OWNER', ts: '8.000001', text: '',
    attachments: [{ is_share: true, is_msg_unfurl: true, channel_id: 'D0SELF', ts: '6.000006', author_id: author, text: tracked }],
  });
  const unreadable = {
    'conversations.join': fail('method_not_supported_for_channel_type'),
    'conversations.replies': fail('channel_not_found'),
    'chat.postMessage': ok({ ts: '8.000002' }),
    'chat.update': ok(),
  };
  const ownStatus = (text: string) => ({ as: 'bot', http: 'POST', method: 'chat.postMessage', body: { channel: 'D0OWN', text, unfurl_links: false, unfurl_media: false } });
  const tried = [
    { as: 'bot', http: 'POST', method: 'conversations.join', body: { channel: 'D0SELF' } },
    readThreadOf('D0SELF', '6.000006'),
  ];

  it("of someone's message in a DM slinky isn't in, reply in slinky's DM", async () => {
    const { kv } = fakeKV();
    const e = { ...base, PENDING: kv } as Env;
    const { c, calls } = slack(unreadable, e);
    await handleEvent(forwardFrom('U0ANN'), e, c);
    expect(calls()).toEqual([
      ...tried,
      noteIn('D0OWN', '8.000001'),
      ownStatus("📬 that's from a DM I'm not in, so I replied here\n🧹 replied with the clean URL"),
    ]);
  });

  it('of their own message, with SANITIZE_MODE both, strip its tracking params in place', async () => {
    const { kv } = fakeKV();
    const e = { ...base, PENDING: kv, SANITIZE_MODE: 'both' } as Env;
    const { c, calls } = slack(unreadable, e);
    await handleEvent(forwardFrom('U0OWNER'), e, c);
    expect(calls()).toEqual([
      ...tried,
      { as: 'user', http: 'POST', method: 'chat.update', body: { channel: 'D0SELF', ts: '6.000006', text: 'see https://example.com/a?id=1' } },
      ownStatus('✏️ removed tracking params from your message'),
    ]);
  });

  it('unroll even their own message (rather than strip its previews)', async () => {
    const { kv } = fakeKV();
    const e = { ...base, PENDING: kv, MEDIA_HOSTS: 'x.com' } as Env;
    const own = { is_share: true, is_msg_unfurl: true, channel_id: 'C0CH', ts: '7.000007', author_id: 'U0OWNER', text: 'https://x.com/a/status/1' };
    const { c, calls } = slack({
      'conversations.join': ok({ channel: { id: 'C0CH' }, warning: 'already_in_channel' }),
      'conversations.replies': ok({ messages: [{ ts: '7.000007', user: 'U0OWNER' }] }),
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
      'chat.postMessage': ok({ ts: '8.000002' }),
    }, e);
    await handleEvent({ type: 'message', channel_type: 'im', channel: 'D0OWN', user: 'U0OWNER', ts: '8.000001', text: '', attachments: [own] }, e, c);
    // The post's media couldn't be had (no fake route for the source), so nothing was posted in its thread.
    expect(calls()).toEqual([
      { as: 'bot', http: 'POST', method: 'conversations.join', body: { channel: 'C0CH' } },
      readThreadOf('C0CH', '7.000007'),
      { as: 'bot', http: 'POST', method: 'auth.test', body: {} },
      { as: 'bot', http: 'POST', method: 'chat.postMessage', body: { channel: 'D0OWN', text: '🤷 no video or photo I could get from the linked post', unfurl_links: false, unfurl_media: false } },
    ]);
  });
});

const readThreadOf = (channel: string, ts: string) => ({ as: 'bot', http: 'GET', method: 'conversations.replies', body: { channel, ts, limit: '200' } });

describe('backfill', () => {
  const tracked2 = 'and https://example.com/b?fbclid=y';
  const history = ok({
    messages: [
      { ts: '3.000000', user: 'U0CAT', text: 'no links here' },
      { ts: '2.000000', user: 'U0ANN', text: tracked, reply_count: 1 },
      { ts: '1.500000', bot_id: 'B0OTHER', text: tracked },
      { ts: '1.200000', user: 'U0DAN', text: tracked },
      { ts: '1.000000', user: 'U0BOB', text: tracked2 },
    ],
  });

  it('asks about what it would have replied to, skipping what it already asked about or replied to', async () => {
    const { kv, entries } = fakeKV({ 'approval:C0CH:1.200000': { target, reply, text: '', decided: '⏭ Skipped by <@U0BOB>' } });
    const e = { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv } as Env;
    const { c, calls } = slack({
      'conversations.join': ok({ channel: { id: 'C0CH' } }),
      'conversations.history': history,
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
      'conversations.replies': ok({ messages: [{ ts: '2.000000', user: 'U0ANN' }, { ts: '2.000001', bot_id: 'B0SLINKY' }] }),
      'chat.getPermalink': ok({ permalink: 'https://hccs.slack.com/archives/C0CH/p1000000' }),
      'chat.postMessage': ok({ ts: '9.000009' }),
    }, e);
    expect(await backfill('C0CH', 1, e, c)).toEqual(
      '📋 asked about 1 message from <#C0CH> in <#C0ADMIN>\nskipped 1 already asked about, 1 already replied to',
    );
    const bobKey = 'approval:C0CH:1.000000';
    const bob = { user: 'U0BOB', text: tracked2, channel: 'C0CH', ts: '1.000000', thread: '1.000000' };
    const bobReply = { note: '(sans tracking: https://example.com/b)', posts: [], enrich: null };
    const bobText = `<#C0CH> · <@U0BOB> · <https://hccs.slack.com/archives/C0CH/p1000000|message>\n_Would reply with the link without its tracking params._`;
    expect(calls()).toEqual([
      { as: 'bot', http: 'POST', method: 'conversations.join', body: { channel: 'C0CH' } },
      { as: 'bot', http: 'GET', method: 'conversations.history', body: { channel: 'C0CH', oldest: '1', limit: '200' } },
      { as: 'bot', http: 'GET', method: 'conversations.replies', body: { channel: 'C0CH', ts: '2.000000', limit: '200' } },
      { as: 'bot', http: 'POST', method: 'auth.test', body: {} },
      { as: 'bot', http: 'GET', method: 'chat.getPermalink', body: { channel: 'C0CH', message_ts: '1.000000' } },
      {
        as: 'bot', http: 'POST', method: 'chat.postMessage',
        body: { channel: 'C0ADMIN', text: "Reply to <@U0BOB>'s message in <#C0CH>?", blocks: cardBlocks(bobText, bobKey), unfurl_links: true, unfurl_media: true },
      },
    ]);
    expect(entries()[bobKey]).toEqual({ value: { target: bob, reply: bobReply, text: bobText }, ttl: WEEK });
  });

  it("skips a linked post whose thread already has someone's upload", async () => {
    const { kv } = fakeKV();
    const e = { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv, MEDIA_HOSTS: 'x.com' } as Env;
    const { c, calls } = slack({
      'conversations.join': ok({ channel: { id: 'C0CH' } }),
      'conversations.history': ok({ messages: [{ ts: '1.000000', user: 'U0PAT', text: 'https://x.com/a/status/1', reply_count: 1 }] }),
      'auth.test': ok({ user_id: 'U0SLINKY', bot_id: 'B0SLINKY' }),
      'conversations.replies': ok({ messages: [{ ts: '1.000000', user: 'U0PAT' }, { ts: '1.000001', user: 'U0OWNER', files: [{ id: 'F1' }] }] }),
    }, e);
    expect(await backfill('C0CH', 1, e, c)).toEqual('🤷 nothing new to ask about in <#C0CH>\nskipped 1 already unrolled (a reply in its thread has a file)');
    expect(calls().map((x) => x.method)).toEqual(['conversations.join', 'conversations.history', 'conversations.replies', 'auth.test']);
  });

  it('needs an approval channel', async () => {
    const { c } = slack({}, base);
    expect(await backfill('C0CH', 1, base, c)).toEqual('⚠️ backfill needs APPROVAL_CHANNEL (and the PENDING KV), to ask before replying');
  });

  it("says when it can't read a private channel", async () => {
    const { kv } = fakeKV();
    const e = { ...base, APPROVAL_CHANNEL: 'C0ADMIN', PENDING: kv } as Env;
    const { c } = slack({ 'conversations.join': { body: { ok: false, error: 'method_not_supported_for_channel_type' } }, 'conversations.history': { body: { ok: false, error: 'not_in_channel' } } }, e);
    expect(await backfill('C0PRIV', 1, e, c)).toEqual("⚠️ couldn't read <#C0PRIV>: not_in_channel (if it's private, `/invite @Slinky` there first)");
  });
});
