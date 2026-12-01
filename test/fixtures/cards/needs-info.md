<!-- proof:card -->

### PRoof · 🟡 Needs info · score 48/100

Some evidence is missing. The tips below say what would help.

| Check | Points | Why |
| --- | ---: | --- |
| base | 50 | Every PR starts here |
| linked-issue | 0 | Only mentions an issue; no closing keyword |
| match | +3 | Diff matches the linked issue at 20% |
| tests.added | 0 | No test changes |
| tests.removed-or-skipped | 0 | No tests deleted or skipped |
| ci | +10 | CI is passing |
| scope.churn | −10 | 1 lockfile changed without a matching manifest change |
| rules | −5 | Breaks 1 project rule\(s\) |
| **score** | **48** |  |

<details>
<summary>Check details (7)</summary>

- ❌ **linked-issue** (0): Only mentions an issue; no closing keyword
  - Mentions acme/widgets#&#8203;12
- ✅ **match** (+3): Diff matches the linked issue at 20%
- ❌ **tests.added** (0): No test changes
- ✅ **tests.removed-or-skipped** (0): No tests deleted or skipped
- ✅ **ci** (+10): CI is passing
- ❌ **scope.churn** (−10): 1 lockfile changed without a matching manifest change
  - Lockfile changed in `package-lock.json`
- ❌ **rules.issue-required** (−5): CONTRIBUTING.md asks every PR to close an issue; none is closed.
  - Rule stated in CONTRIBUTING.md in `CONTRIBUTING.md` line 14: `Every PR must reference an issue.`

</details>

#### What would raise this score

- Explain in the description how the change addresses the linked issue, naming the files or functions it touches. (up to +12)
- Link the issue this PR fixes with a closing keyword in the description, for example `Fixes #123`. (up to +10)
- Add or update a test that covers the change. (up to +10)
- Move unrelated changes (lockfiles, formatting, generated files) out of this PR, or split a very large PR. (up to +10)
- Follow the project rule: CONTRIBUTING.md asks every PR to close an issue; none is closed.

<sub>Checked commit `3f9c2e1`. PRoof scores evidence, not authors. [How the score works](https://github.com/GaganBhayana/proof/blob/main/docs/PLAN.md#scoring-model-v1-transparent)</sub>
