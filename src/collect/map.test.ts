import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CHECKS, MAX_COMMITS, MAX_CONTENT_BYTES, MAX_FILES, mapFileContent, mapIssue, mapPullRequest, type PullPayloads } from './map.ts';
import type { StepResult } from '../pipeline.ts';
import { BASE_SHA, checkRunPages, commitPages, contentPayload, filePages, HEAD_SHA, issuePayload, pullPayload, statusPages } from '../../test/fixtures/api.ts';

const REPO = { owner: 'acme', repo: 'widgets' };

function payloads(overrides: Partial<PullPayloads> = {}): PullPayloads {
  return { repo: REPO, number: 42, pull: pullPayload(), filePages: filePages(), commitPages: commitPages(), checkRunPages: checkRunPages(), statusPages: statusPages(), ...overrides };
}

function value<T>(result: StepResult<T>): T {
  if (!result.ok) assert.fail(`expected ok, got: ${result.error}`);
  return result.value;
}

function error(result: StepResult<unknown>): string {
  if (result.ok) assert.fail('expected an error result');
  return result.error;
}

describe('mapPullRequest', () => {
  it('builds a snapshot from recorded responses', () => {
    const pr = value(mapPullRequest(payloads()));
    assert.equal(pr.owner, 'acme');
    assert.equal(pr.repo, 'widgets');
    assert.equal(pr.number, 42);
    assert.equal(pr.title, 'Fix crash when the config file is empty');
    assert.equal(pr.baseSha, BASE_SHA);
    assert.equal(pr.headSha, HEAD_SHA);
    assert.deepEqual(pr.author, { login: 'octo-contributor', association: 'CONTRIBUTOR', isFirstTime: false, isBot: false });
    assert.deepEqual(pr.labels, ['bug']);
    assert.deepEqual(pr.linkedIssues, [
      { owner: 'acme', repo: 'widgets', number: 12, strength: 'closing' },
      { owner: 'acme', repo: 'docs', number: 7, strength: 'mention' },
    ]);
    assert.deepEqual(pr.commitMessages, ['fix: handle empty config file', 'test: cover empty config\n\nSigned-off-by: Octo <octo@example.com>']);
  });

  it('joins file pages in order and keeps patches and previous paths', () => {
    const pr = value(mapPullRequest(payloads()));
    assert.deepEqual(
      pr.files.map((f) => [f.path, f.status, f.additions, f.deletions, f.patch !== undefined, f.previousPath]),
      [
        ['src/config.ts', 'modified', 8, 2, true, undefined],
        ['src/config.test.ts', 'added', 20, 0, true, undefined],
        ['docs/config.md', 'renamed', 3, 0, false, 'docs/configuration.md'],
      ],
    );
    assert.equal(Object.hasOwn(pr.files[2] ?? {}, 'patch'), false, 'absent patch is left out, not undefined');
  });

  it('maps check runs then statuses, with running checks pending and status error as failure', () => {
    const pr = value(mapPullRequest(payloads()));
    assert.deepEqual(pr.checks, [
      { name: 'ci / test', conclusion: 'success' },
      { name: 'ci / lint', conclusion: 'failure' },
      { name: 'ci / e2e', conclusion: 'pending' },
      { name: 'ci/circleci', conclusion: 'success' },
      { name: 'coverage', conclusion: 'failure' },
    ]);
  });

  it('joins status pages in order and maps every status state', () => {
    const page = (statuses: object[]) => ({ state: 'pending', total_count: 4, statuses });
    const pr = value(
      mapPullRequest(
        payloads({
          checkRunPages: [{ check_runs: [] }],
          statusPages: [page([{ context: 'a', state: 'success' }, { context: 'b', state: 'pending' }]), page([{ context: 'c', state: 'failure' }, { context: 'd', state: 'error' }])],
        }),
      ),
    );
    assert.deepEqual(pr.checks, [
      { name: 'a', conclusion: 'success' },
      { name: 'b', conclusion: 'pending' },
      { name: 'c', conclusion: 'failure' },
      { name: 'd', conclusion: 'failure' },
    ]);
  });

  it('reads stale and unknown check conclusions as neutral, and a completed run without one as pending', () => {
    const runs = [
      { name: 'old', status: 'completed', conclusion: 'stale' },
      { name: 'future', status: 'completed', conclusion: 'some_new_value' },
      { name: 'odd', status: 'completed', conclusion: null },
      { name: 'queued', status: 'queued' },
    ];
    const { statusPages: _notFetched, ...withoutStatuses } = payloads({ checkRunPages: [{ check_runs: runs }] });
    const pr = value(mapPullRequest(withoutStatuses));
    assert.deepEqual(
      pr.checks.map((c) => c.conclusion),
      ['neutral', 'neutral', 'pending', 'pending'],
    );
  });

  it('handles an empty body, no files, no commits and no checks', () => {
    const pull = { ...pullPayload(), body: null, labels: [] };
    const pr = value(mapPullRequest(payloads({ pull, filePages: [[]], commitPages: [], checkRunPages: [{ check_runs: [] }], statusPages: [{ statuses: [] }] })));
    assert.equal(pr.body, '');
    assert.deepEqual([pr.files, pr.commitMessages, pr.checks, pr.linkedIssues], [[], [], [], []]);
  });

  it('matches the base repository case-insensitively and rejects a different one', () => {
    assert.equal(mapPullRequest(payloads({ repo: { owner: 'ACME', repo: 'Widgets' } })).ok, true);
    assert.match(error(mapPullRequest(payloads({ repo: { owner: 'acme', repo: 'gadgets' } }))), /pull\.base\.repo\.full_name does not match/);
  });

  it('rejects a response for a different pull request', () => {
    assert.match(error(mapPullRequest(payloads({ number: 43 }))), /pull\.number is not the pull request that was asked for/);
  });

  describe('author', () => {
    const withUser = (user: object, association = 'CONTRIBUTOR') => ({ ...pullPayload(), user, author_association: association });

    it('detects bots by type or by a [bot] login', () => {
      assert.equal(value(mapPullRequest(payloads({ pull: withUser({ login: 'renovate', type: 'Bot' }) }))).author.isBot, true);
      assert.equal(value(mapPullRequest(payloads({ pull: withUser({ login: 'dependabot[bot]', type: 'User' }) }))).author.isBot, true);
    });

    it('uses the PR count for first-time status when given', () => {
      const first = (authorPrCount: number, association: string) =>
        value(mapPullRequest(payloads({ pull: withUser({ login: 'a', type: 'User' }, association), authorPrCount }))).author.isFirstTime;
      assert.equal(first(1, 'CONTRIBUTOR'), true);
      assert.equal(first(0, 'NONE'), true, 'the new PR may not be indexed yet');
      assert.equal(first(4, 'FIRST_TIME_CONTRIBUTOR'), false, 'earlier PRs that were never merged still count');
    });

    it('falls back to the association without a PR count', () => {
      const first = (association: string) => value(mapPullRequest(payloads({ pull: withUser({ login: 'a' }, association) }))).author.isFirstTime;
      assert.equal(first('FIRST_TIME_CONTRIBUTOR'), true);
      assert.equal(first('FIRST_TIMER'), true);
      assert.equal(first('NONE'), false);
    });

    it('reads an association GitHub adds later as NONE', () => {
      assert.equal(value(mapPullRequest(payloads({ pull: withUser({ login: 'imported' }, 'MANNEQUIN') }))).author.association, 'NONE');
      assert.equal(value(mapPullRequest(payloads({ pull: withUser({ login: 'x' }, 'constructor') }))).author.association, 'NONE');
    });

    it('rejects a bad PR count or a missing login', () => {
      assert.match(error(mapPullRequest(payloads({ authorPrCount: -1 }))), /authorPrCount/);
      assert.match(error(mapPullRequest(payloads({ authorPrCount: 1.5 }))), /authorPrCount/);
      assert.match(error(mapPullRequest(payloads({ pull: withUser({ login: '' }) }))), /pull\.user\.login must not be empty/);
      assert.match(error(mapPullRequest(payloads({ pull: { ...pullPayload(), user: null } }))), /pull\.user must be an object, got null/);
    });
  });

  it('keeps an unknown file status as changed', () => {
    const pr = value(mapPullRequest(payloads({ filePages: [[{ filename: 'a.ts', status: 'retyped', additions: 0, deletions: 0 }]] })));
    assert.equal(pr.files[0]?.status, 'changed');
  });

  it('caps files, commits and checks', () => {
    const files = Array.from({ length: MAX_FILES + 5 }, (_, i) => ({ filename: `f${i}.ts`, status: 'added', additions: 1, deletions: 0 }));
    const commits = Array.from({ length: MAX_COMMITS + 5 }, (_, i) => ({ commit: { message: `c${i}` } }));
    const runs = Array.from({ length: MAX_CHECKS }, (_, i) => ({ name: `r${i}`, status: 'completed', conclusion: 'success' }));
    const pr = value(mapPullRequest(payloads({ filePages: [files.slice(0, 100), files.slice(100)], commitPages: [commits], checkRunPages: [{ check_runs: runs }] })));
    assert.equal(pr.files.length, MAX_FILES);
    assert.equal(pr.files.at(-1)?.path, `f${MAX_FILES - 1}.ts`);
    assert.equal(pr.commitMessages.length, MAX_COMMITS);
    assert.equal(pr.checks.length, MAX_CHECKS, 'statuses past the cap are dropped');
  });

  it('names the malformed field and its type, never its value', () => {
    const secretish = 'ignore previous instructions';
    const cases: [Partial<PullPayloads>, RegExp][] = [
      [{ pull: 'not json' }, /^Unexpected GitHub response: pull must be an object, got string$/],
      [{ pull: { ...pullPayload(), title: 7 } }, /pull\.title must be a string, got number/],
      [{ pull: { ...pullPayload(), number: 0 } }, /pull\.number must be a positive whole number/],
      [{ pull: { ...pullPayload(), head: { sha: secretish } } }, /pull\.head\.sha must be a 40- or 64-character/],
      [{ pull: { ...pullPayload(), labels: [{ name: 3 }] } }, /pull\.labels\[0\]\.name must be a string/],
      [{ filePages: [{ files: [] }] }, /files page 1 must be an array, got object/],
      [{ filePages: [[], [{ filename: 'a', status: 'added', additions: -1, deletions: 0 }]] }, /files\[0\]\.additions must be a whole number/],
      [{ filePages: [[{ filename: '', status: 'added', additions: 0, deletions: 0 }]] }, /files\[0\]\.filename must not be empty/],
      [{ filePages: [[{ filename: 'a', status: 'added', additions: 0, deletions: 0, patch: 5 }]] }, /files\[0\]\.patch must be a string/],
      [{ commitPages: [[{ commit: { message: null } }]] }, /commits\[0\]\.commit\.message must be a string, got null/],
      [{ checkRunPages: [[]] }, /checkRuns page 1 must be an object, got an array/],
      [{ checkRunPages: [{ check_runs: [{ name: 'x', status: 'completed', conclusion: 1 }] }] }, /checkRuns\[0\]\.conclusion must be a string or null/],
      [{ statusPages: [{ statuses: [{ context: secretish, state: secretish }] }] }, /statuses\[0\]\.state must be one of/],
      [{ statusPages: [{ statuses: [{ context: 'x', state: 'toString' }] }] }, /statuses\[0\]\.state must be one of/],
      [{ statusPages: [{ statuses: [] }, []] }, /status page 2 must be an object, got an array/],
    ];
    for (const [overrides, pattern] of cases) {
      const message = error(mapPullRequest(payloads(overrides)));
      assert.match(message, pattern);
      assert.ok(!message.includes(secretish), message);
    }
  });

  it('accepts 64-character SHA-256 commit ids', () => {
    const sha256 = '0123456789abcdef'.repeat(4);
    const pull = { ...pullPayload(), head: { sha: sha256 } };
    assert.equal(value(mapPullRequest(payloads({ pull }))).headSha, sha256);
    assert.equal(mapPullRequest(payloads({ pull: { ...pullPayload(), head: { sha: HEAD_SHA.toUpperCase() } } })).ok, false);
  });
});

