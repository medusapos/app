"""Runs one part of one mutation list on the tested commit (see README.md)."""
from contextlib import suppress
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time

import plan

MIN_LIMIT, MAX_LIMIT = 240, 900  # seconds for one mutation run
SUMMARY = re.compile(r"^[ \t]*Tests:?[ \t]+(\d+ (?:failed|passed|skipped|todo)\b.*)$", re.M)
FAILED_VITEST = re.compile(r"^ *FAIL +(\S+ > .+)$", re.M)
# jest starts the name with " › " when the describe around the test has an empty name, as in the plugin's http suites.
FAILED_JEST = re.compile(r"^  ● (?: › )*(?!Console$|Test suite failed to run$)(\S.*)$", re.M)

# One line per test file that ran. jest prints none for a file whose tests were all skipped, vitest counts them.
FILE_VITEST = re.compile(r"^ ✓ (\S+) \((\d+) tests?(?: \| (\d+) skipped)?\)", re.M)
FILE_JEST = re.compile(r"^ ?PASS  ?(\S+)(?: \([^()]*\))?$", re.M)


class Stop(Exception):
    """The run can't go on; the message says why."""


def command(spec, patterns, mutated):
    """The argument list, and the folder it runs in."""
    rest = [*(["-t", spec["testName"]] if "testName" in spec else []), *patterns]
    if spec["kind"] == "app":
        return ["pnpm", "exec", "vitest", "run", "--maxWorkers=2", *rest], "."
    if spec["suite"] == "unit":
        return ["npm", "run", "test:unit", "--", "-w", "2", *rest], "packages/medusa-plugin"
    bail = ["--bail"] if mutated else []
    return ["npm", "run", "test:integration:http", "--", "--runInBand", *bail, *rest], "packages/medusa-plugin"


