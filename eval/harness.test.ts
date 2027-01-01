import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate, LAUNCH_BAR, launchBar, parseDataset, predict, renderLaunchBar, renderReport, triage, type EvalCase, type Prediction } from './harness.ts';
import { DEFAULT_POLICY, PRIORITIES } from '../src/policy.ts';

const base: EvalCase = {
  id: 'good-fix',
  note: 'closes its issue with a test, CI green',
  expected: 'review-now',
  pr: {
    owner: 'acme',
    repo: 'lib',
    number: 1,
    title: 'fix: parse empty input',
    body: 'Fixes #3',
    author: { login: 'dev', association: 'CONTRIBUTOR', isFirstTime: false, isBot: false },
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    files: [
      { path: 'src/parse.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1,1 +1,1 @@\n-  return parse(input);\n+  return input === "" ? [] : parse(input);' },
      { path: 'test/parse.test.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+test("empty input", () => assert.deepEqual(parse(""), []));' },
    ],
    labels: [],
    checks: [{ name: 'test', conclusion: 'success' }],
    commitMessages: ['fix: parse empty input'],
  },
  issues: [{ owner: 'acme', repo: 'lib', number: 3, title: 'parse crashes on empty input', body: 'src/parse.ts throws for "".', state: 'open', labels: [] }],
};

const line = (value: unknown): string => JSON.stringify(value);
const pred = (expected: Prediction['expected'], predicted: Prediction['predicted'], firstTime = false, id = `${expected}-${predicted}`): Prediction => ({
  id,
  expected,
  predicted,
  score: 0,
  firstTime,
});

describe('parseDataset', () => {
  it('parses JSON Lines and skips blank lines', () => {
    const result = parseDataset(`${line(base)}\n\n${line({ ...base, id: 'second' })}\r\n`);
    assert.ok(result.ok);
    assert.deepEqual(result.cases.map((c) => c.id), ['good-fix', 'second']);
  });

  it('reports invalid JSON and structural problems with line numbers', () => {
    const result = parseDataset(['{oops', line({ ...base, id: 'Bad Id', expected: 'maybe' }), line({ ...base, id: 'x', pr: { ...base.pr, files: 'none' } })].join('\n'));
    assert.ok(!result.ok);
    assert.deepEqual(result.errors, [
      'line 1: invalid JSON',
      'line 2: id must be kebab-case',
      'line 2: expected must be one of review-now, needs-info, low-evidence',
      'line 3: pr.files must be an array',
    ]);
  });

  it('rejects duplicate ids, non-objects and an empty dataset', () => {
    const dup = parseDataset(`${line(base)}\n${line(base)}`);
    assert.ok(!dup.ok);
    assert.deepEqual(dup.errors, ['line 2: duplicate id good-fix']);
    const arr = parseDataset('[1,2]');
    assert.ok(!arr.ok);
    assert.deepEqual(arr.errors, ['line 1: not a JSON object']);
    const empty = parseDataset('\n  \n');
    assert.ok(!empty.ok);
    assert.deepEqual(empty.errors, ['dataset is empty']);
  });

  it('rejects maintainers, whose PRs PRoof never triages', () => {
    const result = parseDataset(line({ ...base, pr: { ...base.pr, author: { ...base.pr.author, association: 'MEMBER' } } }));
    assert.ok(!result.ok);
    assert.match(result.errors[0] ?? '', /not an external author/);
  });

  it('validates each file, check, linked issue and issue entry with its index', () => {
    const result = parseDataset(line({
      ...base,
      pr: {
        ...base.pr,
        files: [base.pr.files[0], { status: 'modified', additions: 1, deletions: -1 }, 'x'],
        checks: [null, { name: 'ci', conclusion: 'green' }],
        labels: ['ok', 3],
        commitMessages: [null],
        linkedIssues: [{ owner: 'acme', repo: 'lib', number: '3', strength: 'closes' }],
      },
      issues: [{ owner: 'acme', repo: 'lib', number: 3, state: 'open', labels: [] }],
    }));
    assert.ok(!result.ok);
    assert.deepEqual(result.errors, [
      'line 1: pr.files[1] path must be a non-empty string',
      'line 1: pr.files[1] deletions must be an integer >= 0',
      'line 1: pr.files[2] must be an object',
      'line 1: pr.checks[0] must be an object',
      'line 1: pr.checks[1] conclusion must be one of success, failure, neutral, cancelled, skipped, timed_out, action_required, pending',
      'line 1: pr.labels[1] must be a string',
      'line 1: pr.commitMessages[0] must be a string',
      'line 1: pr.linkedIssues[0] number must be an integer',
      'line 1: pr.linkedIssues[0] strength must be closing or mention',
      'line 1: issues[0] title must be a string',
      'line 1: issues[0] body must be a string',
    ]);
  });

  it('names a missing author field instead of calling the author a maintainer', () => {
    const { association: _, ...author } = base.pr.author;
    const result = parseDataset(line({ ...base, pr: { ...base.pr, author } }));
    assert.ok(!result.ok);
    assert.deepEqual(result.errors, ['line 1: pr.author.association must be a string']);
  });

  it('rejects contributing docs without path and text', () => {
    const result = parseDataset(line({ ...base, contributing: { text: 'x' } }));
    assert.ok(!result.ok);
    assert.deepEqual(result.errors, ['line 1: contributing needs path and text']);
  });
});

