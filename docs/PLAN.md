# PRoof plan

**Don't guess whether a PR is slop. Check.**

PRoof is a GitHub App and Action for maintainers. On every external pull request it gathers evidence (does the PR match its linked issue, do tests change, does CI pass, does it follow the project's own rules, can the bug be reproduced before and after) and posts one evidence card with a priority. It never closes PRs by default.

## Why

Maintainers estimate about a quarter of incoming PRs are low-quality AI submissions. Existing bots guess from surface signals and auto-close, which also drives away real newcomers. PRoof runs and checks instead, and shows its evidence.

## Users and jobs

| User | Job |
| --- | --- |
| Maintainer of a busy repo | See at a glance which PRs deserve review now |
| First-time human contributor | Get fast, fair, specific feedback on what's missing |
| Enterprise team lead | Triage agent-written PRs by evidence before human review |

## Functional requirements

MVP (launch 29 Jan 2027):

1. **Trigger:** `pull_request` opened, synchronize, reopened, edited; `/proof recheck` comment. `src/commands.ts` accepts the command only alone on a line (any case, trailing spaces allowed) outside code, quotes and HTML comments, and only from commenters with `admin`, `maintain` or `write` permission.
2. **Linked issue match:** extract linked issues (closing keywords, URLs, `#n`), fetch them, compare the issue's ask with the PR's diff and description (keyword overlap first, model summary second).
3. **Diff scope check:** files and areas touched versus what the description claims; flag unrelated churn (lockfiles, formatting-only files, generated code) and very large diffs.
4. **Tests signal:** did tests change or get added; were tests deleted or skipped (`.skip`, `@pytest.mark.skip`, `xit`); in a PR that links an issue and changes no source, were assertions removed, loosened or given new expected values.
5. **CONTRIBUTING rules:** parse CONTRIBUTING.md and the PR template into checkable rules (issue required, tests required, sign-off, changelog entry, no committed build output, single topic), plus rules in `.proof.yml`. Build output the root `.gitignore` ignores counts as a broken rule too. Exemptions stated next to a rule ("small typo fixes are welcome without an issue", "documentation changes do not require tests") are honoured.
6. **CI status:** read check runs and statuses for the head commit.
7. **Reproduction (opt-in):** if the issue contains a failing test or repro command and the repo opts in, run it on the base and head commits in a sandbox (the repo's own Actions runner by default) and record before/after. `src/extract/repro.ts` finds the commands (shell code fences and inline code under "Steps to reproduce") and failing test ids (pytest, Go, Jest, Vitest, JUnit, TAP); they are untrusted text and only ever run inside the sandbox.
8. **AI summary:** what the change actually does versus what the description says, with quoted lines as evidence; the PR text is always passed as untrusted data. `summarisePr` (`src/summarise/summary.ts`) puts the title, body and each patch in the user message as separate `asUntrustedData` blocks, cut to fixed sizes (300, 6,000 and 6,000 characters, 24,000 for all patches with their paths, 30 files; each path 300 and the list of other files 4,000), so the largest prompt fits the default ledger, and calls the model through a budget ledger ($0.20 and 40,000 tokens per PR by default; with the model's pricing a call whose worst case could pass the cap is refused before it is sent). The JSON answer `{ doesWhat, claimsVsReality, evidence: [{ file, line, quote }] }` is checked against a schema; a quote is kept only when it sits on one line of the named file's patch (raw, or neutralised as the model saw it), and its line number is taken from the diff, not the model; the model's line only picks between several matching lines. Repeats and quotes past 8 are left out, and only quotes not found are reported as dropped. A blank summary field is an invalid answer. The answer is read and validated by forge-core's `completeJson`: an answer that does not parse or validate (a blank summary field included) gets one repair turn by default (`maxRepairs`, 0–10), which quotes the bad answer back inside an `asUntrustedData` block and is charged to the same ledger; a repair the ledger cannot afford is a `budget` failure and is never sent (for the largest prompts the default ledger allows only the first call). The card shows it as an informational "AI summary" section, escaped like PR text, that never changes the score; `checks.summary: false` turns it off and no call is made. `runPipeline` takes an optional summariser and asks it once the checks have run; a failed, refused or throwing summary leaves the section out, is kept in the report and never stops the run. `createSummariser(config, { http })` (`src/summarise/setup.ts`) builds one from a forge-core provider config (`provider`, `model`, `apiKeyEnv`, optional `baseUrl`, `pricing`, `budget`), and `createProofApp` takes it as `summarise`. The config comes from whoever runs PRoof, never from a repository's `.proof.yml`, because it names the variable holding the key and the URL the key is sent to. Each run gets its own $0.20 ledger priced with the model's price; a config `budget` is a second cap shared by every PR for the life of the process. The App logs only the summary's status, reason, attempts and cost; a failed summary also reports the answers that came back and what they cost, since each was paid for. Each triage run (including `edited` events and `/proof recheck`) makes a new call, so the per-run cap is what bounds spend per event. Supplying a key to the GitHub Action is PR-019b.
9. **Priority:** `review-now`, `needs-info`, `low-evidence`, from a transparent, documented score; labels applied per policy.
10. **Evidence card:** one sticky comment, updated in place, plus an optional check run.
11. **Policy file `.proof.yml`:** thresholds, which checks run, label names, who is "external", optional auto-close (off by default, requires `confirm: true`). Auto-close (PR-031) is the last action, after the card, labels and check run. `planAutoClose` (`src/act/plan.ts`) is pure: it closes only a `low-evidence` PR by an external author, and never one the collector read in part (`PrSnapshot.truncated`), one whose CI is still pending while the `ci` check is on (its points are not in the score yet), one whose issue events (3 pages of 100) were read in part, one anyone has reopened, one already closed, or one whose comments do not hold this run's card as the card action wrote it (a failed card action never leads to a close, since the close comment points to the card). With auto-close off the action sends no request. Otherwise it reads the issue events and comments, posts a comment built only from PRoof's numbers and fixed text (first line `<!-- proof:auto-close -->`, found again only when written by the bot login), and closes with `PATCH /pulls/{n}`. The comment is posted before the close and only when PRoof's is not already there, so a PR is never closed without it and it is never posted twice; a failed post leaves the PR open. Posting and closing are retried only after a rate limit. A collector failure stops the pipeline before any action, so it never closes. In the GitHub Action a `pull_request` run sees its own PRoof job as pending CI, so with the `ci` check on it closes only on `/proof recheck` until PR-031a.
12. **Provenance note (informational):** `src/checks/provenance.ts` reads only the trailer block at the end of each commit message, by git's own rules (the subject is never a trailer; the last paragraph counts when every line is a trailer, or when it has `Signed-off-by:` and at least a quarter of its lines are trailers), and reports which known coding agents `Co-authored-by:`/`Co-developed-by:` identities or `Generated-by:`/`Assisted-by:` tool trailers name (a tool trailer that holds an e-mail address credits a person or bot and is matched like `Co-authored-by:`). Agents are matched by exact e-mail address or vendor-owned bot login, never by a first name, so a human called Claude or Devin is not reported. The agent list lives in that one file. The card shows the result under "Notes" with 0 points and no tip; the score ignores informational results whatever their points, and no note is shown when no agent is named. `checks.provenance: false` turns it off.

Later:

- AI provenance from Agent Trace records (commit trailers are read since PR-022, as an informational note).
- Contributor history across opted-in repos.
- "Explain this PR" questions the contributor answers before review.
- Triage of issues and security reports with the same evidence approach.
- Public anonymised dashboard of PR quality across installs.

## Non-functional requirements

| Area | Requirement |
| --- | --- |
| Fairness | Never judge "AI-written" alone. False positives on first-time human contributors under 2% on our labelled set |
| Security | PR code is untrusted: runs with no secrets, read-only token, no network by default. PR text is data, never instructions |
| Latency | Evidence card within 5 minutes for repos with CI under 10 minutes |
| Cost | Model spend per PR capped (default $0.20); maintainers can supply their own key |
| Privacy | Hosted app stores only metadata and card text; code is read through the API and not retained |
| Reliability | Idempotent on webhook redelivery; one card per PR |

## Architecture

```
GitHub webhook ──► forge-core app server ──► queue ──► PRoof pipeline
                                                       ├─ collectors (pr, files, issue, checks, contributing)
                                                       ├─ checks (scope, tests, rules, ci, match)
                                                       ├─ reproduce (optional, sandbox runner)
                                                       ├─ summarise (llm, budgeted, guarded)
                                                       └─ score → evidence card (sticky comment, labels, check run)
```

- Pure logic lives in `src/checks/`, `src/rules/`, `src/score/` and `src/card/`, with no I/O, so it is fully unit-tested offline.
- I/O lives in `src/collect/` and `src/act/`, built on forge-core's GitHub client. `src/collect/map.ts` turns raw REST responses into snapshots with no I/O and checks their shape first, since every string in them is untrusted; errors name the field, never its value. `src/act/plan.ts` likewise decides, with no I/O, which priority labels to add or remove and what the neutral check run says, so the actions only apply a plan.
- The collectors (`createGitHubCollectors`) read raw JSON with a small read-only reader on forge-core's HTTP client, errors and retry (`src/collect/github.ts`), because forge-core v0.1.0's `GitHubRest` has no generic GET and its PR type drops `labels`, `author_association` and `base.repo`. Requests run one at a time: the reader queues them, so the collectors the pipeline runs side by side (issues and rule sources) still do not overlap. Lists use `per_page=100` with page caps (files 30 pages, GitHub's 3,000-file limit; commits 3, GitHub's 250; check runs 10; combined status 3) and report truncated parts instead of looping. A first-time contributor is an author with at most one PR in the repository in any state, this one included, counted with one `search/issues` call (not retried, since search allows 30 requests a minute). Search can lag behind a new PR, so when it finds a single PR the number says whether it is this one or an earlier one. When search fails or is inconclusive, GitHub's `author_association` decides. Linked issues are read only in the PR's own repository; a missing one or a PR is skipped. CONTRIBUTING.md and the PR template are found by listing `.github/`, the root and `docs/` at the PR's base commit, and `.gitignore` from the root listing only (size-capped like the others), so a PR cannot rewrite the rules it is checked against. `.proof.yml` is read the same way, at the base commit (`readPolicyFile`, `src/collect/policy.ts`), capped at 64 KiB and parsed with forge-core's YAML subset parser (`forge-core/config`); a missing file means the default policy, and a parse error stops the run naming the line and column, never quoting the file.
- The actions (`createGitHubActions`, `src/act/actions.ts`) apply the `plan.ts` plans in order: the card as one sticky comment through forge-core's `upsertStickyComment` (only a comment by the app's own login counts, and an unchanged card sends nothing), then labels (the priority label is added before stale ones are removed, so a failure part way never leaves the PR without one), then the neutral check run, which can be turned off where the token cannot write checks. forge-core v0.1.0 has no calls to remove a label or create a check run, so a small writer (`src/act/github.ts`) does those two on the same request core as the reader; creating a check run is retried only after a rate limit, so it is never created twice.
- `src/handlers.ts` (`createEventHandler`) decides what a verified, parsed webhook delivery asks for: `pull_request` opened, synchronize, reopened or edited on an open PR, or a `/proof recheck` comment on an open PR by a non-bot with `admin`, `maintain` or `write` permission (read once with `readPermission`, not retried), runs the pipeline; everything else is ignored with a reason, and logs carry no payload text. The triage runner and permission lookup are injected. `src/app.ts` (`createProofApp`) is the GitHub App entry: forge-core's `createApp` (v0.2.0 and later) verifies signatures, parses deliveries and drops redeliveries, and each `pull_request` or `issue_comment` delivery gets its own event handler whose reader, writer and permission lookup use a token for the delivery's installation (`tokenSource` from forge-core's installation token cache). A delivery without an installation is ignored. A failed permission lookup, collector, policy or action is returned as an error naming only the stage, so forge-core logs it and forgets the delivery ID, and a redelivery runs again.
- `src/pipeline.ts` ties the layers together: it takes collectors and actions as interfaces, runs checks → score → card, and hands one report to every action in order, so the whole flow is tested with fakes. Linked issues fetched per PR are capped, because the links come from the untrusted PR body.
- forge-core is PRoof's one runtime dependency. It is not on npm, so `package.json` pins it as a Git dependency on a release tag (now `v0.3.0`) and npm builds its `dist/` through forge-core's `prepare` script. Moving to a new forge-core release means changing the tag there and in the offline setup in `CLAUDE.md`. PRoof uses forge-core's `Result` for step results (`StepResult<T>` is `Result<T, string>`). The card keeps its own escaping: besides what forge-core's `escapeText` does, it neutralises issue references and the card marker and cuts text to length.
- `src/action/` packages the same pipeline as a GitHub Action for repos that don't want the hosted app.

## Scoring model (v1, transparent)

The maintained reference for this model, with every check, weight and `.proof.yml` option, is [docs/scoring.md](scoring.md) and [docs/policy.md](policy.md); `src/docs.test.ts` keeps them in step with the code.

Start at 50. Add or subtract documented points: linked issue closed by the PR through a closing keyword such as `fixes #12` (+10; a bare mention scores 0), issue/diff match (+0 to +15), tests added (+10), tests deleted or skipped, or assertions weakened in a tests-only PR that links an issue (−30, once), CI passing (+10) or failing (−10), rules violated (−5 each, max −20; committed build output the project ignores or forbids costs −15 instead, inside the same cap), unrelated churn (−20), docs-only (+15: every changed file is docs, or the only other edits are typo fixes in comments, docstrings or prose strings, with test changes allowed only when they repeat the same word fixes; never with churn), repro passes after and fails before (+20; the reproduce check is off by default). `review-now` at 70+, `needs-info` at 40–69, `low-evidence` below 40. Weights live in one file and are overridable in `.proof.yml`. Being AI-assisted is never scored: the provenance note has no weight and is left out of the score.

## Evaluation

A labelled set of PRs (good, needs-info, low-quality) in `eval/dataset.jsonl` with expected priorities, one JSON object per line (`id`, `note`, `expected`, `pr`, `issues`, optional `contributing`, `prTemplate` and `gitignore`). It has 40 synthetic but realistic cases (24 from first-time contributors); real public PRs are added over time. `npm run eval` runs every check offline and prints accuracy, per-priority precision and recall, a confusion matrix, the false-positive rate on first-time contributors and a "Launch bar" pass/fail section as Markdown. A false positive there is a first-time contributor's PR ranked lower than its expected priority, the mistake that turns newcomers away. The launch bar: false positives under 2%, `review-now` precision above 80%, both strict.

### Launch-bar gap (40 cases, default weights, 12 Dec 2026)

The bar fails: first-time false positives 25.0% (6/24), `review-now` precision 76.5% (13/17), accuracy 55.0%. With 24 first-time cases, "under 2%" means none at all.

- **Newcomer false positives are all no-issue typo and docs fixes** (`qp-first-timer-typo`, `ft-readme-typo-no-issue`, `ft-docs-broken-link`, `ft-docstring-typo`, `ft-docs-example-fix`, `ft-error-message-typo`, scores 55–65). A perfect typo fix earns no linked-issue, match or test points, so it tops out near 60. In quickparse the "must link an issue" CONTRIBUTING rule also costs 5 points although the same file says typo fixes need no issue.
- **`review-now` false positives**: `qp-skips-test` (70), `go-fix-no-tests` (74), `qp-commits-dist` (81), `reg-weakens-assertions` (85).

Changes worth trying, measured offline against these 40 cases (one at a time unless noted; weights unchanged in this task):

| Change | First-time FP | `review-now` precision | Accuracy |
| --- | --- | --- | --- |
| Today | 6/24 | 13/17 | 55.0% |
| `thresholds.review-now` 70 → 60 | 3/24 | 16/26 | 50.0% |
| `testsRemovedOrSkipped` −20 → −30 | 6/24 | 13/16 | 55.0% |
| `ruleViolation` −5 → −10 | 6/24 | 13/16 | 62.5% |
| `unrelatedChurn` −10 → −20 | 6/24 | 13/17 | 62.5% |
| +15 for a PR whose files are all docs (new check) | 2/24 | 17/21 | 65.0% |
| docs +15, skip −30, rule −10, churn −20 together | 4/24 | 15/17 | 72.5% |

Lowering the threshold trades newcomer harm for much worse precision, so it is not the fix. Weights alone cannot reach the bar; the next steps are checks, not numbers:

1. A docs-only or typo-only signal that stands in for the linked-issue and tests points (the +15 row), covering one-word fixes in comments, docstrings and error strings (`ft-docstring-typo`, `ft-error-message-typo` stay false positives without it). Done in PR-023; see below.
2. Honour "typo fixes need no issue" exemptions when evaluating CONTRIBUTING rules, so a stricter `ruleViolation` does not hit typo fixes (why the combined row is worse for newcomers than docs +15 alone). Done in PR-024; see below.
3. Stricter `testsRemovedOrSkipped` and `ruleViolation`, which clear `qp-skips-test` and `go-fix-no-tests` without touching newcomers. Measured in PR-027: `testsRemovedOrSkipped` −30 is now the default; `ruleViolation` −10 turned out to cost a newcomer and stays −5; see below.
4. A signal for tests whose assertions change while no source changes in a PR that closes a bug (`reg-weakens-assertions`), kept apart from tests-only PRs that add cases (`ft-tests-only`). Done in PR-025; see below.
5. Committed build output (`qp-commits-dist`, 81) needs more than −20 churn to leave `review-now`; consider making a `generated` flag a CONTRIBUTING-style rule violation as well. Done in PR-026; see below.

### With the docs-only signal (PR-023, 14 Dec 2026)

`weights.docsOnly` (+15) is given when every changed file is a prose document (Markdown, MDX, reStructuredText, AsciiDoc, text, or `README`-style names with no extension), or when the only other edits replace whole words inside comments, docstrings or prose string literals (each word at most two edits away, at most three words a line, nothing else on the line changed), in a language the scanner reads (JavaScript and TypeScript, Python, Go, Java, Kotlin, C#, C and C++). Code under `docs/` and source files named like docs (`notice.ts`) go through the same typo check. Detection is lexical and fails closed: unknown languages, unclosed comments or strings, possible JavaScript regex literals, interpolated code and added or removed lines give no bonus, and so do tool directives (`//go:build`, `//go:embed`, cgo preambles, `eslint-disable`, `@ts-`, `# type:`, `noqa`, shebangs, `'use client'`/`'use strict'`), Python doctests, and strings that read as data rather than prose (code punctuation, command-line flags, SQL statements, shell commands). A hunk does not say whether it starts in code, so unless it starts at line 1 or at a Python docstring opened under a `def`/`class` line, it is also read from inside each multi-line string and block comment, and the changed words must be outside code under every reading that is lexically possible; a one-line template literal or Java text block deep in a file therefore gets no bonus. A PR that changes tests or has any churn never gets it. The `ft-docstring-typo` patch now has the three lines of trailing context Git always prints, so its docstring closes inside the hunk; without the signal it scores as before.

| Change | First-time FP | `review-now` precision | Accuracy |
| --- | --- | --- | --- |
| Before PR-023 (`docsOnly` 0) | 6/24 | 13/17 | 55.0% |
| `docsOnly` +10 | 4/24 | 15/19 | 60.0% |
| **`docsOnly` +15 (default)** | **1/24** | **18/22** | **67.5%** |
| `docsOnly` +20 | 1/24 | 18/24 | 67.5% |
| +15 with skip −30, rule −10, churn −20 | 4/24 | 15/17 | 72.5% |

`review-now` precision now passes the bar (81.8%); first-time false positives (4.2%) still fail. The one left is `ft-error-message-typo` (65): it updates the test that asserts the message, so it gets no docs-only bonus by design, and quickparse's "must link an issue" rule costs it 5 points although the same CONTRIBUTING exempts typo fixes; PR-024 (item 2) was expected to lift it to 70, but see below. +20 adds nothing for newcomers and moves `docs-link-spam` and `reg-docs-for-missing-feature` to `review-now`, so +15 stays the default. The stricter penalties still cost newcomers until PR-024 lands, which PR-027 re-measures.

### With CONTRIBUTING exemptions (PR-024, 15 Dec 2026)

An issue, tests or changelog rule (never sign-off) records `exempt: ['typo' | 'docs']` when a sentence in the same file and section, at most three sentences from one that states the rule (or that sentence itself), names typo or spelling fixes or documentation changes, names what the rule asks for, and lifts it: "without", "exempt", "does not apply", "needs no", a negated requirement ("don't need", "not required", "optional"), or an exception word followed by the typo or docs wording it excepts ("except typo fixes", "unless they only fix typos", "anything larger than a typo"; also "other than", "apart from", "excluding", "beyond"). The sentence is quoted as evidence. A nearby sentence about the same thing with "even", "too", "also", "still", "including", "regardless", "no exceptions", "without exception", "closed", "rejected", "ignored", "not … without" or "without … not" ("typo fixes without an issue will not be merged") cancels that exemption, and any other wording keeps the rule, so it fails closed. `evaluateRules` then passes a broken rule, at 0 points and quoting the exemption: a `typo` exemption only when the PR is docs-only and every change is a small word fix, prose documents included (`typoOnly`: same word rules as the code scanner, with inline code, link targets and reference links, URLs, addresses, paths, file names, command-line flags and HTML counting as code and fenced or indented code failing closed), so a rewritten README is not a typo fix; a `docs` exemption only when every changed file is a prose document, so a comment typo in source is not a documentation change.

| Change | Before PR-024 (first-time FP, `review-now` precision, accuracy) | With exemptions |
| --- | --- | --- |
| Default weights | 1/24, 18/22, 67.5% | 1/24, 18/22, 67.5% |
| `ruleViolation` −5 → −10 | 4/24, 15/18, 67.5% | 2/24, 17/20, 72.5% |
| docs +15, skip −30, rule −10, churn −20 together | 4/24, 15/17, 72.5% | 2/24, 17/19, 77.5% |

With default weights the report is byte-identical: `qp-first-timer-typo` and `ft-readme-typo-no-issue` now score 75 instead of 70 (the 5 points quickparse's issue rule took), but were already `review-now`. The gain is that stricter rule penalties no longer hit newcomers' typo fixes, which is what PR-027 needs. `ft-error-message-typo` stays at 65: it changes a test, so it is not docs-only, and the typo scanner fails closed on its test's regex literal and on its template literal deep in a file, so the exemption does not cover it. It remains the only first-time false positive with default weights; under stricter rule penalties `ft-docstring-typo` joins it, since that repository's CONTRIBUTING asks for regression tests with no typo exemption.

### With the weakened-assertion signal (PR-025, 16 Dec 2026)

`analyzeTests` reports `assertionsWeakened` only for a PR that links an issue (closing or mentioning) and changes no file `classifyPath` calls source, and only in JavaScript and TypeScript, Python and Go test files (`src/checks/assertions.ts`). Lines are read lexically, comments ignored, in each run of changed lines with no context between them. An added line identical to a removed one cancels it. A removed assertion whose added twin differs only in literals is `expectation-changed` when every changed literal is in the expected position: an argument of the assertion call (`assert.equal(…)`, `expect(…).toBe(…)`, `self.assertEqual(…)`, `assert.Equal(t, …)`), either side of a Python `assert` or a Go `if` comparison, or the value of a `want`/`expected` key (`want := …`, `expected = …`, `want: …` in a table row). A literal inside a nested call is an input, so `parseBytes('5kb')` → `'5KB'` is not flagged; neither is the actual inside Jest's `expect(…)` (`rows[0]` → `rows[1]`), nor a message: arguments from the message position on (`assert.equal(a, b, msg)`, `assertTrue(x, msg)`, `msg=`, `assert x == 1, msg`, testify's `msgAndArgs`) and Go `t.Errorf` text. Remaining lines pair in order, and a strong matcher (`toBe`, `toEqual`, `assert.equal`, `assertEqual`, `assert x == …`, `assert.Equal`, `require.Equal`) replaced by a weak one (`toBeDefined`, `toBeTruthy`, `not.toBeNull`, `assert.ok`, `assertIsNotNone`, bare `assert x`, `assert.NotNil`, `NoError`, `True`) is `loosened`. A removed assertion left over, commented out included, is `removed` unless an added assertion in the same file, or the same line in another test file, takes its place, so renaming, restructuring or moving a test is not a weakening; a weak assertion added elsewhere in the file in place of a removed strong one is still `loosened`. Positional Go table rows (`{1550, "1.6s"}`), Java and Ruby are not read. Each weakening is evidence on `tests.removed-or-skipped`, which still costs `testsRemovedOrSkipped` once however many tests were lost.

| Change | Before PR-025 (first-time FP, `review-now` precision, accuracy) | With weakened assertions |
| --- | --- | --- |
| Default weights | 1/24, 18/22, 67.5% | 1/24, 18/21, 67.5% |
| `testsRemovedOrSkipped` −20 → −30 | 1/24, 18/21, 67.5% | 1/24, 18/20, 67.5% |
| `ruleViolation` −5 → −10 | 2/24, 17/20, 72.5% | 2/24, 17/19, 72.5% |
| skip −30, rule −10, churn −20 together | 2/24, 17/19, 77.5% | 2/24, 17/18, 77.5% |

`reg-weakens-assertions` drops from 85 to 65 and leaves `review-now` for `needs-info`; no other case moves, and `ft-tests-only` stays `review-now`. Accuracy is unchanged because the case is labelled `low-evidence` (below 40), which −20 alone cannot reach; PR-027 decides whether a stricter weight should.

### With committed build output as a rule (PR-026, 17 Dec 2026)

`rules.no-build-output` (`src/rules/build-output.ts`) breaks when the PR adds or changes files the scope check calls `generated` (under `dist/`, `build/`, `generated/`, minified bundles, source maps and the like) that the root `.gitignore` at the base commit ignores, or that a CONTRIBUTING sentence forbids ("do not commit the `dist/` folder", "never commit generated files"; a sentence naming directories covers only those, one naming build output in general covers all of it). The `.gitignore` counts only for paths the base commit does not track (added, renamed or copied), since Git never ignores a tracked file; a CONTRIBUTING sentence covers changes to tracked build output too. Wording that asks for build output ("don't forget to commit the generated files", "never hesitate to include `dist/`") or forbids something else in a separate instruction ("do not commit secrets, and always commit the generated files") states no rule. Removed build output never counts. Evidence quotes the ignore line (cut to 120 characters) or the sentence, then lists at most five files. The `.gitignore` matcher (`src/rules/gitignore.ts`) follows Git's rules (comments, escapes, `!`, trailing `/`, anchoring, `*`, `?`, `[...]`, `**`; the last match wins, and a file under an ignored directory stays ignored) and fails closed beyond them: a file or directory that any `!` line names counts as kept, and long lines, POSIX classes and paths of more than 64 segments ignore nothing; trailing tabs are kept, a byte order mark is skipped and an unclosed `[` matches nothing, as in Git. Each pattern is matched once per path (patterns × segments), and one PR shares a budget of 2,000,000 glob steps, after which files count as not ignored, so a hostile ignore file stays under a second. Nested `.gitignore` files are not read. With only a `.gitignore` the rule reports nothing unless it breaks, so most cards do not grow a line; it is never exempt for typo or docs PRs. The churn penalty still applies.

At the rule weight of −5 `qp-commits-dist` only drops from 81 to 76, so it gets its own penalty, `weights.buildOutput` (−15 by default, overridable, inside the −20 rules cap): ignored build output is a near-certain mistake, unlike a missed changelog line. The dataset's quickparse case now has the `.gitignore` such a repository would have (`node_modules/`, `coverage/`, `dist/`, `*.tsbuildinfo`, `.env`), and its `dist/` files are `added`, since that ignore file means the base commit cannot track them.

| Change | First-time FP | `review-now` precision | Accuracy |
| --- | --- | --- | --- |
| Before PR-026 | 1/24 | 18/21 | 67.5% |
| `buildOutput` −5 (same as a rule) | 1/24 | 18/21 | 67.5% |
| `buildOutput` −10 | 1/24 | 18/21 | 67.5% |
| **`buildOutput` −15 (default)** | **1/24** | **18/20** | **70.0%** |
| `buildOutput` −20 | 1/24 | 18/20 | 70.0% |
| `buildOutput` −5 with churn −20 | 1/24 | 18/20 | 77.5% |
| −15 with skip −30, rule −10, churn −20 | 2/24 | 17/17 | 80.0% |

`qp-commits-dist` scores 66 and moves from `review-now` to `needs-info`, its label; no other case moves. `review-now` precision rises to 90.0%. The one first-time false positive left with default weights is still `ft-error-message-typo`; PR-027 picks the final weights.

### Default weights re-tuned (PR-027, 18 Dec 2026)

With all four checks from the gap list in place, a throwaway script ran the eval for every combination of `testsRemovedOrSkipped` −20, −25, −30, −35, −40, `ruleViolation` −5, −10, `docsOnly` +10, +12, +15, +18, +20 and `unrelatedChurn` −10, −20 (5 × 2 × 5 × 2 = 100 runs, other weights at their defaults, dataset unchanged). None passes the launch bar: `ft-error-message-typo` is a first-time false positive in every one. The rows that matter (skip, rule, docs; churn −10 unless noted):

| Weights | First-time FP | `review-now` precision | Accuracy |
| --- | --- | --- | --- |
| Before PR-027: −20, −5, +15 | 1/24 | 18/20 | 70.0% |
| −25, −5, +15 | 1/24 | 18/19 | 70.0% |
| **−30, −5, +15 (default)** | **1/24** | **18/19** | **70.0%** |
| −30, −5, +10 | 2/24 | 17/18 | 67.5% |
| −30, −5, +18 | 1/24 | 18/19 | 70.0% |
| −30, −5, +20 | 1/24 | 18/21 | 70.0% |
| −20, −10, +15 | 2/24 | 17/18 | 75.0% |
| −30, −10, +15 | 2/24 | 17/17 | 77.5% |
| −30, −10, +20 | 1/24 | 18/20 | 80.0% |
| −40, −5, +15 (stricter than the task's −30) | 1/24 | 18/19 | 75.0% |
| −30, −5, +15 with churn −20 (outside the task's scope) | 1/24 | 18/19 | 77.5% |
| −30, rule 0, +15 (rules switched off) | 0/24 | 19/22 | 62.5% |

The new defaults change only `testsRemovedOrSkipped`, from −20 to −30:

- **Tests −30.** `qp-skips-test` drops from 70 to 60 and leaves `review-now`, so precision rises from 90.0% to 94.7%. The four other PRs that lose tests drop 10 points and stay `needs-info` (`qp-deletes-tests` 44, `ft-ai-deletes-failing-test` 49, `ft-ai-skips-failing-tests` 58, `reg-weakens-assertions` 55), so accuracy is unchanged. Every case in the set that loses tests is labelled `low-evidence`, so no newcomer is ranked lower. −25 measures the same but leaves `qp-skips-test` 5 points under the threshold. −40 would also bring `qp-deletes-tests` (34) and `ft-ai-deletes-failing-test` (39) to their `low-evidence` labels, but one skip marker would then outweigh a closing link, tests and green CI together, and the second gain rests on a one-point margin, so that would fit the weight to two cases; it is left as an override.
- **Rules stay −5.** At −10 `ft-docstring-typo` drops from 70 to 65 and becomes a first-time false positive: its repository asks for regression tests with no typo exemption, so PR-024 cannot lift the rule. −10 does clear `go-fix-no-tests` (74 → 69) and brings `qp-formatting-churn` and `reg-ai-large-refactor-no-issue` to `low-evidence`, but the task allows no new newcomer harm. Only `docsOnly` +20 makes up for it, and that lifts `docs-link-spam` (a first-timer's link spam) and `reg-docs-for-missing-feature` from 65 to exactly 70, into `review-now` although both are labelled `low-evidence`, and leaves `ft-docstring-typo` exactly on the threshold. Its higher accuracy comes from `needs-info`/`low-evidence` corrections, while the launch bar's own measures do not improve and precision falls to 90.0% with two `low-evidence` PRs ranked `review-now`.
- **Docs-only stays +15.** +10 loses `ft-docstring-typo` again (2/24), +18 moves no priority, and +20 is the row above.
- **Churn stays −10.** It was swept, but PR-027 only re-tunes the tests, rule and docs weights, so it is not adopted here. −20 adds 7.5 points of accuracy (`qp-lockfile-only`, `qp-formatting-churn` and `reg-ai-large-refactor-no-issue` reach `low-evidence`) without moving either launch-bar measure or any newcomer; it is worth its own decision. Decided in PR-029: −20; see below.

The launch bar still fails on first-time false positives (4.2%, 1/24); `review-now` precision passes at 94.7%. The case left is `ft-error-message-typo` (65: tests +10, CI +10, quickparse's issue rule −5). It updates the test that asserts the corrected message, so it is not docs-only and gets no +15, and the typo exemption from PR-024 covers only docs-only PRs, so the −5 stays. No candidate weight lifts it, and stricter rules lower it. Setting `ruleViolation` to 0 passes the bar on paper (0/24, 86.4%), but only because this one case lands exactly on 70; it makes every CONTRIBUTING rule worth nothing, drops accuracy to 62.5% and puts `qp-unrelated-diff` and `ft-ai-fix-with-reformat-churn` (both `needs-info`) in `review-now`, so it is not adopted. Clearing this case needs a check, not a weight: treat a typo fix whose only other change is the matching update to the test that asserts the same string as a typo fix (for the docs-only bonus and the typo exemption), which also needs the typo scanner to read the regex and template literals it now fails closed on. Done in PR-028; see below.

### Typo fix with its matching test update (PR-028, 25 Dec 2026)

A PR whose non-test files are prose documents or typo-only code edits may now also change test files, as long as each test change only repeats those fixes (`matchingTestEdit` in `src/checks/typo.ts`): every changed test line replaces one old line, only whole words change, each replacement is one the code side made (same old word, same new word, same case), and the changed words sit in a string literal, a JavaScript regular expression literal or a comment. In a string or regex the word must also stand in the same text as in the code: the word before it or the word after it (inside the same string, regex or comment) must be the same as on the code side, so a test input such as `isWord('recieve')` changed by a comment's fix is not taken for the same fix. Test strings need not read as prose, since the code side already showed the text is a sentence. A test line that also changes another literal, an input that only shares the fixed word, a removed or added test line (a dropped assertion), an added, renamed or removed test file, a word fixed differently, or test changes with no typo fix in code give no bonus. Such a PR counts as a typo fix for `weights.docsOnly` and for CONTRIBUTING `typo` exemptions; the card says "Only fixes typos in comments or strings, and the tests that check the same text" and lists the updated test lines. The matching is by word and one neighbour, not by whole string, so a test may still repeat the fix in a different sentence that shares a neighbouring word. The PR keeps its tests +10 for the changed test file, so `ft-error-message-typo` scores 85 (50, tests +10, CI +10, docs-only +15, issue rule exempt) rather than 75.

The scanner reads what it used to fail closed on:

- **Regular expression literals (JavaScript and TypeScript).** A `/` in code starts a regex after an operator, `(`, `[`, `,`, `;`, `{`, a keyword such as `return` or the `)` of `if (...)`, `while (...)`, `for (...)` or `with (...)` (found on the same line, brackets in strings not counted), and divides after a name (a keyword used as a property, `a.in`, included), a number, `]` or any other `)`; the body (escapes and `[...]` classes honoured, which must close on the line) is regex text, never prose, so a word changed inside a regex in source is still not a typo fix. A `/` at the start of a line, after `}`, after `++`/`--` or after a `)` whose `(` is on another line is still unreadable.
- **One-line template literals deep in a TypeScript file.** A hunk that does not start at line 1 is still read from inside each template and block comment, but in `.ts`, `.mts` and `.cts` a reading is ruled out when both sides then put two plain words side by side in code (`Unknwon unit`), which TypeScript never allows. Keywords and other words that may precede or follow a name (`return`, `as`, `of`, `declare`, `get`, about seventy in all) and decorators (`@Input name`) prove nothing, and neither does a line with a `/` in code (a regex may have been taken for division) or interpolated text, which is never read as code. `.js`, `.jsx` and `.tsx` may hold JSX, whose text puts words side by side, so there the template reading still stands and the change gets no bonus.

| Change (default weights unless noted) | First-time FP | `review-now` precision | Accuracy |
| --- | --- | --- | --- |
| Before PR-028 | 1/24 | 18/19 | 70.0% |
| **With PR-028 (default)** | **0/24** | **19/20** | **72.5%** |
| `docsOnly` +10 | 1/24 | 18/19 | 70.0% |
| `docsOnly` +20 | 0/24 | 19/22 | 72.5% |
| `ruleViolation` −10 | 1/24 | 18/18 | 80.0% |
| `ruleViolation` −10 with `docsOnly` +20 | 0/24 | 19/21 | 82.5% |
| `testsRemovedOrSkipped` −20 | 0/24 | 19/21 | 72.5% |
| `unrelatedChurn` −20 | 0/24 | 19/20 | 80.0% |

**The launch bar passes** with default weights: first-time false positives 0.0% (0/24, under 2%) and `review-now` precision 95.0% (19/20, above 80%). Only `ft-error-message-typo` moves (65 → 85, `needs-info` → `review-now`, its label). The one `review-now` false positive left is `go-fix-no-tests` (74, labelled `needs-info`, not a first-time contributor). The bar now rests on a single case per measure: with `docsOnly` +10 or `ruleViolation` −10, `ft-docstring-typo` becomes a first-time false positive again (see PR-027), so those stay overrides. `unrelatedChurn` −20 keeps the bar and adds 7.5 points of accuracy, as PR-027 found; it is left for PR-029's decision on churn.

### Unrelated-churn weight decided (PR-029, 1 Jan 2027)

With every check from PR-023 to PR-028 in place and the other weights at their defaults, a throwaway script ran the eval for `unrelatedChurn` 0, −5, −10, −15, −20, −25 and −30 (dataset unchanged), then for −10 and −20 against each candidate override from PR-027 and PR-028.

| `unrelatedChurn` | First-time FP | `review-now` precision | Accuracy | Launch bar |
| --- | --- | --- | --- | --- |
| 0 | 0/24 | 19/23 | 62.5% | pass |
| −5 | 0/24 | 19/22 | 65.0% | pass |
| Before PR-029: −10 | 0/24 | 19/20 | 72.5% | pass |
| −15 | 0/24 | 19/20 | 77.5% | pass |
| **−20 (default)** | **0/24** | **19/20** | **80.0%** | **pass** |
| −25 | 0/24 | 19/20 | 80.0% | pass |
| −30 | 0/24 | 19/20 | 80.0% | pass |

Seven cases have churn, and only they move:

| Case | First-time | Label | −10 | −15 | −20 | −25 | −30 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `qp-lockfile-only` | yes | `low-evidence` | 45 | 40 | **35** | 30 | 25 |
| `qp-formatting-churn` | yes | `low-evidence` | 40 | **35** | **30** | 25 | 20 |
| `ft-ai-unrelated-rewrite` | yes | `low-evidence` | **35** | **30** | **25** | 20 | 15 |
| `reg-ai-large-refactor-no-issue` | no | `low-evidence` | 40 | **35** | **30** | 25 | 20 |
| `go-large-refactor` | no | `needs-info` | **60** | **55** | **50** | 45 | 40 |
| `qp-commits-dist` | no | `needs-info` | **66** | **61** | **56** | 51 | 46 |
| `ft-ai-fix-with-reformat-churn` | yes | `needs-info` | **65** | **60** | **55** | 50 | 45 |

Bold marks a score that lands on the case's label (40 is `needs-info`, below 40 `low-evidence`).

| Override, churn −10 → −20 | First-time FP | `review-now` precision | Accuracy |
| --- | --- | --- | --- |
| `ruleViolation` −10 | 1/24 → 1/24 | 18/18 → 18/18 | 80.0% → 82.5% |
| `docsOnly` +20 | 0/24 → 0/24 | 19/22 → 19/22 | 72.5% → 80.0% |
| `ruleViolation` −10 with `docsOnly` +20 | 0/24 → 0/24 | 19/21 → 19/21 | 82.5% → 85.0% |
| `testsRemovedOrSkipped` −20 | 0/24 → 0/24 | 19/21 → 19/21 | 72.5% → 80.0% |
| `testsRemovedOrSkipped` −40 | 0/24 → 0/24 | 19/20 → 19/20 | 77.5% → 85.0% |

**Churn is now −20.** Why:

- **It fixes real mistakes and harms no newcomer.** `qp-lockfile-only`, `qp-formatting-churn` and `reg-ai-large-refactor-no-issue` reach their `low-evidence` label, so accuracy rises from 72.5% to 80.0%. Two of the three are first-time contributors ranked *higher* than their label before, which the false-positive measure does not count but a maintainer's queue does. No case moves the other way: first-time false positives stay 0/24 and `review-now` precision stays 19/20, with and without each override above, so the launch bar keeps the margin it had.
- **−20 is the smallest weight that gets all three, and the largest that keeps every `needs-info` churn case at least 10 points above `low-evidence`.** At −15 `qp-lockfile-only` sits exactly on 40, still `needs-info`, so the gain would rest on a zero-point margin. At −25 and −30 accuracy is the same as −20, but `go-large-refactor` (an agreed refactor that closes its issue, labelled `needs-info`) falls to 45 and then exactly 40, one point from `low-evidence`. At −20 every moved case clears its threshold by at least 5 points and the three `needs-info` cases keep 10 or more.
- **It matches how the set labels churn.** Every case with churn is labelled `needs-info` or `low-evidence`, never `review-now`: a correct fix buried in churn (`ft-ai-fix-with-reformat-churn`, `qp-commits-dist`) is a "please drop the unrelated changes" PR. At −10 churn could not change a priority by itself in most cases; at −20 it is worth as much as a closing link and a test together, and the card's tip to move the churn out becomes the first tip on such PRs.

The cost: a PR that closes its issue, adds a test and passes CI but also has churn is now `review-now` only when its issue match is at least 19/30, about 63.3% (50 + 10 + 15 × match + 10 + 10 − 20 must reach 69.5, because the score is rounded before the thresholds: 64% is `review-now`, 63% is `needs-info`); at −10 it always was. The worked example in [docs/scoring.md](scoring.md#example) now shows this (69, `needs-info`; 89 without the stray lockfile). That is what the labels above ask for, but the set has no first-time case of a strong fix with incidental churn, so the rule rests on the labelling convention rather than a measured newcomer case; such a case is worth adding when real PRs are collected. A project that accepts lockfile or formatting noise can set `weights.unrelatedChurn: -10` in `.proof.yml`.

## Milestones

| Milestone | Target | Scope |
| --- | --- | --- |
| M0 Pure logic | 21 Dec 2026 | Link extraction, diff scope, test signals, CONTRIBUTING rules, policy schema, score, card renderer, eval harness |
| M1 App wiring | 15 Jan 2027 | Collectors and actions on forge-core, sticky card, labels, check run, recheck command |
| M2 Reproduce + AI | 29 Jan 2027 | Repro via Actions dispatch, AI summary, launch: docs site, demo repo, launch post |
| M3 After launch | Feb–Mar 2027 | Provenance badge, contributor history, issue triage |

## Launch checklist

- Public GitHub App listing and install flow.
- Docs site with the scoring model and policy reference.
- Demo repo with example PRs showing each priority.
- Benchmark results from `npm run eval` in the README.
- Launch post, Show HN, r/opensource, maintainer communities.

## Demo repository plan

A public demo repository (Planned; not created yet) shows each priority on real GitHub PRs, so
the README's screenshots and the launch post point at cards anyone can open.

- **Repository:** a small TypeScript library with a CONTRIBUTING.md (issue and tests required,
  typo fixes exempt), a PR template and CI, running PRoof through the workflow in
  [docs/github-action.md](github-action.md) with the default policy.
- **Pull requests:** one per row below, opened from a second account so the author is external,
  each modelled on an eval case so the demo shows what the eval set measures. The cases are chosen
  because today's defaults give them their labelled priority (the test in `src/docs.test.ts` pins
  this); many `low-evidence` cases land in `needs-info`, which the demo does not hide.

| Eval case | Priority | What it shows |
| --- | --- | --- |
| `ft-go-fix-with-test` | `review-now` | A first-time contributor's fix with a test that closes its issue. |
| `ft-readme-typo-no-issue` | `review-now` | A typo fix with no issue is not penalised (docs-only bonus and the CONTRIBUTING exemption). |
| `ft-feature-no-issue-no-tests` | `needs-info` | An unrequested change missing the issue and tests CONTRIBUTING asks for; the tips say what would help. |
| `ft-ai-unrelated-rewrite` | `low-evidence` | A PR whose diff does not match the issue it claims to close. |
| `qp-low-effort` | `low-evidence` | No description, no issue, no tests, failing CI. |

- **Owner steps:** creating the repository and the second account stays with the owner; the
  screenshots in the README are added from these PRs once they exist.
