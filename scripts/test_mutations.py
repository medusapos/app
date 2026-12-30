import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).with_name("mutations")))
import plan  # noqa: E402
import run  # noqa: E402

FILE = "packages/x.ts"
SOURCE = "const naïve = '€';\r\nkeep(1);\r\ntwice twice\n".encode()
DROP = object()

# From real vitest 4.0 and jest 29.7 runs, shortened. JEST_COLOUR and the two *_LOAD follow the reporters' source.
VITEST_RED = """ FAIL  apps/a.test.tsx > the menu > opens
 Test Files  1 failed (1)
      Tests  1 failed | 12 passed (13)
"""
VITEST_COLOUR = (
    "\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m test/refund.e2e.ts\x1b[2m > \x1b[22mStripe\x1b[2m > \x1b[22m(t10) is held\n"
    "\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[90m (1)\x1b[39m\n"
    "\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m18 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m3 passed"
    "\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[33m86 skipped\x1b[39m\x1b[90m (107)\x1b[39m\n")
VITEST_LOAD = """ FAIL  apps/a.test.tsx [ apps/a.test.tsx ]
 Test Files  1 failed (1)
      Tests  no tests
"""
JEST_RED = """  ● Console
  ● the cap › holds › at zero

Test Suites: 1 failed, 1 total
Tests:       4 failed, 34 passed, 38 total
"""
JEST_COLOUR = ("\x1b[1m  \x1b[1m● \x1b[22m\x1b[1mlets the first tap act\x1b[22m\n"
               "\x1b[1mTests:       \x1b[22m\x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m, "
               "\x1b[1m\x1b[32m12 passed\x1b[39m\x1b[22m, 13 total\n")
JEST_LOAD = """  ● Test suite failed to run
    SyntaxError: Unexpected token
Test Suites: 1 failed, 1 total
Tests:       0 total
"""

# Stands in for vitest and jest: what it does depends on the mutated file.
FAKE = """
import os, pathlib, subprocess, sys, time
source = pathlib.Path("packages/x.ts").read_text(encoding="utf-8")
with open(os.environ["RUNS"], "a") as runs:
    runs.write("run\\n")
if "HANG" in source:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    pathlib.Path(os.environ["CHILD"]).write_text(str(child.pid))
    time.sleep(60)
if "DIRTY" in source:
    pathlib.Path("other.txt").write_text("changed")
output, code = "GREEN_OUTPUT", int(os.environ["GREEN_CODE"])
for word, *answer in (("KILL", "KILLED_OUTPUT", 1), ("LOAD", "LOAD_OUTPUT", 1), ("CRASH", "", 1), ("NONE", "", 0)):
    output, code = answer if word in source else (output, code)
print(os.environ.get(output, ""))
sys.exit(code)
"""
OUTPUTS = {"KILLED_OUTPUT": JEST_RED, "LOAD_OUTPUT": JEST_LOAD, "GREEN_OUTPUT": "Tests:       12 passed, 12 total",
           "GREEN_CODE": "0"}


def git(root, *arguments):
    identity = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false"]
    return subprocess.run(["git", "-C", str(root), *identity, *arguments], capture_output=True, text=True,
                          check=True).stdout.strip()


def mutation(name="m", replace="KILL", **changes):
    return {"name": name, "file": FILE, "find": "keep(1)", "replace": replace, **changes}


def a_list(**changes):
    spec = {"kind": "app", "sha": "a" * 40, "tests": ["apps/a.test.tsx"], "mutations": [mutation()], **changes}
    return {field: value for field, value in spec.items() if value is not DROP}


