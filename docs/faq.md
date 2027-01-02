# Fairness FAQ

PRoof ranks pull requests so maintainers know which to review first. A ranking tool can easily turn
away the newcomers a project needs, so these are the questions contributors and maintainers ask
most, answered from what the code does today. The numbers behind each answer are in
[How the PRoof score works](scoring.md) and the [policy reference](policy.md).

## Does PRoof detect AI-written pull requests?

No. No signal looks at who or what wrote a PR; points come only from evidence in the PR, its linked
issue, its CI and the project's own rules. The `provenance` check notes coding agents named in
commit trailers (such as `Co-authored-by:`), but that note is informational and has no weight: a PR
scores the same with or without it. See
[Fairness: AI authorship is never scored](scoring.md#fairness-ai-authorship-is-never-scored).

A PR written with an AI tool that links its issue, adds tests and passes CI scores like any other.
One that deletes failing tests or rewrites unrelated code loses points for that, whoever wrote it.

## Will PRoof close my pull request?

Not unless the repository asks for it. By default PRoof posts a card, a label and a neutral check
run, and never closes a PR. A repository can set both `autoClose.enabled` and `autoClose.confirm`
to `true`; then a `low-evidence` PR by an external author is closed with a short comment that says
why, but only when PRoof read the whole PR, CI has finished, the card is posted and nobody has
reopened the PR before.
A maintainer can reopen it, and PRoof will not close it again (see [`autoClose`](policy.md#autoclose)).

## Does PRoof treat first-time contributors differently?

Not in the score. The author's GitHub association decides only whether a PR is triaged at all: by
default PRoof triages external authors and skips the repository's owners, members and
collaborators (see [`external`](policy.md#external)). Nothing in the score uses the association or
whether the author is new.

## I fixed a typo without opening an issue. Am I penalised?

Without an issue, a docs-only or typo-fix PR cannot earn the linked-issue points, and it has no
code to test, so PRoof gives it the `scope.docs-only` bonus instead. A CONTRIBUTING rule such as
"open an issue first" passes for such a PR, with the exemption quoted as evidence, when the
project exempts these fixes next to the rule: in the same section, within a few sentences of it
("typo fixes don't need an issue"). An exemption for typo fixes covers a PR that only fixes typos;
one for documentation changes covers a PR whose every changed file is a document. An exemption
written elsewhere in the file is not read as one. See `weights.docsOnly` in
[Signals and weights](scoring.md#signals-and-weights) and the `rules` row in [Checks](scoring.md#checks).

## How do you know the defaults are fair?

The default weights are measured against a labelled set of PRs in `eval/dataset.jsonl`, many of
them from first-time contributors. `npm run eval` triages every case offline and prints a launch
bar: false positives on first-time contributors (a newcomer's PR ranked lower than it should be)
must stay under 2%, and `review-now` precision above 80%. The measurements behind each change of
weights are in [the plan](PLAN.md#evaluation). The set is synthetic so far; real public PRs are
added over time.

A repository can change every weight in `.proof.yml`, and those changes are not measured by PRoof's
eval set.

## My pull request got `low-evidence`. What now?

The label means PRoof found little evidence yet, not that the PR is bad. The card's "What would
raise this score" tips list the missing evidence and its points, such as linking the issue with a
closing keyword (`Fixes #12`) or adding a test. Editing the PR description or pushing a commit
triages it again. A maintainer with write, maintain or admin permission can also comment
`/proof recheck` on its own line.

## Can a pull request change the rules it is checked against?

No. PRoof reads `.proof.yml`, CONTRIBUTING.md, the PR template and `.gitignore` at the PR's base
commit, so a PR that edits them is still checked against the versions it started from.

## Does PRoof run my code?

No. It reads the PR, its files, commits, linked issues and CI results through the GitHub API.
Running a reproduction on the base and head commits is **Planned (PR-018)**, and will run only in a
sandbox that isolates the code.

## Is my pull request sent to an AI model?

Only if the maintainer who runs PRoof sets up a model key for the optional AI summary. The PR's
title, description, changed file paths and patches, each cut to a fixed size, are then sent as
fenced data to the model provider that maintainer chose. The summary is informational: it never
changes the score or the priority. A repository can turn it off with `checks: { summary: false }`.
See [AI change summary](github-action.md#ai-change-summary-optional).
