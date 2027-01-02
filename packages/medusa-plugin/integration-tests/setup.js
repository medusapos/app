const { MetadataStorage } = require("@medusajs/framework/mikro-orm/core")
const { resolveTestPort } = require("./test-port")

MetadataStorage.clear()
// get-port checks then binds, so two checkouts raced to one port (EADDRINUSE :::53786, 2026-09-29).
// Only the HTTP suite gets a derived port; every other TEST_TYPE is left as before (see resolveTestPort).
const port = resolveTestPort(process.env, require("node:path").resolve(__dirname, ".."), Number(process.env.JEST_WORKER_ID || 1))
if (port) process.env.PORT = port

// Medusa runs the plugin's cron jobs in the HTTP suite too, and tally-terminal-sweep (every 15 minutes) once ticked in the
// middle of a terminal test and used up its scripted Stripe failure (#1652). No plugin job is scheduled here; a spec that
// needs one imports it and calls it.
if (process.env.TEST_TYPE === "integration:http") {
  const { JobLoader } = require("@medusajs/framework/jobs")
  const register = JobLoader.prototype.register
  JobLoader.prototype.register = function (job) {
    if (!job.config.name.startsWith("tally-")) register.call(this, job)
  }
}

// Medusa's role module isn't part of this line's tests. Specs that give their login a role get no role and no role check; what
// they test besides still runs. Tests about roles are named in not-yet.json.
if (process.env.TEST_TYPE === "integration:http") {
  const { Link } = require("@medusajs/framework/modules-sdk")
  const { FeatureFlag } = require("@medusajs/framework/utils")
  const { container } = require("@medusajs/framework")
  const create = Link.prototype.create
  Link.prototype.create = async function (link, context) {
    const links = (Array.isArray(link) ? link : [link]).filter(entry => !(entry.user && entry.rbac))
    return links.length ? create.call(this, links, context) : []
  }
  const setFlag = FeatureFlag.setFlag.bind(FeatureFlag)
  FeatureFlag.setFlag = (key, value) => { if (key !== "rbac") setFlag(key, value) }
  const some = async list => list.map((entry, n) => ({ ...entry, id: `no_roles_here_${n}` }))
  container.register("rbac", { resolve: () => ({
    listRbacRoles: () => some([{}]), createRbacRoles: some, createRbacRolePolicies: some,
    listRbacPolicies: ({ key }) => some([].concat(key).map(key => ({ key }))),
  }) })
  require("./axios-errors.cjs")
}
