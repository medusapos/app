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
