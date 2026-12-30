"""Reads every mutations/*.json of a mut/ branch and writes the job matrices (see README.md)."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

MAX_JOBS = 60  # in one run


def text(pattern):
    return lambda value: isinstance(value, str) and re.fullmatch(pattern, value) is not None


def patterns(value):
    return isinstance(value, list) and bool(value) and all(map(text(r"(?!-)[A-Za-z0-9._/-]+"), value))


def source_file(value):
    return text(r"(apps|packages|e2e)/.+")(value) and value.isprintable() and ".." not in value.split("/")


# Each field with its check and the end of the sentence that names a fault.
PATTERNS = (patterns, "must be a list, not empty, of patterns of letters, digits and ._/- that don't start with '-'")
LIST = {
    "kind": (lambda value: value in ("app", "plugin"), "must be app or plugin"),
    "sha": (text(r"[0-9a-fA-F]{40}"), "must be the 40 hex digits of a commit"),
    "tests": PATTERNS,
    "mutations": (lambda value: isinstance(value, list) and bool(value), "must be a list that is not empty"),
    "suite": (lambda value: value in ("unit", "http"), "must be unit or http"),
    "baseline": PATTERNS,
    "testName": (text(r"(?!-)[A-Za-z0-9 ,.:_-]+"), "must be letters, digits, spaces and ,.:_- and not start with '-'"),
    "perJob": (lambda value: type(value) is int and 1 <= value <= 30, "must be a whole number from 1 to 30"),
}
# [^\ud800-\udfff]: half a character (a lone surrogate) can't be written to a file.
MUTATION = {
    "name": (text(r"[A-Za-z0-9._-]+"), "must be letters, digits and ._-"),
    "file": (source_file, "must be a path under apps/, packages/ or e2e/ without '..'"),
    "find": (text("[^\ud800-\udfff]+"), "must be a text that is not empty"),
    "replace": (text("[^\ud800-\udfff]*"), "must be a text"),
}


def field_faults(found, fields, optional=()):
    if not isinstance(found, dict):
        return ["the value must be an object"]
    return ([f"{field} is missing" for field in fields if field not in found and field not in optional]
            + [f"{field!r} is not a known field" for field in found if field not in fields]
            + [f"{field} {rule}" for field, (good, rule) in fields.items() if field in found and not good(found[field])])


def list_faults(name, spec):
    faults = field_faults(spec, LIST, ("suite", "baseline", "testName", "perJob"))
    if not text(r"(?!-)[A-Za-z0-9._-]+")(name):
        faults.append("the list name must be letters, digits and ._- and not start with '-'")
    if not isinstance(spec, dict):
        return faults
    if spec.get("kind") in ("app", "plugin") and (spec["kind"] == "plugin") != ("suite" in spec):
        faults.append("suite must be given for a plugin list and left out for an app list")
    names = []
    for number, mutation in enumerate(spec["mutations"] if isinstance(spec.get("mutations"), list) else [], 1):
        found = field_faults(mutation, MUTATION)
        if not found and mutation["find"] == mutation["replace"]:
            found.append("find and replace are the same")
        if not found and mutation["name"] in names:
            found.append(f"name {mutation['name']} is used twice")
        names += [] if found else [mutation["name"]]
        faults += [f"mutation {number}: {fault}" for fault in found]
    return faults


def on_a_branch(root, sha):
    """A fork's pull request can be fetched by its id, but no branch of origin contains it."""
    result = subprocess.run(["git", "-C", str(root), "branch", "-r", "--contains", sha], capture_output=True, text=True)
    return result.returncode == 0 and any(line.strip().startswith("origin/") for line in result.stdout.splitlines())


def split(spec):
    size = spec.get("perJob", 8)
    return [spec["mutations"][start:start + size] for start in range(0, len(spec["mutations"]), size)]


def plan(root):
    """Returns the two matrices and one sentence per fault."""
    matrices, faults = {"app": [], "plugin": []}, []
    paths = sorted(Path(root, "mutations").glob("*.json"))
    for path in paths:
        name = path.name[:-len(".json")]
        try:
            spec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            faults.append(f"{path.name!r}: the file is not readable JSON.")
            continue
        found = list_faults(name, spec)
        if not found and not on_a_branch(root, spec["sha"]):
            found = [f"sha {spec['sha']} is on no branch of origin"]
        faults += [f"{path.name!r}: {fault}." for fault in found]
        if not found:
            parts = len(split(spec))
            matrices[spec["kind"]] += [{"list": name, "part": part, "parts": parts, "sha": spec["sha"],
                                        "suite": spec.get("suite", "")} for part in range(1, parts + 1)]
    jobs = sum(map(len, matrices.values()))
    if jobs > MAX_JOBS:
        faults.append(f"The lists make {jobs} jobs and a run takes {MAX_JOBS} at most: raise perJob or split the lists.")
    if not paths:
        faults.append("There is no list: put at least one mutations/<name>.json on this branch.")
    return matrices, faults


if __name__ == "__main__":
    found_matrices, found_faults = plan(Path.cwd())
    if found_faults:
        sys.exit("\n".join(found_faults))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.writelines(f"{kind}={json.dumps(jobs)}\n" for kind, jobs in found_matrices.items())
