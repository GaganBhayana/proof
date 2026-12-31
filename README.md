# PRoof

[![ci](https://github.com/GaganBhayana/proof/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/GaganBhayana/proof/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node 22.18+](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](package.json)
![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange.svg)

**Don't guess whether a PR is slop. Check.**

Verified PR triage for maintainers. PRoof checks whether a pull request does what it claims: linked issue, diff scope, tests, CI and your CONTRIBUTING rules, with an optional before/after reproduction to come (**Planned (PR-018)**). Then it posts one evidence card with a priority. It never auto-closes by default.

> Status: pre-alpha, built in public. Follow progress in [docs/TASKS.md](docs/TASKS.md); the full plan is in [docs/PLAN.md](docs/PLAN.md).

## Use it in a workflow

PRoof can run as a GitHub Action with the job's `GITHUB_TOKEN`. Start with the
[quick start](docs/quick-start.md); [docs/github-action.md](docs/github-action.md) has the full
workflow and inputs. Contributors wondering how they are scored can read the
[fairness FAQ](docs/faq.md).

## Screenshots

> **Placeholder.** Screenshots of the evidence card, the priority labels and the check run will be
> taken from the demo repository's PRs once it exists (Planned: see the
> [demo repository plan](docs/PLAN.md#demo-repository-plan)). No screenshot is shown until then.

## How the score works

Each card's score is a sum of documented points, and AI authorship alone is never scored: see
[docs/scoring.md](docs/scoring.md) for every signal, weight and threshold. A repository tunes them in
`.proof.yml`; every option, its default and its limits are in [docs/policy.md](docs/policy.md).

## Development

Requires Node 22.18 or newer. No build step is needed for development: Node runs the TypeScript sources directly.

```sh
npm install
npm run check   # type-check + tests
npm run eval    # triage the labelled PRs in eval/dataset.jsonl offline, print accuracy and the launch bar as Markdown
```

## How this project is built

Work is planned in [docs/TASKS.md](docs/TASKS.md) and delivered in small, reviewed pull requests by an autonomous Claude pipeline that the owner supervises. See [oss-autopilot](https://github.com/GaganBhayana/oss-autopilot). AI involvement is disclosed on every commit.

## License

Apache-2.0
