import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BASE_SCORE, ciState, priorityFor, provenanceCheck, scoreChecks, signalChecks, type ScoreSignals } from './score.ts';
import { analyzeProvenance } from './checks/provenance.ts';
import { DEFAULT_POLICY, parsePolicy, type Policy } from './policy.ts';
import type { CheckOutcome, CheckResult } from './types.ts';
import type { TestSignals } from './checks/tests.ts';

function check(id: string, points: number, passed = points >= 0): CheckResult {
  return { id, passed, points, message: id, evidence: [] };
}

function policy(input: unknown): Policy {
  const parsed = parsePolicy(input);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return parsed.policy;
}

const noTests: TestSignals = { added: [], modified: [], deleted: [], newlySkipped: [], assertionsWeakened: [] };
const brokenRule = (kind: string) => check(`rules.${kind}`, -5, false);

describe('priorityFor', () => {
  const cases: [number, string][] = [[100, 'review-now'], [70, 'review-now'], [69, 'needs-info'], [40, 'needs-info'], [39, 'low-evidence'], [0, 'low-evidence']];
  for (const [score, priority] of cases) {
    it(`${score} is ${priority}`, () => assert.equal(priorityFor(score), priority));
  }
  it('uses custom thresholds', () => {
    const thresholds = { 'review-now': 90, 'needs-info': 10 };
    assert.equal(priorityFor(89, thresholds), 'needs-info');
    assert.equal(priorityFor(9, thresholds), 'low-evidence');
  });
});

describe('scoreChecks', () => {
  it('starts at 50 with no checks', () => {
    assert.deepEqual(scoreChecks([]), { score: BASE_SCORE, priority: 'needs-info', raw: 50, breakdown: [] });
  });

  it('adds points and keeps a breakdown in input order', () => {
    const result = scoreChecks([check('linked-issue', 10), check('ci', 10), check('tests.added', 0, false)]);
    assert.equal(result.score, 70);
    assert.equal(result.priority, 'review-now');
    assert.deepEqual(result.breakdown.map((l) => [l.id, l.points]), [['linked-issue', 10], ['ci', 10], ['tests.added', 0]]);
  });

  it('rounds fractional match points and clamps to 0–100', () => {
    assert.equal(scoreChecks([check('match', 9.5)]).score, 60);
    assert.equal(scoreChecks([check('match', 9.4)]).score, 59);
    const high = scoreChecks([check('ci', 40), check('linked-issue', 30)]);
    assert.deepEqual([high.score, high.raw], [100, 120]);
    const low = scoreChecks([check('ci', -60), check('tests.removed-or-skipped', -20)]);
    assert.deepEqual([low.score, low.raw, low.priority], [0, -30, 'low-evidence']);
  });

  it('folds rule results into one line capped at rulesTotalMin', () => {
    const rules = ['a', 'b', 'c', 'd', 'e'].map(brokenRule);
    const result = scoreChecks([check('ci', 10), ...rules, check('rules.f', 0, true)]);
    assert.deepEqual(result.breakdown, [
      { id: 'ci', points: 10, message: 'ci' },
      { id: 'rules', points: -20, message: 'Breaks 5 project rule(s) (capped at -20)' },
    ]);
    assert.equal(result.score, 40);
  });

  it('shows kept rules as a zero line and leaves an uncapped total alone', () => {
    assert.deepEqual(scoreChecks([check('rules.a', 0, true)]).breakdown, [{ id: 'rules', points: 0, message: 'Follows the project rules' }]);
    assert.equal(scoreChecks([brokenRule('a'), brokenRule('b')]).breakdown[0]?.message, 'Breaks 2 project rule(s)');
  });

  it('drops results of checks the policy turns off but keeps unknown ids', () => {
    const p = policy({ checks: { ci: false, rules: false } });
    const result = scoreChecks([check('ci', -10), brokenRule('a'), check('linked-issue', 10), check('custom.thing', 5)], p);
    assert.deepEqual(result.breakdown.map((l) => l.id), ['linked-issue', 'custom.thing']);
    assert.equal(result.score, 65);
    assert.deepEqual(scoreChecks([check('reproduce', 20)]).breakdown, [], 'reproduce is off by default');
  });

  it('keeps ids that look like Object.prototype keys as unknown checks', () => {
    const ids = ['constructor', 'toString.x', '__proto__', 'hasOwnProperty'];
    const result = scoreChecks(ids.map((id) => check(id, 1)));
    assert.deepEqual(result.breakdown.map((l) => l.id), ids);
    assert.equal(result.score, 54);
  });

  it('uses custom thresholds and rule cap from the policy', () => {
    const p = policy({ thresholds: { 'review-now': 55, 'needs-info': 45 }, weights: { rulesTotalMin: -5 } });
    const result = scoreChecks([brokenRule('a'), brokenRule('b'), check('ci', 10)], p);
    assert.deepEqual([result.score, result.priority], [55, 'review-now']);
  });

  it('throws for non-finite points', () => {
    assert.throws(() => scoreChecks([check('ci', Number.NaN)]), RangeError);
    assert.throws(() => scoreChecks([check('match', Infinity)]), RangeError);
  });
});

