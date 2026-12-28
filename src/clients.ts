// The Slack clients slinky acts through (@open-athena/thrds): the bot (replies, previews, DMs,
// move re-posts, modals) and the owner's user token (edits as the owner, deletes as an admin).

import { SlackApiError, SlackClient, UploadLengthError } from '@open-athena/thrds';
import { respond } from '@open-athena/thrds/receiver';
import type { Env } from './env';

export interface Clients {
  bot?: SlackClient;
  user: SlackClient;
  // Reply privately through an interaction's `response_url`.
  say(responseUrl: string, text: string): Promise<void>;
  // `fetch` for everything that isn't Slack (video sources).
  web: typeof fetch;
}

// `retries` / `timeoutMs` keep a rate-limit retry inside a Worker's 30 s `waitUntil` budget.
// `stamp: false` keeps thrds' sync metadata off slinky's posts, which are all one-offs. Unfurls
// are suppressed unless a message asks for them. `fetch` (Slack), `web` (the rest) and `sleep`
// (retry waits) are the test seams.
export function clients(
  env: Env,
  options: { fetch?: typeof fetch; web?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Clients {
  const base = { retries: 2, timeoutMs: 10_000, stamp: false, fetch: options.fetch, sleep: options.sleep };
  const web = options.web ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const user = new SlackClient({ token: env.SLACK_USER_TOKEN, ...base });
  const say = (responseUrl: string, text: string) => respond(responseUrl, text, { fetch: options.fetch });
  return env.SLACK_BOT_TOKEN ? { bot: new SlackClient({ token: env.SLACK_BOT_TOKEN, ...base }), user, say, web } : { user, say, web };
}

export type Outcome = { ok: true } | { ok: false; error: string };
export type Attempt<T> = { ok: true; value: T } | { ok: false; error: string };

// A source outside Slack failing during a Slack call, e.g. an upload stream's re-fetch: a
// failure of that call, not a bug.
export class SourceError extends Error {
  override name = 'SourceError';
}

// Run a Slack call, turning a failure into `{ok: false, error}` for the `⚠️ …` status lines:
// Slack's code (with its cause when it has one, e.g. a dropped connection), a `SourceError`, or
// an upload whose stream yielded other than its length (the source changed size). Anything else
// (a bug) still throws.
export async function attempt<T>(f: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await f() };
  } catch (e) {
    if (e instanceof SlackApiError) return { ok: false, error: e.cause instanceof Error ? `${e.code} (${e.cause.message})` : e.code };
    if (e instanceof UploadLengthError || e instanceof SourceError) return { ok: false, error: e.message };
    throw e;
  }
}

// Best-effort calls (passive replies, status DMs): log a failure and carry on.
export async function logged(what: string, p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (e) {
    console.error(`slinky: ${what} failed:`, e);
  }
}