class Repository(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.outside = Path(temporary.name)
        self.root = self.outside / "repository"
        (self.root / "packages").mkdir(parents=True)
        (self.root / FILE).write_bytes(SOURCE)
        (self.root / "other.txt").write_text("other")
        git(self.root, "init", "-q")
        git(self.root, "add", ".")
        git(self.root, "commit", "-q", "-m", "one")
        self.sha = git(self.root, "rev-parse", "HEAD")


class PlanTests(Repository):
    def plan(self, **lists):
        (self.root / "mutations").mkdir(exist_ok=True)
        for name, spec in lists.items():
            (self.root / "mutations" / f"{name}.json").write_text(json.dumps(spec))
        return plan.plan(self.root)

    def test_seventeen_mutations_make_three_parts_and_none_is_lost(self):
        git(self.root, "update-ref", "refs/remotes/origin/feat/x", self.sha)
        spec = a_list(sha=self.sha, perJob=8, mutations=[mutation(f"m{number}") for number in range(17)])
        plugin = a_list(sha=self.sha, kind="plugin", suite="http")
        matrices, faults = self.plan(one=spec, two=plugin)
        self.assertEqual(faults, [])
        self.assertEqual([(job["list"], job["part"], job["parts"], job["sha"]) for job in matrices["app"]],
                         [("one", part, 3, self.sha) for part in (1, 2, 3)])
        self.assertEqual([item for part in plan.split(spec) for item in part], spec["mutations"])
        self.assertEqual(matrices["plugin"], [{"list": "two", "part": 1, "parts": 1, "sha": self.sha, "suite": "http"}])

    def test_the_script_writes_the_matrices_or_fails_with_the_faults(self):
        output = self.outside / "output"
        script = [sys.executable, str(Path(plan.__file__))]
        environment = {**os.environ, "GITHUB_OUTPUT": str(output)}
        self.plan(one=a_list(sha=self.sha))
        result = subprocess.run(script, cwd=self.root, env=environment, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"'one.json': sha {self.sha} is on no branch of origin.", result.stderr)
        self.assertFalse(output.exists())
        git(self.root, "update-ref", "refs/remotes/origin/main", self.sha)
        subprocess.run(script, cwd=self.root, env=environment, check=True)
        app, plugin = output.read_text().splitlines()
        self.assertEqual(json.loads(app.removeprefix("app="))[0]["sha"], self.sha)
        self.assertEqual(plugin, "plugin=[]")

    def test_a_commit_on_no_branch_of_origin_is_refused(self):
        git(self.root, "update-ref", "refs/remotes/fork/x", self.sha)
        git(self.root, "update-ref", "refs/pull/1/head", self.sha)
        for sha in (self.sha, "b" * 40):
            self.assertEqual(self.plan(one=a_list(sha=sha))[1], [f"'one.json': sha {sha} is on no branch of origin."])

    def test_no_list_and_unreadable_json_are_faults(self):
        self.assertIn("There is no list", self.plan()[1][0])
        (self.root / "mutations" / "bad.json").write_text("{")
        self.assertEqual(self.plan()[1], ["'bad.json': the file is not readable JSON."])

    def test_every_fault_of_a_list_names_its_field(self):
        good = [a_list(), a_list(kind="plugin", suite="unit", testName="a, b: c", baseline=["x"], perJob=30)]
        self.assertEqual([plan.list_faults("a.B_1-c", spec) for spec in good], [[], []])
        cases = [("kind", DROP), ("kind", "web"), ("kind", []), ("sha", DROP), ("sha", "a" * 39), ("sha", "g" * 40),
                 ("sha", "a" * 40 + "\n"), ("sha", 1), ("tests", DROP), ("tests", []), ("tests", "x"), ("tests", [1]),
                 ("tests", ["-u"]), ("tests", ["a b"]), ("tests", ["$(x)"]), ("tests", [""]), ("baseline", []),
                 ("baseline", ["--x"]), ("suite", "unit"), ("extra", 1), ("mutations", DROP), ("mutations", []),
                 ("mutations", {}), ("perJob", 0), ("perJob", 31), ("perJob", True), ("perJob", 1.5), ("perJob", "8")]
        cases += [("testName", value) for value in ("", "it's", 'a"', "$(x)", "a\nb", "a\n", "-x", 1)]
        for field, value in cases:
            with self.subTest(field=field, value=value):
                faults = plan.list_faults("name", a_list(**{field: value}))
                self.assertEqual(len(faults), 1, faults)
                self.assertIn(field, faults[0])
        for suite in (DROP, "modules"):
            self.assertIn("suite", plan.list_faults("name", a_list(kind="plugin", suite=suite))[0])
        self.assertTrue(plan.list_faults("name", []))

    def test_every_fault_of_a_mutation_names_its_field(self):
        cases = [("name", ""), ("name", "a b"), ("name", "a|b"), ("name", "a\n"), ("name", 1), ("find", ""), ("find", 1),
                 ("find", "\ud800"), ("find", "KILL"), ("replace", None), ("extra", 1)]
        cases += [("file", value) for value in ("", "/etc/hosts", "scripts/x.py", "apps", "apps/../x", "e2e/..", "./apps/x",
                                                "apps/a\0", 1)]
        for field, value in cases:
            with self.subTest(field=field, value=value):
                faults = plan.list_faults("name", a_list(mutations=[mutation(**{field: value})]))
                self.assertEqual(len(faults), 1, faults)
                self.assertRegex(faults[0], f"^mutation 1: .*{field}")
            broken = {key: value for key, value in mutation().items() if key != field}
            missing = [] if field == "extra" else [f"mutation 1: {field} is missing"]
            self.assertEqual(plan.list_faults("name", a_list(mutations=[broken])), missing)
        self.assertEqual(plan.list_faults("name", a_list(mutations=[mutation(), mutation()])),
                         ["mutation 2: name m is used twice"])
        self.assertTrue(plan.list_faults("name", a_list(mutations=["x"])))

    def test_a_list_name_that_a_shell_would_read_is_refused(self):
        for name in ("a'b", 'a"b', "$(x)", "a\nb", "a\n", "-x", "", "a b"):
            self.assertIn("list name", plan.list_faults(name, a_list())[0])


class RunTests(Repository):
    def setUp(self):
        super().setUp()
        self.runs, self.child, self.summary = (self.outside / name for name in ("runs", "child", "summary"))
        environment = {**OUTPUTS, "RUNS": str(self.runs), "CHILD": str(self.child)}
        for patcher in (patch.dict(os.environ, environment), patch.object(run, "MIN_LIMIT", 2),
                        patch.object(run, "command", lambda *_: ([sys.executable, "-c", FAKE], "."))):
            patcher.start()
            self.addCleanup(patcher.stop)

    def job(self, *mutations, **changes):
        self.log = io.StringIO()
        try:
            with contextlib.redirect_stdout(self.log):
                return run.run(a_list(**changes), mutations, self.root, self.summary, "one, part 1")
        finally:
            self.assertEqual((self.root / FILE).read_bytes(), SOURCE)

    def test_killed_and_survived_are_a_good_job(self):
        self.assertTrue(self.job(mutation("a"), mutation("b", "ok(€)")))
        self.assertEqual(self.log.getvalue(), "BASELINE: 12 passed\nMUT a: KILLED\n  - the cap › holds › at zero\n"
                                              "MUT b: SURVIVED\n")
        self.assertIn("| MUT a | KILLED | the cap › holds › at zero |\n| MUT b | SURVIVED |  |\n",
                      self.summary.read_text(encoding="utf-8"))

    def test_an_error_is_not_killed_and_fails_the_job(self):
        self.assertFalse(self.job(mutation("load", "LOAD"), mutation("crash", "CRASH"), mutation("after")))
        for line in ("MUT load: ERROR\n", "  |     SyntaxError: ", "MUT crash: ERROR\n", "MUT after: KILLED\n"):
            self.assertIn(line, self.log.getvalue())

    def test_a_time_out_ends_the_whole_process_tree(self):
        self.assertTrue(self.job(mutation("slow", "HANG")))
        self.assertIn("MUT slow: TIMEOUT\n", self.log.getvalue())
        deadline = time.monotonic() + 10
        with self.assertRaises(ProcessLookupError):
            while time.monotonic() < deadline:
                os.kill(int(self.child.read_text()), 0)

    def test_the_file_is_restored_after_an_exception(self):
        with patch.object(run, "execute", side_effect=[(0, OUTPUTS["GREEN_OUTPUT"], 1), OSError("no such program")]), \
                self.assertRaises(OSError):
            self.job(mutation())

    def test_the_limit_is_five_baselines_from_240_to_900_seconds(self):
        for seconds, limit in ((1, 240), (100, 500), (400, 900), (900, None)):
            with patch.object(run, "MIN_LIMIT", 240), \
                    patch.object(run, "execute", return_value=(0, OUTPUTS["GREEN_OUTPUT"], seconds)) as execute:
                with self.assertRaisesRegex(run.Stop, "name fewer tests") if limit is None else contextlib.nullcontext():
                    self.job(mutation())
                    self.assertEqual(execute.call_args.args[2], limit)

    def test_only_the_named_bytes_change(self):
        with patch.object(run, "execute", side_effect=lambda *_: (1, (self.root / FILE).read_bytes(), 0)), \
                patch.object(run, "verdict", lambda _, output: output):
            self.assertEqual(run.mutate(a_list(), mutation(replace="é\n"), self.root, 1)[0],
                             SOURCE.replace(b"keep(1)", "é\n".encode()))

    def test_find_must_occur_once(self):
        self.assertFalse(self.job(mutation("two", find="twice"), mutation("none", find="gone")))
        self.assertRegex(self.log.getvalue(), r"two: SKIPPED \(find occurs 2 times\)\nMUT none: SKIPPED \(find occurs 0 ")
        self.assertEqual(self.runs.read_text(), "run\n")

    def test_a_red_or_empty_baseline_runs_no_mutation(self):
        for code, output in (("1", JEST_RED), ("1", OUTPUTS["GREEN_OUTPUT"]), ("0", "Tests:       12 skipped, 12 total"),
                             ("0", "No test files found, exiting with code 0")):
            self.runs.unlink(missing_ok=True)
            with patch.dict(os.environ, {"GREEN_OUTPUT": output, "GREEN_CODE": code}):
                self.assertFalse(self.job(mutation()))
            self.assertIn("BASELINE: baseline not green\n", self.log.getvalue())
            self.assertIn(f"  | {output.splitlines()[-1]}\n", self.log.getvalue())
            self.assertEqual(self.runs.read_text(), "run\n")

    def test_a_run_without_a_passed_test_stops_instead_of_surviving(self):
        with self.assertRaisesRegex(run.Stop, "check tests and testName"):
            self.job(mutation(replace="NONE"))

    def test_a_changed_tree_fails_the_job(self):
        self.assertFalse(self.job(mutation(replace="DIRTY")))
        self.assertIn("other.txt", self.log.getvalue())

    def test_a_link_that_points_outside_is_refused_before_anything_runs(self):
        (self.outside / "secret").write_text("keep(1)")
        (self.root / "packages/link").symlink_to(self.outside / "secret")
        for file in ("packages/link", "packages/gone", "packages"):
            with self.assertRaisesRegex(run.Stop, "not a regular file inside"):
                self.job(mutation(file=file))
        self.assertFalse(self.runs.exists())


class OutputTests(unittest.TestCase):
    def read(self, output):
        clean = run.execute([sys.executable, "-c", "import sys; print(sys.argv[1])", output], ".")[1]
        return run.counts(clean), run.failed_names(clean), run.verdict(1, clean)

    def test_real_summaries(self):
        self.assertEqual(self.read(VITEST_RED), ((1, 12), ["apps/a.test.tsx > the menu > opens"], "KILLED"))
        self.assertEqual(self.read(VITEST_COLOUR), ((18, 3), ["test/refund.e2e.ts > Stripe > (t10) is held"], "KILLED"))
        self.assertEqual(self.read(VITEST_LOAD), ((0, 0), [], "ERROR"))
        self.assertEqual(self.read(JEST_RED), ((4, 34), ["the cap › holds › at zero"], "KILLED"))
        self.assertEqual(self.read(JEST_COLOUR), ((1, 12), ["lets the first tap act"], "KILLED"))
        self.assertEqual(self.read(JEST_LOAD), ((0, 0), [], "ERROR"))
        self.assertEqual(run.counts("Tests:  9 failed\n" + JEST_RED), (4, 34))  # The last summary counts.

    def test_the_commands(self):
        http = a_list(kind="plugin", suite="http", testName="a b")
        self.assertEqual(run.command(a_list(), ["x"], True), (["pnpm", "exec", "vitest", "run", "--maxWorkers=2", "x"], "."))
        self.assertEqual(run.command({**http, "suite": "unit"}, ["x"], True)[0][2:],
                         ["test:unit", "--", "-w", "2", "-t", "a b", "x"])
        self.assertEqual(run.command(http, ["x"], True)[0][2:],
                         ["test:integration:http", "--", "--runInBand", "--bail", "-t", "a b", "x"])
        self.assertNotIn("--bail", run.command(http, ["x"], False)[0])

    def test_a_test_run_cannot_write_the_job_summary(self):
        with patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": "x"}):
            self.assertNotIn("GITHUB", run.execute([sys.executable, "-c", "import os; print(*os.environ)"], ".")[1])

    def test_table_cells_are_escaped(self):
        self.assertEqual(run.cell("a|b `c`\r\nd"), "a\\|b \\`c\\` d")