describe('ciState', () => {
  const outcomes = (...conclusions: CheckOutcome['conclusion'][]) => conclusions.map((conclusion, i) => ({ name: `c${i}`, conclusion }));
  const cases: [CheckOutcome[], string][] = [
    [[], 'none'],
    [outcomes('skipped', 'neutral'), 'none'],
    [outcomes('success', 'skipped'), 'passing'],
    [outcomes('success', 'pending'), 'pending'],
    [outcomes('pending', 'timed_out'), 'failing'],
    [outcomes('success', 'cancelled'), 'failing'],
    [outcomes('action_required'), 'failing'],
  ];
  for (const [checks, state] of cases) {
    it(`${checks.map((c) => c.conclusion).join(',') || 'empty'} is ${state}`, () => assert.equal(ciState(checks), state));
  }
});

describe('signalChecks', () => {
  const strong: ScoreSignals = {
    linkedIssues: [{ owner: 'acme', repo: 'widgets', number: 12, strength: 'closing' }],
    issueMatch: 0.6,
    tests: { ...noTests, added: [{ path: 'test/a.test.ts', change: 'added' }] },
    churn: [],
    ci: 'passing',
    reproVerified: true,
    rules: [check('rules.issue-required', 0, true)],
  };

  it('gives a strong PR the documented points and review-now', () => {
    const checks = signalChecks(strong);
    assert.deepEqual(
      checks.map((c) => [c.id, c.points]),
      [['linked-issue', 10], ['match', 9], ['tests.added', 10], ['tests.removed-or-skipped', 0], ['ci', 10], ['scope.churn', 0], ['rules.issue-required', 0]],
    );
    const score = scoreChecks(checks);
    assert.deepEqual([score.score, score.priority], [89, 'review-now']);
  });

  it('scores repro only when the policy turns it on', () => {
    const p = policy({ checks: { reproduce: true } });
    const repro = signalChecks(strong, p).find((c) => c.id === 'reproduce');
    assert.deepEqual([repro?.passed, repro?.points], [true, 20]);
  });

  it('penalises a weak PR and records evidence', () => {
    const checks = signalChecks({
      linkedIssues: [{ owner: 'acme', repo: 'widgets', number: 3, strength: 'mention' }],
      issueMatch: 0,
      tests: { ...noTests, deleted: [{ path: 'test/b.test.ts', change: 'deleted' }], newlySkipped: [{ file: 'test/c.test.ts', line: 4, language: 'js', marker: '.skip(', quote: 'it.skip("x")' }] },
      churn: [{ kind: 'large-diff', message: 'Changes 2,400 lines', evidence: [{ note: 'over 1000 lines' }] }],
      ci: 'failing',
      rules: [brokenRule('dco-signoff')],
    });
    const byId = new Map(checks.map((c) => [c.id, c]));
    assert.equal(byId.get('linked-issue')?.message, 'Only mentions an issue; no closing keyword');
    assert.equal(byId.get('linked-issue')?.points, 0);
    assert.equal(byId.get('tests.removed-or-skipped')?.points, -30);
    assert.equal(byId.get('tests.removed-or-skipped')?.evidence.length, 2);
    assert.deepEqual(byId.get('scope.churn')?.evidence, [{ note: 'over 1000 lines' }]);
    const score = scoreChecks(checks);
    assert.deepEqual([score.raw, score.score, score.priority], [-15, 0, 'low-evidence']);
  });

  // docs/PLAN.md (PR-029): with churn at -20, a strong fix with churn needs a match of 19/30
  // (about 63.3%) to reach review-now, because the raw score is rounded before the thresholds.
  it('puts a strong fix with churn in review-now from a 64% match, not 63%', () => {
    const fixWithChurn = (issueMatch: number) =>
      scoreChecks(
        signalChecks({
          linkedIssues: [{ owner: 'acme', repo: 'widgets', number: 12, strength: 'closing' }],
          issueMatch,
          tests: { ...noTests, added: [{ path: 'test/a.test.ts', change: 'added' }] },
          churn: [{ kind: 'lockfile-without-manifest', message: '1 lockfile changed', evidence: [] }],
          ci: 'passing',
        }),
      );
    const below = fixWithChurn(0.63);
    const at = fixWithChurn(0.64);
    assert.deepEqual([below.score, below.priority], [69, 'needs-info']);
    assert.deepEqual([at.score, at.priority], [70, 'review-now']);
    assert.equal(fixWithChurn(1).score, 75);
  });

  it('scores weakened assertions through the removed-or-skipped weight, once', () => {
    const weakened = [
      { file: 'test/f.test.ts', line: 15, kind: 'expectation-changed' as const, quote: "assert.equal(f(1550), '1.55s');", was: "assert.equal(f(1550), '1.6s');" },
      { file: 'test/f.test.ts', line: 20, kind: 'removed' as const, quote: 'expect(g()).toBe(2);' },
    ];
    const only = signalChecks({ tests: { ...noTests, modified: [{ path: 'test/f.test.ts', change: 'modified' }], assertionsWeakened: weakened } });
    const lost = only.find((c) => c.id === 'tests.removed-or-skipped');
    assert.deepEqual([lost?.passed, lost?.points, lost?.message], [false, -30, 'Weakens 2 assertion(s) while changing no source']);
    assert.deepEqual(lost?.evidence, [
      { note: 'Expected value changed with no source change', file: 'test/f.test.ts', line: 15, quote: "assert.equal(f(1550), '1.55s');" },
      { note: 'Assertion removed with nothing in its place', file: 'test/f.test.ts', line: 20, quote: 'expect(g()).toBe(2);' },
    ]);
    const both = signalChecks({ tests: { ...noTests, deleted: [{ path: 'test/b.test.ts', change: 'deleted' }], assertionsWeakened: weakened.slice(0, 1) } });
    const mixed = both.find((c) => c.id === 'tests.removed-or-skipped');
    assert.deepEqual([mixed?.points, mixed?.message], [-30, 'Deletes or skips tests (1) and weakens 1 assertion(s) while changing no source']);
  });

  it('applies custom weights, including the rule penalty', () => {
    const p = policy({ weights: { linkedIssue: 25, issueMatch: 0, ruleViolation: -1, ciPassing: 0 } });
    const checks = signalChecks({ ...strong, rules: [brokenRule('changelog-entry')] }, p);
    const byId = new Map(checks.map((c) => [c.id, c.points]));
    assert.deepEqual([byId.get('linked-issue'), byId.get('match'), byId.get('ci'), byId.get('rules.changelog-entry')], [25, 0, 0, -1]);
  });

  it('scores committed build output with weights.buildOutput, inside the capped rules line', () => {
    const rules = [brokenRule('no-build-output'), brokenRule('issue-required')];
    const checks = signalChecks({ rules });
    assert.deepEqual(checks.map((c) => c.points), [DEFAULT_POLICY.weights.buildOutput, DEFAULT_POLICY.weights.ruleViolation]);
    assert.equal(DEFAULT_POLICY.weights.buildOutput, -15);
    assert.deepEqual(scoreChecks(checks).breakdown, [{ id: 'rules', points: -20, message: 'Breaks 2 project rule(s)' }]);
    assert.equal(signalChecks({ rules: [brokenRule('no-build-output')] }, policy({ weights: { buildOutput: -5 } }))[0]?.points, -5);
    assert.equal(signalChecks({ rules: [check('rules.no-build-output', 0, true)] })[0]?.points, 0);
  });

  it('clamps an out-of-range match and leaves out signals that were not gathered', () => {
    assert.equal(signalChecks({ issueMatch: 3 })[0]?.points, DEFAULT_POLICY.weights.issueMatch);
    assert.equal(signalChecks({ issueMatch: Number.NaN })[0]?.points, 0);
    assert.deepEqual(signalChecks({}), []);
    assert.equal(signalChecks({ ci: 'pending' })[0]?.points, 0);
  });

  it('skips disabled checks', () => {
    const p = policy({ checks: { 'linked-issue': false, tests: false } });
    assert.deepEqual(signalChecks(strong, p).map((c) => c.id), ['match', 'ci', 'scope.churn', 'rules.issue-required']);
  });

  describe('docs-only', () => {
    const docs: ScoreSignals = {
      linkedIssues: [],
      tests: noTests,
      churn: [],
      ci: 'passing',
      docsOnly: { docsOnly: true, basis: 'docs', message: 'Only changes documentation (1 file)', evidence: [] },
    };

    it('lifts a docs-only PR with green CI and no issue to review-now with +15', () => {
      const checks = signalChecks(docs);
      const result = checks.find((c) => c.id === 'scope.docs-only');
      assert.deepEqual([result?.passed, result?.points, result?.message], [true, 15, 'Only changes documentation (1 file)']);
      assert.deepEqual([scoreChecks(checks).score, scoreChecks(checks).priority], [75, 'review-now']);
    });

    it('gives no result when the PR is not docs-only, so the card has no tip for it', () => {
      const checks = signalChecks({ ...docs, docsOnly: { docsOnly: false, message: 'Changes tests', evidence: [] } });
      assert.equal(checks.some((c) => c.id === 'scope.docs-only'), false);
    });

    it('follows the policy weight and the scope switch', () => {
      assert.equal(signalChecks(docs, policy({ weights: { docsOnly: 5 } })).find((c) => c.id === 'scope.docs-only')?.points, 5);
      assert.equal(signalChecks(docs, policy({ checks: { scope: false } })).some((c) => c.id.startsWith('scope.')), false);
      const scored = scoreChecks(signalChecks(docs), policy({ checks: { scope: false } }));
      assert.equal(scored.breakdown.some((line) => line.id === 'scope.docs-only'), false);
    });
  });
});