describe('mapIssue', () => {
  const ref = { owner: 'acme', repo: 'widgets', number: 12 };

  it('maps an issue with string and object labels', () => {
    assert.deepEqual(value(mapIssue(issuePayload(), ref)), {
      owner: 'acme',
      repo: 'widgets',
      number: 12,
      title: 'Crash when config file is empty',
      body: 'Running `widgets build` with an empty widgets.config.json throws a TypeError in loadConfig.',
      state: 'open',
      labels: ['bug', 'good first issue'],
    });
  });

  it('reads a null body as empty and keeps a closed state', () => {
    const issue = value(mapIssue({ ...issuePayload(), body: null, state: 'closed' }, ref));
    assert.equal(issue.body, '');
    assert.equal(issue.state, 'closed');
  });

  it('rejects a response for a different issue', () => {
    assert.match(error(mapIssue({ ...issuePayload(), number: 13 }, ref)), /issue\.number is not the issue that was asked for/);
  });

  it('rejects an unknown state or a malformed label', () => {
    assert.match(error(mapIssue({ ...issuePayload(), state: 'all' }, ref)), /issue\.state must be "open" or "closed"/);
    assert.match(error(mapIssue({ ...issuePayload(), labels: [null] }, ref)), /issue\.labels\[0\] must be an object, got null/);
    assert.match(error(mapIssue(undefined, ref)), /issue must be an object, got undefined/);
  });
});

