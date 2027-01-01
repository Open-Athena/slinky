import { describe, expect, it } from 'vitest';
import { slackSignature } from '@open-athena/thrds/receiver';
import type { Route } from '@open-athena/thrds/testing';
import type { Env } from '../src/env';
import { receiver } from '../src/handlers';
import worker from '../src/index';
import { moveModal } from '../src/modals';
import { RESPONSE_URL, env, ok, recording } from './fake';

const NOW = 1_767_000_000;
const FORM = 'application/x-www-form-urlencoded';

async function signed(body: string, contentType: string, headers: Record<string, string> = {}, secret = 'secret'): Promise<Request> {
  const ts = String(NOW);
  return new Request('https://slinky.test/', {
    method: 'POST',
    body,
    headers: { 'content-type': contentType, 'x-slack-request-timestamp': ts, 'x-slack-signature': await slackSignature(secret, ts, body), ...headers },
  });
}

const event = (e: Record<string, unknown>) => JSON.stringify({ type: 'event_callback', team_id: 'T0', event_id: 'Ev0', event: e });
const interaction = (p: Record<string, unknown>) => new URLSearchParams({ payload: JSON.stringify(p) }).toString();

// One request through `receiver`, with its deferred work finished: the response, every Slack
// call, and the `response_url` replies.
async function run(req: Request | Promise<Request>, routes: Record<string, Route> = {}, e: Env = env) {
  const { fetch, calls, said } = recording(routes);
  const pending: Promise<unknown>[] = [];
  const res = await receiver(e, (p) => pending.push(p), { fetch, nowS: () => NOW })(await req);
  await Promise.all(pending);
  return { status: res.status, body: await res.text(), calls: calls(), said: said() };
}

describe('requests', () => {
  it('answers a GET health check', async () => {
    const res = await worker.fetch(new Request('https://slinky.test/'), env, {} as ExecutionContext);
    expect([res.status, await res.text()]).toEqual([200, 'slinky\n']);
  });

  it('rejects a bad signature', async () => {
    expect(await run(signed(event({ type: 'message' }), 'application/json', {}, 'wrong'))).toEqual({
      status: 401, body: 'invalid request (bad_signature)\n', calls: [], said: [],
    });
  });

  it('rejects everything when the signing secret is unset', async () => {
    expect(await run(signed(event({ type: 'message' }), 'application/json'), {}, { ...env, SLACK_SIGNING_SECRET: '' })).toEqual({
      status: 401, body: 'invalid request (missing_secret)\n', calls: [], said: [],
    });
  });

  it('echoes the url_verification challenge', async () => {
    expect(await run(signed(JSON.stringify({ type: 'url_verification', challenge: 'c' }), 'application/json'))).toEqual({
      status: 200, body: '{"challenge":"c"}', calls: [], said: [],
    });
  });
});

