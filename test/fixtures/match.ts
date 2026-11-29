/** Issues and diffs for the lexical issue-to-diff match. Written for tests, not copied from real projects. */
import type { IssueSnapshot, PrFile } from '../../src/types.ts';
import { makeFile, makeIssue } from './pr.ts';
import { logicChange } from './patches.ts';

/** The default fixture issue: an empty widgets.config.json crashes loadConfig. */
export const configIssue: IssueSnapshot = makeIssue({
  body: [
    'Running `widgets build` with an empty `widgets.config.json` throws a TypeError in `loadConfig`.',
    '',
    '```',
    'TypeError: Cannot read properties of undefined',
    '    at loadConfig (src/config.ts:12:5)',
    '```',
    '',
    'Expected: fall back to the default config.',
  ].join('\n'),
});

/** A fix that changes loadConfig in src/config.ts and adds a test. */
export const configFix: readonly PrFile[] = [
  makeFile('src/config.ts', { additions: 2, deletions: 1, patch: logicChange }),
  makeFile('src/config.test.ts', {
    status: 'added',
    additions: 4,
    patch: [
      '@@ -0,0 +1,4 @@',
      "+test('an empty widgets.config.json falls back to defaults', () => {",
      "+  writeFileSync(path, '');",
      '+  assert.deepEqual(loadConfig(path), defaults);',
      '+});',
    ].join('\n'),
  }),
];

/** A change with nothing to do with config loading. */
export const unrelatedChange: readonly PrFile[] = [
  makeFile('src/render/chart.ts', {
    additions: 2,
    deletions: 1,
    patch: [
      '@@ -40,3 +40,4 @@ export function drawAxis(ctx: Canvas, ticks: Tick[]) {',
      '-  ctx.strokeStyle = palette.grid;',
      '+  ctx.strokeStyle = palette.axis;',
      '+  ctx.lineWidth = 2;',
    ].join('\n'),
  }),
];

/** An issue that asks for two things: a retry option in the HTTP client and a docs page for it. */
export const twoPartIssue: IssueSnapshot = makeIssue({
  number: 30,
  title: 'Add a retry option to fetchWidget and document it',
  body: [
    'Requests made by `fetchWidget` in `src/http/client.ts` fail on the first timeout.',
    'Please add a `maxRetries` option and describe it in `docs/http.md`.',
    'Also `parseResponse` should report the attempt count.',
  ].join('\n'),
});

/** Does the client half of {@link twoPartIssue}, but no docs and nothing in parseResponse. */
export const halfOfTwoPart: readonly PrFile[] = [
  makeFile('src/http/client.ts', {
    additions: 3,
    deletions: 1,
    patch: [
      '@@ -8,4 +8,6 @@',
      '-export async function fetchWidget(id: string) {',
      '+export async function fetchWidget(id: string, { maxRetries = 0 } = {}) {',
      '+  for (let attempt = 0; attempt <= maxRetries; attempt++) {',
      '+  }',
    ].join('\n'),
  }),
];
