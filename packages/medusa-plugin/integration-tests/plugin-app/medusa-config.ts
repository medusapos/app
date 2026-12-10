import path from 'node:path'
import { defineConfig } from '@medusajs/framework/utils'

module.exports = defineConfig({
  projectConfig: {
    http: {
      storeCors: 'http://localhost', adminCors: 'http://localhost', authCors: 'http://localhost',
      jwtSecret: 'integration-test-jwt-secret', cookieSecret: 'integration-test-cookie-secret',
    },
  },
  // The receipt-email suite needs an email provider; the local one logs instead of sending.
  modules: [{
    resolve: '@medusajs/medusa/notification',
    options: { providers: [{
      resolve: '@medusajs/medusa/notification-local', id: 'local',
      options: { name: 'Local Notification Provider', channels: ['email'] },
    }] },
  }, {
    // The till's card reader registration (ADR 0027 section 1); jest maps `stripe` to integration-tests/fake-stripe.ts.
    resolve: '@medusajs/medusa/payment',
    options: { providers: [{
      resolve: '@medusajs/medusa/payment-stripe', id: 'terminal', options: { apiKey: 'sk_test_fake', capture: false },
    }] },
  }],
  plugins: [{ resolve: path.resolve(__dirname, '../..'), options: {
    experimentalSync: true,
    terminal: { providerId: 'pp_stripe_terminal', locationId: 'tml_test', readerIds: ['tmr_A', 'tmr_B'], defaultReaderId: 'tmr_A' },
  } }],
})
