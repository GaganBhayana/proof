import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PrFile } from '../types.ts';
import {
  analyzeScope,
  classifyPath,
  isFormattingOnly,
  isIndentSensitive,
  parseHunks,
  type ChurnKind,
  type FileClass,
} from './scope.ts';
import { makeFile } from '../../test/fixtures/pr.ts';
import * as patches from '../../test/fixtures/patches.ts';

const classCases: ReadonlyArray<[string, FileClass]> = [
  ['src/config.ts', 'source'],
  ['lib/widgets/parser.py', 'source'],
  ['cmd/main.go', 'source'],
  ['assets/logo.png', 'source'],
  ['src/config.test.ts', 'test'],
  ['src/button.spec.jsx', 'test'],
  ['pkg/parse_test.go', 'test'],
  ['tests/test_parser.py', 'test'],
  ['test_cli.py', 'test'],
  ['__tests__/app.js', 'test'],
  ['spec/models/user_spec.rb', 'test'],
  ['src/main/java/com/acme/ParserTest.java', 'test'],
  ['test/fixtures/config.json', 'test'],
  ['src/__snapshots__/card.snap', 'test'],
  ['README.md', 'docs'],
  ['docs/guide/install.mdx', 'docs'],
  ['LICENSE', 'docs'],
  ['CHANGELOG', 'docs'],
  ['doc/api.rst', 'docs'],
  ['package.json', 'config'],
  ['tsconfig.build.json', 'config'],
  ['.eslintrc', 'config'],
  ['.gitignore', 'config'],
  ['config/settings.yaml', 'config'],
  ['pyproject.toml', 'config'],
  ['Dockerfile', 'config'],
  ['requirements-dev.txt', 'config'],
  ['.github/CODEOWNERS', 'config'],
  ['package-lock.json', 'lockfile'],
  ['packages/web/yarn.lock', 'lockfile'],
  ['pnpm-lock.yaml', 'lockfile'],
  ['Cargo.lock', 'lockfile'],
  ['go.sum', 'lockfile'],
  ['poetry.lock', 'lockfile'],
  ['dist/index.js', 'generated'],
  ['public/app.min.js', 'generated'],
  ['proto/api.pb.go', 'generated'],
  ['proto/api_pb2.py', 'generated'],
  ['src/schema.generated.ts', 'generated'],
  ['dist/index.test.js', 'generated'],
  ['vendor/github.com/pkg/errors/errors.go', 'vendored'],
  ['third_party/zlib/README.md', 'vendored'],
  ['node_modules/left-pad/package-lock.json', 'vendored'],
  ['.github/workflows/ci.yml', 'ci'],
  ['.gitlab-ci.yml', 'ci'],
  ['.circleci/config.yml', 'ci'],
  ['Jenkinsfile', 'ci'],
];

for (const [path, want] of classCases) {
  test(`classifyPath: ${path} is ${want}`, () => {
    assert.equal(classifyPath(path), want);
  });
}

test('classifyPath ignores case for directories and names', () => {
  assert.equal(classifyPath('Docs/Intro.MD'), 'docs');
  assert.equal(classifyPath('Vendor/lib.c'), 'vendored');
  assert.equal(classifyPath('.GitHub/Workflows/release.yml'), 'ci');
});

test('parseHunks keeps removed and added lines per hunk and skips context and markers', () => {
  assert.deepEqual(parseHunks(patches.mixed), [
    { removed: ['  a();'], added: ['    a();'] },
    { removed: ['  b();'], added: ['  c();'] },
  ]);
  assert.deepEqual(parseHunks(patches.crlfReindent), [{ removed: ['\tx = 1'], added: ['  x = 1'] }]);
  assert.deepEqual(parseHunks(''), []);
  assert.deepEqual(parseHunks('+not inside a hunk'), []);
});

const formattingCases: ReadonlyArray<[string, string, boolean]> = [
  ['re-indentation and trailing spaces', patches.reindent, true],
  ['re-wrapped line and a blank line', patches.rewrap, true],
  ['blank lines only', patches.blankLines, true],
  ['CRLF re-indentation', patches.crlfReindent, true],
  ['a logic change', patches.logicChange, false],
  ['one real hunk among whitespace hunks', patches.mixed, false],
  ['deletions only', patches.deletion, false],
  ['an empty patch', '', false],
  ['a hunk header with no changed lines', '@@ -1,1 +1,1 @@\n unchanged', false],
  ['whitespace removed inside a string literal', patches.innerSpace, false],
  ['one token split into two', '@@ -1 +1 @@\n-foobar\n+foo bar', false],
];

