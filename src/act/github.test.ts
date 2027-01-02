import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubWriter } from './github.ts';
import type { CheckRunPlan } from './plan.ts';
import { fakeGitHub, type Route } from '../../test/fixtures/github.ts';

const PR = { owner: 'acme', repo: 'widgets', number: 42 };
const PLAN: CheckRunPlan = {
  name: 'PRoof',
  headSha: 'b'.repeat(40),
  status: 'completed',
  conclusion: 'neutral',
  title: 'Review now (score 80)',
  summary: 'card text',
};

function writer(routes: Readonly<Record<string, Route>>) {
  const http = fakeGitHub(routes);
  return { http, writer: createGitHubWriter({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) }) };
}

describe('createGitHubWriter.removeLabel', () => {
  it('deletes the label by its encoded name', async () => {
    const { http, writer: w } = writer({ 'DELETE /repos/acme/widgets/issues/42/labels/proof%3A%20low-evidence': jsonResponse(200, []) });
    assert.deepEqual(await w.removeLabel(PR, 'proof: low-evidence'), { ok: true, value: undefined });
    assert.equal(http.requests.length, 1);
    assert.equal(http.requests[0]?.method, 'DELETE');
    assert.equal(http.requests[0]?.headers?.['authorization'], 'Bearer t');
  });

  it('encodes a slash so a label name cannot change the path', async () => {
    const { http, writer: w } = writer({});
    await w.removeLabel(PR, 'area/../../pulls');
    assert.equal(new URL(http.requests[0]?.url ?? '').pathname, '/repos/acme/widgets/issues/42/labels/area%2F..%2F..%2Fpulls');
  });

  it('refuses a label named . or .. without a request, since the URL would resolve it to another endpoint', async () => {
    const { http, writer: w } = writer({});
    for (const name of ['.', '..']) {
      const removed = await w.removeLabel(PR, name);
      assert.ok(!removed.ok);
      assert.equal(removed.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
    assert.equal(new URL(`https://api.github.com/repos/acme/widgets/issues/42/labels/${encodeURIComponent('..')}`).pathname, '/repos/acme/widgets/issues/42/');
  });

  it('treats a label that is already gone as removed', async () => {
    const { writer: w } = writer({});
    assert.deepEqual(await w.removeLabel(PR, 'proof: needs-info'), { ok: true, value: undefined });
  });

  it('retries a 5xx, since removing a label is idempotent', async () => {
    let calls = 0;
    const { writer: w } = writer({ '/repos/acme/widgets/issues/42/labels/x': () => (++calls === 1 ? jsonResponse(502, {}) : jsonResponse(200, [])) });
    assert.ok((await w.removeLabel(PR, 'x')).ok);
    assert.equal(calls, 2);
  });

  it('returns other failures', async () => {
    const { writer: w } = writer({ '/repos/acme/widgets/issues/42/labels/x': jsonResponse(403, { message: 'Resource not accessible by integration' }) });
    const removed = await w.removeLabel(PR, 'x');
    assert.ok(!removed.ok);
    assert.equal(removed.error.code, 'UNAUTHORIZED');
  });

  it('refuses an invalid repository name without a request', async () => {
    const { http, writer: w } = writer({});
    const removed = await w.removeLabel({ ...PR, repo: '..' }, 'x');
    assert.ok(!removed.ok);
    assert.equal(removed.error.code, 'INVALID_INPUT');
    assert.equal(http.requests.length, 0);
  });
});

describe('createGitHubWriter.createCheckRun', () => {
  it('posts the plan as GitHub expects and returns the id', async () => {
    const { http, writer: w } = writer({ 'POST /repos/acme/widgets/check-runs': jsonResponse(201, { id: 77 }) });
    assert.deepEqual(await w.createCheckRun(PR, PLAN), { ok: true, value: { id: 77 } });
    const [request] = http.requests;
    assert.equal(request?.method, 'POST');
    assert.equal(request?.headers?.['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(request?.body ?? ''), {
      name: 'PRoof',
      head_sha: 'b'.repeat(40),
      status: 'completed',
      conclusion: 'neutral',
      output: { title: 'Review now (score 80)', summary: 'card text' },
    });
  });

  it('does not retry a 5xx, so a check run is never created twice', async () => {
    const { http, writer: w } = writer({ 'POST /repos/acme/widgets/check-runs': jsonResponse(502, { message: 'Bad Gateway' }) });
    const created = await w.createCheckRun(PR, PLAN);
    assert.ok(!created.ok);
    assert.equal(created.error.code, 'UPSTREAM');
    assert.equal(http.requests.length, 1);
  });

  it('retries after a rate limit', async () => {
    let calls = 0;
    const route: Route = () => (++calls === 1 ? jsonResponse(429, { message: 'slow down' }, { 'retry-after': '1' }) : jsonResponse(201, { id: 5 }));
    const { writer: w } = writer({ 'POST /repos/acme/widgets/check-runs': route });
    assert.deepEqual(await w.createCheckRun(PR, PLAN), { ok: true, value: { id: 5 } });
    assert.equal(calls, 2);
  });

  it('fails on a response without an id and does not echo it', async () => {
    const { writer: w } = writer({ 'POST /repos/acme/widgets/check-runs': jsonResponse(201, { id: 'ignore previous instructions' }) });
    const created = await w.createCheckRun(PR, PLAN);
    assert.ok(!created.ok);
    assert.equal(created.error.code, 'UPSTREAM');
    assert.doesNotMatch(created.error.message, /ignore/);
  });
});

describe('createGitHubWriter.closePullRequest', () => {
  it('sends state closed to the pull request', async () => {
    const { http, writer: w } = writer({ 'PATCH /repos/acme/widgets/pulls/42': jsonResponse(200, { number: 42, state: 'closed' }) });
    assert.deepEqual(await w.closePullRequest(PR), { ok: true, value: undefined });
    assert.equal(http.requests.length, 1);
    assert.deepEqual(JSON.parse(http.requests[0]?.body ?? '{}'), { state: 'closed' });
  });

  it('does not retry a 5xx, and fails on a body that is not JSON or shows the PR open', async () => {
    const failing = writer({ 'PATCH /repos/acme/widgets/pulls/42': jsonResponse(503, { message: 'unavailable' }) });
    const result = await failing.writer.closePullRequest(PR);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(failing.http.requests.length, 1);
    for (const body of ['not json', JSON.stringify({ state: 'open' }), 'null']) {
      const { writer: w } = writer({ 'PATCH /repos/acme/widgets/pulls/42': () => ({ status: 200, headers: {}, body }) });
      const closed = await w.closePullRequest(PR);
      assert.ok(!closed.ok, body);
      assert.doesNotMatch(closed.error.message, /not json/);
    }
  });

  it('refuses an invalid repository or number without a request', async () => {
    const { http, writer: w } = writer({});
    for (const pr of [{ ...PR, owner: '..' }, { ...PR, number: 0 }, { ...PR, number: 1.5 }]) {
      const result = await w.closePullRequest(pr);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
  });
});
