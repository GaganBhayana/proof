import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubCollectors } from './collectors.ts';
import { createGitHubReader } from './github.ts';
import { MAX_POLICY_BYTES, readPolicyFile } from './policy.ts';
import { parsePolicy } from '../policy.ts';
import { runPipeline } from '../pipeline.ts';
import { BASE_SHA, contentPayload, folderListing } from '../../test/fixtures/api.ts';
import { fakeGitHub, recordedRoutes, type Route } from '../../test/fixtures/github.ts';

const REPO = { owner: 'acme', repo: 'widgets' };
const FILE = '/repos/acme/widgets/contents/.proof.yml';

const FULL = `# PRoof policy
checks:
  reproduce: false
  summary: false
weights:
  linkedIssue: 15
  testsRemovedOrSkipped: -40
thresholds:
  review-now: 75
  needs-info: 45
labels:
  review-now: "triage: ready"
external:
  associations: [CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR, NONE]
  includeBots: false
  ignoreUsers:
    - release-bot
autoClose:
  enabled: false
`;

function setup(routes: Readonly<Record<string, Route>>) {
  const http = fakeGitHub(routes);
  const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
  return { http, read: () => readPolicyFile(reader, REPO, BASE_SHA) };
}

function file(text: string): Record<string, Route> {
  return { [FILE]: jsonResponse(200, contentPayload(text, '.proof.yml')) };
}

describe('readPolicyFile', () => {
  it('reads and parses a full policy file at the base commit', async () => {
    const { read } = setup(file(FULL));
    const result = await read();
    assert.ok(result.ok);
    const policy = parsePolicy(result.value);
    assert.ok(policy.ok);
    assert.equal(policy.policy.weights.linkedIssue, 15);
    assert.equal(policy.policy.thresholds['review-now'], 75);
    assert.equal(policy.policy.labels['review-now'], 'triage: ready');
    assert.deepEqual(policy.policy.external.ignoreUsers, ['release-bot']);
    assert.equal(policy.policy.checks.summary, false);
  });

  it('asks for the file at the given ref', async () => {
    const { http, read } = setup(file('checks:\n  ci: false\n'));
    assert.deepEqual(await read(), { ok: true, value: { checks: { ci: false } } });
    const url = new URL(http.requests[0]!.url);
    assert.equal(url.pathname, FILE);
    assert.equal(url.searchParams.get('ref'), BASE_SHA);
  });

  it('gives undefined for a missing file, so the defaults apply', async () => {
    const { read } = setup({});
    assert.deepEqual(await read(), { ok: true, value: undefined });
  });

  it('gives null for an empty file', async () => {
    const { read } = setup(file(''));
    const result = await read();
    assert.ok(result.ok);
    assert.ok(parsePolicy(result.value).ok);
  });

  it('names the line of a parse error without quoting the file', async () => {
    const { read } = setup(file('checks:\n  ci: false\n  ci: true # SECRET-TEXT\n'));
    const result = await read();
    assert.ok(!result.ok);
    assert.match(result.error, /^\.proof\.yml line 3, column \d+: .* \(duplicate_key\)$/);
    assert.ok(!result.error.includes('SECRET-TEXT'));
  });

  it('rejects anchors, aliases and tags', async () => {
    const cases: [string, string][] = [
      ['base: &b { ci: false }\nchecks: *b\n', 'anchor'],
      ['checks: !!map { ci: false }\n', 'tag'],
    ];
    for (const [text, code] of cases) {
      const result = await setup(file(text)).read();
      assert.ok(!result.ok, code);
      assert.ok(result.error.endsWith(`(${code})`), result.error);
    }
  });

  it('rejects a file over the size limit', async () => {
    const big = `# ${'x'.repeat(MAX_POLICY_BYTES)}\n`;
    const result = await setup(file(big)).read();
    assert.deepEqual(result, { ok: false, error: `.proof.yml: is over ${MAX_POLICY_BYTES} bytes` });
  });

  it('rejects a folder at the path and reports other API errors', async () => {
    const folder = await setup({ [FILE]: jsonResponse(200, folderListing('.proof.yml', ['a.yml'])) }).read();
    assert.ok(!folder.ok && folder.error.startsWith('.proof.yml: '));
    const failed = await setup({ [FILE]: jsonResponse(403, { message: 'Resource not accessible by integration' }) }).read();
    assert.ok(!failed.ok);
    assert.match(failed.error, /^UNAUTHORIZED: /);
  });
});

describe('createGitHubCollectors policy', () => {
  it('reads .proof.yml at the base commit by default and the pipeline applies it', async () => {
    const http = fakeGitHub(recordedRoutes(file('labels:\n  needs-info: "triage: needs info"\n  review-now: "triage: ready"\n  low-evidence: "triage: thin"\n')));
    const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
    const result = await runPipeline(createGitHubCollectors({ reader, repo: REPO, number: 42 }), []);
    assert.equal(result.status, 'done');
    assert.ok(result.status === 'done');
    assert.ok(Object.values(result.report.policy.labels).every((label) => label.startsWith('triage: ')));
    const reads = http.requests.map((r) => new URL(r.url)).filter((u) => u.pathname === FILE);
    assert.equal(reads.length, 1);
    assert.equal(reads[0]!.searchParams.get('ref'), BASE_SHA);
  });

  it('fails the policy stage on an invalid file', async () => {
    const http = fakeGitHub(recordedRoutes(file('checks: [unclosed\n')));
    const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
    const result = await runPipeline(createGitHubCollectors({ reader, repo: REPO, number: 42 }), []);
    assert.ok(result.status === 'failed' && result.stage === 'collect' && result.collector === 'policy');
    assert.match(result.error, /^\.proof\.yml line 1/);
  });
});
