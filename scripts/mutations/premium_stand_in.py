"""Puts our own files where an RxDB Premium without its licensed build step has none (see README.md)."""
import json
import os
from pathlib import Path
import sys

THROWS = 'export function %s() {\n  throw new Error("RxDB Premium is not installed in a mutation run");\n}\n'
# What @tallyui/storage-sqlite imports. It calls setPremiumFlag while it loads, so that one returns.
PLUGINS = {
    "shared": "export function setPremiumFlag() {}\n",
    "storage-worker": THROWS % "getRxStorageWorker" + THROWS % "exposeWorkerRxStorage",
    "storage-sqlite": THROWS % "getRxStorageSQLite",
}


def put(root):
    root = Path(root).resolve()
    package = (root / "apps/expo/node_modules/rxdb-premium").resolve()
    if not (package.is_relative_to(root) and (package / "package.json").is_file()):
        sys.exit("Stopped: apps/expo/node_modules/rxdb-premium is not a package inside the checkout.")
    dist = package / "dist"
    if os.path.lexists(dist):
        sys.exit("Stopped: rxdb-premium already has a dist, and a real file is never overwritten.")
    exports = json.loads((package / "package.json").read_text(encoding="utf-8")).get("exports", {})
    files = {dist / "package.json": '{ "type": "module" }\n'}  # Without it Node reads the .js files as CommonJS.
    for plugin, source in PLUGINS.items():
        entry = exports.get(f"./plugins/{plugin}")
        place = (package / str(entry.get("import") if isinstance(entry, dict) else entry)).resolve()
        if not (place.is_relative_to(dist) and place.suffix == ".js"):
            sys.exit(f"Stopped: the exports of rxdb-premium name no .js file in dist for the plugin {plugin}.")
        files[place] = source
    for place, source in files.items():
        place.parent.mkdir(parents=True, exist_ok=True)
        with open(place, "x", encoding="utf-8") as file:
            file.write(source)


if __name__ == "__main__":
    put(os.environ["TESTED"])
