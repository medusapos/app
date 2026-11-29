import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, CommandResult, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import feeFixture from '../../src/workflows/tally-order-create/__fixtures__/order-create-v5-fee.json'
import { seed } from './seed'

type Sale = CommandEnvelope<OrderCreatePayload & { display: NonNullable<OrderCreatePayload['display']> }>

jest.setTimeout(180000)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>
    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const email = 'cash-rounding-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    function setIncrement(value: string) {
      return container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: value } })
    }

    function command(exact: number, minor?: number): Sale {
      const sale = structuredClone(feeFixture) as unknown as Sale
      const payload = sale.payload
      sale.id = randomUUID()
      sale.version = 7
      sale.createdAt = payload.createdAt = new Date().toISOString()
      payload.clientOrderId = randomUUID()
      delete payload.customer
      delete payload.sessionId
      delete payload.fees
      delete payload.display.fees
      const line = payload.lines[0], payment = payload.payments[0]
      Object.assign(line, { variantId: data.variantA, clientLineId: randomUUID(), unitPriceMinor: exact })
      payload.pricesIncludeTax = true
      payload.subtotalMinor = Math.round(exact / 1.19)
      payload.taxMinor = exact - payload.subtotalMinor
      payload.totalMinor = exact + (minor ?? 0)
      Object.assign(payload.display, { taxInclusive: true, lines: [{ clientLineId: line.clientLineId, amountMinor: exact, discounts: [] }],
        subtotalMinor: exact, taxMinor: payload.taxMinor, totalMinor: payload.totalMinor })
      payload.taxByRate = [{ ratePpm: 190000, netMinor: payload.subtotalMinor, taxMinor: payload.taxMinor, grossMinor: exact }]
      payment.clientPaymentId = randomUUID()
      payment.amountMinor = payload.totalMinor
      if (minor !== undefined) payload.cashRoundings = [{ paymentId: payment.clientPaymentId, minor }]
      return sale
    }

    async function post(sale: Sale): Promise<CommandResult> {
      const response = await api.post('/tally/v1/commands', { commands: [sale] }, { headers, validateStatus: () => true })
      expect(response.status).toBe(200)
      expect(response.data.results).toHaveLength(1)
      return response.data.results[0]
    }

    function ordersFor(sale: Sale) {
      return container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order')
        .whereRaw("metadata->>'tally_client_id' = ?", [sale.payload.clientOrderId])
    }

    async function readOrder(result: CommandResult, exact: number) {
      expect(result.status).toBe('applied')
      expect(result.serverRefs!.totalMinor).toBe(exact)
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'total_mismatch' }))
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', filters: { id: result.serverRefs!.orderId },
        fields: ['id', 'metadata', 'payment_collections.amount', 'payment_collections.captured_amount'],
      })
      expect(order.payment_collections.map(collection => [Number(collection.amount), Number(collection.captured_amount)]))
        .toEqual([[exact / 100, exact / 100]])
      return order
    }

    async function expectRejected(sale: Sale, code: 'cash_rounding_invalid' | 'store_configuration') {
      const result = await post(sale)
      expect(result).toMatchObject({ id: sale.id, status: 'rejected', error: { code } })
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      if (code === 'store_configuration') expect(await ledger.listTallyCommands({ id: sale.id })).toHaveLength(0)
      else expect(await ledger.retrieveTallyCommand(sale.id)).toMatchObject({ status: 'rejected', result })
      expect(await ordersFor(sale)).toHaveLength(0)
    }

    it('case 1: a cash sale rounded down captures the exact total and replays once', async () => {
      await setIncrement('0.05')
      const sale = command(1192, -2)
      const result = await post(sale)
      const order = await readOrder(result, 1192)
      expect(order.metadata.tally_cash_roundings).toEqual(sale.payload.cashRoundings)
      expect(order.metadata.tally_pos_totals.settlement).toMatchObject({ totalMinor: 1190, cashRoundingMinor: -2 })
      expect(order.metadata.tally_payments).toEqual(sale.payload.payments)
      expect(await post(sale)).toMatchObject({ status: 'duplicate', serverRefs: result.serverRefs })
      expect(await ordersFor(sale)).toHaveLength(1)
    })

    it('case 2: a split sale with its cash leg rounded up captures the exact total', async () => {
      await setIncrement('0.05')
      const sale = command(1193, 2)
      sale.payload.payments[0].amountMinor = 195
      sale.payload.payments.unshift({ clientPaymentId: randomUUID(), method: 'external', amountMinor: 1000 })
      await readOrder(await post(sale), 1193)
    })

    it('case 3: an unknown payment and a rounding as large as the increment are each rejected without an order', async () => {
      await setIncrement('0.05')
      const unknown = command(1192, -2)
      unknown.payload.cashRoundings![0].paymentId = randomUUID()
      await expectRejected(unknown, 'cash_rounding_invalid')
      await expectRejected(command(1190, 5), 'store_configuration')
    })

    it('case 4: an off-list or absent increment refuses rounded sales only, and fixing the region allows retry', async () => {
      for (const value of ['0.07', '']) {
        const region = await setIncrement(value)
        if (value === '') expect(region.metadata ?? {}).not.toHaveProperty('tally_cash_rounding_increment')
        const sale = command(1192, -2)
        await expectRejected(sale, 'store_configuration')
        await readOrder(await post(command(1192)), 1192)
        if (value === '') {
          await setIncrement('0.05')
          await readOrder(await post(sale), 1192)
        }
      }
    })
  },
})