def execute(argv, cwd, limit=None):
    """Returns the exit code (None after a time-out), the output without colour codes, and the seconds it took."""
    # Without GITHUB_*, vitest adds no annotations and no test can write this job's summary.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GITHUB_") and key != "FORCE_COLOR"}
    started = time.monotonic()
    # A file, not a pipe: a process left behind would hold a pipe open and the read would never end.
    with tempfile.TemporaryFile() as log:
        process = subprocess.Popen(argv, cwd=cwd, env={**env, "NO_COLOR": "1"}, stdin=subprocess.DEVNULL, stdout=log,
                                   stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = process.wait(limit)
        except subprocess.TimeoutExpired:
            code = None
        finally:
            with suppress(ProcessLookupError, PermissionError):  # Nothing is left (macOS: PermissionError).
                os.killpg(process.pid, signal.SIGKILL)  # The program and its workers are one group.
            process.wait()
        log.seek(0)
        output = log.read().decode("utf-8", "replace")
    return code, re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", output).replace("\r", ""), time.monotonic() - started


def counts(output):
    """Failed and passed tests in the last summary line of vitest or jest; a suite that did not load is no test."""
    line = (SUMMARY.findall(output) or [""])[-1]
    return tuple(sum(map(int, re.findall(rf"(\d+) {word}\b", line))) for word in ("failed", "passed"))


def failed_names(output):
    return list(dict.fromkeys(FAILED_VITEST.findall(output) + FAILED_JEST.findall(output)))[:5]


def check_ran(patterns, output):
    """After a run that succeeded: every pattern must be in the path of a test file that ran."""
    if re.search(r"^Tests:.*\btodo\b", output, re.M):
        raise Stop("jest shows a file with only todo tests as passed, so a list can't use files with todo tests")
    ran = FILE_JEST.findall(output) + [path for path, tests, skipped in FILE_VITEST.findall(output)
                                       if int(tests) > int(skipped or 0)]
    for pattern in patterns:
        if not any(pattern in path for path in ran):
            raise Stop(f"no test ran in a file with {pattern!r} in its path: check tests, baseline and testName")


def verdict(code, output):
    failed, passed = counts(output)
    if code is None:
        return "TIMEOUT"
    if code:
        return "KILLED" if failed else "ERROR"
    if failed or not passed:
        raise Stop("the command succeeded, but its summary does not say that tests passed: check tests and testName")
    return "SURVIVED"


def target(root, file):
    path = Path(root, file).resolve()
    if not (path.is_relative_to(Path(root).resolve()) and path.is_file()):
        raise Stop(f"{file} is not a regular file inside the checkout")
    return path


def tail(output):
    # The mark keeps GitHub from reading a line as a workflow command ("::error").
    print("\n".join(f"  | {line}" for line in output.rstrip().split("\n")[-40:]), flush=True)


def cell(value):
    return re.sub(r"([\\|`<])", r"\\\1", re.sub(r"\s*[\r\n]+\s*", " ", value))


def report(summary, name, result, failed=()):
    print(f"{name}: {result}", *(f"  - {test}" for test in failed), sep="\n", flush=True)
    # Row by row, so a job that reaches its limit still shows what it did.
    with open(summary, "a", encoding="utf-8") as file:
        file.write(f"| {cell(name)} | {cell(result)} | {'<br>'.join(map(cell, failed))} |\n")


def mutate(spec, mutation, root, limit):
    """Returns the verdict and the output."""
    path = target(root, mutation["file"])
    original, find = path.read_bytes(), mutation["find"].encode()
    found = len(re.findall(b"(?=" + re.escape(find) + b")", original))  # Overlapping places count too.
    if found != 1:
        return f"SKIPPED (find occurs {found} times)", ""
    argv, folder = command(spec, spec["tests"], True)
    try:
        path.write_bytes(original.replace(find, mutation["replace"].encode()))
        code, output, _ = execute(argv, Path(root, folder), limit)
    finally:
        path.write_bytes(original)
    if code == 0:
        check_ran(spec["tests"], output)
    return verdict(code, output), output


def run(spec, mutations, root, summary, title):
    """Runs the baseline and the mutations; returns whether the job is good."""
    with open(summary, "a", encoding="utf-8") as file:
        file.write(f"### {title}\n\n| Run | Verdict | Failed tests |\n| --- | --- | --- |\n")
    for mutation in mutations:
        target(root, mutation["file"])
    baseline = spec.get("baseline", spec["tests"])
    argv, folder = command(spec, baseline, False)
    code, output, seconds = execute(argv, Path(root, folder))
    passed = counts(output)[1]
    green = code == 0 and passed > 0
    report(summary, "BASELINE", f"{passed} passed" if green else "baseline not green",
           () if green else failed_names(output))
    if not green:
        tail(output)
    if code == 0:
        check_ran(baseline, output)
    if not green:
        return False
    same = set(baseline) == set(spec["tests"])
    if seconds >= MAX_LIMIT and same:
        raise Stop(f"the baseline took {seconds:.0f} s and a mutation run gets {MAX_LIMIT} s at most: name fewer tests")
    good = True
    for mutation in mutations:
        result, output = mutate(spec, mutation, root, min(MAX_LIMIT, max(MIN_LIMIT, 5 * seconds)))
        failed, ran = counts(output)
        fewer = f" ({ran} of {passed} tests ran)" if result == "SURVIVED" and same and ran < passed else ""
        caught = f" ({failed} of {failed + ran} tests failed)" if result == "KILLED" else ""
        report(summary, f"MUT {mutation['name']}", result + fewer + caught,
               failed_names(output) if result == "KILLED" else ())
        if result == "ERROR":
            tail(output)
        good = good and result in ("KILLED", "SURVIVED", "TIMEOUT")
    changed = subprocess.run(["git", "-C", str(root), "status", "--porcelain", "--untracked-files=no"],
                             capture_output=True, text=True, check=True).stdout
    if changed:
        print(f"The checkout is changed after the run:\n{changed}", flush=True)
    return good and not changed


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))  # An ended job still writes the file back.
    name, part = os.environ["LIST"], int(os.environ["PART"])
    path = Path(__file__).resolve().parents[2] / "mutations" / f"{name}.json"
    spec = json.loads(path.read_text(encoding="utf-8"))  # plan.py accepted it at this same commit.
    try:
        sys.exit(not run(spec, plan.split(spec)[part - 1], Path(os.environ["TESTED"]).resolve(),
                         os.environ["GITHUB_STEP_SUMMARY"], f"{name}, part {part}"))
    except Stop as stop:
        sys.exit(f"Stopped: {stop}.")
