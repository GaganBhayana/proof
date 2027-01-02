# How the PRoof score works

PRoof gives every PR it triages a score from 0 to 100 and one of three priorities. The score is a
plain sum of documented points: no model decides it, and the card's breakdown table lists every line
that went into it. The card's "What would raise this score" tips say which missing evidence is worth
how many points.

The numbers on this page are the defaults in `DEFAULT_POLICY` ([`src/policy.ts`](../src/policy.ts)).
A repository can change every weight, the thresholds and which checks run in `.proof.yml`; see the
[policy reference](policy.md). The scoring itself is in [`src/score.ts`](../src/score.ts).

## Fairness: AI authorship is never scored

- **No signal looks at who or what wrote the PR.** Points come only from evidence in the PR, its
  linked issue, its CI and the project's own rules. The author's GitHub association decides only
  whether a PR is triaged at all (see [`external`](policy.md#external)); nothing in the score uses
  it, or whether the author is new.
- **The provenance note has no weight.** The `provenance` check names known coding agents found in
  commit trailers (`Co-authored-by:`, `Generated-by:` and the like). It is informational: the score
  leaves out informational results whatever their points, so a PR scores the same with or without
  the note, and with the check on or off.
- **The AI summary never changes the score.** The `summary` check adds an informational card section
  written by a model; it has no points and no tip.
- **A low score is not a verdict on the author.** The `low-evidence` card says that PRoof found
  little evidence yet and lists what would help. PRoof does not close PRs unless a repository turns
  auto-close on and confirms it (see [`autoClose`](policy.md#autoclose)), and even then never
  one that someone has reopened.

## How a score is built

1. Every PR starts at 50.
2. Each check that is on adds results whose points come from the weights below.
3. Results of checks turned off in `.proof.yml`, and informational results, are left out.
4. All `rules.*` results are summed into one `rules` line, which is never lower than
   `weights.rulesTotalMin`.
5. The total is rounded to a whole number and kept within 0 to 100.
6. The priority comes from the thresholds.

## Priorities

| Priority | Score | Card summary |
| --- | --- | --- |
| `review-now` | 70 or more | The evidence supports reviewing this PR now. |
| `needs-info` | 40 to 69 | Some evidence is missing; the tips say what would help. |
| `low-evidence` | below 40 | Little evidence yet that the PR is ready. |

The thresholds are `thresholds.review-now` and `thresholds.needs-info` in the
[policy](policy.md#thresholds). Each priority also gets a label, set under
[`labels`](policy.md#labels).

## Signals and weights

Each weight is earned or lost at most once per PR, except `weights.ruleViolation`, which counts per
broken rule (within the `weights.rulesTotalMin` floor). The result id is the line the card shows in
its breakdown.

| Weight | Default | Result id | When it applies |
| --- | --- | --- | --- |
| `weights.linkedIssue` | +10 | `linked-issue` | The PR body links an issue with a closing keyword (`close`, `fix`, `resolve` and their forms, as in `Fixes #12`). A bare mention scores 0. |
| `weights.issueMatch` | +15 | `match` | The best match between a linked issue and the diff, from 0 to 1, times this weight. So a 60% match gives +9. |
| `weights.testsAdded` | +10 | `tests.added` | At least one test file is added or changed. |
| `weights.testsRemovedOrSkipped` | -30 | `tests.removed-or-skipped` | A test file is deleted, a new skip marker is added, or assertions are weakened (see [Checks](#checks)). |
| `weights.ciPassing` | +10 | `ci` | CI passes on the head commit. |
| `weights.ciFailing` | -10 | `ci` | CI fails on the head commit. |
| `weights.ruleViolation` | -5 | `rules.<rule>` | Each broken project rule. |
| `weights.buildOutput` | -15 | `rules.no-build-output` | Committed build output the project ignores or forbids. Replaces `ruleViolation` for that rule. |
| `weights.rulesTotalMin` | -20 | `rules` | The floor for the sum of all rule results, so many broken rules cannot sink a PR alone. |
| `weights.unrelatedChurn` | -20 | `scope.churn` | The diff has unrelated churn. |
| `weights.docsOnly` | +15 | `scope.docs-only` | The PR only changes docs or fixes typos. It stands in for the linked-issue and tests points such a PR cannot earn. |
| `weights.reproVerified` | +20 | `reproduce` | **Planned (PR-018).** The repro from the linked issue fails on the base commit and passes on the head commit. |

These defaults were chosen against the labelled eval set (`npm run eval`); the measurements behind
them are in the plan: [the re-tune](PLAN.md#default-weights-re-tuned-pr-027-18-dec-2026) and
[the churn weight](PLAN.md#unrelated-churn-weight-decided-pr-029-1-jan-2027).

## Checks

| Check | On by default | Results | What it looks at |
| --- | --- | --- | --- |
| `linked-issue` | yes | `linked-issue` | Issue links in the PR title and body: `#n` references, `owner/repo#n` and issue URLs. Only a link with a closing keyword in the body earns points, as only those close the issue on GitHub. |
| `match` | yes | `match` | Identifiers, file paths and words in the linked issues (at most 5 are fetched, closing links first, from the PR's own repository) against the files and identifiers the diff touches. No result when no issue was fetched. |
| `scope` | yes | `scope.churn`, `scope.docs-only` | Unrelated churn: a lockfile changed without its manifest, files with whitespace-only changes, changed generated files, or a diff over 1,000 reviewable lines (lockfile, generated and vendored lines not counted) or 50 files. The docs-only result appears only for a PR whose every changed file is a prose document (Markdown, reStructuredText, plain text, README and the like), or whose other changes only fix typos in comments, docstrings or strings, with test changes allowed only when they repeat the same word fixes. Never with churn. |
| `tests` | yes | `tests.added`, `tests.removed-or-skipped` | Test files added, changed or deleted; new skip markers (`.skip(`, `xit(`, `@pytest.mark.skip`, `t.Skip(`, `@Disabled` and others). In a PR that links an issue and changes no source outside tests, also assertions removed, loosened (for example `toEqual` to `toBeDefined`) or given new expected values. |
| `rules` | yes | `rules.<rule>`, shown as one `rules` line | Rules read from CONTRIBUTING.md and the PR template at the base commit: `issue-required`, `tests-required`, `dco-signoff`, `changelog-entry`, `no-build-output` (also from the root `.gitignore`) and template sections left as placeholders (`template-sections`). An exemption stated next to a rule ("typo fixes don't need an issue") is honoured for docs-only and typo-fix PRs. `single-topic` is recognised but cannot be checked from the PR, so it gives no result. |
| `ci` | yes | `ci` | Check runs and statuses of the head commit. Any failure, time-out, cancellation or required action fails; otherwise anything still running is pending; otherwise at least one success passes. Pending or no CI scores 0. |
| `reproduce` | no | `reproduce` | **Planned (PR-018).** The before/after verdict exists (`src/reproduce/verdict.ts`), but nothing runs a repro yet, so no PR gets this result, even with the check on. |
| `summary` | yes | an "AI summary" card section | Informational, never scored. Appears only when whoever runs PRoof configures a model. |
| `provenance` | yes | a `provenance` note | Informational, never scored: see [Fairness](#fairness-ai-authorship-is-never-scored). |

A check that is off adds no result, no points and no tips.

## Example

A PR that closes its issue (+10), matches it at 60% (+9), adds a test (+10) and passes CI (+10),
but also changes a lockfile without its manifest (-20):

| Line | Points |
| --- | --- |
| base | 50 |
| `linked-issue` | +10 |
| `match` | +9 |
| `tests.added` | +10 |
| `ci` | +10 |
| `scope.churn` | -20 |
| **score** | **69**, so `needs-info` |

Moving the lockfile change out of the PR would add the 20 points back, for 89 and `review-now`; the
card's tips say so.
