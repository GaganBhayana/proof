import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, FakeClock, err, ok } from 'forge-core';
import { parseWebhookEvent, verifySignature } from 'forge-core/github';
import { jsonResponse } from 'forge-core/http';
import { ACTION_NAMES, createGitHubActions } from './act/actions.ts';
import { createGitHubCollectors } from './collect/collectors.ts';
import { createGitHubReader } from './collect/github.ts';
import { readPermission } from './collect/permission.ts';
import { createEventHandler, TRIAGE_ACTIONS, type EventHandler, type EventHandlerOptions, type HandleResult, type PermissionQuery, type TriageTarget } from './handlers.ts';
import { runPipeline, type PipelineResult, type StepResult } from './pipeline.ts';
import { APP_LOGIN, commentEvent, pullRequestEvent, signedDelivery, WEBHOOK_SECRET, type Delivery } from '../test/fixtures/events.ts';
import { fakeGitHub, recordedRoutes } from '../test/fixtures/github.ts';

const NOT_RUN: PipelineResult = { status: 'failed', stage: 'policy', errors: [] };

/** A handler on fakes that records what it was asked to do. */
function setup(overrides: Partial<EventHandlerOptions> = {}, permission: StepResult<string> = ok('write')) {
  const triaged: TriageTarget[] = [];
  const queries: PermissionQuery[] = [];
  const handle = createEventHandler({
    botLogin: APP_LOGIN,
    triage: async (target) => {
      triaged.push(target);
      return NOT_RUN;
    },
    permission: async (query) => {
      queries.push(query);
      return permission;
    },
    ...overrides,
  });
  return { handle, triaged, queries };
}

/** What a server does with a delivery: verify the signature, parse it, then hand it to the handler. */
async function receive(handle: EventHandler, delivery: Delivery, secret = WEBHOOK_SECRET): Promise<HandleResult | { status: 'rejected'; reason: unknown }> {
  const verified = verifySignature(secret, delivery.body, delivery.headers['x-hub-signature-256']);
  if (!verified.ok) return { status: 'rejected', reason: verified.error.details['reason'] };
  const event = parseWebhookEvent(delivery.headers, delivery.body);
  if (!event.ok) return { status: 'rejected', reason: event.error.details['reason'] };
  return handle(event.value);
}

const pr = (action?: string, fields?: Record<string, unknown>) => signedDelivery('pull_request', pullRequestEvent(action, fields));
const comment = (body: string, options?: Parameters<typeof commentEvent>[1]) => signedDelivery('issue_comment', commentEvent(body, options));

describe('createEventHandler: pull_request', () => {
  it('triages PR 42 when it is opened', async () => {
    const { handle, triaged } = setup();
    const result = await receive(handle, pr('opened'));
    const target = { owner: 'acme', repo: 'widgets', number: 42, installationId: 77, trigger: 'pull_request', deliveryId: 'b0b5c1e0-0000-4000-8000-000000000042' };
    assert.deepEqual(result, { status: 'triaged', target, result: NOT_RUN });
    assert.deepEqual(triaged, [target]);
  });

  it('triages on every trigger action', async () => {
    for (const action of TRIAGE_ACTIONS) {
      const { handle, triaged } = setup();
      assert.equal((await receive(handle, pr(action))).status, 'triaged', action);
      assert.equal(triaged.length, 1);
    }
  });

  it('ignores other actions', async () => {
    for (const action of ['closed', 'labeled', 'assigned', 'review_requested', 'ready_for_review', 'converted_to_draft']) {
      const { handle, triaged } = setup();
      assert.deepEqual(await receive(handle, pr(action)), { status: 'ignored', reason: 'action' }, action);
      assert.equal(triaged.length, 0);
    }
  });

  it('ignores an edit to a closed PR', async () => {
    const { handle, triaged } = setup();
    assert.deepEqual(await receive(handle, pr('edited', { state: 'closed' })), { status: 'ignored', reason: 'closed' });
    assert.equal(triaged.length, 0);
  });

  it('still triages a draft PR', async () => {
    const { handle } = setup();
    assert.equal((await receive(handle, pr('opened', { draft: true }))).status, 'triaged');
  });

  it('leaves installationId undefined for a repository webhook', async () => {
    const { handle, triaged } = setup();
    const { installation: _installation, ...payload } = pullRequestEvent();
    await receive(handle, signedDelivery('pull_request', payload));
    assert.equal(triaged[0]?.installationId, undefined);
  });
});

