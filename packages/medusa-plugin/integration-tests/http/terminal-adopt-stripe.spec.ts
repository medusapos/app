import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)
const openedAt = '2026-01-01T08:00:00.000Z'
const built = '../../.medusa/server/src'

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer, data: Awaited<ReturnType<typeof seed>>, headers: Record<string, string>, restoreFetch: () => void
    beforeAll(() => { restoreFetch = installFakeStripeFetch() })
    afterAll(() => restoreFetch())
    beforeEach(async () => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test' })
      container = getContainer()
      data = await seed(container)
      const email = `refund-${randomUUID()}@example.com`, password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({ [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: 'role_super_admin' } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = (type: string, payload: Record<string, unknown>, version = 1) => ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 })
    const send = async (item: ReturnType<typeof command>) => (await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })).data
    const result = async (item: ReturnType<typeof command>) => (await send(item)).results[0]

    async function sell() {
      const sessionId = randomUUID(), registerId = randomUUID(), clientLineId = randomUUID(), cardId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const totalMinor = 1200, subtotalMinor = Math.round(totalMinor / 1.19), taxMinor = totalMinor - subtotalMinor
      const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId: cardId, amountMinor: totalMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
      expect(collect).toMatchObject({ ok: true, state: 'pending' })
      fakeStripe.present('tmr_A', '4242424242424242')
      const query = new URLSearchParams({ clientPaymentId: cardId, paymentIntentId: collect.paymentIntentId })
      expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
      const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity: 3, unitPriceMinor: 400 }], subtotalMinor, taxMinor, totalMinor,
        payments: [{ clientPaymentId: cardId, method: 'external', amountMinor: totalMinor, reference: collect.paymentIntentId }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: totalMinor, discountMinor: 0, taxMinor, totalMinor,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }] }, 3))
      expect(sale).toMatchObject({ status: 'applied', serverRefs: { totalMinor } })
      const orderId: string = sale.serverRefs.orderId
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
        fields: ['items.id', 'payment_collections.payments.id', 'payment_collections.payments.provider_id'] })
      const live = order.payment_collections!.flatMap(collection => collection!.payments!)
      const card = live.find(part => part?.provider_id === 'pp_stripe_terminal')!.id
      return { orderId, sessionId, registerId, lineId: order.items![0]!.id, card }
    }
    function refund(sale: Awaited<ReturnType<typeof sell>>) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId,
        lines: [{ orderLineId: sale.lineId, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 400,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
    }

    // Pins the installed @medusajs/payment and @medusajs/payment-stripe. If the key changes, adopt-stripe refuses everything.
    it('K1 a till card refund sends the Medusa refund id as the Stripe idempotency key', async () => {
      const sale = await sell()
      expect(await result(refund(sale))).toMatchObject({ status: 'applied' })
      const rows = await db()('refund').where({ payment_id: sale.card }).select('id')
      expect(rows).toHaveLength(1)
      expect(rows[0].id).toMatch(/^ref_/)
      const refunds = fakeStripe.refunds()
      expect(refunds).toHaveLength(1)
      expect(fakeStripe.refundKey(refunds[0].id)).toBe(rows[0].id)
      const { stripeTerminal } = require(`${built}/modules/tally-terminal/stripe-terminal`)
      const { refundIdempotencyKey } = require(`${built}/modules/tally-terminal/refund-event`)
      expect(await refundIdempotencyKey(stripeTerminal('sk_test_x'), refunds[0])).toBe(rows[0].id)
    })

    it('K2 losing the answer parks the refund with one Stripe refund and no Medusa refund row', async () => {
      const sale = await sell()
      fakeStripe.loseNextRefund()
      expect(await send(refund(sale))).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(await db()('refund').where({ payment_id: sale.card })).toHaveLength(0)
      const refunds = fakeStripe.refunds()
      expect(refunds).toHaveLength(1)
      const key = fakeStripe.refundKey(refunds[0].id)
      expect(key).toMatch(/^ref_/)
      expect(await db()('refund').where({ id: key })).toHaveLength(0)
    })
  },
})