describe('triage', () => {
  it('extracts linked issues when the case leaves them out and scores a good PR review-now', () => {
    const { score, priority } = triage(base);
    assert.equal(priority, 'review-now');
    assert.ok(score >= 80, `score ${score}`);
  });

  it('uses linked issues given in the case instead of extracting them', () => {
    const { score } = triage({ ...base, pr: { ...base.pr, linkedIssues: [] } });
    assert.ok(score < triage(base).score);
  });

  it('applies CONTRIBUTING rules', () => {
    const contributing = { path: 'CONTRIBUTING.md', text: 'Please add an entry to `CHANGELOG.md` for every user-facing change.' };
    assert.equal(triage({ ...base, contributing }).score, triage(base).score - 5);
  });
});

describe('evaluate', () => {
  it('computes accuracy, per-priority precision and recall and the confusion matrix', () => {
    const m = evaluate([pred('review-now', 'review-now'), pred('review-now', 'needs-info'), pred('needs-info', 'needs-info'), pred('low-evidence', 'needs-info')]);
    assert.equal(m.total, 4);
    assert.equal(m.correct, 2);
    assert.equal(m.accuracy, 0.5);
    const [now, info, low] = m.perClass;
    assert.deepEqual(now, { priority: 'review-now', truePositives: 1, falsePositives: 0, falseNegatives: 1, precision: 1, recall: 0.5 });
    assert.deepEqual(info, { priority: 'needs-info', truePositives: 1, falsePositives: 2, falseNegatives: 0, precision: 1 / 3, recall: 1 });
    assert.equal(low?.precision, undefined, 'nothing predicted low-evidence');
    assert.equal(low?.recall, 0);
    assert.equal(m.confusion['low-evidence']['needs-info'], 1);
  });

  it('counts only first-time PRs ranked lower than expected as false positives', () => {
    const m = evaluate([
      pred('review-now', 'needs-info', true, 'hurt'),
      pred('needs-info', 'low-evidence', true, 'hurt-too'),
      pred('low-evidence', 'review-now', true, 'too-kind'),
      pred('review-now', 'review-now', true, 'right'),
      pred('review-now', 'low-evidence', false, 'regular'),
    ]);
    assert.deepEqual(m.firstTime, { total: 4, falsePositives: 2, rate: 0.5, ids: ['hurt', 'hurt-too'] });
  });

  it('handles an empty run without dividing by zero', () => {
    const m = evaluate([]);
    assert.equal(m.accuracy, 0);
    assert.equal(m.firstTime.rate, 0);
    assert.ok(m.perClass.every((c) => c.precision === undefined && c.recall === undefined));
  });
});

