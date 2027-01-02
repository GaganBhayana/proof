import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, FakeClock, ok } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubCollectors } from './collectors.ts';
import { createGitHubReader } from './github.ts';
import { runPipeline } from '../pipeline.ts';
import { pullPayload } from '../../test/fixtures/api.ts';
import { fakeGitHub, recordedRoutes, type Route } from '../../test/fixtures/github.ts';

const REPO = { owner: 'acme', repo: 'widgets' };

function setup(overrides: Readonly<Record<string, Route>> = {}) {
  const http = fakeGitHub(recordedRoutes(overrides));
  const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
  const lines: string[] = [];
  const log = createLogger({ sink: (line) => lines.push(line) });
  return { http, lines, collectors: createGitHubCollectors({ reader, repo: REPO, number: 42, log }) };
}

describe('createGitHubCollectors', () => {
  it('runs the pipeline on recorded responses and produces a card', async () => {
    const { http, lines, collectors } = setup();
    const result = await runPipeline(collectors, []);
    assert.equal(result.status, 'done');
    assert.ok(result.status === 'done');
    const { report } = result;
    assert.equal(report.pr.number, 42);
    assert.ok(report.card.includes('<!-- proof:card -->'));
    assert.ok(report.checks.some((c) => c.id === 'rules.issue-required' && c.passed), 'CONTRIBUTING.md rule was read and met');
    const paths = http.requests.map((r) => new URL(r.url).pathname);
    assert.equal(paths.filter((p) => p === '/repos/acme/widgets/pulls/42').length, 1, 'the PR is read once');
    assert.ok(paths.includes('/repos/acme/widgets/issues/12'));
    assert.ok(!paths.some((p) => p.includes('/docs/')), 'the cross-repo link is not fetched');
    assert.ok(lines.some((line) => JSON.parse(line).msg === 'linked issue skipped'));
  });

  it('names the pr collector when GitHub fails', async () => {
    const { collectors } = setup({ '/repos/acme/widgets/pulls/42': jsonResponse(503, { message: 'Unavailable' }) });
    const result = await runPipeline(collectors, []);
    assert.equal(result.status, 'failed');
    assert.ok(result.status === 'failed' && result.stage === 'collect');
    assert.equal(result.collector, 'pr');
    assert.match(result.error, /^UPSTREAM: GET .* returned 503$/);
  });

  it('logs truncated parts and marks the snapshot with them', async () => {
    const { lines, collectors } = setup({ '/repos/acme/widgets/pulls/42': jsonResponse(200, { ...pullPayload(), changed_files: 4000 }) });
    const pr = await collectors.pr();
    assert.ok(pr.ok);
    assert.deepEqual(pr.value.truncated, ['files']);
    const warning = lines.map((line) => JSON.parse(line)).find((entry) => entry.level === 'warn');
    assert.deepEqual(warning?.truncated, ['files']);
  });

  it('leaves truncated out of a complete snapshot', async () => {
    const pr = await setup().collectors.pr();
    assert.ok(pr.ok);
    assert.equal('truncated' in pr.value, false);
  });

  it('uses the given policy reader, and no policy file by default', async () => {
    assert.deepEqual(await setup().collectors.policy(), ok(undefined));
    const reader = createGitHubReader({ http: fakeGitHub({}), token: 't' });
    const collectors = createGitHubCollectors({ reader, repo: REPO, number: 42, policy: async () => ok({ checks: { rules: false } }) });
    assert.deepEqual(await collectors.policy(), ok({ checks: { rules: false } }));
  });
});
