# Run PRoof as a GitHub Action

PRoof can run inside your repository's own workflow instead of as a GitHub App. The action
reads the event that started the job, triages the PR through the GitHub API with the job's
`GITHUB_TOKEN`, and posts the same evidence card, priority labels and neutral check run as the App.

The action never checks out or runs the PR's code: it only reads the PR, its files, commits,
linked issues, checks and your `CONTRIBUTING.md`, PR template, `.gitignore` and `.proof.yml`
through the API (`.proof.yml` and the rule files at the base commit).

## Workflow

Save as `.github/workflows/proof.yml`:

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

Pin a commit SHA instead of `main` once PRoof publishes releases.

With the plain `pull_request` event the action also works, but on PRs from forks GitHub gives the
job a read-only token, so posting the card fails and the step exits 1.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token for the GitHub API. It needs the permissions in the workflow above: `contents`, `statuses` read (CI status of the head commit) and `pull-requests`, `issues`, `checks` write. Leave any of them out and the step fails with a 403. |
| `bot-login` | `github-actions[bot]` | The login the token comments as. PRoof finds its own card by this login, and comments by it never trigger a recheck. Set it when you pass a GitHub App or bot token. |
| `check-run` | `true` | Set to `false` to skip the neutral check run. |

## What happens on each event

- `pull_request` / `pull_request_target` with `opened`, `synchronize`, `reopened` or `edited` on an open PR: triage.
- `issue_comment` `created` on an open PR whose body has `/proof recheck` on its own line: triage, if the commenter has `write`, `maintain` or `admin` permission. Other commenters are refused silently.
- Anything else is ignored, and the step succeeds.

The step fails (exit code 1, an `::error::` line in the log) when the token is missing, the event
file is invalid, a collector or the `.proof.yml` fails, or posting the card, labels or check run
fails. Error lines hold only PRoof's own words, never text from the PR or API responses.

## Requirements

The action uses `actions/setup-node` to install Node 22 and runs `npm install` in the action's
folder (PRoof depends on forge-core, fetched from GitHub at a pinned tag).