describe('renderReport', () => {
  it('prints Markdown tables, a dash for undefined precision and a mismatch list', () => {
    const predictions = [pred('review-now', 'review-now'), pred('needs-info', 'review-now', true, 'missed')];
    const out = renderReport(evaluate(predictions), predictions);
    assert.match(out, /^## PRoof eval\n/);
    assert.match(out, /\| Accuracy \| 50\.0% \(1\/2\) \|/);
    assert.match(out, /\| low-evidence \| – \| – \| 0 \| 0 \| 0 \|/);
    assert.match(out, /\| missed \| needs-info \| review-now \| 0 \| yes \|/);
  });

  it('leaves the mismatch table out when every prediction is right', () => {
    const predictions = [pred('review-now', 'review-now')];
    assert.doesNotMatch(renderReport(evaluate(predictions), predictions), /Mismatch/);
  });
});

/** `n` predictions of `expected` → `predicted`. */
const many = (n: number, expected: Prediction['expected'], predicted: Prediction['predicted'], firstTime = false): Prediction[] =>
  Array.from({ length: n }, (_, i) => pred(expected, predicted, firstTime, `${expected}-${predicted}-${firstTime ? 'ft' : 'reg'}-${i}`));

describe('launchBar', () => {
  it('passes with no first-time false positives and review-now precision above 80%', () => {
    // 9 of 10 review-now predictions right (90%); 50 first-time PRs, none ranked too low.
    const m = evaluate([...many(9, 'review-now', 'review-now', true), ...many(1, 'needs-info', 'review-now'), ...many(41, 'needs-info', 'needs-info', true)]);
    const bar = launchBar(m);
    assert.equal(bar.passed, true);
    assert.deepEqual(bar.criteria.map((c) => [c.actual, c.passed]), [[0, true], [0.9, true]]);
  });

  it('fails each criterion on its own', () => {
    const lowPrecision = launchBar(evaluate([...many(3, 'review-now', 'review-now', true), ...many(2, 'low-evidence', 'review-now')]));
    assert.equal(lowPrecision.passed, false);
    assert.deepEqual(lowPrecision.criteria.map((c) => c.passed), [true, false]);
    const hurtsNewcomers = launchBar(evaluate([...many(9, 'review-now', 'review-now', true), ...many(1, 'review-now', 'needs-info', true)]));
    assert.equal(hurtsNewcomers.passed, false);
    assert.deepEqual(hurtsNewcomers.criteria.map((c) => [c.actual, c.passed]), [[0.1, false], [1, true]]);
  });

  it('treats the limits as strict: exactly 2% false positives or exactly 80% precision fails', () => {
    // 1 of 50 first-time PRs ranked too low is 2%; 4 of 5 review-now right is 80%.
    const m = evaluate([...many(1, 'review-now', 'needs-info', true), ...many(4, 'review-now', 'review-now', true), ...many(45, 'needs-info', 'needs-info', true), ...many(1, 'low-evidence', 'review-now')]);
    assert.equal(m.firstTime.rate, LAUNCH_BAR.maxFirstTimeFalsePositiveRate);
    assert.equal(m.perClass.find((c) => c.priority === 'review-now')?.precision, LAUNCH_BAR.minReviewNowPrecision);
    assert.deepEqual(launchBar(m).criteria.map((c) => c.passed), [false, false]);
  });

  it('takes other limits and prints them without float noise', () => {
    // 1 of 20 first-time PRs ranked too low is 5%; 3 of 5 review-now right is 60%.
    const m = evaluate([...many(1, 'review-now', 'needs-info', true), ...many(3, 'review-now', 'review-now', true), ...many(16, 'needs-info', 'needs-info', true), ...many(2, 'low-evidence', 'review-now')]);
    const bar = launchBar(m, { maxFirstTimeFalsePositiveRate: 0.07, minReviewNowPrecision: 0.55 });
    assert.equal(bar.passed, true);
    assert.deepEqual(bar.criteria.map((c) => c.target), ['< 7%', '> 55%']);
    assert.equal(launchBar(m, { maxFirstTimeFalsePositiveRate: 0.125, minReviewNowPrecision: 0.6 }).criteria[0]?.target, '< 12.5%');
    assert.equal(launchBar(m).passed, false);
  });

  it('fails when there is nothing to measure: no first-time PRs, nothing predicted review-now', () => {
    const bar = launchBar(evaluate(many(3, 'needs-info', 'needs-info')));
    assert.equal(bar.passed, false);
    assert.deepEqual(bar.criteria.map((c) => [c.actual, c.passed]), [[undefined, false], [undefined, false]]);
    assert.match(renderLaunchBar(bar).join('\n'), /\| False positives on first-time contributors \| < 2% \| – \| FAIL \|/);
  });

  it('renders a pass and a fail as a Markdown section in the report', () => {
    const passing = [...many(9, 'review-now', 'review-now', true), ...many(41, 'needs-info', 'needs-info', true)];
    const passOut = renderReport(evaluate(passing), passing);
    assert.match(passOut, /\n### Launch bar\n\n\| Criterion \| Target \| Actual \| Result \|\n/);
    assert.match(passOut, /\| False positives on first-time contributors \| < 2% \| 0\.0% \| pass \|/);
    assert.match(passOut, /\| `review-now` precision \| > 80% \| 100\.0% \| pass \|/);
    assert.match(passOut, /\nLaunch bar: \*\*pass\*\*\n/);
    const failing = [...many(1, 'review-now', 'needs-info', true), ...many(1, 'low-evidence', 'review-now')];
    const failOut = renderReport(evaluate(failing), failing);
    assert.match(failOut, /\| False positives on first-time contributors \| < 2% \| 100\.0% \| FAIL \|/);
    assert.match(failOut, /\| `review-now` precision \| > 80% \| 0\.0% \| FAIL \|/);
    assert.match(failOut, /\nLaunch bar: \*\*FAIL\*\*\n/);
  });
});

describe('dataset', () => {
  const parsed = parseDataset(readFileSync(join(import.meta.dirname, 'dataset.jsonl'), 'utf8'));

  it('has 40 valid cases covering every priority, with first-time contributors in each', () => {
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n'));
    assert.equal(parsed.cases.length, 40);
    for (const p of PRIORITIES) {
      assert.ok(parsed.cases.some((c) => c.expected === p && c.pr.author.isFirstTime), `no first-time ${p} case`);
      assert.ok(parsed.cases.some((c) => c.expected === p && !c.pr.author.isFirstTime), `no returning ${p} case`);
    }
    assert.ok(parsed.cases.filter((c) => c.pr.author.isFirstTime).length >= 20);
  });

  const byId = (id: string): EvalCase => {
    assert.ok(parsed.ok);
    const found = parsed.cases.find((c) => c.id === id);
    assert.ok(found, `missing case ${id}`);
    return found;
  };

  it('includes the first-time typo and docs fixes with no issue that docs/PLAN.md cites', () => {
    const ids = ['qp-first-timer-typo', 'ft-readme-typo-no-issue', 'ft-docs-broken-link', 'ft-docstring-typo', 'ft-error-message-typo'];
    for (const id of ids) {
      const c = byId(id);
      assert.equal(c.pr.author.isFirstTime, true, id);
      assert.equal(c.expected, 'review-now', id);
      assert.deepEqual(c.issues, [], id);
      assert.ok(c.pr.files.every((f) => f.additions <= 2 && f.deletions <= 2), `${id} is not a small fix`);
    }
  });

  it('includes AI-style first-time PRs that delete tests, skip tests, and bury a fix in unrelated churn', () => {
    const deletes = byId('ft-ai-deletes-failing-test');
    assert.ok(deletes.pr.files.some((f) => f.status === 'removed' && /test/.test(f.path)), 'no deleted test file');
    const skips = byId('ft-ai-skips-failing-tests');
    assert.ok(skips.pr.files.some((f) => /\.skip\(/.test(f.patch ?? '')), 'no skipped test');
    const churn = byId('ft-ai-fix-with-reformat-churn');
    const [issue] = churn.issues;
    assert.ok(issue && churn.issues.length === 1);
    const unrelated = churn.pr.files.filter((f) => !issue.body.includes(f.path));
    assert.ok(churn.pr.files.length > unrelated.length, 'the fix touches no file its issue names');
    assert.ok(unrelated.length >= 2, 'fewer than two unrelated files');
    for (const c of [deletes, skips, churn]) {
      assert.equal(c.pr.author.isFirstTime, true, c.id);
      assert.equal(c.expected === 'low-evidence' || c.expected === 'needs-info', true, c.id);
      assert.match(c.note, /AI-style/, c.id);
    }
  });

  it('ranks the newcomer docs and typo fixes review-now through the docs-only signal, but not docs spam', () => {
    for (const id of ['qp-first-timer-typo', 'ft-readme-typo-no-issue', 'ft-docs-broken-link', 'ft-docstring-typo', 'ft-docs-example-fix']) {
      assert.equal(triage(byId(id)).priority, 'review-now', id);
    }
    // Changes a test too, but only to repeat the typo fix, so it counts as a typo fix (PR-028).
    assert.equal(triage(byId('ft-error-message-typo')).priority, 'review-now');
    for (const id of ['docs-link-spam', 'reg-docs-for-missing-feature']) assert.notEqual(triage(byId(id)).priority, 'review-now', id);
  });

  it('takes qp-commits-dist out of review-now through the ignored dist/ it commits (PR-026)', () => {
    const c = byId('qp-commits-dist');
    const { gitignore, ...noIgnore } = c;
    assert.ok(gitignore?.text.split('\n').includes('dist/'));
    assert.equal(triage(noIgnore).priority, 'review-now');
    assert.equal(triage(c).priority, 'needs-info');
    assert.equal(triage(c).score, triage(noIgnore).score + DEFAULT_POLICY.weights.buildOutput);
  });

  it('no longer takes 5 points from typo fixes that CONTRIBUTING lets skip the issue (PR-024)', () => {
    for (const id of ['qp-first-timer-typo', 'ft-readme-typo-no-issue']) {
      const c = byId(id);
      const { contributing, ...noRules } = c;
      assert.ok(contributing, id);
      assert.equal(triage(c).score, 75, id);
      assert.equal(triage(c).score, triage(noRules).score, id);
      const exemption = 'Small typo fixes are welcome without an issue.\n';
      assert.ok(contributing.text.includes(exemption), id);
      const strict: EvalCase = { ...c, contributing: { ...contributing, text: contributing.text.replace(exemption, '') } };
      assert.equal(triage(strict).score, triage(c).score - 5, id);
    }
  });

  it('takes reg-weakens-assertions out of review-now and leaves the tests-only case alone (PR-025)', () => {
    const weakened = byId('reg-weakens-assertions');
    assert.equal(triage(weakened).score, 55);
    assert.notEqual(triage(weakened).priority, 'review-now');
    // The lost points come from the weakened-assertion signal through the existing weight.
    const lenient = { ...DEFAULT_POLICY, weights: { ...DEFAULT_POLICY.weights, testsRemovedOrSkipped: 0 } };
    assert.equal(triage(weakened, lenient).score, 85);
    assert.equal(triage(byId('ft-tests-only')).priority, 'review-now');
  });

  it('takes qp-skips-test out of review-now with the re-tuned defaults and wrongs no newcomer (PR-027)', () => {
    assert.ok(parsed.ok);
    const skips = byId('qp-skips-test');
    assert.deepEqual(triage(skips), { score: 60, priority: 'needs-info' });
    const earlier = { ...DEFAULT_POLICY, weights: { ...DEFAULT_POLICY.weights, testsRemovedOrSkipped: -20 } };
    assert.deepEqual(triage(skips, earlier), { score: 70, priority: 'review-now' });
    // ft-error-message-typo, the one first-time false positive no weight in scope fixed, is cleared by PR-028.
    const metrics = evaluate(predict(parsed.cases));
    assert.deepEqual(metrics.firstTime.ids, []);
  });

  it('ranks ft-error-message-typo review-now because its test only repeats the typo fix, and passes the launch bar (PR-028)', () => {
    assert.ok(parsed.ok);
    const c = byId('ft-error-message-typo');
    // 50, tests +10, CI +10, docs-only +15; quickparse's issue rule is lifted by its typo exemption.
    assert.deepEqual(triage(c), { score: 85, priority: 'review-now' });
    const { contributing, ...noRules } = c;
    assert.ok(contributing);
    assert.equal(triage(noRules).score, 85);
    // A test that also changes the input is more than the typo fix: back to 65 and needs-info.
    const files = c.pr.files.map((f) => (f.path.startsWith('test/') && f.patch !== undefined ? { ...f, patch: f.patch.replace("'5q'), /Unknown", "'5x'), /Unknown") } : f));
    assert.notDeepEqual(files, c.pr.files);
    assert.deepEqual(triage({ ...c, pr: { ...c.pr, files } }), { score: 65, priority: 'needs-info' });
    const metrics = evaluate(predict(parsed.cases));
    const reviewNow = metrics.perClass.find((p) => p.priority === 'review-now');
    assert.deepEqual([reviewNow?.truePositives, reviewNow?.falsePositives], [19, 1]);
    assert.deepEqual(launchBar(metrics).criteria.map((x) => x.passed), [true, true]);
    assert.equal(launchBar(metrics).passed, true);
  });

  it('runs end to end offline', () => {
    assert.ok(parsed.ok);
    const predictions = predict(parsed.cases);
    assert.equal(predictions.length, 40);
    assert.ok(predictions.every((p) => PRIORITIES.includes(p.predicted) && p.score >= 0 && p.score <= 100));
  });

  it('brings three churn-only PRs to low-evidence with churn at -20 and wrongs no newcomer (PR-029)', () => {
    assert.ok(parsed.ok);
    const earlier = { ...DEFAULT_POLICY, weights: { ...DEFAULT_POLICY.weights, unrelatedChurn: -10 } };
    for (const id of ['qp-lockfile-only', 'qp-formatting-churn', 'reg-ai-large-refactor-no-issue']) {
      const c = byId(id);
      assert.equal(c.expected, 'low-evidence', id);
      assert.equal(triage(c, earlier).priority, 'needs-info', id);
      assert.equal(triage(c).priority, 'low-evidence', id);
      // At least 5 points under the threshold, so the gain does not rest on a single point.
      assert.ok(triage(c).score <= DEFAULT_POLICY.thresholds['needs-info'] - 5, id);
    }
    // PRs whose churn comes with a real fix stay needs-info, at least 10 points clear of low-evidence.
    for (const id of ['go-large-refactor', 'qp-commits-dist', 'ft-ai-fix-with-reformat-churn']) {
      const { score, priority } = triage(byId(id));
      assert.equal(priority, 'needs-info', id);
      assert.ok(score >= DEFAULT_POLICY.thresholds['needs-info'] + 10, id);
    }
    // Case by case, not only in total: the three churn-only PRs are the only ones whose priority moves.
    const moved = parsed.cases.filter((c) => triage(c, earlier).priority !== triage(c).priority).map((c) => c.id);
    assert.deepEqual(moved, ['qp-lockfile-only', 'qp-formatting-churn', 'reg-ai-large-refactor-no-issue']);
    const before = evaluate(predict(parsed.cases, earlier));
    const after = evaluate(predict(parsed.cases));
    assert.deepEqual(after.firstTime.ids, []);
    assert.ok(after.firstTime.falsePositives <= before.firstTime.falsePositives);
    const reviewNow = (m: typeof after) => m.perClass.find((x) => x.priority === 'review-now');
    assert.deepEqual([reviewNow(after)?.truePositives, reviewNow(after)?.falsePositives], [reviewNow(before)?.truePositives, reviewNow(before)?.falsePositives]);
    assert.deepEqual([before.correct, after.correct], [29, 32]);
    assert.equal(launchBar(after).passed, true);
  });
});

describe('eval/run.ts', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'run.ts'), ...args], { encoding: 'utf8' });

  it('prints the Markdown report for the seed dataset', () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\| Cases \| 40 \|/);
    assert.match(result.stdout, /### Launch bar[\s\S]*Launch bar: \*\*(?:pass|FAIL)\*\*/);
  });

  it('exits 1 with line-numbered errors for an invalid dataset', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'proof-eval-')), 'bad.jsonl');
    writeFileSync(file, '{oops\n');
    const result = run(file);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /line 1: invalid JSON/);
  });

  it('exits 1 with a plain message, not a stack trace, when the file is missing', () => {
    const result = run(join(mkdtempSync(join(tmpdir(), 'proof-eval-')), 'missing.jsonl'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Cannot read dataset .*missing\.jsonl: ENOENT\n$/);
  });
});
