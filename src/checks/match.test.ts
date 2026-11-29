import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueTerms, matchIssue, matchIssues, type MatchTerm } from './match.ts';
import { makeFile, makeIssue } from '../../test/fixtures/pr.ts';
import { configFix, configIssue, halfOfTwoPart, twoPartIssue, unrelatedChange } from '../../test/fixtures/match.ts';

const names = (terms: readonly MatchTerm[]): string[] => terms.map((t) => t.term);

test('a fix that touches the issue paths and identifiers scores high', () => {
  const match = matchIssue(configIssue, configFix);
  assert.ok(match.score >= 0.7, `score ${match.score}`);
  assert.ok(names(match.matched).includes('src/config.ts'));
  assert.ok(names(match.matched).includes('loadconfig'));
  const path = match.matched.find((t) => t.term === 'src/config.ts');
  assert.equal(path?.file, 'src/config.ts');
  assert.equal(match.evidence.length, match.matched.length);
  assert.equal(match.evidence[0]?.file, match.matched[0]?.file);
});

test('an unrelated change scores low', () => {
  const match = matchIssue(configIssue, unrelatedChange);
  assert.ok(match.score <= 0.15, `score ${match.score}`);
  assert.deepEqual(names(match.matched).filter((t) => t.includes('config')), []);
});

test('a change doing half the issue scores in between and lists what is missing', () => {
  const match = matchIssue(twoPartIssue, halfOfTwoPart);
  assert.ok(match.score > 0.3 && match.score < 0.8, `score ${match.score}`);
  assert.ok(names(match.matched).includes('src/http/client.ts'));
  assert.ok(names(match.matched).includes('fetchwidget'));
  assert.ok(names(match.matched).includes('maxretries'));
  assert.ok(names(match.unmatched).includes('docs/http.md'));
  assert.ok(names(match.unmatched).includes('parseresponse'));
});

test('ranking holds: matching > partial > unrelated for the same issue', () => {
  const full = matchIssue(twoPartIssue, [
    ...halfOfTwoPart,
    makeFile('docs/http.md', { patch: '@@ -1 +1,2 @@\n+`maxRetries` sets how often fetchWidget retries.' }),
    makeFile('src/http/parse.ts', { patch: '@@ -1 +1 @@\n+export function parseResponse(res, attempt) {}' }),
  ]);
  const half = matchIssue(twoPartIssue, halfOfTwoPart);
  const none = matchIssue(twoPartIssue, unrelatedChange);
  assert.ok(full.score > half.score && half.score > none.score, `${full.score} ${half.score} ${none.score}`);
  assert.ok(full.score >= 0.7, `full ${full.score}`);
});

test('issueTerms weights paths over identifiers over words and ignores stopwords', () => {
  const terms = issueTerms('The parser in src/parse.ts crashes: `parseHeader` fails when the header is empty.');
  const byTerm = new Map(terms.map((t) => [t.term, t]));
  assert.equal(byTerm.get('src/parse.ts')?.kind, 'path');
  assert.equal(byTerm.get('parseheader')?.kind, 'identifier');
  assert.equal(byTerm.get('header')?.kind, 'word');
  assert.ok((byTerm.get('src/parse.ts')?.weight ?? 0) > (byTerm.get('parseheader')?.weight ?? 0));
  assert.ok((byTerm.get('parseheader')?.weight ?? 0) > (byTerm.get('header')?.weight ?? 0));
  for (const stop of ['the', 'crashes', 'fails', 'when']) assert.equal(byTerm.has(stop), false, stop);
  assert.equal(terms[0]?.term, 'src/parse.ts', 'heaviest first');
});

test('repeated terms weigh more, with dampening', () => {
  const once = issueTerms('widget').find((t) => t.term === 'widget')?.weight ?? 0;
  const thrice = issueTerms('widget widget widget').find((t) => t.term === 'widget')?.weight ?? 0;
  assert.ok(thrice > once && thrice < 3 * once, `${once} ${thrice}`);
});

test('paths are normalised: line suffixes, ./ prefixes, blob URLs and absolute stack paths', () => {
  const terms = names(
    issueTerms(
      [
        'See ./lib/cache.js:40:2 and https://github.com/acme/widgets/blob/main/src/store/index.ts#L10-L20.',
        'at /home/ci/work/widgets/src/queue.ts:7',
        'Unrelated link: https://example.com/a/b/c',
      ].join('\n'),
    ),
  );
  assert.ok(terms.includes('lib/cache.js'));
  assert.ok(terms.includes('src/store/index.ts'));
  assert.ok(terms.includes('home/ci/work/widgets/src/queue.ts'));
  assert.equal(terms.some((t) => t.includes('example.com')), false);
  const match = matchIssue(makeIssue({ title: 'Crash', body: 'at /home/ci/work/widgets/src/queue.ts:7' }), [makeFile('src/queue.ts')]);
  assert.equal(match.score, 1, 'an absolute stack-trace path matches the repo-relative file');
});

test('prose with slashes is not a path, and HTML comments from issue templates are ignored', () => {
  const terms = names(issueTerms('Use and/or the client/server mode.\n<!-- Describe the bug in src/template.ts -->'));
  assert.equal(terms.includes('and/or'), false);
  assert.ok(terms.includes('client/server'));
  assert.equal(terms.some((t) => t.includes('template')), false);
});

