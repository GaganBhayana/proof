import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CheckResult, PrFile } from '../types.ts';
import { BUILD_OUTPUT_ID, checkBuildOutput } from './build-output.ts';
import { extractContributingRules, type IgnoreFileRule, type TextRule } from './contributing.ts';
import { evaluateRules } from './evaluate.ts';
import { makeFile, makePr } from '../../test/fixtures/pr.ts';

const ignoreRule = (text: string): IgnoreFileRule => {
  const rule = extractContributingRules({ gitignore: { path: '.gitignore', text } }).find((r) => r.kind === 'ignore-file');
  assert.ok(rule?.kind === 'ignore-file');
  return rule;
};

const statedRule = (sentence: string): TextRule => {
  const rule = extractContributingRules({ contributing: { path: 'CONTRIBUTING.md', text: `# Contributing\n\n${sentence}\n` } }).find(
    (r) => r.kind === 'no-build-output',
  );
  assert.ok(rule?.kind === 'no-build-output', sentence);
  return rule;
};

/** A file the base commit does not track, which is the only kind a `.gitignore` can ignore. */
const added = (path: string): PrFile => makeFile(path, { status: 'added' });
const FILES: readonly PrFile[] = [makeFile('src/index.ts'), makeFile('test/index.test.ts'), added('dist/index.js'), added('dist/index.min.js')];
const files = (r: CheckResult | undefined): (string | undefined)[] => r?.evidence.filter((e) => e.note === 'Build output committed').map((e) => e.file) ?? [];

