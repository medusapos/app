import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).with_name("mutations")))
import plan  # noqa: E402
import premium_stand_in  # noqa: E402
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
# A suite whose describe has an empty name, as medusaIntegrationTestRunner makes it.
JEST_EMPTY = """FAIL integration-tests/http/refunds.spec.ts (31.2 s)
  ● Console

    console.info
      Error: a logged one

      at log (src/x.ts:3:5)

  ●  › W6 resume pays nothing

    expect(received).toBe(expected) // Object.is equality

    Expected: 200
    Received: 500

    > 12 |     expect(response.status).toBe(200)
         |                             ^

      at Object.<anonymous> (integration-tests/http/refunds.spec.ts:12:29)

  ●  › the cap › holds

    Request failed with status code 500

Test Suites: 1 failed, 1 total
Tests:       2 failed, 9 skipped, 5 passed, 16 total
"""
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
    runs.write(" ".join(["run", *sys.argv[1:]]) + "\\n")
if "HANG" in source:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    pathlib.Path(os.environ["CHILD"]).write_text(str(child.pid))
    time.sleep(60)
if "DIRTY" in source:
    pathlib.Path("other.txt").write_text("changed")
output, code = "GREEN_OUTPUT", int(os.environ["GREEN_CODE"])
for word, *answer in (("KILL", "KILLED_OUTPUT", 1), ("LOAD", "LOAD_OUTPUT", 1), ("CRASH", "", 1), ("NONE", "", 0),
                      ("FEWER", "FEWER_OUTPUT", 0)):
    output, code = answer if word in source else (output, code)
