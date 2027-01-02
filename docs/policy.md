# `.proof.yml` policy reference

A repository tunes PRoof with a `.proof.yml` file at its root. Every option is optional: an option
you leave out keeps its default, and with no file at all PRoof uses the defaults on this page
(`DEFAULT_POLICY` in [`src/policy.ts`](../src/policy.ts)). How the weights and thresholds turn into
a score is explained in [How the PRoof score works](scoring.md).

## How PRoof reads the file

The GitHub App and the GitHub Action both read the policy the same way:

- **From the base commit.** PRoof reads `.proof.yml` at the PR's base commit
  (`GET /repos/{owner}/{repo}/contents/.proof.yml?ref=<base sha>`, in
  [`src/collect/policy.ts`](../src/collect/policy.ts)), so a PR that edits `.proof.yml` is still
  checked against the version it started from, and cannot loosen its own triage.
- **Missing or empty file:** the defaults apply.
- **Size:** the file may be at most 64 KiB.
- **YAML subset:** the file is parsed with forge-core's YAML subset parser: block mappings and
  lists, one-line flow lists and mappings (`[a, b]`, `{ summary: false }`), quoted and plain
  scalars, block scalars and comments. Anchors, aliases, tags, merge keys, several documents,
  duplicate keys and tab indentation are rejected. `yes` and `no` are strings, not booleans:
  write `true` and `false`.
- **Strict options:** an unknown key is an error, so a typo never quietly falls back to a default.
  A value of the wrong type or out of range is an error too.
- **An invalid file stops the run.** PRoof posts no card, labels or check run rather than triage
  with a policy you did not mean. A file that does not parse (or is too large) is reported as
  `collector policy failed`, and a file that parses but breaks a rule below as `invalid .proof.yml`:
  the Action's step fails with that line in the log, and the App logs it for the delivery. Neither
  message quotes the file.

## Example

```yaml
# .proof.yml
checks:
  summary: false # no AI summary, even when a model is configured
weights:
  unrelatedChurn: -20
  testsRemovedOrSkipped: -40
thresholds:
  review-now: 75
labels:
  review-now: "triage: ready"
external:
  ignoreUsers:
    - release-helper
```

Everything not listed keeps its default: here `needs-info` still starts at 40 and the other labels
stay `proof: needs-info` and `proof: low-evidence`.

## checks

