import { signBody } from 'forge-core/github';
import { pullPayload } from './api.ts';

/** The webhook secret the tests sign deliveries with. */
export const WEBHOOK_SECRET = 'test-webhook-secret';

/** The App's login in these fixtures. */
export const APP_LOGIN = 'proof-app[bot]';

const REPOSITORY = {
  id: 500,
  name: 'widgets',
  full_name: 'acme/widgets',
  private: false,
  owner: { login: 'acme', id: 50, type: 'Organization' },
};

/** A recorded-style `pull_request` delivery body for PR 42 in acme/widgets. */
export function pullRequestEvent(action = 'opened', pr: Record<string, unknown> = {}): Record<string, unknown> {
  const { number, state, draft, title, body, user, head, base } = pullPayload();
  return {
    action,
    number: 42,
    pull_request: { id: 9042, number, state, draft, title, body, html_url: 'https://github.com/acme/widgets/pull/42', merged: false, user, head, base, ...pr },
    repository: REPOSITORY,
    sender: { login: 'octo-contributor', id: 101, type: 'User' },
    installation: { id: 77 },
  };
}

/** A recorded-style `issue_comment` delivery body on PR 42 (`onPullRequest: false` makes it a plain issue). */
export function commentEvent(
  body: string,
  options: { readonly action?: string; readonly login?: string; readonly type?: string; readonly state?: string; readonly onPullRequest?: boolean } = {},
): Record<string, unknown> {
  const user = { login: options.login ?? 'maintainer-mo', id: 202, type: options.type ?? 'User' };
  return {
    action: options.action ?? 'created',
    issue: {
      number: 42,
      title: 'Fix crash when the config file is empty',
      state: options.state ?? 'open',
      user: { login: 'octo-contributor', id: 101, type: 'User' },
      ...(options.onPullRequest === false ? {} : { pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/42' } }),
    },
    comment: { id: 3001, body, html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-3001', user },
    repository: REPOSITORY,
    sender: user,
    installation: { id: 77 },
  };
}

/** A delivery as GitHub sends it: the raw JSON bytes and headers, signed with `secret`. */
export interface Delivery {
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

/** Serialises and signs a delivery body the way GitHub does. */
export function signedDelivery(event: string, payload: unknown, secret: string = WEBHOOK_SECRET, deliveryId = 'b0b5c1e0-0000-4000-8000-000000000042'): Delivery {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  return {
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': deliveryId,
      'x-github-hook-installation-target-type': 'integration',
      'x-hub-signature-256': signBody(secret, body),
    },
    body,
  };
}