for (const [name, patch, want] of formattingCases) {
  test(`isFormattingOnly: ${name} -> ${want}`, () => {
    assert.equal(isFormattingOnly(patch), want);
  });
}

test('isFormattingOnly with keepIndentation rejects re-indentation but allows trailing space and blank lines', () => {
  assert.equal(isFormattingOnly(patches.pythonDedent), true);
  assert.equal(isFormattingOnly(patches.pythonDedent, { keepIndentation: true }), false);
  assert.equal(isFormattingOnly(patches.reindent, { keepIndentation: true }), false);
  assert.equal(isFormattingOnly(patches.rewrap, { keepIndentation: true }), false);
  assert.equal(isFormattingOnly(patches.pythonTrailing, { keepIndentation: true }), true);
  assert.equal(isFormattingOnly(patches.blankLines, { keepIndentation: true }), true);
});

test('isIndentSensitive matches Python, YAML and Makefiles only', () => {
  for (const path of ['app/main.py', 'stubs/x.pyi', 'config.yaml', '.github/workflows/ci.yml', 'Makefile', 'build/rules.mk']) {
    assert.equal(isIndentSensitive(path), true, path);
  }
  for (const path of ['src/a.ts', 'README.md', 'go.mod', 'yaml/notes.txt']) {
    assert.equal(isIndentSensitive(path), false, path);
  }
});

const kinds = (files: PrFile[]): ChurnKind[] => analyzeScope(files).churn.map((c) => c.kind);

test('a focused change has no churn flags', () => {
  const files = [
    makeFile('src/config.ts', { additions: 2, deletions: 1, patch: patches.logicChange }),
    makeFile('src/config.test.ts', { additions: 20 }),
  ];
  assert.deepEqual(kinds(files), []);
});

test('totals count files and lines overall and per class', () => {
  const report = analyzeScope([
    makeFile('src/a.ts', { additions: 10, deletions: 2 }),
    makeFile('src/b.ts', { additions: 5, deletions: 5 }),
    makeFile('src/a.test.ts', { additions: 30, deletions: 0 }),
    makeFile('package.json', { additions: 1, deletions: 1 }),
    makeFile('package-lock.json', { additions: 400, deletions: 120 }),
  ]);
  assert.equal(report.totals.files, 5);
  assert.equal(report.totals.additions, 446);
  assert.equal(report.totals.deletions, 128);
  assert.deepEqual(report.totals.byClass.source, { files: 2, additions: 15, deletions: 7 });
  assert.deepEqual(report.totals.byClass.test, { files: 1, additions: 30, deletions: 0 });
  assert.deepEqual(report.totals.byClass.lockfile, { files: 1, additions: 400, deletions: 120 });
  assert.deepEqual(report.totals.byClass.docs, { files: 0, additions: 0, deletions: 0 });
  assert.equal(report.totals.reviewableLines, 54);
  assert.deepEqual(report.files.map((f) => f.fileClass), ['source', 'source', 'test', 'config', 'lockfile']);
});

test('a lockfile changed without its manifest is flagged with the file as evidence', () => {
  const report = analyzeScope([makeFile('src/a.ts'), makeFile('yarn.lock', { additions: 50, deletions: 40 })]);
  assert.equal(report.churn.length, 1);
  assert.equal(report.churn[0]?.kind, 'lockfile-without-manifest');
  assert.deepEqual(report.churn[0]?.evidence.map((e) => e.file), ['yarn.lock']);
});

test('a lockfile with its manifest is not flagged', () => {
  assert.deepEqual(kinds([makeFile('package.json'), makeFile('package-lock.json')]), []);
  assert.deepEqual(kinds([makeFile('go.mod'), makeFile('go.sum')]), []);
  assert.deepEqual(kinds([makeFile('Gemfile.lock'), makeFile('widgets.gemspec')]), []);
});

test('a root lockfile accepts a workspace manifest below it', () => {
  assert.deepEqual(kinds([makeFile('packages/web/package.json'), makeFile('pnpm-lock.yaml')]), []);
});

test('a nested lockfile needs a manifest in its own directory tree', () => {
  const report = analyzeScope([makeFile('package.json'), makeFile('apps/api/package-lock.json')]);
  assert.deepEqual(report.churn.map((c) => c.kind), ['lockfile-without-manifest']);
  assert.deepEqual(report.churn[0]?.evidence.map((e) => e.file), ['apps/api/package-lock.json']);
});

test('the wrong manifest does not count', () => {
  assert.deepEqual(kinds([makeFile('pyproject.toml'), makeFile('Cargo.lock')]), ['lockfile-without-manifest']);
});

