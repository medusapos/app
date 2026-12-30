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
- After every run that succeeds, each pattern must occur, as plain text, in the path of a test file that ran. Give the whole path: a short pattern is also satisfied by another file whose path contains it. A misspelt pattern, or a file whose tests were all skipped, stops the job with a message that names the pattern. So does a plugin file with a `todo` test: jest calls a file with nothing else passed.
- One run takes 60 jobs at most, all lists together; raise `perJob` for more mutations.
- One run at a time in the whole repository. **A waiting run is replaced by a newer one**, so put several lists on one branch.
- There is no RxDB Premium licence here. App tests run with a stand-in of our own (`premium_stand_in.py`) that loads and can do nothing. A list whose tests need the real package, or more collections than RxDB allows without it, stops with "baseline not green". A mutation that keeps a store from closing can reach that limit too and look like KILLED: run such a one again on a machine that has the package.

| Verdict | Meaning | Fails the job |
| --- | --- | --- |
| KILLED | At least one test failed. Read the names: a mutation that stops the server from starting fails every http test. | no |
| SURVIVED | The tests passed: a test is missing, or the change makes no difference. A person judges. `SURVIVED (<n> of <m> tests ran)`: fewer tests passed than in the baseline with the same patterns, so the change may have made tests disappear. | no |
| TIMEOUT | It took over 5 times the baseline (at least 240 s, at most 900 s). | no |
| SKIPPED | `find` does not occur exactly once. It says nothing about the tests. | yes |
| ERROR | The run failed without a failed test. Read the last lines: a type error in an http list, a file that no longer loads or a failed `beforeAll` in vitest ends here although the change was noticed. | yes |