describe('createEventHandler: /proof recheck', () => {
  it('triages when a writer asks', async () => {
    const { handle, triaged, queries } = setup();
    const result = await receive(handle, comment('Thanks, rebased.\n/proof recheck\n'));
    assert.equal(result.status, 'triaged');
    assert.deepEqual(queries, [{ owner: 'acme', repo: 'widgets', login: 'maintainer-mo', installationId: 77 }]);
    assert.equal(triaged[0]?.trigger, 'recheck');
    assert.equal(triaged[0]?.number, 42);
  });

  it('allows admin and maintain', async () => {
    for (const permission of ['admin', 'maintain']) {
      const { handle } = setup({}, ok(permission));
      assert.equal((await receive(handle, comment('/proof recheck'))).status, 'triaged', permission);
    }
  });

  it('refuses a reader, triage and none without running the triage', async () => {
    for (const permission of ['read', 'triage', 'none', 'WRITE']) {
      const { handle, triaged } = setup({}, ok(permission));
      assert.deepEqual(await receive(handle, comment('/proof recheck', { login: 'drive-by' })), { status: 'refused', reason: 'permission' }, permission);
      assert.equal(triaged.length, 0);
    }
  });

  it('ignores the command on a plain issue without looking up permission', async () => {
    const { handle, triaged, queries } = setup();
    assert.deepEqual(await receive(handle, comment('/proof recheck', { onPullRequest: false })), { status: 'ignored', reason: 'not-pull-request' });
    assert.equal(triaged.length + queries.length, 0);
  });

  it('ignores bots, including the App itself in any case', async () => {
    const cases = [
      { login: 'renovate[bot]', type: 'Bot' },
      { login: 'PROOF-APP[bot]', type: 'Bot' },
      { login: 'proof-app[bot]', type: 'User' },
      { login: 'someone[bot]', type: 'User' },
    ];
    for (const options of cases) {
      const { handle, queries } = setup();
      assert.deepEqual(await receive(handle, comment('/proof recheck', options)), { status: 'ignored', reason: 'bot' }, options.login);
      assert.equal(queries.length, 0);
    }
  });

  it('ignores a comment without the command, or with it in code', async () => {
    for (const body of ['LGTM', '/proof recheck-all', '```\n/proof recheck\n```', '> /proof recheck', '`/proof recheck`']) {
      const { handle, queries } = setup();
      assert.deepEqual(await receive(handle, comment(body)), { status: 'ignored', reason: 'no-command' }, body);
      assert.equal(queries.length, 0);
    }
  });

  it('ignores edited and deleted comments', async () => {
    for (const action of ['edited', 'deleted']) {
      const { handle } = setup();
      assert.deepEqual(await receive(handle, comment('/proof recheck', { action })), { status: 'ignored', reason: 'action' });
    }
  });

  it('ignores the command on a closed PR', async () => {
    const { handle } = setup();
    assert.deepEqual(await receive(handle, comment('/proof recheck', { state: 'closed' })), { status: 'ignored', reason: 'closed' });
  });

  it('reports a failed or rejected permission lookup and does not triage', async () => {
    const failing = setup({}, err('UPSTREAM: GET …/permission answered 502'));
    assert.deepEqual(await receive(failing.handle, comment('/proof recheck')), { status: 'failed', stage: 'permission', error: 'UPSTREAM: GET …/permission answered 502' });
    assert.equal(failing.triaged.length, 0);

    const rejecting = setup({ permission: async () => Promise.reject(new Error('socket hang up')) });
    assert.deepEqual(await receive(rejecting.handle, comment('/proof recheck')), { status: 'failed', stage: 'permission', error: 'socket hang up' });
    assert.equal(rejecting.triaged.length, 0);
  });
});