print(os.environ.get(output, ""))
sys.exit(code)
"""
OUTPUTS = {"KILLED_OUTPUT": JEST_RED, "LOAD_OUTPUT": JEST_LOAD, "GREEN_CODE": "0",
           "GREEN_OUTPUT": "PASS apps/a.test.tsx\nPASS apps/b.test.tsx\nTests:       12 passed, 12 total",
           "FEWER_OUTPUT": "PASS apps/a.test.tsx\nPASS apps/b.test.tsx\nTests:       2 skipped, 10 passed, 12 total"}
RUN_A, RUN_B = "run apps/a.test.tsx\n", "run apps/b.test.tsx\n"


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

    def test_sixty_jobs_are_accepted_and_sixty_one_refused(self):
        git(self.root, "update-ref", "refs/remotes/origin/main", self.sha)
        many = a_list(sha=self.sha, perJob=1, mutations=[mutation(f"m{number}") for number in range(59)])
        self.assertEqual(self.plan(one=many, two=a_list(sha=self.sha, kind="plugin", suite="unit"))[1], [])
        faults = self.plan(three=a_list(sha=self.sha))[1]
        self.assertEqual(len(faults), 1)
        self.assertRegex(faults[0], "61 jobs .* 60 at most: raise perJob")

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
                        patch.object(run, "command", lambda _, patterns, __: ([sys.executable, "-c", FAKE, *patterns], "."))):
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
        self.assertEqual(self.log.getvalue(), "BASELINE: 12 passed\nMUT a: KILLED (4 of 38 tests failed)\n"
                                              "  - the cap › holds › at zero\nMUT b: SURVIVED\n")
        self.assertIn("| MUT a | KILLED (4 of 38 tests failed) | the cap › holds › at zero |\n| MUT b | SURVIVED |  |\n",
                      self.summary.read_text(encoding="utf-8"))

    def test_an_error_is_not_killed_and_fails_the_job(self):
        self.assertFalse(self.job(mutation("load", "LOAD"), mutation("crash", "CRASH"), mutation("after")))
        for line in ("MUT load: ERROR\n", "  |     SyntaxError: ", "MUT crash: ERROR\n", "MUT after: KILLED (4 "):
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
        self.assertEqual(self.runs.read_text(), RUN_A)

    def test_a_red_or_empty_baseline_runs_no_mutation(self):
        for code, output in (("1", JEST_RED), ("1", OUTPUTS["GREEN_OUTPUT"]), ("0", "Tests:       12 skipped, 12 total"),
                             ("0", "No test files found, exiting with code 0")):
            stops = self.assertRaisesRegex(run.Stop, "'apps/a.test.tsx'") if code == "0" else contextlib.nullcontext()
            self.runs.unlink(missing_ok=True)
            with patch.dict(os.environ, {"GREEN_OUTPUT": output, "GREEN_CODE": code}), stops:
                self.assertFalse(self.job(mutation()))
            self.assertIn("BASELINE: baseline not green\n", self.log.getvalue())
            self.assertIn(f"  | {output.splitlines()[-1]}\n", self.log.getvalue())
            self.assertEqual(self.runs.read_text(), RUN_A)

    def test_a_pattern_without_a_file_that_ran_stops_the_baseline_and_the_mutation_run(self):
        both = ["apps/a.test.tsx", "apps/b.test.tsx"]
        for output in ("PASS apps/a.test.tsx\nTests:       12 passed, 12 total",
                       " ✓ apps/a.test.tsx (12 tests) 5ms\n ↓ apps/b.test.tsx (3 tests | 3 skipped)\n Tests  12 passed",
                       " ✓ apps/a.test.tsx (12 tests) 5ms\n ✓ apps/b.test.tsx (3 tests | 3 skipped) 1ms\n Tests  12 passed"):
            with patch.dict(os.environ, {"GREEN_OUTPUT": output}), self.assertRaisesRegex(run.Stop, "'apps/b.test.tsx'"):
                self.job(mutation(), tests=both)
            self.assertEqual(self.runs.read_text(), "run apps/a.test.tsx apps/b.test.tsx\n")
            self.runs.unlink()
            with patch.dict(os.environ, {"FEWER_OUTPUT": output}), self.assertRaisesRegex(run.Stop, "'apps/b.test.tsx'"):
                self.job(mutation(replace="FEWER"), tests=both)
            self.assertIn("BASELINE: 12 passed\n", self.log.getvalue())
            self.runs.unlink()

    def test_the_baseline_option_is_the_first_run_only(self):
        self.assertTrue(self.job(mutation(replace="FEWER"), baseline=["apps/b.test.tsx"]))
        self.assertEqual(self.runs.read_text(), RUN_B + RUN_A)
        self.assertIn("MUT m: SURVIVED\n", self.log.getvalue())  # Other patterns: the numbers can't be compared.
        with self.assertRaisesRegex(run.Stop, "'apps/gone'"):
            self.job(mutation(replace="ok"), tests=["apps/a.test.tsx", "apps/gone"], baseline=["apps/b.test.tsx"])

    def test_fewer_tests_than_the_baseline_are_named(self):
        self.assertTrue(self.job(mutation("less", "FEWER"), mutation("same", "ok")))
        self.assertIn("MUT less: SURVIVED (10 of 12 tests ran)\nMUT same: SURVIVED\n", self.log.getvalue())

    def test_the_script_runs_the_mutations_of_its_part(self):
        folder, programs = self.outside / "lists", self.outside / "programs"
        shutil.copytree(Path(run.__file__).parent, folder / "scripts/mutations")
        (folder / "mutations").mkdir()
        (folder / "mutations/one.json").write_text(
            json.dumps(a_list(perJob=1, mutations=[mutation(name, "ok") for name in "abc"])))
        programs.mkdir()
        (programs / "pnpm").write_text(f"#!{sys.executable}\nprint({OUTPUTS['GREEN_OUTPUT']!r})\n")
        (programs / "pnpm").chmod(0o755)
        environment = {**os.environ, "PATH": f"{programs}{os.pathsep}{os.environ['PATH']}", "LIST": "one", "PART": "2",
                       "TESTED": str(self.root), "GITHUB_STEP_SUMMARY": str(self.summary)}
        result = subprocess.run([sys.executable, str(folder / "scripts/mutations/run.py")], env=environment,
                                capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout), (0, "BASELINE: 12 passed\nMUT b: SURVIVED\n"), result.stderr)

    def test_a_run_without_a_passed_test_stops_instead_of_surviving(self):
        with self.assertRaisesRegex(run.Stop, "'apps/a.test.tsx'"):
            self.job(mutation(replace="NONE"))
        with patch.dict(os.environ, {"FEWER_OUTPUT": "PASS apps/a.test.tsx\nTests:       1 todo, 1 total"}), \
                self.assertRaisesRegex(run.Stop, "todo"):
            self.job(mutation(replace="FEWER"))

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

    def test_names_of_a_suite_with_an_empty_describe_name(self):
        self.assertEqual(self.read(JEST_EMPTY), ((2, 5), ["W6 resume pays nothing", "the cap › holds"], "KILLED"))

    def test_headings_that_are_no_test_give_no_name(self):
        for heading in ("Console", "Test suite failed to run"):
            for start in ("  ● ", "  ●  ", "  ●  › "):
                with self.subTest(heading=heading, start=start):
                    self.assertEqual(run.failed_names(f"{start}{heading}\n"), [])

    def test_real_lines_of_a_test_file(self):
        # vitest 4.0.18 and jest 29.7. The coloured lines and the skipped counts follow the reporters' source.
        vitest_colour = ("\x1b[2m \x1b[32m✓\x1b[39m\x1b[22m apps/x.test.ts \x1b[2m(\x1b[22m\x1b[2m4 tests\x1b[22m\x1b[2m | "
                         "\x1b[22m\x1b[33m%d skipped\x1b[39m\x1b[2m)\x1b[22m\x1b[32m 23\x1b[2mms\x1b[22m\x1b[39m")
        ran = [" ✓ apps/x.test.ts (1 test) 5ms", " ✓ apps/x.test.ts (33 tests | 2 skipped) 614ms", vitest_colour % 3,
               "PASS apps/x.test.ts", "PASS apps/x.test.ts (47.534 s)", "PASS apps/x.test.ts (5.1 s, 90 MB heap size)",
               "\x1b[0m\x1b[7m\x1b[1m\x1b[32m PASS \x1b[39m\x1b[22m\x1b[27m\x1b[0m \x1b[2mapps/\x1b[22m\x1b[1mx.test.ts\x1b[22m"]
        not_run = [vitest_colour % 4, " ↓ apps/x.test.ts (2 tests | 2 skipped)", "FAIL apps/x.test.ts",
                   "stdout | apps/x.test.ts > opens", "   ✓ apps/x.test.ts (2 tests) 5ms", ""]
        for line in ran + not_run:
            clean = run.execute([sys.executable, "-c", "import sys; print(sys.argv[1])", line], ".")[1]
            with self.subTest(line=line), \
                    contextlib.nullcontext() if line in ran else self.assertRaisesRegex(run.Stop, "'x.test'"):
                run.check_ran(["x.test"], clean)

    def test_every_pattern_counts_whatever_its_place(self):
        for patterns in (["apps/gone.test.ts", "apps/x.test.ts"], ["apps/x.test.ts", "apps/gone.test.ts"]):
            with self.subTest(patterns=patterns), self.assertRaisesRegex(run.Stop, "'apps/gone.test.ts'"):
                run.check_ran(patterns, " ✓ apps/x.test.ts (2 tests) 5ms\n")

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


class StandInTests(unittest.TestCase):
    CHECK = """
