# PRoof

**Don't guess whether a PR is slop. Check.**

Verified PR triage for maintainers. PRoof checks whether a pull request does what it claims: linked issue, diff scope, tests, CI, your CONTRIBUTING rules and an optional before/after reproduction. Then it posts one evidence card with a priority. It never auto-closes by default.

> Status: pre-alpha, built in public. Follow progress in [docs/TASKS.md](docs/TASKS.md); the full plan is in [docs/PLAN.md](docs/PLAN.md).

## Use it in a workflow

PRoof can run as a GitHub Action with the job's `GITHUB_TOKEN`: see [docs/github-action.md](docs/github-action.md) for the workflow and inputs.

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
