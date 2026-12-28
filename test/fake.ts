// A recording Slack for glue and receiver tests: Web API calls go to thrds' `fakeSlack` and
// are listed as `{as, http, method, body}` (`as` names the token: `user` / `bot`, or `none`
// for an upload's POST to its URL); posts to an interaction's `response_url` are listed
// separately.
import { fakeSlack, type Route } from '@open-athena/thrds/testing';
import type { Env } from '../src/env';

export const env: Env = {
  SLACK_SIGNING_SECRET: 'secret',
  SLACK_USER_TOKEN: 'xoxp-user',
  SLACK_BOT_TOKEN: 'xoxb-bot',
  OWNER_USER_ID: 'U0OWNER',
};

export const RESPONSE_URL = 'https://hooks.slack.com/actions/T0/1/abc';

const AS: Record<string, string> = { 'Bearer xoxp-user': 'user', 'Bearer xoxb-bot': 'bot', '': 'none' };

export const ok = (body: Record<string, unknown> = {}) => ({ body: { ok: true, ...body } });
export const fail = (error: string) => ({ body: { ok: false, error } });

export function recording(routes: Record<string, Route>) {
  const fake = fakeSlack(routes);
  const tokens: string[] = [];
  const said: unknown[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === RESPONSE_URL) {
      said.push(JSON.parse(String(init?.body)));
      return new Response('ok');
    }
    tokens.push(new Headers(init?.headers).get('authorization') ?? '');
    return fake.fetch(input, init);
  }) as typeof globalThis.fetch;
  return {
    fetch,
    // A file upload's bytes are shown as text, with the `Content-Length` it was streamed with.
    calls: () => fake.calls.map(({ http, method, body, bytes, length }, i) => ({
      as: AS[tokens[i]] ?? tokens[i], http, method, body,
      ...(bytes ? { bytes: new TextDecoder().decode(bytes) } : {}), ...(length !== undefined ? { length } : {}),
    })),
    said: () => said,
  };
}

// A fake for non-Slack fetches (media sources): a response per URL, every request recorded.
export function fakeWeb(routes: Record<string, () => Response>) {
  const urls: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return route();
  }) as typeof globalThis.fetch;
  // `urls`: every fetch, in order.
  return { fetch, urls: () => urls };
}

