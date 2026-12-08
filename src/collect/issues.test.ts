import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubReader } from './github.ts';
import { collectIssues } from './issues.ts';
import { MAX_ISSUES_FETCHED } from '../pipeline.ts';
import type { LinkedIssueRef } from '../types.ts';
import { issuePayload } from '../../test/fixtures/api.ts';
import { fakeGitHub, type Route } from '../../test/fixtures/github.ts';

const REPO = { owner: 'acme', repo: 'widgets' };
const ref = (number: number, owner = 'acme', repo = 'widgets'): LinkedIssueRef => ({ owner, repo, number, strength: 'closing' });

function setup(routes: Readonly<Record<string, Route>>) {
  const http = fakeGitHub(routes);
  return { http, reader: createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) }) };
}

describe('collectIssues', () => {
  it('reads linked issues in the PR repository', async () => {
    const { reader } = setup({ '/repos/acme/widgets/issues/12': jsonResponse(200, issuePayload()) });
    const read = await collectIssues(reader, REPO, [ref(12, 'ACME', 'Widgets')]);
    assert.ok(read.ok);
    assert.deepEqual(read.value.issues.map((i) => [i.number, i.title, i.labels]), [[12, 'Crash when config file is empty', ['bug', 'good first issue']]]);
    assert.deepEqual(read.value.skipped, []);
  });

  it('skips links to other repositories without a request', async () => {
    const { http, reader } = setup({});
    const read = await collectIssues(reader, REPO, [ref(7, 'acme', 'docs'), ref(3, 'someone', 'widgets')]);
    assert.ok(read.ok);
    assert.deepEqual(read.value.skipped.map((s) => s.reason), ['other-repo', 'other-repo']);
    assert.equal(http.requests.length, 0);
  });

  it('skips a missing issue and one that is a pull request', async () => {
    const pull = { ...issuePayload(), number: 13, pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/13', merged_at: null } };
    const { reader } = setup({ '/repos/acme/widgets/issues/13': jsonResponse(200, pull) });
    const read = await collectIssues(reader, REPO, [ref(99), ref(13)]);
    assert.ok(read.ok);
    assert.deepEqual(read.value.issues, []);
    assert.deepEqual(read.value.skipped.map((s) => [s.ref.number, s.reason]), [[99, 'not-found'], [13, 'pull-request']]);
  });

  it('skips a deleted issue (410 Gone)', async () => {
    const { reader } = setup({ '/repos/acme/widgets/issues/5': jsonResponse(410, { message: 'This issue was deleted' }) });
    const read = await collectIssues(reader, REPO, [ref(5)]);
    assert.ok(read.ok);
    assert.deepEqual(read.value.skipped.map((s) => s.reason), ['not-found']);
  });

  it(`reads at most ${MAX_ISSUES_FETCHED} issues and each number once`, async () => {
    const { http, reader } = setup({});
    const refs = [1, 1, 2, 3, 4, 5, 6, 7].map((n) => ref(n));
    const read = await collectIssues(reader, REPO, refs);
    assert.ok(read.ok);
    assert.equal(http.requests.length, MAX_ISSUES_FETCHED);
    assert.deepEqual(read.value.skipped.filter((s) => s.reason === 'over-limit').map((s) => s.ref.number), [6, 7]);
  });

  it('returns other API errors and malformed issues as failed results', async () => {
    const failing = setup({ '/repos/acme/widgets/issues/12': jsonResponse(401, { message: 'Bad credentials' }) });
    const denied = await collectIssues(failing.reader, REPO, [ref(12)]);
    assert.ok(!denied.ok);
    assert.match(denied.error, /^UNAUTHORIZED: /);

    const malformed = setup({ '/repos/acme/widgets/issues/12': jsonResponse(200, { ...issuePayload(), title: 42 }) });
    const bad = await collectIssues(malformed.reader, REPO, [ref(12)]);
    assert.ok(!bad.ok);
    assert.match(bad.error, /issue\.title must be a string/);
  });
});
