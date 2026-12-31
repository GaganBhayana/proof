# Quick start

PRoof is pre-alpha: it works today as a GitHub Action in your own workflow. A public GitHub App
listing is **Planned** (see the [launch checklist](PLAN.md#launch-checklist)). This page gets the
Action running on a repository in a few minutes; the full reference is
[Run PRoof as a GitHub Action](github-action.md).

## 1. Add the workflow

Save this as `.github/workflows/proof.yml` on your default branch (the same workflow as in the
[Action guide](github-action.md#workflow), which explains every line):

```yaml
name: proof
on:
  # pull_request_target gives the token write access on PRs from forks too.
  # It is safe here because the job does not check out the PR's code: do not add a checkout step.
  pull_request_target:
    types: [opened, synchronize, reopened, edited]
  issue_comment:
    types: [created]
permissions:
  contents: read
  pull-requests: write
  issues: write
  checks: write
  statuses: read
concurrency:
  group: proof-${{ github.event.pull_request.number || github.event.issue.number }}
  cancel-in-progress: false
jobs:
  triage:
    if: github.event_name != 'issue_comment' || github.event.issue.pull_request
    runs-on: ubuntu-latest
    steps:
      - uses: GaganBhayana/proof@main
```

No secret is needed: the job's own `GITHUB_TOKEN` is enough. PRoof never checks out or runs the
PR's code; it reads the PR and your rule files through the GitHub API.

## 2. Open a pull request

PRoof triages PRs from external authors only: by default GitHub's `CONTRIBUTOR`,
`FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER` and `NONE` associations. Your own PRs as owner, member or
collaborator are skipped, and so are bot accounts such as Dependabot unless you set
[`external.includeBots`](policy.md#external). Test it with a PR from another account, or change
[`external`](policy.md#external) for the trial.

On each triaged PR you get:

- **One evidence card**, a comment that PRoof updates in place on every run: the score, the
  priority, a breakdown of every point and tips on what would raise it.
- **One priority label**: `proof: review-now`, `proof: needs-info` or `proof: low-evidence`.
- **A neutral check run** that shows the same summary and never blocks a merge (turn it off with
  the `check-run: false` input).

PRoof triages again when the PR is opened, reopened, edited or gets new commits, and when someone
with write, maintain or admin permission comments `/proof recheck` on a line of its own.

## 3. Read the card

The score starts at 50 and adds or subtracts documented points for a linked issue, how well the
diff matches it, tests, CI, scope and your CONTRIBUTING rules. [How the PRoof score works](scoring.md)
lists every signal, weight and threshold. Whether the author used an AI tool is never scored; see
the [fairness FAQ](faq.md).

## 4. Tune it (optional)

Add a `.proof.yml` at the repository root to change weights, thresholds, labels or which checks
run. PRoof reads it from each PR's base commit, so a PR cannot change its own policy. Every option
and its default is in the [policy reference](policy.md).

```yaml
# .proof.yml
thresholds:
  review-now: 75
labels:
  review-now: "triage: ready"
```

An invalid file stops the run without posting anything: the step fails with `invalid .proof.yml`,
or `collector policy failed` when the file does not parse or is too large. Neither message names
the key, so check the file against the [policy reference](policy.md).

## 5. Add an AI summary (optional)

With your own model key, the card gets an informational summary of what the PR does. It never
changes the score. See [AI change summary](github-action.md#ai-change-summary-optional).

## Not built yet

- **Before/after reproduction** (running the repro from the linked issue on the base and head
  commits): **Planned (PR-018)**. The `reproduce` check gives no result yet, even when turned on.
- **Auto-close of low-evidence PRs**: **Planned (PR-031)**, and off unless a repository turns it on
  and confirms it.
- **A public GitHub App** to install instead of the workflow, and a demo repository with one PR per
  priority: **Planned** ([launch checklist](PLAN.md#launch-checklist),
  [demo repository plan](PLAN.md#demo-repository-plan)).
