import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubReader } from './github.ts';
import { MAX_FILES } from './map.ts';
import { collectPullRequest, countAuthorPrs, FILE_PAGES, type PullCollection } from './pull.ts';
import type { StepResult } from '../pipeline.ts';
import { BASE_SHA, filePages, HEAD_SHA, pullPayload, searchPayload } from '../../test/fixtures/api.ts';
import { fakeGitHub, paged, recordedRoutes, type Route } from '../../test/fixtures/github.ts';

const REPO = { owner: 'acme', repo: 'widgets' };
const PULL = '/repos/acme/widgets/pulls/42';

function setup(overrides: Readonly<Record<string, Route>> = {}) {
  const http = fakeGitHub(recordedRoutes(overrides));
  const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
  return { http, reader, collect: () => collectPullRequest(reader, REPO, 42) };
}

function value<T>(result: StepResult<T>): T {
  if (!result.ok) assert.fail(`expected ok, got: ${result.error}`);
  return result.value;
}

const paths = (http: { requests: { url: string }[] }) => http.requests.map((r) => new URL(r.url).pathname);

describe('collectPullRequest', () => {
  it('reads every endpoint once and builds the snapshot with the mappers', async () => {
    const { http, collect } = setup();
    const read: PullCollection = value(await collect());
    const pr = read.snapshot;
    assert.equal(pr.number, 42);
    assert.equal(pr.baseSha, BASE_SHA);
    assert.equal(pr.headSha, HEAD_SHA);
    assert.deepEqual(pr.files.map((f) => f.path), ['src/config.ts', 'src/config.test.ts', 'docs/config.md']);
    assert.equal(pr.commitMessages.length, 2);
    assert.deepEqual(pr.checks.map((c) => `${c.name}=${c.conclusion}`), [
      'ci / test=success',
      'ci / lint=failure',
      'ci / e2e=pending',
      'ci/circleci=success',
      'coverage=failure',
    ]);
    assert.deepEqual(pr.linkedIssues.map((l) => `${l.owner}/${l.repo}#${l.number}`), ['acme/widgets#12', 'acme/docs#7']);
    assert.deepEqual(read.truncated, []);
    assert.equal(read.firstTimeFrom, 'search');
    assert.equal(pr.author.isFirstTime, false);
    assert.deepEqual(paths(http), [
      PULL,
      `${PULL}/files`,
      `${PULL}/files`,
      `${PULL}/commits`,
      `/repos/acme/widgets/commits/${HEAD_SHA}/check-runs`,
      `/repos/acme/widgets/commits/${HEAD_SHA}/status`,
      '/search/issues',
    ]);
    const search = new URL(http.requests.at(-1)?.url ?? '');
    assert.equal(search.searchParams.get('q'), 'repo:acme/widgets is:pr author:octo-contributor');
    assert.equal(search.searchParams.get('per_page'), '1');
  });

  it('marks a first-time author from the PR count', async () => {
    for (const [count, expected] of [[0, true], [1, true], [2, false]] as const) {
      const { collect } = setup({ '/search/issues': jsonResponse(200, searchPayload(count)) });
      assert.equal(value(await collect()).snapshot.author.isFirstTime, expected, `count ${count}`);
    }
  });

  it('does not mark an author first-time when search has only indexed an earlier PR', async () => {
    const { collect } = setup({ '/search/issues': jsonResponse(200, searchPayload(1, false, 7)) });
    const read = value(await collect());
    assert.equal(read.snapshot.author.isFirstTime, false);
    assert.equal(read.firstTimeFrom, 'search');
  });

  it('falls back to author_association when search fails, without retrying it', async () => {
    const limited = jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '60' });
    const pull = { ...pullPayload(), author_association: 'FIRST_TIME_CONTRIBUTOR' };
    const { http, collect } = setup({ '/search/issues': limited, [PULL]: jsonResponse(200, pull) });
    const read = value(await collect());
    assert.equal(read.firstTimeFrom, 'association');
    assert.equal(read.snapshot.author.isFirstTime, true);
    assert.equal(paths(http).filter((p) => p === '/search/issues').length, 1);
  });

  it('does not search for bots', async () => {
    const pull = { ...pullPayload(), user: { login: 'dependabot[bot]', type: 'Bot' } };
    const { http, collect } = setup({ [PULL]: jsonResponse(200, pull) });
    const read = value(await collect());
    assert.equal(read.snapshot.author.isBot, true);
    assert.equal(read.firstTimeFrom, 'association');
    assert.ok(!paths(http).includes('/search/issues'));
  });

  it('reports files and commits beyond what GitHub lists as truncated', async () => {
    const pull = { ...pullPayload(), changed_files: 3500, commits: 300 };
    const { collect } = setup({ [PULL]: jsonResponse(200, pull) });
    assert.deepEqual(value(await collect()).truncated, ['files', 'commits']);
  });

  it('stops reading files at GitHub cap of 30 pages', async () => {
    const page = filePages()[0] ?? [];
    const pages = Array.from({ length: FILE_PAGES + 2 }, () => Array.from({ length: 50 }, () => page[0]));
    const { http, collect } = setup({ [`${PULL}/files`]: paged(pages) });
    const read = value(await collect());
    assert.equal(paths(http).filter((p) => p === `${PULL}/files`).length, FILE_PAGES);
    assert.equal(read.snapshot.files.length, Math.min(MAX_FILES, FILE_PAGES * 50));
    assert.ok(read.truncated.includes('files'));
  });

  it('reports check runs beyond the page cap as truncated', async () => {
    const run = { id: 1, name: 'ci', status: 'completed', conclusion: 'success' };
    const pages = Array.from({ length: 11 }, () => ({ total_count: 1100, check_runs: Array.from({ length: 100 }, () => run) }));
    const { collect } = setup({ [`/repos/acme/widgets/commits/${HEAD_SHA}/check-runs`]: paged(pages) });
    const read = value(await collect());
    assert.ok(read.truncated.includes('checks'));
    assert.equal(read.snapshot.checks.length, 1000);
  });

  it('returns an API error as a failed result naming the request', async () => {
    const { collect } = setup({ [`${PULL}/commits`]: jsonResponse(500, { message: 'Server Error' }) });
    const read = await collect();
    assert.ok(!read.ok);
    assert.equal(read.error, `UPSTREAM: GET https://api.github.com${PULL}/commits returned 500`);
  });

  it('returns a missing PR as a failed result', async () => {
    const { http, collect } = setup({ [PULL]: jsonResponse(404, { message: 'Not Found' }) });
    const read = await collect();
    assert.ok(!read.ok);
    assert.match(read.error, /^NOT_FOUND: /);
    assert.equal(http.requests.length, 1);
  });

  it('checks the PR shape before using its head SHA in a URL', async () => {
    const pull = pullPayload();
    pull['head']['sha'] = '../../evil';
    const { http, collect } = setup({ [PULL]: jsonResponse(200, pull) });
    const read = await collect();
    assert.ok(!read.ok);
    assert.match(read.error, /pull\.head\.sha/);
    assert.doesNotMatch(read.error, /evil/);
    assert.equal(http.requests.length, 1);
  });

  it('rejects an invalid repository or number without a request', async () => {
    const { http, reader } = setup();
    assert.ok(!(await collectPullRequest(reader, { owner: 'acme', repo: '..' }, 42)).ok);
    assert.ok(!(await collectPullRequest(reader, REPO, 0)).ok);
    assert.equal(http.requests.length, 0);
  });
});