Object.getOwnPropertyDescriptors(globalThis); // The first look makes Node itself add two symbols.
const before = Object.getOwnPropertyDescriptors(globalThis);
const { setPremiumFlag } = await import('rxdb-premium/plugins/shared');
const { getRxStorageWorker, exposeWorkerRxStorage } = await import('rxdb-premium/plugins/storage-worker');
const { getRxStorageSQLite } = await import('rxdb-premium/plugins/storage-sqlite');
setPremiumFlag();
const after = Object.getOwnPropertyDescriptors(globalThis);
const keys = new Set([...Reflect.ownKeys(before), ...Reflect.ownKeys(after)]);
console.log([...keys].filter((key) => !Object.is(before[key]?.value, after[key]?.value) || !before[key] || !after[key]).length);
for (const locked of [getRxStorageWorker, exposeWorkerRxStorage, getRxStorageSQLite]) {
  try { locked({}); console.log('returned'); } catch (error) { console.log(error.message); }
}
"""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name, "tested")
        self.package = self.root / "node_modules/.pnpm/p/node_modules/rxdb-premium"
        self.link = self.root / "apps/expo/node_modules/rxdb-premium"
        self.package.mkdir(parents=True)
        self.link.parent.mkdir(parents=True)
        self.link.symlink_to(self.package)
        self.exports("./dist/esm/plugins/%s/index.js")

    def exports(self, place):
        entries = {f"./plugins/{name}": {"require": "./dist/cjs/x.js", "import": place % name}
                   for name in premium_stand_in.PLUGINS}
        (self.package / "package.json").write_text(json.dumps({"name": "rxdb-premium", "exports": entries}))

    def test_node_loads_it_and_it_can_do_nothing(self):
        premium_stand_in.put(self.root)
        script = self.root / "apps/expo/check.mjs"
        script.write_text(self.CHECK)
        result = subprocess.run(["node", str(script)], capture_output=True, text=True)
        self.assertEqual(result.stdout.splitlines(),
                         ["0"] + ["RxDB Premium is not installed in a mutation run"] * 3, result.stderr)

    def test_an_existing_dist_is_left_alone(self):
        (self.package / "dist").mkdir()
        (self.package / "dist/real.js").write_text("real")
        with self.assertRaisesRegex(SystemExit, "already has a dist"):
            premium_stand_in.put(self.root)
        self.assertEqual([path.name for path in (self.package / "dist").iterdir()], ["real.js"])

    def test_a_package_outside_the_checkout_or_other_exports_are_refused(self):
        for place in ("./src/%s.js", "./dist/../../%s.js", "./dist/%s.cjs"):
            self.exports(place)
            with self.assertRaisesRegex(SystemExit, "for the plugin shared"):
                premium_stand_in.put(self.root)
        outside = self.root.parent / "outside"
        self.package.rename(outside)
        self.link.unlink()
        self.link.symlink_to(outside)
        with self.assertRaisesRegex(SystemExit, "not a package inside the checkout"):
            premium_stand_in.put(self.root)
        self.assertEqual([path.name for path in outside.iterdir()], ["package.json"])


if __name__ == "__main__":
    unittest.main()