describe('events', () => {
  const tracked = event({ type: 'message', user: 'U0ANN', text: 'https://example.com/?utm_source=x', channel: 'C0CH', ts: '7.000007' });

  it('acks, then handles the event', async () => {
    expect(await run(signed(tracked, 'application/json'), { 'chat.postMessage': ok({ ts: '8.000008' }) })).toEqual({
      status: 200,
      body: '',
      calls: [{
        as: 'bot', http: 'POST', method: 'chat.postMessage',
        body: { channel: 'C0CH', text: '(sans tracking: https://example.com/)', unfurl_links: false, unfurl_media: false, thread_ts: '7.000007' },
      }],
      said: [],
    });
  });

  it("drops Slack's retries", async () => {
    expect(await run(signed(tracked, 'application/json', { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' }))).toEqual({
      status: 200, body: '', calls: [], said: [],
    });
  });
});

describe('interactions', () => {
  const message = { ts: '5.000005', user: 'U0OWNER', text: 'see https://en.wikipedia.org/wiki/Cloudflare' };
  const shortcut = (callback_id: string, user = 'U0OWNER', msg: Record<string, unknown> = message) => interaction({
    type: 'message_action', callback_id, trigger_id: 'trig', response_url: RESPONSE_URL,
    user: { id: user }, channel: { id: 'C0CH' }, message: msg,
  });
  const meta = { ref: { channel: 'C0CH', ts: '5.000005' }, authorId: 'U0OWNER', text: message.text };
  const moveSubmission = (link: string) => interaction({
    type: 'view_submission', user: { id: 'U0OWNER' },
    view: {
      id: 'V0', callback_id: 'move_select', private_metadata: JSON.stringify(meta),
      state: { values: { dest: { link: { type: 'plain_text_input', value: link } } } },
    },
  });

  it('tells anyone but the owner that slinky only takes their commands', async () => {
    expect(await run(signed(shortcut('strip_previews', 'U0ANN'), FORM))).toEqual({
      status: 200, body: '', calls: [],
      said: [{ response_type: 'ephemeral', text: '⚠️ slinky only takes commands from its owner' }],
    });
  });

  it('strips a lone preview right away, and says what it removed', async () => {
    const card = { from_url: 'https://en.wikipedia.org/wiki/Cloudflare', title: 'Cloudflare - Wikipedia' };
    expect(await run(signed(shortcut('strip_previews', 'U0OWNER', { ...message, attachments: [card] }), FORM), { 'chat.update': ok() })).toEqual({
      status: 200,
      body: '',
      calls: [{ as: 'user', http: 'POST', method: 'chat.update', body: { channel: 'C0CH', ts: '5.000005', text: message.text, attachments: [] } }],
      said: [{ response_type: 'ephemeral', text: '🧹 removed 1 preview: Cloudflare - Wikipedia' }],
    });
  });

  it('runs the fetch-video shortcut in the background, and says what it did', async () => {
    const msg = { ...message, text: 'https://example.com/?utm_source=x', thread_ts: '4.000004' };
    // The owner's own message, replied to in its thread like anyone's.
    expect(await run(signed(shortcut('fetch_video', 'U0OWNER', msg), FORM), {
      'conversations.join': ok({ warning: 'already_in_channel' }),
      'chat.postMessage': ok({ ts: '5.000006' }),
    })).toEqual({
      status: 200,
      body: '',
      calls: [
        { as: 'bot', http: 'POST', method: 'conversations.join', body: { channel: 'C0CH' } },
        {
          as: 'bot', http: 'POST', method: 'chat.postMessage',
          body: { channel: 'C0CH', text: '(sans tracking: https://example.com/)', unfurl_links: false, unfurl_media: false, thread_ts: '4.000004' },
        },
      ],
      said: [{ response_type: 'ephemeral', text: '🧹 replied with the clean URL' }],
    });
  });

  it('opens the move modal before acking', async () => {
    expect(await run(signed(shortcut('move_to_thread'), FORM), { 'views.open': ok({ view: { id: 'V0' } }) })).toEqual({
      status: 200,
      body: '',
      calls: [{ as: 'bot', http: 'POST', method: 'views.open', body: { trigger_id: 'trig', view: moveModal(meta) } }],
      said: [],
    });
  });

  it("keeps the move modal open with an error when the link isn't a message link", async () => {
    expect(await run(signed(moveSubmission('nope'), FORM))).toEqual({
      status: 200,
      body: '{"response_action":"errors","errors":{"dest":"paste a link to a message in the destination thread"}}',
      calls: [],
      said: [],
    });
  });

  it('moves on submit, then DMs the owner the result', async () => {
    const routes = {
      'users.info': ok({ user: { name: 'ryan', profile: { display_name: 'Ryan', image_72: 'https://a/72.png' } } }),
      'chat.postMessage': ok({ ts: '9.000009' }),
      'chat.delete': ok(),
      'conversations.open': ok({ channel: { id: 'D0OWNER' } }),
    };
    const link = 'https://hccs.slack.com/archives/C0DEST/p1700000100000002?thread_ts=1700000000.000001&cid=C0DEST';
    expect(await run(signed(moveSubmission(link), FORM), routes)).toEqual({
      status: 200,
      body: '',
      calls: [
        { as: 'bot', http: 'GET', method: 'users.info', body: { user: 'U0OWNER' } },
        {
          as: 'bot', http: 'POST', method: 'chat.postMessage',
          body: { channel: 'C0DEST', text: message.text, thread_ts: '1700000000.000001', username: 'Ryan', icon_url: 'https://a/72.png' },
        },
        { as: 'user', http: 'POST', method: 'chat.delete', body: { channel: 'C0CH', ts: '5.000005' } },
        { as: 'bot', http: 'POST', method: 'conversations.open', body: { users: 'U0OWNER' } },
        { as: 'bot', http: 'POST', method: 'chat.postMessage', body: { channel: 'D0OWNER', text: '✅ moved', unfurl_links: false, unfurl_media: false } },
      ],
      said: [],
    });
  });
});