test('a manifest inside a vendored directory does not satisfy a lockfile', () => {
  assert.deepEqual(kinds([makeFile('vendor/x/package.json'), makeFile('package-lock.json')]), ['lockfile-without-manifest']);
  assert.deepEqual(kinds([makeFile('node_modules/y/package.json'), makeFile('yarn.lock')]), ['lockfile-without-manifest']);
});

test('lockfiles inside vendored directories are not flagged', () => {
  assert.deepEqual(kinds([makeFile('vendor/lib/Cargo.lock')]), []);
});

test('formatting-only files are flagged; files without a patch are not', () => {
  const report = analyzeScope([
    makeFile('src/a.ts', { patch: patches.reindent }),
    makeFile('src/b.ts', { patch: patches.logicChange }),
    makeFile('assets/logo.png', { additions: 0, deletions: 0 }),
  ]);
  assert.deepEqual(report.churn.map((c) => c.kind), ['formatting-only']);
  assert.deepEqual(report.churn[0]?.evidence.map((e) => e.file), ['src/a.ts']);
  assert.equal(report.churn[0]?.message, '1 file with whitespace-only changes');
});

test('re-indenting a Python file is not formatting churn, a trailing-space fix is', () => {
  assert.deepEqual(kinds([makeFile('app/logic.py', { patch: patches.pythonDedent })]), []);
  assert.deepEqual(kinds([makeFile('app/logic.py', { patch: patches.pythonTrailing })]), ['formatting-only']);
  assert.deepEqual(kinds([makeFile('.github/workflows/ci.yml', { patch: patches.reindent })]), []);
});

test('generated files are flagged', () => {
  const report = analyzeScope([makeFile('src/a.ts'), makeFile('dist/a.js'), makeFile('dist/a.js.map')]);
  assert.deepEqual(report.churn.map((c) => c.kind), ['generated']);
  assert.equal(report.churn[0]?.message, '2 generated files changed');
});

test('a diff over the line limit is flagged; lockfile lines do not count', () => {
  assert.deepEqual(kinds([makeFile('src/a.ts', { additions: 900, deletions: 101 })]), ['large-diff']);
  assert.deepEqual(kinds([makeFile('src/a.ts', { additions: 900, deletions: 100 })]), []);
  assert.deepEqual(kinds([makeFile('package.json'), makeFile('package-lock.json', { additions: 5000 })]), []);
});

test('a diff over the file limit is flagged, and limits can be overridden', () => {
  const many = Array.from({ length: 51 }, (_, i) => makeFile(`src/f${i}.ts`));
  assert.deepEqual(kinds(many), ['large-diff']);
  assert.deepEqual(kinds(many.slice(0, 50)), []);
  const report = analyzeScope([makeFile('src/a.ts', { additions: 30 }), makeFile('src/b.ts')], { maxReviewableLines: 20, maxFiles: 1 });
  assert.deepEqual(report.churn.map((c) => c.kind), ['large-diff']);
  assert.deepEqual(report.churn[0]?.evidence.map((e) => e.note), [
    '31 reviewable lines changed (limit 20)',
    '2 files changed (limit 1)',
  ]);
});

test('several kinds of churn are reported together in a stable order', () => {
  const files = [
    makeFile('dist/bundle.js'),
    makeFile('src/a.ts', { patch: patches.rewrap }),
    makeFile('yarn.lock'),
    ...Array.from({ length: 50 }, (_, i) => makeFile(`src/f${i}.ts`)),
  ];
  assert.deepEqual(kinds(files), ['lockfile-without-manifest', 'formatting-only', 'generated', 'large-diff']);
});

test('an empty file list gives zero totals and no flags', () => {
  const report = analyzeScope([]);
  assert.equal(report.totals.files, 0);
  assert.equal(report.totals.reviewableLines, 0);
  assert.deepEqual(report.churn, []);
});

