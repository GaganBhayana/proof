import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CARD_MARKER } from './card.ts';
import { issuesToFetch, MAX_ISSUES_FETCHED, runPipeline, triagePr, type Action, type Collectors, type StepResult, type TriageReport } from './pipeline.ts';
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

  it('runs actions one at a time, each after the previous one settles', async () => {
    const events: string[] = [];
    const slow: Action = {
      name: 'card',
      run: async () => {
        events.push('card:start');
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push('card:end');
        return { ok: true, value: undefined };
      },
    };
    const next: Action = {
      name: 'labels',
      run: async () => {
        events.push('labels:start');
        return { ok: true, value: undefined };
      },
    };
    const result = await runPipeline(fakeCollectors(), [slow, next]);
    assert.ok(result.status === 'done');
    assert.deepEqual(events, ['card:start', 'card:end', 'labels:start']);
  });

  it('reports a rejection that is not an Error as text', async () => {
    const result = await runPipeline(fakeCollectors(), [recorder('card', () => Promise.reject('label API down'))]);
    assert.ok(result.status === 'done');
    assert.deepEqual(result.actions, [{ name: 'card', ok: false, error: 'label API down' }]);
  });

  it('still scores a PR whose linked issues could not be read', async () => {
    const collectors = fakeCollectors({ issues: () => ok<readonly IssueSnapshot[]>([]) });
    const result = await runPipeline(collectors, []);
    assert.ok(result.status === 'done');
    assert.ok(collectors.calls.includes('issues'));
    assert.ok(!result.report.checks.some((c) => c.id === 'match'), 'no match line without an issue to match');
    assert.ok(result.report.checks.some((c) => c.id === 'linked-issue' && c.passed));
  });

  it('fetches at most MAX_ISSUES_FETCHED linked issues, closing links first', async () => {
    const mentions = Array.from({ length: 1000 }, (_, i): LinkedIssueRef => ({ owner: `spam${i}`, repo: 'r', number: i + 1, strength: 'mention' }));
    const closing: LinkedIssueRef = { owner: 'acme', repo: 'widgets', number: 12, strength: 'closing' };
    let asked: readonly LinkedIssueRef[] = [];
    const collectors = fakeCollectors({
      pr: () => ok(makePr({ linkedIssues: [...mentions, closing] })),
      issues: (refs) => {
        asked = refs;
        return ok<readonly IssueSnapshot[]>([]);
      },
    });
    const result = await runPipeline(collectors, []);
    assert.ok(result.status === 'done');
    assert.equal(asked.length, MAX_ISSUES_FETCHED);
    assert.deepEqual(asked[0], closing);
    assert.deepEqual(asked.slice(1), mentions.slice(0, MAX_ISSUES_FETCHED - 1));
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

describe('runPipeline AI summary', () => {
  const summary = { doesWhat: 'Returns the defaults <b>for</b> an empty file.', claimsVsReality: 'Matches the description.', evidence: [], droppedQuotes: 0 };
  const okSummary = async () => ({ status: 'ok' as const, summary, model: 'm', attempts: 1, costUsd: 0.01 });

  it('asks the summariser once after the checks and puts the summary on the card without changing the score', async () => {
    const asked: string[] = [];
    const card = recorder('card');
    const result = await runPipeline(fakeCollectors(), [card], {
      summarise: async (pr, policy) => {
        asked.push(`${pr.number}:${String(policy.checks.summary)}`);
        return okSummary();
      },
    });
    assert.ok(result.status === 'done');
    assert.deepEqual(asked, ['42:true']);
    assert.equal(result.report.summary?.status, 'ok');
    assert.match(result.report.card, /#### AI summary \(informational\)/);
    assert.match(result.report.card, /Returns the defaults &lt;b&gt;for&lt;\/b&gt; an empty file\./);
    assert.equal(card.seen[0], result.report);
    const without = await runPipeline(fakeCollectors(), []);
    assert.ok(without.status === 'done');
    assert.deepEqual(result.report.score, without.report.score);
    assert.equal('summary' in without.report, false, 'no summariser, no summary field');
    assert.doesNotMatch(without.report.card, /AI summary/);
  });

  it('records a failed or throwing summariser, leaves the section out and still runs the actions', async () => {
    const failed = { status: 'failed' as const, reason: 'budget' as const, message: 'refused' };
    for (const summarise of [async () => failed, async () => Promise.reject(new Error('socket closed'))]) {
      const card = recorder('card');
      const result = await runPipeline(fakeCollectors(), [card], { summarise });
      assert.ok(result.status === 'done');
      assert.equal(result.report.summary?.status, 'failed');
      assert.doesNotMatch(result.report.card, /AI summary/);
      assert.equal(card.seen.length, 1);
    }
    const thrown = await runPipeline(fakeCollectors(), [], { summarise: async () => Promise.reject(new Error('socket closed')) });
    assert.ok(thrown.status === 'done');
    assert.deepEqual(thrown.report.summary, { status: 'failed', reason: 'provider', message: 'socket closed' });
  });

  it('does not call the summariser when the policy turns the summary off, a collector fails or the author is not external', async () => {
    let calls = 0;
    const summarise = async () => {
      calls += 1;
      return okSummary();
    };
    const off = await runPipeline(fakeCollectors({ policy: () => ok({ checks: { summary: false } }) }), [], { summarise });
    assert.ok(off.status === 'done');
    assert.deepEqual(off.report.summary, { status: 'off' });
    const broken = await runPipeline(fakeCollectors({ ruleSources: () => fail('rate limited') }), [], { summarise });
    assert.equal(broken.status, 'failed');
    const member = makePr({ author: makeAuthor({ association: 'MEMBER' }) });
    const skipped = await runPipeline(fakeCollectors({ pr: () => ok(member) }), [], { summarise });
    assert.equal(skipped.status, 'skipped');
    assert.equal(calls, 0);
  });
});

describe('issuesToFetch', () => {
  const ref = (number: number, strength: LinkedIssueRef['strength']): LinkedIssueRef => ({ owner: 'acme', repo: 'widgets', number, strength });

  it('keeps a short list as it is when it has no closing links to move', () => {
    assert.deepEqual(issuesToFetch([ref(1, 'mention'), ref(2, 'mention')]), [ref(1, 'mention'), ref(2, 'mention')]);
  });

  it('puts closing links first and keeps the order within each kind', () => {
    assert.deepEqual(issuesToFetch([ref(1, 'mention'), ref(2, 'closing'), ref(3, 'mention'), ref(4, 'closing')]), [
      ref(2, 'closing'),
      ref(4, 'closing'),
      ref(1, 'mention'),
      ref(3, 'mention'),
    ]);
  });

  it('returns an empty list for no links', () => {
    assert.deepEqual(issuesToFetch([]), []);
  });

  it('caps closing links too', () => {
    const many = Array.from({ length: MAX_ISSUES_FETCHED + 3 }, (_, i) => ref(i + 1, 'closing'));
    assert.deepEqual(issuesToFetch(many), many.slice(0, MAX_ISSUES_FETCHED));
  });
});

describe('triagePr provenance', () => {
  const trailers = 'fix: handle empty config file\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nCo-authored-by: Cursor Agent <cursoragent@cursor.com>';
  const inputs = (commitMessages: readonly string[]) => ({ pr: makePr({ commitMessages }), issues: [makeIssue()], ruleSources: {} });

  it('reports agents named in trailers without changing the score', () => {
    const plain = triagePr(inputs(['fix: handle empty config file']));
    const named = triagePr(inputs([trailers]));
    const none = triagePr(inputs([]));
    assert.deepEqual(named.score, plain.score);
    assert.deepEqual(none.score, plain.score);
    assert.deepEqual(named.checks.filter((c) => c.id !== 'provenance'), plain.checks);
    const info = named.checks.find((c) => c.id === 'provenance');
    assert.equal(info?.points, 0);
    assert.equal(info?.informational, true);
    assert.match(info?.message ?? '', /Claude Code, Cursor/);
    assert.ok(!plain.checks.some((c) => c.id === 'provenance'));
  });

  it('keeps the score the same for every priority band', () => {
    const weak = { pr: makePr({ body: 'misc', linkedIssues: [], files: [makeFile('src/a.ts')], checks: [], commitMessages: [trailers] }), issues: [], ruleSources: {} };
    const weakPlain = { ...weak, pr: { ...weak.pr, commitMessages: ['misc'] } };
    assert.deepEqual(triagePr(weak).score, triagePr(weakPlain).score);
  });
});