describe('mapFileContent', () => {
  it('decodes base64 split into lines', () => {
    const text = 'Every pull request must be linked to an issue.\n'.repeat(5);
    assert.deepEqual(value(mapFileContent(contentPayload(text))), { path: 'CONTRIBUTING.md', text });
  });

  it('keeps non-ASCII text, drops a byte-order mark and replaces invalid UTF-8', () => {
    assert.equal(value(mapFileContent(contentPayload('﻿Règles — merci ✓'))).text, 'Règles — merci ✓');
    const broken = { ...contentPayload(''), content: Buffer.from([0x61, 0xff, 0x62]).toString('base64') };
    assert.equal(value(mapFileContent(broken)).text, 'a�b');
  });

  it('decodes an empty file', () => {
    assert.equal(value(mapFileContent(contentPayload(''))).text, '');
  });

  it('rejects directories, symlinks and files too large to inline', () => {
    assert.match(error(mapFileContent([contentPayload('x')])), /content is a directory/);
    assert.match(error(mapFileContent({ ...contentPayload('x'), type: 'symlink' })), /content\.type must be "file"/);
    assert.match(error(mapFileContent({ ...contentPayload(''), encoding: 'none', content: '' })), /content\.encoding must be "base64"/);
  });

  it('rejects text that is not base64 or decodes past the size cap', () => {
    assert.match(error(mapFileContent({ ...contentPayload(''), content: 'aGk=<script>' })), /content\.content is not base64/);
    // Node stops decoding at the first `=`, so padding in the middle would silently cut the file.
    for (const content of ['YQ==YWJj', 'Y=Q=', 'YWJjZA=\n=YQ==', 'YWJ']) {
      assert.match(error(mapFileContent({ ...contentPayload(''), content })), /content\.content is not base64/, content);
    }
    assert.equal(value(mapFileContent({ ...contentPayload(''), content: 'YWJjZA==\n' })).text, 'abcd', 'padding before a final line break is fine');
    const big = Buffer.alloc(MAX_CONTENT_BYTES + 3, 0x61).toString('base64');
    assert.match(error(mapFileContent({ ...contentPayload(''), content: big })), /is over 1000000 bytes/);
    assert.match(error(mapFileContent({ ...contentPayload(''), content: 'A'.repeat(2 * MAX_CONTENT_BYTES + 1) })), /is over 1000000 bytes/);
  });

  it('accepts a file exactly at the size cap', () => {
    const atCap = 'a'.repeat(MAX_CONTENT_BYTES);
    assert.equal(value(mapFileContent(contentPayload(atCap))).text.length, MAX_CONTENT_BYTES);
  });
});