describe('countAuthorPrs', () => {
  const reader = (search: Route) => createGitHubReader({ http: fakeGitHub({ '/search/issues': search }), token: 't', clock: new FakeClock({ autoAdvance: true }) });

  const count = (search: Route, login = 'octo') => countAuthorPrs(reader(search), REPO, login, 42);

  it('reads total_count', async () => {
    assert.equal(await count(jsonResponse(200, searchPayload(7))), 7);
  });

  it('counts this PR when search has not indexed it yet', async () => {
    assert.equal(await count(jsonResponse(200, searchPayload(0))), 1, 'none found: only this one');
    assert.equal(await count(jsonResponse(200, searchPayload(1))), 1, 'found this one');
    assert.equal(await count(jsonResponse(200, searchPayload(1, false, 7))), 2, 'found an earlier one');
  });

  it('trusts incomplete results only when they already show another PR', async () => {
    assert.equal(await count(jsonResponse(200, searchPayload(3, true))), 3);
    assert.equal(await count(jsonResponse(200, searchPayload(1, true))), undefined);
  });

  it('gives undefined for a login search cannot take, a failure or a malformed body', async () => {
    assert.equal(await count(jsonResponse(200, searchPayload(1)), 'renovate[bot]'), undefined);
    assert.equal(await count(jsonResponse(422, { message: 'Validation Failed' })), undefined);
    assert.equal(await count(jsonResponse(200, { total_count: '1' })), undefined);
    assert.equal(await count(jsonResponse(200, { total_count: 1, incomplete_results: false, items: [] })), undefined, 'one found but not listed');
  });
});