describe('checkBuildOutput', () => {
  it('reports ignored dist/ files that are committed, quoting the ignore line', () => {
    const result = checkBuildOutput(FILES, undefined, ignoreRule('node_modules/\n# build\ndist/\n'));
    assert.equal(result?.id, BUILD_OUTPUT_ID);
    assert.equal(result?.passed, false);
    assert.ok((result?.points ?? 0) < 0);
    assert.match(result?.message ?? '', /commits 2 generated files/);
    assert.deepEqual(result?.evidence[0], {
      note: '.gitignore line 3 ignores this build output',
      file: '.gitignore',
      line: 3,
      quote: 'dist/',
    });
    assert.deepEqual(files(result), ['dist/index.js', 'dist/index.min.js']);
  });

  it('leaves generated files the project does not ignore to the churn check', () => {
    assert.equal(checkBuildOutput(FILES, undefined, ignoreRule('node_modules/\ncoverage/\n')), undefined);
  });

  it('gives no result without a .gitignore or a CONTRIBUTING rule', () => {
    assert.equal(checkBuildOutput(FILES), undefined);
    assert.deepEqual(evaluateRules([], makePr({ files: FILES })), []);
  });

  it('honours a negated pattern', () => {
    const result = checkBuildOutput([added('dist/keep.js'), added('dist/app.js')], undefined, ignoreRule('dist/*\n!dist/keep.js\n'));
    assert.deepEqual(files(result), ['dist/app.js']);
    assert.equal(checkBuildOutput([added('dist/keep.js')], undefined, ignoreRule('dist/*\n!dist/keep.js\n')), undefined);
  });

  it('does not count removed build output, or ignored files that are not generated', () => {
    const ignore = ignoreRule('dist/\n.env\nlib/\n');
    assert.equal(checkBuildOutput([makeFile('dist/a.js', { status: 'removed' }), makeFile('.env'), makeFile('lib/a.js')], undefined, ignore), undefined);
  });

  it('quotes each ignore line once, lists at most five files and counts the rest', () => {
    const many = Array.from({ length: 8 }, (_, i) => added(`dist/f${i}.js`));
    const result = checkBuildOutput([...many, added('web/app.min.js')], undefined, ignoreRule('dist/\n*.min.js\n'));
    assert.deepEqual(result?.evidence.filter((e) => e.file === '.gitignore').map((e) => e.line), [1, 2]);
    assert.equal(files(result).length, 5);
    assert.equal(result?.evidence.at(-1)?.note, 'and 4 more build output files');
  });

  it('counts only paths the base commit does not track, since Git never ignores tracked files', () => {
    const ignore = ignoreRule('dist/\n*.map\n');
    const tracked = [makeFile('dist/index.js'), makeFile('build/x.js.map', { status: 'changed' })];
    assert.equal(checkBuildOutput(tracked, undefined, ignore), undefined);
    const moved = [makeFile('dist/a.js', { status: 'renamed', previousPath: 'src/a.js' }), makeFile('dist/b.js', { status: 'copied' })];
    assert.deepEqual(files(checkBuildOutput(moved, undefined, ignore)), ['dist/a.js', 'dist/b.js']);
  });

  it('a CONTRIBUTING sentence still covers changes to tracked build output', () => {
    const rule = statedRule('Do not commit changes to dist/; maintainers rebuild it on release.');
    assert.equal(checkBuildOutput([makeFile('dist/index.js')], rule)?.passed, false);
  });

  it('stays fast on a hostile ignore file and many deep paths, then fails closed', () => {
    const hostile = ignoreRule(Array.from({ length: 1_000 }, () => `${Array(99).fill('**').join('/')}/b`).join('\n'));
    const paths = Array.from({ length: 200 }, (_, i) => added(`dist/${Array(62).fill('a').join('/')}/${i}.js`));
    const start = performance.now();
    assert.equal(checkBuildOutput(paths, undefined, hostile), undefined);
    assert.ok(performance.now() - start < 2_000);
  });

  it('cuts a long ignore line in the quote', () => {
    const long = `dist/${'x'.repeat(200)}*`;
    const result = checkBuildOutput([added(`dist/${'x'.repeat(200)}.js`)], undefined, ignoreRule(`${long}\n`));
    const quote = result?.evidence[0]?.quote ?? '';
    assert.ok(quote.length <= 121 && quote.endsWith('…'));
  });

  describe('stated in CONTRIBUTING', () => {
    it('covers any build output when the sentence names it in general', () => {
      const rule = statedRule('Please do not commit generated files; CI builds them on release.');
      assert.equal(rule.dirs, undefined);
      const result = checkBuildOutput([makeFile('build/out.js'), makeFile('src/a.ts')], rule);
      assert.equal(result?.passed, false);
      assert.equal(result?.evidence[0]?.file, 'CONTRIBUTING.md');
      assert.deepEqual(files(result), ['build/out.js']);
    });

    it('covers only the directories a sentence names', () => {
      const rule = statedRule('Never commit the dist/ folder.');
      assert.deepEqual(rule.dirs, ['dist']);
      assert.equal(checkBuildOutput([makeFile('build/out.js')], rule)?.passed, true);
      assert.equal(checkBuildOutput([makeFile('pkg/dist/out.js')], rule)?.passed, false);
    });

    it('passes, quoting the rule, when nothing is committed', () => {
      const rule = statedRule('Build artifacts must not be committed.');
      const result = checkBuildOutput([makeFile('src/a.ts')], rule);
      assert.deepEqual(result, { id: BUILD_OUTPUT_ID, passed: true, points: 0, message: 'The PR commits no build output.', evidence: rule.evidence });
    });

    it('gives one result with both a stated rule and an ignore file', () => {
      const rules = extractContributingRules({
        contributing: { path: 'CONTRIBUTING.md', text: "Don't commit the dist directory.\n" },
        gitignore: { path: '.gitignore', text: 'dist/\n' },
      });
      const results = evaluateRules(rules, makePr({ files: FILES }));
      const build = results.filter((r) => r.id === BUILD_OUTPUT_ID);
      assert.equal(build.length, 1);
      assert.deepEqual(build[0]?.evidence.map((e) => e.file), ['.gitignore', 'dist/index.js', 'dist/index.min.js']);
    });
  });
});