Turns each check on or off. A check that is off adds no result and no points, and its tips are not
shown. `match` off also means linked issues are not fetched, and `rules` off means CONTRIBUTING.md,
the PR template and `.gitignore` are not read. See [Checks](scoring.md#checks) for what each one
looks at.

| Key | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `checks.linked-issue` | `true` | `true` or `false` | Scores an issue the PR closes with a closing keyword. |
| `checks.match` | `true` | `true` or `false` | Scores how well the diff matches the linked issue. |
| `checks.scope` | `true` | `true` or `false` | Flags unrelated churn and gives the docs-only bonus. |
| `checks.tests` | `true` | `true` or `false` | Scores added or changed tests, and deleted, skipped or weakened ones. |
| `checks.rules` | `true` | `true` or `false` | Checks the project's own rules from CONTRIBUTING.md, the PR template and `.gitignore`. |
| `checks.ci` | `true` | `true` or `false` | Scores the CI state of the head commit. |
| `checks.reproduce` | `false` | `true` or `false` | **Planned (PR-018).** Before/after reproduction. Nothing runs a repro yet, so turning this on changes nothing today. |
| `checks.summary` | `true` | `true` or `false` | The informational AI summary. It only appears when whoever runs PRoof configures a model (see [the Action's `llm-*` inputs](github-action.md#ai-change-summary-optional)); `false` means no model call. A repository can turn it off but never pick the model or provider. |
| `checks.provenance` | `true` | `true` or `false` | The informational note naming coding agents in commit trailers. Worth 0 points either way. |

## weights

Points each signal adds to or removes from the starting score of 50. A bonus must be from 0 to
100 and a penalty from -100 to 0, so a weight can never flip the meaning of its signal; set it to 0
to ignore a signal. When each weight applies is in [Signals and weights](scoring.md#signals-and-weights).

| Key | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `weights.linkedIssue` | `10` | 0 to 100 (bonus) | The PR closes an issue with a closing keyword. |
| `weights.issueMatch` | `15` | 0 to 100 (bonus) | Most points for the issue/diff match, scaled by the 0 to 1 match. |
| `weights.testsAdded` | `10` | 0 to 100 (bonus) | Test files added or changed. |
| `weights.testsRemovedOrSkipped` | `-30` | -100 to 0 (penalty) | Tests deleted or newly skipped, or assertions weakened. |
| `weights.ciPassing` | `10` | 0 to 100 (bonus) | CI passes on the head commit. |
| `weights.ciFailing` | `-10` | -100 to 0 (penalty) | CI fails on the head commit. |
| `weights.ruleViolation` | `-5` | -100 to 0 (penalty) | Each broken project rule. |
| `weights.buildOutput` | `-15` | -100 to 0 (penalty) | Committed build output, in place of `ruleViolation` for that rule. |
| `weights.rulesTotalMin` | `-20` | -100 to 0 (penalty) | Floor for the total of all rule results. |
| `weights.unrelatedChurn` | `-20` | -100 to 0 (penalty) | Unrelated churn (lockfiles, formatting, generated files, a very large diff). |
| `weights.reproVerified` | `20` | 0 to 100 (bonus) | **Planned (PR-018).** The repro fails before the change and passes after. |
| `weights.docsOnly` | `15` | 0 to 100 (bonus) | A docs-only or typo-fix PR. |

## thresholds

The lowest score for each priority above `low-evidence`. A score below `thresholds.needs-info` is
`low-evidence`. Scores are whole numbers, so with the defaults `needs-info` covers 40 to 69.

| Key | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `thresholds.review-now` | `70` | 0 to 100, and greater than `thresholds.needs-info` | Lowest score for `review-now`. |
| `thresholds.needs-info` | `40` | 0 to 100 | Lowest score for `needs-info`. |

## labels

The label PRoof puts on a PR for each priority. On every run it adds the label for the new
priority, then removes the labels of the other priorities, both the names set here and the default
`proof: …` names (so renaming a label cleans up the old one). Labels are compared ignoring case,
and labels PRoof does not own are never touched.

| Key | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `labels.review-now` | `"proof: review-now"` | 1 to 50 characters, no control characters, not `.` or `..` | Label for `review-now`. |
| `labels.needs-info` | `"proof: needs-info"` | 1 to 50 characters, no control characters, not `.` or `..` | Label for `needs-info`. |
| `labels.low-evidence` | `"proof: low-evidence"` | 1 to 50 characters, no control characters, not `.` or `..` | Label for `low-evidence`. |

Spaces around a name are trimmed, and the three names must differ, ignoring case (GitHub label
names ignore case). Quote a name that contains `: `, as in the defaults.

## external

Which authors count as external. PRoof triages only their PRs; a PR by anyone else is skipped with
no card, labels or check run. A bot is skipped first unless `includeBots` is true, then the
`ignoreUsers`, then the author must have one of the `associations`.

| Key | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `external.associations` | `[CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR, FIRST_TIMER, NONE]` | A list of 1 to 7 of `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`, `NONE`; repeats are dropped | GitHub's `author_association` values that are triaged. |
| `external.includeBots` | `false` | `true` or `false` | Whether bot accounts (account type `Bot`, or a login ending in `[bot]`) are triaged. |
| `external.ignoreUsers` | `[]` | A list of 0 to 200 GitHub logins (a `[bot]` suffix is allowed); repeats are dropped | Logins that are never triaged, compared ignoring case. |

## autoClose

Auto-close is off unless both options are true: `enabled: true` without `confirm: true` is an error,
so closing PRs is never turned on by accident.

| Key | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `autoClose.enabled` | `false` | `true` or `false` | Close `low-evidence` PRs by external authors, with a short explanation. |
| `autoClose.confirm` | `false` | `true` or `false` | Must also be `true` when `enabled` is. |

When both are on, PRoof closes a PR after posting its card, labels and check run, and only when
all of these hold:

- the priority is `low-evidence` and the author counts as [`external`](#external);
- the PR was read in full: a PR with more files, commits or checks than PRoof reads is never closed;
- with the `ci` check on, no CI check on the head commit is still running, since pending CI adds no
  points yet;
- the PR's event history (up to 300 events) was read in full, nobody has ever reopened the PR, and
  it is not already closed. Once someone reopens a PR, PRoof never closes it again;
- this run's evidence card is on the PR: if posting the card failed, the PR stays open, since the
  close comment points to the card.

Before closing, PRoof posts one short comment: the score, the `needs-info` threshold it fell below,
that the evidence card lists what would help, and that a maintainer can reopen the PR. It quotes
nothing from the PR. The comment is posted once: if the close itself fails, a later run closes
without a second comment, and if the comment cannot be posted the PR stays open. The close is
retried only after a rate limit.

PRoof triages on `opened`, `synchronize`, `reopened` and `edited` and on `/proof recheck`, not when
CI finishes. A PR whose CI is still running is therefore closed, if at all, on a later run.

In the [GitHub Action](github-action.md), a `pull_request` or `pull_request_target` run counts its
own PRoof job, which is still running on the head commit, as pending CI. With the `ci` check on,
auto-close there acts only on a `/proof recheck` (whose run is not on the PR's head commit).
**Planned (PR-031a):** leaving PRoof's own job out of the CI state.
