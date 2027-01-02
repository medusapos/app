// This line of the plugin is being moved to Medusa 2.25 in steps. Until a step is done, its HTTP tests are named in
// not-yet.json, so the spec files stay as they are on main. A named test is expected to fail: when it passes, it goes red and
// its name leaves the list. "whole" files are about Medusa's roles alone and are skipped.
const { basename } = require("node:path")
const { TestEnvironment } = require("jest-environment-node")
const notYet = require("./not-yet.json")

const fullName = test => {
  const names = []
  for (let at = test; at.parent; at = at.parent) names.unshift(at.name)
  return names.filter(Boolean).join(" › ")
}

module.exports = class extends TestEnvironment {
  constructor(config, context) {
    super(config, context)
    const file = basename(context.testPath)
    this.skipped = file in notYet.whole
    this.failing = new Set(Object.values(notYet.failing).flatMap(group => group.tests[file] ?? []))
  }

  handleTestEvent(event) {
    if (event.name === "setup" && event.testNamePattern) this.partial = true
    if (event.name === "test_start") {
      if (this.skipped) event.test.mode = "skip"
      else if (this.failing.delete(fullName(event.test))) event.test.failing = true
    }
    // A renamed or removed test must not leave its name behind. A run of some tests only (-t) proves nothing about the rest.
    if (event.name === "run_finish" && !this.skipped && !this.partial && this.failing.size) {
      throw new Error(`not-yet.json names tests that didn't run: ${[...this.failing].join("; ")}`)
    }
  }
}