describe('provenance', () => {
  const named = analyzeProvenance([
    'feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
    'fix: b\n\nCo-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>',
    'docs: c',
  ]);

  it('is an informational, 0-point result naming only the known agents', () => {
    assert.deepEqual(provenanceCheck(named), {
      id: 'provenance',
      passed: true,
      points: 0,
      informational: true,
      message: 'Commit trailers name coding agents: Claude Code, GitHub Copilot. Shown for context; it does not change the score.',
      evidence: [{ note: 'Claude Code named in 1 of 3 commits' }, { note: 'GitHub Copilot named in 1 of 3 commits' }],
    });
    const one = provenanceCheck(analyzeProvenance(['fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>']));
    assert.equal(one?.message.startsWith('Commit trailers name a coding agent: Claude Code.'), true);
    assert.deepEqual(one?.evidence, [{ note: 'Claude Code named in 1 of 1 commit' }]);
  });

  it('gives no result when no agent is named', () => {
    assert.equal(provenanceCheck(analyzeProvenance([])), undefined);
    assert.equal(provenanceCheck(analyzeProvenance(['fix: by hand'])), undefined);
    assert.deepEqual(signalChecks({ provenance: analyzeProvenance(['fix: by hand']) }), []);
  });

  it('follows the policy switch', () => {
    assert.deepEqual(signalChecks({ provenance: named }).map((c) => c.id), ['provenance']);
    assert.deepEqual(signalChecks({ provenance: named }, policy({ checks: { provenance: false } })), []);
  });

  it('never changes the score or breakdown, whatever points an informational result carries', () => {
    const scored = [check('linked-issue', 10), check('ci', 10)];
    const info = provenanceCheck(named);
    assert.ok(info !== undefined);
    const forged: CheckResult = { ...info, points: 40 };
    assert.deepEqual(scoreChecks([...scored, info]), scoreChecks(scored));
    assert.deepEqual(scoreChecks([info, ...scored, forged]), scoreChecks(scored));
    assert.deepEqual(scoreChecks([{ ...info, points: Number.NaN }]), scoreChecks([]));
  });
});
