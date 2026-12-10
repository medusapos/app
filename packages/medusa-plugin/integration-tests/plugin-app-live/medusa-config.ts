import path from 'node:path'
import { defineConfig } from '@medusajs/framework/utils'
import { LIVE_ENV, requireTestKey } from '../live/stripe-account'

const locationId = process.env[LIVE_ENV.LOCATION], readerId = process.env[LIVE_ENV.READER], webhookSecret = process.env[LIVE_ENV.WEBHOOK_SECRET]
if (!locationId || !readerId || !webhookSecret) throw new Error('run the live suite through scripts/stripe-terminal-live.ts')

module.exports = defineConfig({
  projectConfig: {
    http: {
      storeCors: 'http://localhost', adminCors: 'http://localhost', authCors: 'http://localhost',
      jwtSecret: 'integration-test-jwt-secret', cookieSecret: 'integration-test-cookie-secret',
    },
  },
  modules: [{
    resolve: '@medusajs/medusa/payment',
    options: { providers: [{
      resolve: '@medusajs/medusa/payment-stripe', id: 'terminal', options: { apiKey: requireTestKey(), capture: false, webhookSecret },
    }] },
  }],
  plugins: [{ resolve: path.resolve(__dirname, '../..'), options: {
    terminal: { providerId: 'pp_stripe_terminal', locationId, readerIds: [readerId], defaultReaderId: readerId },
  } }],
})
