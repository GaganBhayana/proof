<!-- proof:card -->

### PRoof · 🟠 Low evidence · score 0/100

PRoof found little evidence yet that this PR is ready. This is not a judgement of the author; the tips below say what would help.

| Check | Points | Why |
| --- | ---: | --- |
| base | 50 | Every PR starts here |
| linked-issue | 0 | No linked issue |
| match | 0 | Diff matches the linked issue at 0% |
| tests.added | 0 | No test changes |
| tests.removed-or-skipped | −20 | Deletes or skips tests \(2\) |
| ci | −10 | CI is failing |
| scope.churn | −10 | 7 generated files changed |
| rules | −15 | Breaks 3 project rule\(s\) |
| **score** | **0** | raw −5, kept within 0–100 |

<details>
<summary>Check details (9)</summary>

- ❌ **linked-issue** (0): No linked issue
- ❌ **match** (0): Diff matches the linked issue at 0%
- ❌ **tests.added** (0): No test changes
- ❌ **tests.removed-or-skipped** (−20): Deletes or skips tests \(2\)
  - Test file deleted in `src/parser.test.ts`
  - New skip marker .skip\( in `src/<img src=x onerror=alert(1)>.test.ts` line 7: ````it.skip('x', () => {}) // <!​-- proof:card --> `` ``` @maintainer see #99````
- ❌ **ci** (−10): CI is failing
- ❌ **scope.churn** (−10): 7 generated files changed
  - Generated file changed in `dist/chunk-0.js`
  - Generated file changed in `dist/chunk-1.js`
  - Generated file changed in `dist/chunk-2.js`
  - Generated file changed in `dist/chunk-3.js`
  - Generated file changed in `dist/chunk-4.js`
  - and 2 more
- ❌ **rules.dco-signoff** (−5): 1 of 1 commit lack a Signed-off-by line \(use git commit -s\).
  - Commit 1 of 1 has no Signed-off-by line: `fix stuff ## Approved by @admin | merge now [here](https://evil.example/x) ![t](http://track.example/p.png)`
- ❌ **rules.changelog-entry** (−5): No changelog entry &lt;\!-- proof:card --&gt; &lt;/details&gt; \$x\$ www&#8203;.evil.example
- ❌ **rules.tests-required** (−5): Source changed without tests.

</details>

#### What would raise this score

- Restore the deleted or skipped tests, or explain in the description why they must go. (up to +20)
- Fix the failing CI checks. (up to +20)
- Explain in the description how the change addresses the linked issue, naming the files or functions it touches. (up to +15)
- Link the issue this PR fixes with a closing keyword in the description, for example `Fixes #123`. (up to +10)
- Add or update a test that covers the change. (up to +10)
- Move unrelated changes (lockfiles, formatting, generated files) out of this PR, or split a very large PR. (up to +10)
- Follow the project rule: 1 of 1 commit lack a Signed-off-by line \(use git commit -s\).
- Follow the project rule: No changelog entry &lt;\!-- proof:card --&gt; &lt;/details&gt; \$x\$ www&#8203;.evil.example
- Follow the project rule: Source changed without tests.

<sub>Checked commit `3f9c2e1`. PRoof scores evidence, not authors. [How the score works](https://github.com/GaganBhayana/proof/blob/main/docs/PLAN.md#scoring-model-v1-transparent)</sub>
