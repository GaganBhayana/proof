import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger, FakeClock, type ForgeError, type Result } from 'forge-core';
import type { WebhookJob } from 'forge-core/github';
import { jsonResponse } from 'forge-core/http';
import { APP_EVENTS, createProofApp, type ProofAppOptions } from './app.ts';
import type { HandleResult } from './handlers.ts';
import { APP_LOGIN, commentEvent, pullRequestEvent, signedDelivery, WEBHOOK_SECRET, type Delivery } from '../test/fixtures/events.ts';
import { fakeGitHub, recordedRoutes, type Route } from '../test/fixtures/github.ts';

const ISSUE = '/repos/acme/widgets/issues/42';

function routes(overrides: Readonly<Record<string, Route>> = {}): Record<string, Route> {
  const card = { id: 9, body: '', html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-9', user: { login: APP_LOGIN, type: 'Bot' } };
  return recordedRoutes({
    [`GET ${ISSUE}/comments`]: jsonResponse(200, []),
    [`POST ${ISSUE}/comments`]: jsonResponse(201, card),
    [`POST ${ISSUE}/labels`]: jsonResponse(200, [{ name: 'proof: review-now' }]),
    'POST /repos/acme/widgets/check-runs': jsonResponse(201, { id: 3 }),
    '/repos/acme/widgets/collaborators/maintainer-mo/permission': jsonResponse(200, { permission: 'write' }),
    '/repos/acme/widgets/collaborators/reader-rae/permission': jsonResponse(200, { permission: 'read' }),
    ...overrides,
  });
}

/** Runs the app on a free local port; jobs run when scheduled and their results are kept. */
async function serve(overrides: Readonly<Record<string, Route>> = {}, options: Partial<ProofAppOptions> = {}) {
  const http = fakeGitHub(routes(overrides));
  const handled: HandleResult[] = [];
  const jobs: Promise<Result<void, ForgeError>>[] = [];
  const tokenFor: number[] = [];
  const lines: string[] = [];
  const app = createProofApp({
    secret: WEBHOOK_SECRET,
    botLogin: APP_LOGIN,
    http,
    clock: new FakeClock({ autoAdvance: true }),
    tokens: {
      tokenSource: (id) => {
        tokenFor.push(id);
        return async () => `installation-token-${id}`;
      },
    },
    schedule: (job: WebhookJob) => void jobs.push(Promise.resolve().then(() => job.run())),
    log: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    onHandled: (result) => handled.push(result),
    ...options,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const send = async (delivery: Delivery) => {
    const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: delivery.headers, body: delivery.body });
    await response.text();
    return response.status;
  };
  const settled = () => Promise.all(jobs);
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { http, handled, tokenFor, lines, send, settled, close };
}

describe('createProofApp', () => {
  it('triages a signed PR delivery through the app server with an installation token', async (t) => {
    const app = await serve();
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('pull_request', pullRequestEvent('opened'))), 202);
    const [result] = await app.settled();
    assert.deepEqual(result, { ok: true, value: undefined });
    assert.equal(app.handled[0]?.status, 'triaged');
    const run = app.handled[0]?.status === 'triaged' ? app.handled[0].result : undefined;
    assert.ok(run?.status === 'done');
    assert.deepEqual(run.actions.map((a) => a.ok), [true, true, true, true]);
    assert.deepEqual(app.tokenFor, [77]);
    assert.ok(app.http.requests.every((r) => r.headers?.['authorization'] === 'Bearer installation-token-77'));
    assert.ok(app.http.requests.some((r) => r.method === 'POST' && new URL(r.url).pathname === `${ISSUE}/comments`), 'the card is posted');
  });

  it('runs a recheck from a writer and refuses one from a reader', async (t) => {
    const app = await serve();
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('issue_comment', commentEvent('/proof recheck'), WEBHOOK_SECRET, 'delivery-1')), 202);
    assert.equal(await app.send(signedDelivery('issue_comment', commentEvent('/proof recheck', { login: 'reader-rae' }), WEBHOOK_SECRET, 'delivery-2')), 202);
    await app.settled();
    assert.deepEqual(app.handled.map((h) => h.status), ['triaged', 'refused']);
  });

  it('rejects a bad signature before anything runs', async (t) => {
    const app = await serve();
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('pull_request', pullRequestEvent('opened'), 'wrong-secret')), 401);
    await app.settled();
    assert.equal(app.handled.length, 0);
    assert.equal(app.http.requests.length, 0);
  });

  it('drops a redelivery of the same delivery ID', async (t) => {
    const app = await serve();
    t.after(app.close);
    const delivery = signedDelivery('pull_request', pullRequestEvent('opened'));
    assert.equal(await app.send(delivery), 202);
    await app.settled();
    assert.equal(await app.send(delivery), 200);
    await app.settled();
    assert.equal(app.handled.length, 1);
  });

  it('ignores a delivery without an installation', async (t) => {
    const app = await serve();
    t.after(app.close);
    const { installation: _, ...payload } = pullRequestEvent('opened');
    assert.equal(await app.send(signedDelivery('pull_request', payload)), 202);
    const [result] = await app.settled();
    assert.deepEqual(result, { ok: true, value: undefined });
    assert.equal(app.handled.length, 0);
    assert.equal(app.http.requests.length, 0);
  });

  it('reports a failed collector so a redelivery runs again, without quoting the response', async (t) => {
    const app = await serve({ '/repos/acme/widgets/pulls/42': jsonResponse(503, { message: 'SECRET-RESPONSE-TEXT' }) });
    t.after(app.close);
    const delivery = signedDelivery('pull_request', pullRequestEvent('opened'));
    assert.equal(await app.send(delivery), 202);
    const [result] = await app.settled();
    assert.ok(result !== undefined && !result.ok);
    assert.ok(app.lines.every((line) => !line.includes('SECRET-RESPONSE-TEXT')));
    assert.equal(await app.send(delivery), 202, 'the failed delivery ID was forgotten');
    await app.settled();
  });

  it('puts the AI summary on the posted card and logs only its status and cost', async (t) => {
    const summary = { doesWhat: 'SUMMARY-TEXT-1 reads the config once.', claimsVsReality: 'Matches.', evidence: [], droppedQuotes: 0 };
    const asked: number[] = [];
    const app = await serve({}, {
      summarise: async (pr) => {
        asked.push(pr.number);
        return { status: 'ok', summary, model: 'm', attempts: 2, costUsd: 0.03 };
      },
    });
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('pull_request', pullRequestEvent('opened'))), 202);
    assert.deepEqual(await app.settled(), [{ ok: true, value: undefined }]);
    assert.deepEqual(asked, [42]);
    const posted = app.http.requests.find((r) => r.method === 'POST' && new URL(r.url).pathname === `${ISSUE}/comments`);
    assert.match(String(posted?.body), /AI summary \(informational\)[\s\S]*SUMMARY-TEXT-1/);
    const logged = app.lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line['msg'] === 'ai summary');
    assert.equal(logged?.['attempts'], 2);
    assert.equal(logged?.['costUsd'], 0.03);
    assert.ok(app.lines.every((line) => !line.includes('SUMMARY-TEXT-1')));
  });

  it('still posts the card when the summary fails, and logs the reason and spend without the message', async (t) => {
    const app = await serve({}, {
      summarise: async () => ({ status: 'failed', reason: 'invalid-answer', message: 'UPSTREAM-TEXT-2', attempts: 2, costUsd: 0.05 }),
    });
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('pull_request', pullRequestEvent('opened'))), 202);
    assert.deepEqual(await app.settled(), [{ ok: true, value: undefined }]);
    assert.ok(app.http.requests.some((r) => r.method === 'POST' && new URL(r.url).pathname === `${ISSUE}/comments`));
    const logged = app.lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line['msg'] === 'ai summary failed');
    assert.equal(logged?.['reason'], 'invalid-answer');
    assert.equal(logged?.['attempts'], 2);
    assert.equal(logged?.['costUsd'], 0.05);
    assert.ok(app.lines.every((line) => !line.includes('UPSTREAM-TEXT-2')));
  });

  it('logs a failure that does not know its spend with the reason only', async (t) => {
    const app = await serve({}, { summarise: async () => Promise.reject(new Error('THROWN-TEXT-3')) });
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('pull_request', pullRequestEvent('opened'))), 202);
    assert.deepEqual(await app.settled(), [{ ok: true, value: undefined }]);
    const logged = app.lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line['msg'] === 'ai summary failed');
    assert.equal(logged?.['reason'], 'provider');
    assert.equal('attempts' in (logged ?? {}), false);
    assert.ok(app.lines.every((line) => !line.includes('THROWN-TEXT-3')));
  });

  it('subscribes to pull_request and issue_comment only', async (t) => {
    assert.deepEqual(APP_EVENTS, ['pull_request', 'issue_comment']);
    const app = await serve();
    t.after(app.close);
    assert.equal(await app.send(signedDelivery('push', { ref: 'refs/heads/main', repository: {}, installation: { id: 77 } })), 200);
    await app.settled();
    assert.equal(app.handled.length, 0);
  });
});
