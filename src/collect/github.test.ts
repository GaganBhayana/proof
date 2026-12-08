import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock, ForgeError } from 'forge-core';
import { FakeHttpClient, jsonResponse } from 'forge-core/http';
import { createGitHubReader, describeError, isMissing, repoPath } from './github.ts';
import { fakeGitHub, paged } from '../../test/fixtures/github.ts';

const clock = () => new FakeClock({ autoAdvance: true });

describe('createGitHubReader', () => {
  it('sends GitHub headers with the token and parses JSON', async () => {
    const http = fakeGitHub({ '/repos/acme/widgets/pulls/42': jsonResponse(200, { number: 42 }) });
    const reader = createGitHubReader({ http, token: async () => 'ghs_test', clock: clock() });
    const read = await reader.get('/repos/acme/widgets/pulls/42');
    assert.deepEqual(read, { ok: true, value: { number: 42 } });
    const [request] = http.requests;
    assert.equal(request?.method, 'GET');
    assert.equal(request?.url, 'https://api.github.com/repos/acme/widgets/pulls/42');
    assert.equal(request?.headers?.['authorization'], 'Bearer ghs_test');
    assert.equal(request?.headers?.['accept'], 'application/vnd.github+json');
    assert.equal(request?.headers?.['x-github-api-version'], '2022-11-28');
    assert.equal(request?.headers?.['user-agent'], 'proof');
  });

  it('follows Link pagination 100 items a page', async () => {
    const http = fakeGitHub({ '/items': paged([[1, 2], [3], [4]]) });
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).list('/items', 10, { ref: 'main' });
    assert.deepEqual(read, { ok: true, value: { pages: [[1, 2], [3], [4]], truncated: false } });
    assert.deepEqual(
      http.requests.map((r) => new URL(r.url).search),
      ['?ref=main&per_page=100', '?ref=main&per_page=100&page=2', '?ref=main&per_page=100&page=3'],
    );
  });

  it('stops at the page cap and reports truncation instead of looping', async () => {
    const http = fakeGitHub({ '/items': paged([[1], [2], [3], [4]]) });
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).list('/items', 2);
    assert.deepEqual(read, { ok: true, value: { pages: [[1], [2]], truncated: true } });
    assert.equal(http.requests.length, 2);
  });

  it('refuses a next link to another origin', async () => {
    const http = new FakeHttpClient([jsonResponse(200, [1], { link: '<https://evil.example/items?page=2>; rel="next"' })]);
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).list('/items', 5);
    assert.ok(!read.ok);
    assert.equal(read.error.code, 'UPSTREAM');
    assert.match(read.error.message, /another origin/);
  });

  it('runs requests one at a time, even when callers run side by side', async () => {
    let inFlight = 0;
    let most = 0;
    const http = new FakeHttpClient(async (request) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return request.url.endsWith('/fails') ? jsonResponse(500, { message: 'Server Error' }) : jsonResponse(200, [1]);
    });
    const reader = createGitHubReader({ http, token: 't', clock: clock(), maxAttempts: 1 });
    const reads = await Promise.all([reader.get('/a'), reader.get('/fails'), reader.list('/b', 2), reader.get('/c')]);
    assert.deepEqual(reads.map((r) => r.ok), [true, false, true, true], 'a failed request does not block the queue');
    assert.equal(http.requests.length, 4);
    assert.equal(most, 1);
  });

  it('resolves a relative next link against the page it came from', async () => {
    const http = new FakeHttpClient([jsonResponse(200, [1], { link: '</items?page=2&per_page=100>; rel="next"' }), jsonResponse(200, [2])]);
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).list('/items', 5);
    assert.deepEqual(read, { ok: true, value: { pages: [[1], [2]], truncated: false } });
    assert.equal(http.requests[1]?.url, 'https://api.github.com/items?page=2&per_page=100');
  });

  it('refuses a next link that drops to http on the same host', async () => {
    const http = new FakeHttpClient([jsonResponse(200, [1], { link: '<http://api.github.com/items?page=2>; rel="next"' })]);
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).list('/items', 5);
    assert.ok(!read.ok);
    assert.match(read.error.message, /another origin/);
    assert.equal(http.requests.length, 1);
  });

  it('fails the whole list when a later page fails', async () => {
    const http = new FakeHttpClient([
      jsonResponse(200, [1], { link: '<https://api.github.com/items?page=2>; rel="next"' }),
      jsonResponse(404, { message: 'Not Found' }),
    ]);
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).list('/items', 5);
    assert.ok(!read.ok);
    assert.equal(read.error.code, 'NOT_FOUND');
  });

  it('retries a server error, then succeeds', async () => {
    const http = new FakeHttpClient([jsonResponse(502, { message: 'Bad Gateway' }), jsonResponse(200, { ok: 1 })]);
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).get('/x');
    assert.deepEqual(read, { ok: true, value: { ok: 1 } });
    assert.equal(http.requests.length, 2);
  });

  it('maps errors with forge-core codes and does not retry a 404', async () => {
    const http = fakeGitHub({});
    const read = await createGitHubReader({ http, token: 't', clock: clock() }).get('/repos/acme/widgets/issues/9');
    assert.ok(!read.ok);
    assert.ok(isMissing(read.error));
    assert.equal(describeError(read.error), 'NOT_FOUND: GET https://api.github.com/repos/acme/widgets/issues/9 returned 404');
    assert.equal(http.requests.length, 1);
  });

  it('treats 410 Gone as missing', () => {
    assert.ok(isMissing(new ForgeError('INVALID_INPUT', 'gone', { details: { status: 410 } })));
    assert.ok(!isMissing(new ForgeError('INVALID_INPUT', 'bad', { details: { status: 422 } })));
  });

  it('returns an error for a body that is not JSON', async () => {
    const http = new FakeHttpClient([{ status: 200, headers: {}, body: '<html>' }]);
    const read = await createGitHubReader({ http, token: 't', clock: clock(), maxAttempts: 1 }).get('/x');
    assert.ok(!read.ok);
    assert.match(read.error.message, /not JSON/);
  });

  it('returns an error when the token source fails, without calling GitHub', async () => {
    const http = new FakeHttpClient([]);
    const reader = createGitHubReader({ http, token: async () => { throw new Error('secret-ish'); }, clock: clock(), maxAttempts: 1 });
    const read = await reader.get('/x');
    assert.ok(!read.ok);
    assert.doesNotMatch(read.error.message, /secret-ish/);
    assert.equal(http.requests.length, 0);
  });
});

describe('repoPath', () => {
  it('builds encoded repository paths', () => {
    assert.equal(repoPath({ owner: 'acme', repo: 'widgets' }, 'contents', '.github'), '/repos/acme/widgets/contents/.github');
    assert.equal(repoPath({ owner: 'acme', repo: 'widgets' }, 'contents', 'a b#c'), '/repos/acme/widgets/contents/a%20b%23c');
  });

  it('rejects names that are not GitHub names', () => {
    assert.equal(repoPath({ owner: 'acme', repo: '..' }), undefined);
    assert.equal(repoPath({ owner: 'ac/me', repo: 'widgets' }), undefined);
    assert.equal(repoPath({ owner: '', repo: 'widgets' }), undefined);
  });
});