describe('docsOnly', () => {
  const readmeFix = makeFile('README.md', { additions: 1, deletions: 1, patch: '@@ -10,2 +10,2 @@\n \n-You will recieve a number.\n+You will receive a number.' });
  const linkFix = makeFile('docs/getting-started.md', {
    additions: 1,
    deletions: 1,
    patch: '@@ -30,1 +30,1 @@\n-Read the [style guide](./styleguide.md).\n+Read the [style guide](./style.md).',
  });
  const typoPatch = '@@ -3,2 +3,2 @@\n-// Retrun the parsed value.\n+// Return the parsed value.\n export function parse() {}';
  const commentTypo = makeFile('src/parse.ts', { additions: 1, deletions: 1, patch: typoPatch });
  const signal = (files: PrFile[]) => analyzeScope(files).docsOnly;

  it('is true for a README typo fix and a docs link fix, with no evidence to list', () => {
    assert.deepEqual(signal([readmeFix]), { docsOnly: true, basis: 'docs', typoOnly: true, message: 'Only changes documentation (1 file)', evidence: [] });
    assert.deepEqual(signal([readmeFix, linkFix]).message, 'Only changes documentation (2 files)');
  });

  it('is true for docs plus typo fixes in source comments, naming each fixed line', () => {
    assert.deepEqual(signal([readmeFix, commentTypo]), {
      docsOnly: true,
      basis: 'typo',
      typoOnly: true,
      message: 'Only changes documentation and fixes typos in comments or strings',
      evidence: [{ note: 'typo fixed in a comment or string', file: 'src/parse.ts', line: 3 }],
    });
  });

  it('says typo-only only when every prose document change is a small word fix too', () => {
    // A link target changed, not a word: docs-only, not typo-only.
    assert.deepEqual([signal([linkFix]).docsOnly, signal([linkFix]).typoOnly], [true, false]);
    assert.equal(signal([readmeFix, linkFix]).typoOnly, false);
    const rewrite = makeFile('README.md', { additions: 2, deletions: 1, patch: '@@ -1,1 +1,2 @@\n-quickparse parses durations.\n+quickparse parses durations, dates\n+and much more.' });
    assert.deepEqual([signal([rewrite]).docsOnly, signal([rewrite]).typoOnly], [true, false]);
    assert.equal(signal([{ ...readmeFix, status: 'added' }]).typoOnly, false);
    assert.equal(signal([makeFile('README.md', { additions: 1, deletions: 1 })]).typoOnly, false);
    assert.equal(signal([readmeFix, commentTypo]).typoOnly, true);
    // Not docs-only, so never typo-only, whatever the files hold.
    assert.equal(signal([readmeFix, makeFile('src/a.test.ts', { patch: typoPatch })]).typoOnly, undefined);
  });

  it('is false for a docs change plus a lockfile, with or without its manifest', () => {
    assert.deepEqual(signal([readmeFix, makeFile('package-lock.json')]).message, 'Has unrelated churn');
    const withManifest = signal([readmeFix, makeFile('package.json', { patch: '@@ -2,1 +2,1 @@\n-  "version": "1.0.0"\n+  "version": "1.0.1"' }), makeFile('package-lock.json')]);
    assert.deepEqual([withManifest.docsOnly, withManifest.evidence], [false, [{ note: 'language not recognised', file: 'package.json' }]]);
  });

  it('is false when the PR also changes tests, even a typo in a test', () => {
    const testTypo = makeFile('test/parse.test.ts', { patch: '@@ -1,1 +1,1 @@\n-// recieve\n+// receive' });
    assert.deepEqual(signal([readmeFix, testTypo]), {
      docsOnly: false,
      message: 'Changes tests',
      evidence: [{ note: 'test file changed', file: 'test/parse.test.ts' }],
    });
  });

  describe('a typo fix with the matching test update', () => {
    // The eval's ft-error-message-typo: a template literal deep in a file and a regex in the test.
    const message = makeFile('src/errors.ts', {
      patch: '@@ -5,2 +5,2 @@\n \n-  return new RangeError(`Unknwon unit: ${unit}`);\n+  return new RangeError(`Unknown unit: ${unit}`);',
    });
    const testPatch = (after: string, before = "  assert.throws(() => parseStrict('5q'), /Unknwon unit/);") => `@@ -8,2 +8,2 @@\n \n-${before}\n+${after}`;
    const test = (after: string, before?: string) => makeFile('test/errors.test.ts', { patch: testPatch(after, before) });
    const matching = test("  assert.throws(() => parseStrict('5q'), /Unknown unit/);");

    it('counts as a typo fix, naming the fixed and the updated lines', () => {
      assert.deepEqual(signal([message, matching]), {
        docsOnly: true,
        basis: 'typo',
        typoOnly: true,
        message: 'Only fixes typos in comments or strings, and the tests that check the same text',
        evidence: [
          { note: 'typo fixed in a comment or string', file: 'src/errors.ts', line: 6 },
          { note: 'test updated for the same typo fix', file: 'test/errors.test.ts', line: 9 },
        ],
      });
    });

    it('does not count when the test also changes another literal or an input, removes an assertion or fixes the word differently', () => {
      const beyond = (files: PrFile[]) => [signal(files).docsOnly, signal(files).message, signal(files).evidence.map((e) => e.note)];
      const otherLiteral = test("  assert.throws(() => parseStrict('5x'), /Unknown unit/);");
      assert.deepEqual(beyond([message, otherLiteral]), [false, 'Changes tests beyond the same typo fix', ['not a small fix inside a comment or string']]);
      const removed = makeFile('test/errors.test.ts', {
        patch: "@@ -8,3 +8,2 @@\n \n-  assert.throws(() => parseStrict('5q'), /Unknwon unit/);\n-  assert.throws(() => parseStrict('5z'), /Unknwon unit/);\n+  assert.throws(() => parseStrict('5q'), /Unknown unit/);",
      });
      assert.deepEqual(beyond([message, removed]), [false, 'Changes tests beyond the same typo fix', ['lines added or removed']]);
      const input = test("  assert.ok(isWord('Unknown'));", "  assert.ok(isWord('Unknwon'));");
      assert.deepEqual(beyond([message, input]), [false, 'Changes tests beyond the same typo fix', ['the same word fix in other text than in the code']]);
      const different = test("  assert.throws(() => parseStrict('5q'), /Unkown unit/);");
      assert.deepEqual(beyond([message, different]), [false, 'Changes tests beyond the same typo fix', ['not the same word fix as in the code']]);
      assert.deepEqual(beyond([message, matching, makeFile('test/new.test.ts', { status: 'added', patch: '@@ -0,0 +1,1 @@\n+test();' })]), [
        false,
        'Changes tests beyond the same typo fix',
        ['test file added'],
      ]);
    });

    it('does not count when the code change is more than the typo, or when only docs change', () => {
      const code = makeFile('src/errors.ts', { patch: '@@ -5,1 +5,1 @@\n-  return new RangeError(`Unknwon unit: ${unit}`);\n+  return new TypeError(`Unknown unit: ${unit}`);' });
      assert.equal(signal([code, matching]).docsOnly, false);
      assert.deepEqual([signal([readmeFix, matching]).docsOnly, signal([readmeFix, matching]).message], [false, 'Changes tests']);
    });
  });

  it('is false for a code change, a file of an unknown language, a renamed file and a vendored file', () => {
    const code = makeFile('src/parse.ts', { patch: '@@ -1,1 +1,1 @@\n-return a;\n+return b;' });
    assert.equal(signal([readmeFix, code]).docsOnly, false);
    assert.deepEqual(signal([makeFile('lib/a.rb', { patch: '@@ -1,1 +1,1 @@\n-# recieve\n+# receive' })]).evidence, [{ note: 'language not recognised', file: 'lib/a.rb' }]);
    assert.equal(signal([{ ...commentTypo, status: 'renamed', previousPath: 'src/old.ts' }]).docsOnly, false);
    assert.deepEqual(signal([makeFile('vendor/x/a.go', { patch: typoPatch })]).evidence, [{ note: 'vendored file changed', file: 'vendor/x/a.go' }]);
  });

  it('checks code under docs/ and files named like docs (notice.ts) as source, not as documentation', () => {
    const logic = '@@ -1,1 +1,1 @@\n-if (isAdmin(u)) return deny();\n+if (isAdmin(u)) return allow();';
    for (const path of ['internal/docs/server.go', 'docs/conf.py', 'src/notice.ts', 'app/authors.py']) {
      const result = signal([makeFile(path, { patch: logic })]);
      assert.deepEqual([result.docsOnly, result.evidence], [false, [{ note: 'not a small fix inside a comment or string', file: path }]], path);
    }
    const confTypo = makeFile('docs/conf.py', { patch: '@@ -3,1 +3,1 @@\n-# Teh theme.\n+# The theme.' });
    assert.deepEqual([signal([confTypo]).basis, signal([confTypo, readmeFix]).message], ['typo', 'Only changes documentation and fixes typos in comments or strings']);
    assert.deepEqual(signal([makeFile('NOTICE', { patch: '@@ -1,1 +1,1 @@\n-Copyrigth\n+Copyright' })]).basis, 'docs');
  });

  it('is false with formatting churn or a large diff, and for an empty PR', () => {
    assert.equal(signal([readmeFix, makeFile('src/a.ts', { patch: patches.reindent })]).docsOnly, false);
    assert.equal(signal([makeFile('docs/big.md', { additions: 2000 })]).docsOnly, false);
    assert.deepEqual(signal([]), { docsOnly: false, message: 'No files changed', evidence: [] });
  });
});
