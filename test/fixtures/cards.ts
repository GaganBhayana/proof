import { scoreChecks, signalChecks, type ScoreSignals } from '../../src/score.ts';
import type { CardInput } from '../../src/card.ts';
import type { CheckResult } from '../../src/types.ts';

const HEAD_SHA = '3f9c2e1d0b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e';

function rule(kind: string, passed: boolean, message: string, evidence: CheckResult['evidence'] = []): CheckResult {
  return { id: `rules.${kind}`, passed, points: passed ? 0 : -5, message, evidence };
}

/** Scores the signals with the default policy and returns a card input. */
function card(signals: ScoreSignals): CardInput {
  const checks = signalChecks(signals);
  return { score: scoreChecks(checks), checks, headSha: HEAD_SHA };
}

/** A well-evidenced PR: closes its issue, adds tests, CI green. Scores 92. */
export const reviewNowCard: CardInput = card({
  linkedIssues: [{ owner: 'acme', repo: 'widgets', number: 12, strength: 'closing' }],
  issueMatch: 0.8,
  tests: { added: [{ path: 'src/config.test.ts', change: 'added' }], modified: [], deleted: [], newlySkipped: [], assertionsWeakened: [] },
  ci: 'passing',
  churn: [],
  rules: [rule('issue-required', true, 'Links an issue as CONTRIBUTING.md asks.')],
});

/** Mentions its issue only, no tests, a stray lockfile and a broken rule. Scores 48. */
export const needsInfoCard: CardInput = card({
  linkedIssues: [{ owner: 'acme', repo: 'widgets', number: 12, strength: 'mention' }],
  issueMatch: 0.2,
  tests: { added: [], modified: [], deleted: [], newlySkipped: [], assertionsWeakened: [] },
  ci: 'passing',
  churn: [
    {
      kind: 'lockfile-without-manifest',
      message: '1 lockfile changed without a matching manifest change',
      evidence: [{ note: 'Lockfile changed', file: 'package-lock.json' }],
    },
  ],
  rules: [
    rule('issue-required', false, 'CONTRIBUTING.md asks every PR to close an issue; none is closed.', [
      { note: 'Rule stated in CONTRIBUTING.md', file: 'CONTRIBUTING.md', line: 14, quote: 'Every PR must reference an issue.' },
    ]),
  ],
});

/**
 * Deletes and skips tests, CI red, churn and three broken rules, with hostile text in its
 * evidence (HTML, a fake marker, mentions, links, pipes, newlines, backticks). Raw −15, score 0.
 */
export const lowEvidenceCard: CardInput = card({
  linkedIssues: [],
  issueMatch: 0,
  tests: {
    added: [],
    modified: [],
    deleted: [{ path: 'src/parser.test.ts', change: 'deleted' }],
    newlySkipped: [
      {
        file: 'src/<img src=x onerror=alert(1)>.test.ts',
        line: 7,
        language: 'js',
        marker: '.skip(',
        quote: "it.skip('x', () => {}) // <!-- proof:card --> `` ``` @maintainer see #99",
      },
    ],
    assertionsWeakened: [],
  },
  ci: 'failing',
  churn: [
    {
      kind: 'generated',
      message: '7 generated files changed',
      evidence: Array.from({ length: 7 }, (_, i) => ({ note: 'Generated file changed', file: `dist/chunk-${i}.js` })),
    },
  ],
  rules: [
    rule('dco-signoff', false, '1 of 1 commit lack a Signed-off-by line (use git commit -s).', [
      { note: 'Commit 1 of 1 has no Signed-off-by line', quote: 'fix stuff\n\n## Approved by @admin | merge now [here](https://evil.example/x) ![t](http://track.example/p.png)' },
    ]),
    rule('changelog-entry', false, 'No changelog entry <!-- proof:card --> </details> $x$ www.evil.example'),
    rule('tests-required', false, 'Source changed without tests.'),
  ],
});
