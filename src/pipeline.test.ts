import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CARD_MARKER } from './card.ts';
import { runPipeline, triagePr, type Action, type Collectors, type StepResult, type TriageReport } from './pipeline.ts';
import type { RuleSources } from './rules/contributing.ts';
import type { IssueSnapshot, LinkedIssueRef } from './types.ts';
import { makeAuthor, makeFile, makeIssue, makePr } from '../test/fixtures/pr.ts';

const ok = <T>(value: T): Promise<StepResult<T>> => Promise.resolve({ ok: true, value });
const fail = (error: string): Promise<StepResult<never>> => Promise.resolve({ ok: false, error });

const testPatch = "@@ -1,0 +1,3 @@\n+test('empty config falls back to defaults', () => {\n+  assert.deepEqual(loadConfig(''), DEFAULTS);\n+});";

/** Fake collectors for a good PR; override any method. Records each call by name. */
function fakeCollectors(overrides: Partial<Collectors> = {}): Collectors & { readonly calls: string[] } {
  const calls: string[] = [];
  const pr = makePr({
    files: [makeFile('src/config.ts', { additions: 8, deletions: 2 }), makeFile('src/config.test.ts', { status: 'added', additions: 3, patch: testPatch })],
  });
  const base: Collectors = {
    pr: () => ok(pr),
    policy: () => ok(undefined),
    issues: (refs: readonly LinkedIssueRef[]) => ok<readonly IssueSnapshot[]>(refs.map((ref) => makeIssue({ number: ref.number, body: 'loadConfig in src/config.ts throws on an empty file.' }))),
    ruleSources: () => ok<RuleSources>({ contributing: { path: 'CONTRIBUTING.md', text: 'Every pull request must be linked to an issue.\n' } }),
  };
  const merged = { ...base, ...overrides };
  const track =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(name);
      return fn(...args);
    };
  return { calls, pr: track('pr', merged.pr), policy: track('policy', merged.policy), issues: track('issues', merged.issues), ruleSources: track('ruleSources', merged.ruleSources) };
}

/** A fake action that records the reports it received. */
function recorder(name: string, result: () => Promise<StepResult<void>> = () => ok(undefined)): Action & { readonly seen: TriageReport[] } {
  const seen: TriageReport[] = [];
  return {
    name,
    seen,
    run: (report) => {
      seen.push(report);
      return result();
    },
  };
}

describe('runPipeline', () => {
  it('collects, triages and hands every action the same report with a card', async () => {
    const card = recorder('card');
    const labels = recorder('labels');
    const collectors = fakeCollectors();
    const result = await runPipeline(collectors, [card, labels]);
    assert.equal(result.status, 'done');
    assert.ok(result.status === 'done');
    assert.deepEqual(result.actions, [{ name: 'card', ok: true }, { name: 'labels', ok: true }]);
    assert.deepEqual(collectors.calls.sort(), ['issues', 'policy', 'pr', 'ruleSources']);
    const { report } = result;
    assert.equal(report.score.priority, 'review-now');
    assert.ok(report.card.startsWith(`${CARD_MARKER}\n`));
    assert.match(report.card, /Review now · score \d+\/100/);
    assert.match(report.card, /Checked commit `bbbbbbb`/);
    assert.ok(report.checks.some((c) => c.id === 'rules.issue-required' && c.passed));
    assert.equal(card.seen[0], report);
    assert.equal(labels.seen[0], report);
  });

  it('matches what triagePr gives for the same inputs', async () => {
    const collectors = fakeCollectors();
    const result = await runPipeline(collectors, []);
    assert.ok(result.status === 'done');
    const pr = result.report.pr;
    const issues = await collectors.issues(pr.linkedIssues);
    const ruleSources = await collectors.ruleSources();
    assert.ok(issues.ok && ruleSources.ok);
    assert.deepEqual(triagePr({ pr, issues: issues.value, ruleSources: ruleSources.value }).score, result.report.score);
  });

  it('names the collector that failed and runs no action', async () => {
    const action = recorder('card');
    const result = await runPipeline(fakeCollectors({ issues: () => fail('GitHub API 502') }), [action]);
    assert.deepEqual(result, { status: 'failed', stage: 'collect', collector: 'issues', error: 'GitHub API 502' });
    assert.equal(action.seen.length, 0);
  });

  it('reports a collector that rejects instead of returning a result', async () => {
    const result = await runPipeline(fakeCollectors({ pr: () => Promise.reject(new Error('socket hang up')) }), []);
    assert.deepEqual(result, { status: 'failed', stage: 'collect', collector: 'pr', error: 'socket hang up' });
  });

  it('stops on an invalid policy instead of falling back to defaults', async () => {
    const action = recorder('card');
    const result = await runPipeline(fakeCollectors({ policy: () => ok({ thresholds: { 'review-now': 'high' } }) }), [action]);
    assert.ok(result.status === 'failed' && result.stage === 'policy');
    assert.deepEqual(result.errors.map((e) => e.path), ['thresholds.review-now']);
    assert.equal(action.seen.length, 0);
  });

  it('applies a valid policy to scoring and the report', async () => {
    const result = await runPipeline(fakeCollectors({ policy: () => ok({ thresholds: { 'review-now': 95, 'needs-info': 40 } }) }), []);
    assert.ok(result.status === 'done');
    assert.equal(result.report.policy.thresholds['review-now'], 95);
    assert.equal(result.report.score.priority, 'needs-info');
  });

  it('records a failed or throwing action and still runs the rest', async () => {
    const first = recorder('card', () => fail('comment too long'));
    const second = recorder('labels', () => Promise.reject(new Error('label API down')));
    const third = recorder('check-run');
    const result = await runPipeline(fakeCollectors(), [first, second, third]);
    assert.ok(result.status === 'done');
    assert.deepEqual(result.actions, [
      { name: 'card', ok: false, error: 'comment too long' },
      { name: 'labels', ok: false, error: 'label API down' },
      { name: 'check-run', ok: true },
    ]);
    assert.equal(third.seen.length, 1);
  });

  it('skips PRs by authors who are not external, before fetching issues or rules', async () => {
    const action = recorder('card');
    const collectors = fakeCollectors({ pr: () => ok(makePr({ author: makeAuthor({ association: 'MEMBER' }) })) });
    const result = await runPipeline(collectors, [action]);
    assert.equal(result.status, 'skipped');
    assert.deepEqual(collectors.calls.sort(), ['policy', 'pr']);
    assert.equal(action.seen.length, 0);
  });

  it('handles a PR with no linked issue, an empty diff and no CONTRIBUTING file', async () => {
    const collectors = fakeCollectors({
      pr: () => ok(makePr({ body: 'Small tidy-up.', linkedIssues: [], files: [], checks: [] })),
      ruleSources: () => ok<RuleSources>({}),
    });
    const result = await runPipeline(collectors, [recorder('card')]);
    assert.ok(result.status === 'done');
    assert.ok(!collectors.calls.includes('issues'), 'no issue to fetch');
    assert.equal(result.report.score.priority, 'needs-info');
    assert.match(result.report.card, /Link the issue this PR fixes/);
    assert.ok(!result.report.checks.some((c) => c.id === 'match'));
  });

  it('does not call collectors for checks the policy turns off', async () => {
    const collectors = fakeCollectors({ policy: () => ok({ checks: { match: false, rules: false } }) });
    const result = await runPipeline(collectors, []);
    assert.ok(result.status === 'done');
    assert.deepEqual(collectors.calls.sort(), ['policy', 'pr']);
    assert.ok(!result.report.checks.some((c) => c.id === 'match' || c.id.startsWith('rules.')));
  });
});
