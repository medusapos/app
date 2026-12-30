# Mutation runs on GitHub

A mutation is one small change to the code; the tests must notice it. Commit one or more lists as `mutations/<name>.json` on a branch `mut/<anything>` that also holds these scripts and the workflow, and push it. The lists stay on that branch, which is never merged.

```json
{ "kind": "plugin", "suite": "http", "sha": "<40 hex: the commit to test, on a branch of this repository>",
  "tests": ["integration-tests/http/refunds.spec.ts"], "perJob": 8,
  "mutations": [{ "name": "no-cap", "file": "packages/medusa-plugin/src/x.ts", "find": "Math.min(a, b)", "replace": "a" }] }
```

- `kind` is `app` (no `suite`) or `plugin` (`suite` is `unit` or `http`). `tests` are file patterns: from the root for the app, from `packages/medusa-plugin` for the plugin. `testName` (optional) is passed on as `-t`, a regular expression.
- `baseline` (optional) names the patterns of the first run, on the untouched commit. Let it cover `tests`: a test that is red without a mutation looks like KILLED.
- `find` must occur exactly once in `file`, byte for byte. `perJob` is the number of mutations in one job (1 to 30, 8 if left out); a job ends after 60 minutes, so use fewer for slow tests.
- One run at a time in the whole repository. **A waiting run is replaced by a newer one**, so put several lists on one branch.
- There is no RxDB Premium licence here: a list whose tests need it stops with "baseline not green".

| Verdict | Meaning | Fails the job |
| --- | --- | --- |
| KILLED | At least one test failed. Read the names: a mutation that stops the server from starting fails every http test. | no |
| SURVIVED | The tests passed: a test is missing, or the change makes no difference. A person judges. | no |
| TIMEOUT | It took over 5 times the baseline (at least 240 s, at most 900 s). | no |
| SKIPPED, ERROR | `find` does not occur exactly once; the run failed without a failed test. Neither says anything about the tests. | yes |