describe('createEventHandler: other deliveries', () => {
  it('never reaches the handler with a bad signature', async () => {
    const { handle, triaged } = setup();
    assert.deepEqual(await receive(handle, signedDelivery('pull_request', pullRequestEvent(), 'wrong-secret')), { status: 'rejected', reason: 'mismatch' });
    const tampered = pr('opened');
    const body = new TextEncoder().encode(new TextDecoder().decode(tampered.body).replace('"number":42', '"number":43'));
    assert.deepEqual(await receive(handle, { ...tampered, body }), { status: 'rejected', reason: 'mismatch' });
    const { 'x-hub-signature-256': _signature, ...unsigned } = tampered.headers;
    assert.deepEqual(await receive(handle, { ...tampered, headers: unsigned }), { status: 'rejected', reason: 'missing' });
    assert.equal(triaged.length, 0);
  });

  it('ignores events it does not handle', async () => {
    const { handle, triaged } = setup();
    assert.deepEqual(await receive(handle, signedDelivery('ping', { zen: 'Keep it logically awesome.', hook_id: 1 })), { status: 'ignored', reason: 'event' });
    assert.deepEqual(await receive(handle, signedDelivery('check_suite', { action: 'completed' })), { status: 'rejected', reason: 'invalid_payload' });
    assert.equal(triaged.length, 0);
  });

  it('passes a triage rejection on to the caller', async () => {
    const { handle } = setup({ triage: async () => Promise.reject(new Error('boom')) });
    await assert.rejects(receive(handle, pr('opened')), /boom/);
  });

  it('throws for an empty bot login', () => {
    assert.throws(() => setup({ botLogin: ' ' }), TypeError);
  });

  it('logs why nothing ran without payload text', async () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
    const { handle } = setup({ log }, ok('read'));
    await receive(handle, comment('secret-ish text, no command'));
    await receive(handle, comment('/proof recheck'));
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(logged.map((l) => [l['msg'], l['reason']]), [['delivery ignored', 'no-command'], ['recheck refused', 'permission']]);
    assert.ok(lines.every((line) => !line.includes('secret-ish') && !line.includes('maintainer-mo')));
  });
  it('logs a finished triage and a failed lookup without payload or error text', async () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
    await receive(setup({ log }).handle, comment('secret-ish text\n/proof recheck'));
    await receive(setup({ log }, err('RATE_LIMITED: GitHub said "secret-ish"')).handle, comment('/proof recheck'));
    await receive(setup({ log }, err('secret-ish failure')).handle, comment('/proof recheck'));
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      logged.map((l) => [l['msg'], l['trigger'] ?? l['code']]),
      [
        ['triage finished', 'recheck'],
        ['permission lookup failed', 'RATE_LIMITED'],
        ['permission lookup failed', undefined],
      ],
    );
    assert.equal(logged[0]?.['number'], 42);
    assert.ok(lines.every((line) => !line.includes('secret-ish') && !line.includes('maintainer-mo')));
  });

  it('exports a frozen list of trigger actions', () => {
    assert.ok(Object.isFrozen(TRIAGE_ACTIONS));
  });
});

describe('createEventHandler with the GitHub collectors and actions', () => {
  it('triages a signed PR delivery and a recheck end to end on recorded responses', async () => {
    const ISSUE = '/repos/acme/widgets/issues/42';
    const card = { id: 9, body: '', html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-9', user: { login: APP_LOGIN, type: 'Bot' } };
    const http = fakeGitHub(
      recordedRoutes({
        [`GET ${ISSUE}/comments`]: jsonResponse(200, []),
        [`POST ${ISSUE}/comments`]: jsonResponse(201, card),
        [`POST ${ISSUE}/labels`]: jsonResponse(200, [{ name: 'proof: review-now' }]),
        'POST /repos/acme/widgets/check-runs': jsonResponse(201, { id: 3 }),
        '/repos/acme/widgets/collaborators/maintainer-mo/permission': jsonResponse(200, { permission: 'write', role_name: 'maintain', user: { login: 'maintainer-mo' } }),
      }),
    );
    const clock = new FakeClock({ autoAdvance: true });
    const reader = createGitHubReader({ http, token: 't', clock });
    const handle = createEventHandler({
      botLogin: APP_LOGIN,
      triage: (target) => {
        const repo = { owner: target.owner, repo: target.repo };
        return runPipeline(createGitHubCollectors({ reader, repo, number: target.number }), createGitHubActions({ http, token: 't', clock, botLogin: APP_LOGIN }));
      },
      permission: (query) => readPermission(reader, { owner: query.owner, repo: query.repo }, query.login),
    });

    for (const delivery of [pr('opened'), comment('/proof recheck')]) {
      const result = await receive(handle, delivery);
      assert.ok(result.status === 'triaged' && result.result.status === 'done', JSON.stringify(result));
      assert.deepEqual(result.result.actions.map((a) => a.ok), ACTION_NAMES.map(() => true));
    }
    assert.equal(http.requests.filter((r) => r.url.endsWith('/permission')).length, 1);
  });
});
