# PRoof tasks

Status values: `todo`, `review (PR #n)`, `done (PR #n)`, `blocked: <reason>`. Sizes: S (under 150 lines changed), M (150–400). The autopilot picks the first `todo` task whose dependencies are `done`. One task per PR. Tasks in M0 are pure logic with no I/O.

## M0 Pure logic (target 21 Dec 2026)

### PR-001 Core types for a PR snapshot
- Status: done (PR #1)
- Size: S
- Depends on: none
- Goal: `src/types.ts` with `PrSnapshot` (number, title, body, author `{login, association, isFirstTime}`, base/head SHAs, files `{path, status, additions, deletions, patch?}`, labels, linkedIssues, checks `{name, conclusion}`), `IssueSnapshot`, and `CheckResult` (id, passed, points, message, evidence).
- Acceptance: types exported from `src/index.ts`; a fixture builder `test/fixtures/pr.ts` creates snapshots for tests.

### PR-002 Linked issue extraction
- Status: done (PR #2)
- Size: S
- Depends on: PR-001
- Goal: `src/extract/links.ts` finds linked issues in PR title and body: closing keywords (`fixes #12`, `closes owner/repo#3`, `resolves https://github.com/o/r/issues/4`), bare `#n` mentions (marked as weak), and ignores code blocks and quotes.
- Acceptance: table-driven tests with at least 15 cases, including cross-repo links and keywords inside code fences.

### PR-003 Diff scope analysis
- Status: done (PR #3)
- Size: M
- Depends on: PR-001
- Goal: `src/checks/scope.ts` classifies changed files (source, test, docs, config, lockfile, generated, vendored, CI) by path rules, computes totals, and flags unrelated churn: lockfile-only changes without manifest changes, formatting-only patches (whitespace-only hunks), generated files, and diffs over a size threshold.
- Acceptance: tests for each class and churn flag using small patch fixtures.

### PR-004 Test signals
- Status: done (PR #4)
- Size: S
- Depends on: PR-003
- Goal: `src/checks/tests.ts` reports tests added, modified or deleted, and newly skipped tests by scanning added patch lines for `.skip(`, `xit(`, `xdescribe(`, `@pytest.mark.skip`, `t.Skip(`, `@Disabled`.
- Acceptance: tests cover JS, Python, Go and Java patterns, and removed skips are not counted.

### PR-005 CONTRIBUTING.md rule extraction
- Status: done (PR #5)
- Size: M
- Depends on: PR-001
- Goal: `src/rules/contributing.ts` reads CONTRIBUTING.md and the PR template and extracts checkable rules by pattern: issue required, tests required, DCO sign-off, changelog entry, one topic per PR, template sections that must be filled. Each rule carries the source line as evidence.
- Acceptance: fixtures from 5 realistic CONTRIBUTING files (written for tests, not copied) with expected rules.

### PR-006 Rule evaluation against a PR
- Status: done (PR #6)
- Size: M
- Depends on: PR-002, PR-004, PR-005
- Goal: `src/rules/evaluate.ts` checks each rule: linked issue present, tests changed, `Signed-off-by` on commits, CHANGELOG touched, empty template sections left as placeholders.
- Acceptance: tests for pass and fail of every rule kind; output is `CheckResult[]` with evidence.

### PR-007 Policy file schema and defaults
- Status: done (PR #7)
- Size: S
- Depends on: PR-001
- Goal: `src/policy.ts` defines `.proof.yml` options (enabled checks, weights, thresholds, label names, external-author definition, autoClose with required `confirm: true`) with defaults and a validator returning readable errors.
- Acceptance: tests for defaults, partial overrides, invalid values and that autoClose without confirm is rejected.

### PR-008 Issue-to-diff match (lexical)
- Status: done (PR #8)
- Size: M
- Depends on: PR-002, PR-003
- Goal: `src/checks/match.ts` scores how well the diff relates to the linked issue without a model: identifiers and file paths mentioned in the issue versus touched files and changed identifiers, TF-IDF-style overlap, returning 0–1 with the matched terms as evidence.
- Acceptance: tests with matching, unrelated and partially related fixtures.

### PR-009 Scoring and priority
- Status: done (PR #9)
- Size: S
- Depends on: PR-006, PR-007, PR-008
- Goal: `src/score.ts` combines `CheckResult`s with policy weights into a 0–100 score and a priority (`review-now`, `needs-info`, `low-evidence`), with a breakdown list.
- Acceptance: tests for thresholds, clamping and custom weights.

### PR-010 Evidence card renderer
- Status: done (PR #10)
- Size: M
- Depends on: PR-009
- Goal: `src/card.ts` renders the sticky Markdown card: priority badge line, score with breakdown table, per-check details with evidence, "what would raise this score" tips for the contributor, and a hidden marker `<!-- proof:card -->`.
- Acceptance: snapshot tests for each priority; content from the PR is escaped.

### PR-011 Eval harness and seed dataset
- Status: done (PR #11)
- Size: M
- Depends on: PR-009
- Goal: `eval/dataset.jsonl` with 20 synthetic but realistic PR snapshots and expected priorities; `eval/run.ts` (`npm run eval`) reports accuracy, per-class precision and recall, and false positives on first-time contributors.
- Acceptance: the harness runs offline; results printed as a Markdown table.

## M1 App wiring (target 15 Jan 2027)

### PR-012 Pipeline skeleton
- Status: done (PR #12)
- Size: M
- Depends on: PR-010
- Goal: create `src/pipeline.ts` that takes collectors and actions as interfaces and runs checks → score → card, using PRoof's own types. (The forge-core dependency moved to PR-012b because forge-core has not tagged v0.1.0 yet.)
- Acceptance: pipeline test with fake collectors produces a card.

### PR-012b Depend on forge-core v0.1.0
- Status: done (PR #18)
- Size: S
- Depends on: PR-012; external: forge-core FC-013 (the forge-core v0.1.0 tag must exist)
- Goal: add forge-core as a Git dependency on its v0.1.0 tag, and replace PRoof-local helpers that duplicate forge-core (for example the pipeline's `StepResult` type or evidence rendering) where that simplifies the code.
- Acceptance: `npm install && npm run check` green in CI with the dependency.

### PR-013a Map GitHub API responses to snapshots
- Status: done (PR #14)
- Size: M
- Depends on: PR-012
- Goal: `src/collect/map.ts` turns raw REST responses into PRoof types without I/O: the PR with its file, commit and check-run pages and combined status into a `PrSnapshot` (linked issues, author association, bot and first-time status), an issue into an `IssueSnapshot`, and a contents response into a `SourceDoc`. Malformed responses return a result naming the field, never echoing its untrusted value. (Split from PR-013 so this pure part does not wait for the forge-core tag in PR-012b.)
- Acceptance: tests with recorded-style fixtures in `test/fixtures/api.ts` for each mapper, pagination, caps and malformed responses.

### PR-013 Collectors over the GitHub API
- Status: done (PR #19)
- Size: M
- Depends on: PR-012, PR-012b, PR-013a
- Goal: `src/collect/` fetches the PR, files and commits (paginated), linked issues, check runs and statuses, the author's PR count for first-time status, CONTRIBUTING.md and the PR template through forge-core's GitHub client, and builds snapshots with the PR-013a mappers.
- Acceptance: tests against forge-core's fake HTTP client with recorded fixtures.

### PR-013b Read `.proof.yml` from the base commit
- Status: done (PR #34)
- Size: M
- Depends on: PR-013, forge-core FC-019 in a released forge-core tag
- Goal: `src/collect/policy.ts` reads `.proof.yml` at the PR's base commit through the PR-013 reader (`GET .../contents/.proof.yml?ref=<base sha>`), parses it with forge-core's YAML subset parser (FC-019, which forge-core's PLAN builds for `.proof.yml`; move the forge-core pin to the tag that ships it) rather than a second parser here, and plugs into `createGitHubCollectors` as its `policy` reader. A missing file gives `undefined` so the defaults apply; a parse error returns a result naming the line, never echoing its text; the file is size-capped like other contents. (Split from PR-013, whose collectors report no policy file until this lands.)
- Acceptance: tests for a full policy file, a missing file, a parse error, anchors or other unsupported YAML rejected, and a file over the size limit.

### PR-014a Plan label changes and the check run
- Status: done (PR #15)
- Size: S
- Depends on: PR-012
- Goal: `src/act/plan.ts` works out, without I/O, which priority labels to add and remove (stale ones from the policy or the default `proof: …` names, compared without case, other labels untouched) and the neutral check run payload (card headline as title, card without its marker as summary, cut on a line boundary to GitHub's 65,535 limit, counted in UTF-8 bytes, with an open `<details>` closed, head SHA checked). (Split from PR-014 so the pure part does not wait for the forge-core tag in PR-012b.)
- Acceptance: tests for first run, re-run, label change, renamed labels, case differences and an oversized card.

### PR-014 Actions: sticky card, labels, check run
- Status: done (PR #20)
- Size: S
- Depends on: PR-013, PR-014a
- Goal: `src/act/` posts or updates the card, syncs priority labels (removing stale ones), and creates a neutral check run with the summary, applying the PR-014a plans through forge-core's GitHub client.
- Acceptance: tests for first run, re-run and label change.

### PR-015a Parse the `/proof recheck` command
- Status: done (PR #21)
- Size: S
- Depends on: PR-012
- Goal: `src/commands.ts` with `parseCommand(commentBody)` that finds `/proof recheck` only as the first word of a line outside fenced code, inline code and `>` quotes, ignores case and trailing spaces, and returns `null` for anything else (including `/proof recheck-all` and the command inside an HTML comment). A `canRecheck(permission)` helper allows `admin`, `maintain` and `write` only. (Split from PR-015 so the pure part does not wait for the forge-core tag in PR-012b.)
- Acceptance: table-driven tests for each accepted and ignored form, CRLF bodies, a 64 KiB body and every permission level.

### PR-015b Event handlers for PR events and `/proof recheck`
- Status: done (PR #22)
- Size: M
- Depends on: PR-014, PR-015a
- Goal: `src/handlers.ts` with `createEventHandler`, which takes a verified, parsed forge-core webhook event and decides what to do: `pull_request` `opened`, `synchronize`, `reopened` or `edited` on an open PR runs the triage; an `issue_comment` `created` on an open PR, not by a bot or the App's own login, that `parseCommand` accepts runs it when the commenter's permission passes `canRecheck`; everything else is ignored with a reason. The triage runner, permission lookup and logger are injected. `src/collect/permission.ts` reads the permission (`GET /repos/{owner}/{repo}/collaborators/{login}/permission`) through the PR-013 reader. (Split from PR-015 because forge-core v0.1.0, PRoof's pin, has webhook verification and parsing but not the app server (FC-017), App JWT (FC-014) or installation tokens (FC-015).)
- Acceptance: integration test with signed fixtures, verified and parsed with forge-core v0.1.0: PR opened, an ignored action, recheck from a writer, recheck from a reader (refused), recheck on a plain issue, a bot comment and a bad signature.

### PR-015 App entry and `/proof recheck`
- Status: done (PR #35)
- Size: S
- Depends on: PR-015b; external: forge-core FC-014, FC-015 and FC-017 in a released forge-core tag (move the pin)
- Goal: `src/app.ts` wires forge-core's `createApp` and installation-scoped clients to the PR-015b handlers: one handler per delivery, the collectors and actions built for the installation, the commenter's permission read with `readPermission`.
- Acceptance: integration test with a signed fixture through the app server.

### PR-016 GitHub Action packaging
- Status: done (PR #36)
- Size: M
- Depends on: PR-015
- Goal: `action.yml` and `src/action/main.ts` to run PRoof inside a repo's own workflow using `GITHUB_TOKEN`.
- Acceptance: a workflow example in `docs/` and a test that runs the action entry with a fake event payload.

## M2 Reproduce and AI summary (target 29 Jan 2027)

### PR-017 Repro command extraction
- Status: done (PR #13)
- Size: S
- Depends on: PR-002
- Goal: find repro commands and failing test names in issue text (fenced shell blocks, "steps to reproduce" lists, test IDs).
- Acceptance: table-driven tests.

### PR-018 Before/after reproduction runner
- Status: todo
- Size: M
- Depends on: PR-015, PR-017, PR-018a
- Goal: run the repro on base and head in a sandbox (Actions dispatch by default), record outcomes, add a check result. The verdict logic and card check are in PR-018a; this part supplies the sandbox runner and wires them into the app.
- Acceptance: tests with forge-core's fake runner.

### PR-019 AI change summary
- Status: done (PR #39)
- Size: M
- Depends on: PR-015, PR-019a
- Goal: budgeted, guarded model call that returns JSON `{ doesWhat, claimsVsReality, evidence: [{file, line, quote}] }`; validated; rendered in the card. The prompt, parsing and quote checks are in PR-019a; this part wires the provider from config into the app and, once the pin allows, repairs invalid answers with forge-core's `completeJson`. The GitHub Action's inputs are split out to PR-019b.
- Acceptance: tests with the fake provider, including invalid JSON repair and budget refusal.

### PR-019b AI summary in the GitHub Action
- Status: done (PR #40)
- Size: S
- Depends on: PR-019
- Goal: let a maintainer supply their own key to the Action (PLAN, Cost). `action.yml` gains optional `llm-provider`, `llm-model`, `llm-api-key` (passed as a secret, for example `${{ secrets.ANTHROPIC_API_KEY }}`) and `llm-base-url` inputs. `runAction` builds the summariser with `createSummariser` only when the provider, model and key are all set, reading the key from a fixed variable (`PROOF_LLM_API_KEY`) that the step sets from the input, and passes it to `createTokenHandler`. A partial or invalid setup fails the step naming the input, never the key. `docs/` gets a workflow example. Note that a `pull_request` run from a fork has no secrets, so it triages without a summary.
- Acceptance: tests that run the action entry with a fake event payload and fake HTTP client for no LLM inputs (no model call), a full setup (the card has the AI section), a missing key, an invalid provider name, and a check that the key never reaches the log or the step's message.

### PR-020 Docs site and demo repo plan
- Status: done (PR #42)
- Size: S
- Depends on: PR-016, PR-020a
- Goal: `docs/` pages: quick start and FAQ on fairness (the policy reference and scoring model are PR-020a); README badges and screenshots placeholders.
- Acceptance: links checked by a small script in CI.

### PR-021 Grow the eval set to 40 cases and report against the launch bar
- Status: done (PR #23)
- Size: M
- Depends on: PR-011
- Goal: add 20 cases to `eval/dataset.jsonl` (at least 10 from first-time human contributors, including small typo and docs fixes with no linked issue, plus AI-style PRs with unrelated churn or deleted tests), each with a `note` saying why it has its expected priority. `npm run eval` gains a "Launch bar" section that prints pass or fail for first-time false positives under 2% and `review-now` precision above 80%. If the bar fails, record the gap and the weight changes worth trying in `docs/PLAN.md`; do not change weights in this task.
- Acceptance: the harness test loads all 40 cases; a test covers the launch-bar section for a passing and a failing result.

### PR-023 Docs-only and typo-fix signal
- Status: done (PR #26)
- Size: M
- Depends on: PR-003, PR-009
- Goal: a `docsOnly` signal in `src/checks/scope.ts`: true when every changed file is `docs`, or when every changed line in non-docs files sits in a comment, docstring or string literal and each changed line differs from its old line by a small edit (a typo fix). It scores a new `weights.docsOnly` bonus (default +15) that stands in for the linked-issue and tests points such a PR cannot earn, and is never given to a PR that also changes tests or has unrelated churn. Comment and string detection is lexical, per file extension (`//`, `#`, `/* */`, `"""`, quotes), and fails closed: an unknown language or an unclosed comment gives no bonus. Item 1 of PLAN's launch-bar gap.
- Acceptance: table-driven tests for a README fix, a docs link fix, a docstring typo, an error-message typo, a code change hidden in a comment-only-looking hunk (no bonus), a docs change plus a lockfile (no bonus) and an unknown extension; `npm run eval` reruns with the new weight and the PLAN gap table is updated with the result.

### PR-024 Honour "typo fixes need no issue" exemptions in CONTRIBUTING rules
- Status: done (PR #27)
- Size: S
- Depends on: PR-005, PR-006, PR-023
- Goal: `extractContributingRules` records exemptions stated next to a rule ("typo fixes don't need an issue", "documentation changes do not require tests"), as `exempt: ['docs' | 'typo']` with the quoted sentence as evidence, and `evaluateRules` skips an exempt rule for a PR the PR-023 signal marks docs-only or typo-only. Unknown exemption wording keeps the rule as it is. Item 2 of PLAN's launch-bar gap.
- Acceptance: tests for each exemption phrasing in the eval set's CONTRIBUTING files, an exemption that does not match the PR (rule still applies), a negated exemption ("even typo fixes need an issue") and the quickparse case `qp-first-timer-typo` no longer losing the 5 points.

### PR-025 Weakened-assertion signal
- Status: done (PR #28)
- Size: M
- Depends on: PR-004
- Goal: `analyzeTests` reports `assertionsWeakened` when a PR that links an issue changes no source files outside tests and its test changes remove or loosen assertions: removed `assert`/`expect` lines with nothing added in their place, `toBe`/`toEqual`/`assertEqual` replaced by weaker matchers (`toBeDefined`, `toBeTruthy`, `assertIsNotNone`), or expected literals changed to match new output. A tests-only PR that only adds cases (`ft-tests-only`) is not flagged. It scores through the existing `testsRemovedOrSkipped` weight. Item 4 of PLAN's launch-bar gap.
- Acceptance: tests for each weakening pattern in JS/TS, Python and Go, an added-cases-only PR (not flagged), a refactor that renames a test but keeps its assertions, and `reg-weakens-assertions` leaving `review-now` in the eval report.

### PR-026 Committed build output as a rule violation
- Status: done (PR #29)
- Size: S
- Depends on: PR-003, PR-006
- Goal: when the scope check finds `generated` files in a directory the repository ignores (`.gitignore` at the base commit lists `dist/`, `build/` and so on) or that CONTRIBUTING says not to commit, report a `no-build-output` rule violation in addition to the churn penalty, with the matching ignore line or sentence as evidence. Reading `.gitignore` goes through the existing rule-sources collector, size-capped, at the base commit only. Item 5 of PLAN's launch-bar gap.
- Acceptance: tests for an ignored `dist/` committed, generated files that are not ignored (churn only), a negated ignore pattern (`!dist/keep.js`), a missing `.gitignore` and `qp-commits-dist` leaving `review-now` in the eval report.

### PR-027 Re-tune default weights against the launch bar
- Status: done (PR #30)
- Size: S
- Depends on: PR-023, PR-024, PR-025, PR-026
- Goal: with the new checks in place, try the stricter `testsRemovedOrSkipped` (−30) and `ruleViolation` (−10) from item 3 of PLAN's launch-bar gap and any `docsOnly` value between +10 and +20, pick the defaults that meet the launch bar (or come closest without raising first-time false positives), and record the before/after table and the choice in `docs/PLAN.md`. Weights stay in the one policy file and remain overridable.
- Acceptance: `npm run eval` output in the PR body; a test pins the chosen defaults; the launch-bar section passes, or PLAN names the remaining failing cases and why.

### PR-028 Treat a typo fix with its matching test update as a typo fix
- Status: done (PR #32)
- Size: M
- Depends on: PR-023, PR-024
- Goal: clear the one first-time false positive left (PLAN, "Default weights re-tuned", `ft-error-message-typo`): when the only non-test change is a small word fix in a string, and the only test changes replace the same old string with the same new one, the PR counts as a typo fix for the docs-only bonus and the typo exemption. The typo scanner must read the regex and template literals it now fails closed on, and stay fail-closed for anything it cannot place.
- Acceptance: tests for the eval case, a test change that also alters another literal or removes an assertion (no bonus), a different replacement in the test (no bonus), regex and template literals in JS/TS; `npm run eval` passes the launch bar, or PLAN names what still fails; PLAN's gap tables updated.

### PR-018a Before/after reproduction verdict
- Status: done (PR #37)
- Size: M
- Depends on: PR-017
- Goal: `src/reproduce/verdict.ts`: given the PR-017 hints and two forge-core `Runner`s prepared on the base and head commits, run each command on both, and return `verified` (fails on base, passes on head), `not-verified` or `inconclusive` (timeout, start failure, different or missing command), which feeds the `reproVerified` score signal and a card check. Commands are untrusted: they run only through a runner the caller marks as isolating, with an empty environment, and never through the local process runner. Output is cut and escaped before it reaches the card. (Split from PR-018 so it does not wait for PR-015.)
- Acceptance: tests with a fake `Runner` for each verdict, the command and time caps, a non-isolating runner refused, hostile output escaped in the card, and no `reproduce` line when the check is off.

### PR-019a AI change summary: prompt, validation and card section
- Status: done (PR #38)
- Size: M
- Depends on: PR-010
- Goal: `src/summarise/summary.ts`: build a prompt from the title, body and patches, all wrapped with forge-core's `asUntrustedData`, call an injected `LlmProvider` under a budget ledger (default $0.20 per PR), parse `{ doesWhat, claimsVsReality, evidence: [{file, line, quote}] }`, validate it with forge-core's schema, drop quotes that are not in the named file's patch, and render an informational card section that never changes the score. (Split from PR-019; works with forge-core v0.1.0.)
- Acceptance: tests with the fake provider for a valid answer, invalid JSON (no section, reported), a made-up quote dropped, a budget refusal, prompt-injection text in the PR body kept as data, and `checks.summary: false`.

### PR-020a Scoring model and policy reference pages
- Status: done (PR #41)
- Size: S
- Depends on: PR-007, PR-027
- Goal: `docs/scoring.md` and `docs/policy.md`: every signal and weight, the thresholds, every `.proof.yml` key with its default and limits, and the fairness rule that AI authorship alone is never scored. Point the card's scoring link at the new page. Say plainly that `.proof.yml` is read only once PR-013b lands. (Split from PR-020.)
- Acceptance: a test fails when a check name, weight or policy key is missing from the pages or a documented default differs from `DEFAULT_POLICY`; relative links resolve.

### PR-029 Decide the unrelated-churn weight
- Status: done (PR #43)
- Size: S
- Depends on: PR-027, PR-028
- Goal: PLAN's re-tune notes that `unrelatedChurn` −20 adds accuracy without moving either launch-bar measure and "is worth its own decision". Re-run the sweep with the current checks, pick the default, and record the before/after table and the reason in `docs/PLAN.md` and its scoring model.
- Acceptance: `npm run eval` output in the PR body; a test pins the chosen default; first-time false positives do not rise.

### PR-031 Optional auto-close of low-evidence PRs
- Status: review (PR #44)
- Size: M
- Depends on: PR-014
- Goal: implement PLAN requirement 11, which the policy already parses: a pure plan in `src/act/plan.ts` and an action that closes a PR with a short explanation only when `autoClose.enabled` and `autoClose.confirm` are both true, the priority is `low-evidence` and the author is external. A PR reopened by someone is not closed again, and a triage with a failed or truncated collector never closes. It stays off by default.
- Acceptance: tests for off by default, `enabled` without `confirm`, each priority, a reopened PR, incomplete data, the close being retried only after a rate limit, and the comment not being posted twice.

### PR-031a Auto-close waits for real CI, not PRoof's own job
- Status: todo
- Size: S
- Depends on: PR-031
- Goal: in the GitHub Action, a `pull_request` run sees its own PRoof job (in progress on the head commit) as pending CI, so with the `ci` check on auto-close only acts on `/proof recheck`, and the `ci` check never passes on those runs. Leave the running job's own check run out of the CI state (for example by matching its `details_url` to `GITHUB_RUN_ID` and the job, without dropping other jobs of the same workflow run). Also decide what auto-close does when the head commit has no check at all yet: at `opened` a repository's CI may not have registered its checks, so a PR could be closed before its CI is counted.
- Acceptance: tests for the Action's own job left out, another job of the same run kept, a check from another run kept, and the chosen behaviour for a head commit with no checks; the Planned (PR-031a) note in `docs/policy.md` removed.

## M3 After launch (Feb–Mar 2027)

### PR-022 Provenance signals from commit trailers
- Status: done (PR #24)
- Size: S
- Depends on: PR-013a
- Goal: `src/checks/provenance.ts` reads `Co-Authored-By` and `Generated-By`-style trailers from the PR's commits (only the trailer block at the end of each message) and reports which known coding agents are named, as an informational check shown on the card. It scores 0 points: PRoof never judges a PR by being AI-written alone. Agent names live in one list in the same file.
- Acceptance: tests for one and several agents, trailers in the message body (ignored), mixed case, a human co-author, no commits, and a test that the score is unchanged with and without the check.

## Documentation (owner request, 25 Dec 2026)

These two tasks belong to no milestone and do not hold up a release. The docs describe the code on `main` when the PR opens. Anything that is not built yet is labelled **Planned** with its task id, and is never shown as working. Commands and code samples in the docs must run against today's code. A chart may only show numbers that a command in this repository printed, with that command, the commit and the date under the chart; with no measured data, there is no chart.

### PR-D1 Onboarding docs
- Status: todo
- Size: M
- Depends on: none
- Goal: a README "Quick start" (clone, `npm install`, `npm run check`, `npm run eval`, and how to read the launch-bar output). New pages in `docs/`, linked from the README:
  - `getting-started.md`: Node 22.18+, the forge-core Git dependency and how npm builds it, the offline setup from `CLAUDE.md`, and triaging one eval case offline with `triagePr`.
  - `configuration.md`: every `.proof.yml` option in `src/policy.ts` with its default: checks, weights, thresholds and labels. Auto-close is off unless `enabled` and `confirm` are both true. PR-020a later turns this page into the docs-site reference.
  - `troubleshooting.md`: policy validation messages, eval failures, the forge-core build, and rate limits or truncated lists in the collectors.
  - `architecture.md`: Mermaid diagrams of the layers (collect → checks → score → card → act) and of the main flow: delivery → `createEventHandler` → `runPipeline` → sticky card, labels and check run.
  Installing PRoof as a GitHub App (PR-015) or an Action (PR-016), reading `.proof.yml` from the base commit (PR-013b), reproduction (PR-018, PR-018a) and the AI summary (PR-019, PR-019a) are labelled Planned.
- Acceptance: a test checks every relative link and anchor in `README.md` and `docs/`. Each Mermaid block uses `flowchart`, `sequenceDiagram`, `classDiagram` or `stateDiagram-v2`, and the PR says it rendered with `mmdc`. A test checks that every key in `configuration.md` exists in the default policy and that every default policy key is documented. The PR lists the quick-start commands it ran and their results.

### PR-D2 Use-case guide
- Status: todo
- Size: M
- Depends on: none
- Goal: `docs/use-cases.md`, linked from the README:
  - **Individual maintainer:** a busy open-source repository sorting first-time and agent-written PRs.
  - **Enterprise team lead:** triaging agent-written PRs by evidence before human review, with a stricter `.proof.yml`.
  Each scenario has an example that runs today: the pipeline with fake collectors and actions on eval-style input, printing the card. It also gives rollout steps (start with labels and the card only, keep auto-close off), the GitHub permissions the collectors and actions use (from the endpoints in `src/collect/` and `src/act/`), and security and fairness notes: PR text is data, PR code never runs in M1, and the provenance note scores 0. One chart shows the launch-bar numbers `npm run eval` prints, with the command, commit and date under it. Hosting and install flows are labelled Planned.
- Acceptance: the examples are files run by a test. A test checks that the chart's numbers match what the eval harness returns on the committed dataset. Links are checked as in PR-D1.
