// Slack Web API + Events API request-signature verification, Workers-native (Web Crypto).

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time string compare (avoids leaking the signature via timing).
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Verify an incoming Events API request against the app's signing secret.
// `body` must be the raw request text (read once, before JSON.parse).
export async function verifySlackSignature(
  headers: Headers,
  body: string,
  signingSecret: string,
): Promise<boolean> {
  const ts = headers.get('x-slack-request-timestamp');
  const sig = headers.get('x-slack-signature');
  if (!ts || !sig) return false;
  // A missing/empty signing secret can't verify anything (and importKey throws on an
  // empty key) — reject cleanly rather than 500 on a misconfiguration.
  if (!signingSecret) return false;
  // Reject replays / skew beyond 5 minutes.
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;

  const key = await crypto.subtle.importKey(
    'raw', enc.encode(signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`v0:${ts}:${body}`));
  return timingSafeEqual(`v0=${toHex(mac)}`, sig);
}

export interface SlackResponse {
  ok: boolean;
  error?: string;
  [k: string]: unknown;
}

// Call a Slack Web API method with a bearer token and JSON body.
export async function slackApi(
  method: string,
  token: string,
  body: Record<string, unknown>,
): Promise<SlackResponse> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return (await res.json()) as SlackResponse;
}
