// Measurement only: a test that fails on an HTTP error hands jest the raw request and response, which point at each other, and
// the worker dies on them ("Converting circular structure to JSON") with the whole file's results. Drop the raw request; the
// error keeps its status, body and message. medusaIntegrationTestRunner imports axios as an ES module, so this does too.
// A .cjs file, because jest compiles .js and would turn this import() into require(), which is another copy of axios.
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