test('snake_case in the issue matches camelCase in the code, and plurals match singulars', () => {
  const issue = makeIssue({ title: 'Retries ignored', body: 'The `retry_limit` setting is ignored for queued entries.' });
  const files = [makeFile('src/queue.ts', { patch: '@@ -1 +1 @@\n+const retryLimit = options.retryLimit ?? 3; // entry' })];
  const match = matchIssue(issue, files);
  assert.ok(names(match.matched).includes('retry_limit'));
  assert.ok(names(match.matched).includes('entry'));
  assert.ok(names(match.matched).includes('retry'));
});

test('camelCase in the issue matches snake_case in the code', () => {
  const issue = makeIssue({ title: 'retryLimit is ignored', body: 'Setting `retryLimit` has no effect.' });
  const file = makeFile('app/client.py', { patch: '@@ -1 +1 @@\n+    if attempt > self.retry_limit:' });
  const match = matchIssue(issue, [file]);
  assert.ok(names(match.matched).includes('retrylimit'), JSON.stringify(match.unmatched));
  assert.equal(match.matched.find((t) => t.term === 'retrylimit')?.file, 'app/client.py');
});

test('paths are found with trailing dots, trailing slashes and inside longer text', () => {
  const terms = names(issueTerms('See src/config.ts. Also lib/util/ and (docs/setup.md), not and/or.'));
  for (const path of ['src/config.ts', 'lib/util', 'docs/setup.md']) assert.ok(terms.includes(path), path);
  assert.equal(terms.includes('and/or'), false);
});

test('only changed lines count, not context lines', () => {
  const issue = makeIssue({ title: 'readFileSync blocks', body: 'Avoid `readFileSync` here.' });
  // logicChange has readFileSync only on a context line.
  const match = matchIssue(issue, [makeFile('src/loader.ts', { patch: configFix[0]?.patch ?? '' })]);
  assert.equal(names(match.matched).includes('readfilesync'), false);
});

test('files without a patch still match by path, and renamed files by their old path', () => {
  const issue = makeIssue({ title: 'Bad output', body: 'The output of lib/format.py is wrong.' });
  assert.ok(matchIssue(issue, [makeFile('lib/format.py')]).score > 0);
  const renamed = makeFile('lib/formatting.py', { status: 'renamed', previousPath: 'lib/format.py' });
  assert.ok(names(matchIssue(issue, [renamed]).matched).includes('lib/format.py'));
});

test('an issue with no informative terms scores 0', () => {
  const match = matchIssue(makeIssue({ title: 'It is broken', body: 'Please fix, thanks!' }), configFix);
  assert.equal(match.score, 0);
  assert.deepEqual(match.matched, []);
  assert.deepEqual(match.unmatched, []);
});

test('an empty diff scores 0', () => {
  assert.equal(matchIssue(configIssue, []).score, 0);
});

test('maxTerms keeps only the heaviest terms and rejects bad values', () => {
  const match = matchIssue(configIssue, configFix, { maxTerms: 2 });
  assert.equal(match.matched.length + match.unmatched.length, 2);
  for (const maxTerms of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => matchIssue(configIssue, configFix, { maxTerms }), RangeError);
  }
});

test('matchIssues reports the best issue and every match in input order', () => {
  const report = matchIssues([twoPartIssue, configIssue], configFix);
  assert.equal(report.best?.number, configIssue.number);
  assert.equal(report.score, report.best?.score);
  assert.deepEqual(
    report.issues.map((m) => m.number),
    [twoPartIssue.number, configIssue.number],
  );
  const empty = matchIssues([], configFix);
  assert.equal(empty.score, 0);
  assert.equal(empty.best, undefined);
});

test('hostile input stays bounded and fast', () => {
  const body = `${'a/'.repeat(50_000)}x ${'`'.repeat(10_000)} ${'loadConfig '.repeat(20_000)}`;
  const patch = `@@ -1 +1,100000 @@\n${'+x\n'.repeat(100_000)}`;
  const start = performance.now();
  const match = matchIssue(makeIssue({ body }), [makeFile('src/a.ts', { patch })]);
  assert.ok(performance.now() - start < 2_000, 'finishes quickly');
  assert.ok(match.score >= 0 && match.score <= 1);
  assert.ok(match.matched.every((t) => t.term.length <= 100));
});

test('one very long line in the patch or the issue stays linear', () => {
  // A backtracking path pattern took ~110 s on the 200k-char line and minutes on `a-a-a-…`.
  const longLine = `@@ -1 +1 @@\n+${'a'.repeat(200_000)}`;
  const cases: [string, string][] = [
    ['loadConfig', longLine],
    ['a'.repeat(20_000), '@@ -1 +1 @@\n+x'],
    ['a-'.repeat(10_000), '@@ -1 +1 @@\n+x'],
    ['a.'.repeat(10_000), `@@ -1 +1 @@\n+${'a.'.repeat(100_000)}`],
  ];
  for (const [body, patch] of cases) {
    const start = performance.now();
    const match = matchIssue(makeIssue({ body }), [makeFile('src/a.ts', { patch })]);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 500, `took ${Math.round(elapsed)} ms for body ${body.slice(0, 8)}…`);
    assert.ok(match.score >= 0 && match.score <= 1);
  }
});
