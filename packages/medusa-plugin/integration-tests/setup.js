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

// Measurement on Medusa 2.25.9 only: RBAC isn't installed there, so the user-to-role link doesn't exist and every spec that
// links its user to a role stops in setup. Skip that link and leave RBAC off, so the rest of those specs runs. Specs about
// roles still fail.
if (process.env.TEST_TYPE === "integration:http") {
  const { Link } = require("@medusajs/framework/modules-sdk")
  const { FeatureFlag } = require("@medusajs/framework/utils")
  const create = Link.prototype.create
  Link.prototype.create = async function (link, context) {
    const links = (Array.isArray(link) ? link : [link]).filter(entry => !(entry.user && entry.rbac))
    return links.length ? create.call(this, links, context) : []
  }
  const setFlag = FeatureFlag.setFlag.bind(FeatureFlag)
  FeatureFlag.setFlag = (key, value) => { if (key !== "rbac") setFlag(key, value) }
}

// Measurement only: a test that fails on an HTTP error hands jest the raw request and response, which point at each other, and
// the worker dies on them ("Converting circular structure to JSON") with the whole file's results. Drop the raw request; the
// error keeps its status, body and message. medusaIntegrationTestRunner imports axios as an ES module, so this does too.
if (process.env.TEST_TYPE === "integration:http") {
  import("axios").then(({ default: axios }) => {
    const create = axios.create
    axios.create = (...args) => {
      const api = create(...args)
      api.interceptors.response.use(undefined, error => {
        delete error.request
        if (error.response) delete error.response.request
        throw error
      })
      return api
    }
  })
}
