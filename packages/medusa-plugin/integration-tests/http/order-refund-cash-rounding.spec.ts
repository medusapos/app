import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandResult } from '@tallyui/core' with { 'resolution-mode': 'import' }
import feeFixture from '../../src/workflows/tally-order-create/__fixtures__/order-create-v5-fee.json'
import { loadSessionFigures } from '../../src/workflows/tally-register-command/figures'
import { seed } from './seed'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)
const openedAt = '2026-01-01T08:00:00.000Z'

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>

    async function login(roleId: string) {
      const email = `refund-${randomUUID()}@example.com`, password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: roleId } })
      const response = await api.post('/auth/user/emailpass', { email, password })
      expect(response.status).toBe(200)
      return { Authorization: `Bearer ${response.data.token}`, 'X-Tally-Protocol': '1' }
    }

    beforeEach(async () => {
      container = getContainer()
      data = await seed(container)
      headers = await login('role_super_admin')
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
    })

    function command<P>(type: string, payload: P, version = 1) {
      return { id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 }
    }
    async function post(commands: unknown[]): Promise<CommandResult[]> {
      const response = await api.post('/tally/v1/commands', { commands }, { headers, validateStatus: () => true })
      expect(response.status).toBe(200)
      expect(response.data.results).toHaveLength(commands.length)
      return response.data.results
    }
    const quote = (payload: Record<string, unknown>) =>
      api.post(`/tally/v1/orders/${payload.orderId}/refund-quote`, payload, { headers, validateStatus: () => true })
    async function applied(commands: unknown[]) {
      const results = await post(commands)
      for (const result of results) expect(result).toMatchObject({ status: 'applied' })
      return results
    }

    async function sell(unitPriceMinor: number, quantity: number, rounding?: number, cardMinor = 0) {
      const session = { sessionId: randomUUID(), registerId: randomUUID() }
      const cashId = randomUUID(), cardId = randomUUID(), clientLineId = randomUUID()
      const exact = quantity * unitPriceMinor, totalMinor = exact + (rounding ?? 0)
      const cashMinor = totalMinor - cardMinor, netMinor = Math.round(exact / 1.19), taxMinor = exact - netMinor
      const { customer, fees, display: { fees: displayFees, ...display }, ...base } = feeFixture.payload
      const sale = command('order.create', {
        ...base, ...session, clientOrderId: randomUUID(), createdAt: openedAt, pricesIncludeTax: true,
        lines: [{ ...base.lines[0], variantId: data.variantA, clientLineId, quantity, unitPriceMinor }],
        subtotalMinor: netMinor, taxMinor, totalMinor,
        payments: [...(cardMinor ? [{ clientPaymentId: cardId, method: 'card', amountMinor: cardMinor }] : []),
          { clientPaymentId: cashId, method: 'cash', amountMinor: cashMinor, tenderedMinor: cashMinor, changeMinor: 0 }],
        ...(rounding === undefined ? {} : { cashRoundings: [{ paymentId: cashId, minor: rounding }] }),
        display: { ...display, taxInclusive: true, subtotalMinor: exact, taxMinor, totalMinor,
          lines: [{ clientLineId, amountMinor: exact, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, netMinor, taxMinor, grossMinor: exact }],
      }, 7)
      const [opened, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 }), sale])
      expect(opened.register!.session!.expected!.cash).toBe(100)
      expect(created.serverRefs!.totalMinor).toBe(exact)
      const orderId = created.serverRefs!.orderId!
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
        fields: ['items.id', 'payment_collections.amount', 'payment_collections.captured_amount'] })
      expect(order.payment_collections!.map(collection => [Number(collection!.amount), Number(collection!.captured_amount)]))
        .toEqual([[exact / 100, exact / 100]])
      return { ...session, orderId, lineId: order.items![0]!.id, cashId, cardId }
    }

    type Till = Awaited<ReturnType<typeof sell>>
    function refund(till: Till, quantity: number, totalMinor: number, cashRoundingMinor?: number, destination = 'cash',
      version = cashRoundingMinor === undefined ? 1 : 2) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: till.orderId, registerId: till.registerId,
        sessionId: till.sessionId, lines: [{ orderLineId: till.lineId, quantity, restock: true }], shippingMinor: 0,
        adjustmentMinor: 0, totalMinor, destination, reason: 'Wrong size', createdAt: openedAt,
        ...(cashRoundingMinor === undefined ? {} : { cashRoundingMinor }) }, version)
    }
    function goodwill(till: Till) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: till.orderId, registerId: till.registerId,
        sessionId: till.sessionId, lines: [], shippingMinor: 0, adjustmentMinor: 248, totalMinor: 248,
        destination: 'cash', reason: 'Goodwill', createdAt: openedAt }, 2)
    }
    async function medusaRefunds(orderId: string) {
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
        fields: ['payment_collections.payments.id', 'payment_collections.payments.refunds.id', 'payment_collections.payments.refunds.amount'] })
      return order.payment_collections!.flatMap(collection => collection!.payments!.flatMap(payment =>
        payment!.refunds!.map(entry => Number(entry!.amount))))
    }
    async function refundRows(orderId: string) {
      const rows = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
        .where({ order_id: orderId }).orderBy('created_at').select('total_minor', 'cash_rounding_minor', 'by_method')
      return rows.map(row => ({ total_minor: Number(row.total_minor), cash_rounding_minor: Number(row.cash_rounding_minor), by_method: row.by_method }))
    }
    function entry(paymentId: string, totalMinor: number) {
      return { id: expect.stringMatching(/^tref_.+:\d$/), paymentId, totalMinor, state: 'succeeded' }
    }
    function cashResult(till: Till, totalMinor: number) {
      return { totalMinor, byMethod: { cash: totalMinor }, refunds: [entry(till.cashId, totalMinor)] }
    }
    async function expectMismatch(till: Till, submission: ReturnType<typeof refund>, expectedRoundingMinor: number, requestedRoundingMinor: number) {
      const [result] = await post([submission])
      expect(result.status).toBe('rejected')
      expect(result).toHaveProperty('released', true)
      expect(result.error).toEqual({ code: 'amount_mismatch', message: expect.any(String), data: { expectedRoundingMinor, requestedRoundingMinor } })
      expect(await refundRows(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([])
    }

    it('CR1: a full cash refund returns the rounded amount to the drawer figures exactly once', async () => {
      const till = await sell(124, 2, 2)
      const sale = await api.get(`/tally/v1/orders?ids=${till.orderId}&allChannels=true`, { headers })
      expect(sale.data.orders[0]).toMatchObject({ id: till.orderId, cashRoundingMinor: 2 })
      const figures = () => loadSessionFigures(container, till.sessionId)
      expect((await figures())!.expected.cash).toBe(350)
      const submission = refund(till, 2, 250, 2)
      const [result] = await applied([submission])
      expect(result.refund).toEqual(cashResult(till, 250))
      expect((await figures())!.expected.cash).toBe(100)
      const [replay] = await post([submission])
      expect(replay.status).toBe('duplicate')
      expect(replay.refund).toEqual(result.refund)
      expect(await medusaRefunds(till.orderId)).toEqual([2.48])
      expect(await refundRows(till.orderId)).toEqual([{ total_minor: 248, cash_rounding_minor: 2, by_method: { cash: 250 } }])
    })

    it('CR2: the first unit refunds exact money; CR3: the last unit also hands back the rounding', async () => {
      const till = await sell(124, 2, 2)
      const [first] = await applied([refund(till, 1, 124)])
      expect(first.refund).toEqual(cashResult(till, 124))
      expect(await medusaRefunds(till.orderId)).toEqual([1.24])
      const firstRow = { total_minor: 124, cash_rounding_minor: 0, by_method: { cash: 124 } }
      expect(await refundRows(till.orderId)).toEqual([firstRow])

      const [last] = await applied([refund(till, 1, 126, 2)])
      expect(last.refund).toEqual(cashResult(till, 126))
      expect(await medusaRefunds(till.orderId)).toEqual([1.24, 1.24])
      expect(await refundRows(till.orderId)).toEqual([firstRow, { total_minor: 124, cash_rounding_minor: 2, by_method: { cash: 126 } }])
    })

    it('CR4: a negative rounding reduces the cash entry but not the Medusa refund', async () => {
      const till = await sell(126, 2, -2)
      const [result] = await applied([refund(till, 2, 250, -2)])
      expect(result.refund).toEqual(cashResult(till, 250))
      expect(await medusaRefunds(till.orderId)).toEqual([2.52])
      expect(await refundRows(till.orderId)).toEqual([{ total_minor: 252, cash_rounding_minor: -2, by_method: { cash: 250 } }])
    })

    it('CR4b: original_method caps the cash leg before applying its negative rounding', async () => {
      const till = await sell(126, 2, -2)
      const [result] = await applied([refund(till, 2, 250, -2, 'original_method')])
      expect(result.refund).toEqual({ totalMinor: 250, byMethod: { cash: 250 },
        refunds: [entry(till.cashId, 248), entry(`${till.orderId}:cash`, 2)] })
      expect(result.refund!.refunds.reduce((sum, part) => sum + part.totalMinor, 0)).toBe(250)
      expect(await medusaRefunds(till.orderId)).toEqual([2.52])
      expect(await refundRows(till.orderId)).toEqual([{ total_minor: 252, cash_rounding_minor: -2, by_method: { cash: 250 } }])
    })

    it('CR5: original_method hands back the rounding on cash, not the card', async () => {
      const till = await sell(1048, 1, 2, 500)
      const [result] = await applied([refund(till, 1, 1050, 2, 'original_method')])
      expect(result.refund).toEqual({ totalMinor: 1050, byMethod: { card: 500, cash: 550 },
        refunds: [entry(till.cardId, 500), entry(till.cashId, 550)] })
      expect(await medusaRefunds(till.orderId)).toEqual([10.48])
      expect(await refundRows(till.orderId)).toEqual([{ total_minor: 1048, cash_rounding_minor: 2, by_method: { card: 500, cash: 550 } }])
    })

    it('CR6: a full refund from an old till hands back only the exact money', async () => {
      const till = await sell(124, 2, 2)
      const [result] = await applied([refund(till, 2, 248)])
      expect(result.refund).toEqual(cashResult(till, 248))
      expect(await medusaRefunds(till.orderId)).toEqual([2.48])
      expect(await refundRows(till.orderId)).toEqual([{ total_minor: 248, cash_rounding_minor: 0, by_method: { cash: 248 } }])
    })

    it('CR7: refusing the wrong rounding leaves the sale available for the correct refund', async () => {
      const till = await sell(124, 2, 2)
      await expectMismatch(till, refund(till, 2, 251, 3), 2, 3)
      const [result] = await applied([refund(till, 2, 250, 2)])
      expect(result.refund).toEqual(cashResult(till, 250))
    })

    it('CR8: a partial refund cannot claim the sale rounding', async () => {
      const till = await sell(124, 2, 2)
      await expectMismatch(till, refund(till, 1, 126, 2), 0, 2)
    })

    it('CR9: an unrounded sale cannot hand back rounding', async () => {
      const till = await sell(125, 2)
      const sale = await api.get(`/tally/v1/orders?ids=${till.orderId}&allChannels=true`, { headers })
      expect(sale.data.orders[0]).not.toHaveProperty('cashRoundingMinor')
      await expectMismatch(till, refund(till, 2, 252, 2), 0, 2)
    })

    it("CR10: a pricing mismatch on a rounded refund reports the till's totals", async () => {
      const till = await sell(124, 2, 2)
      const [refused] = await post([refund(till, 2, 251, 2)])
      expect(refused.status).toBe('rejected')
      expect(refused).toHaveProperty('released', true)
      expect(refused.error).toEqual({ code: 'amount_mismatch', message: expect.any(String), data: { expectedMinor: 251, serverMinor: 250 } })
      expect(await refundRows(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      const [result] = await applied([refund(till, 2, 250, 2)])
      expect(result.refund).toEqual(cashResult(till, 250))
    })

    it.each([
      { name: 'CR11: no cash entry can take the negative rounding', unit: 251, rounding: -2, cardPaid: 255, card: 249, cash: 0 },
      { name: 'CR12: the cash entry cannot take the whole negative rounding', unit: 251, rounding: -2, cardPaid: 250, card: 248, cash: 1 },
      { name: 'CR13: a positive rounding adds a cash entry', unit: 249, rounding: 2, cardPaid: 250, card: 249, cash: 2 },
    ])('$name', async ({ unit, rounding, cardPaid, card, cash }) => {
      const till = await sell(unit, 2, rounding, cardPaid)
      const [first] = await applied([refund(till, 1, unit)])
      expect(first.refund).toEqual(cashResult(till, unit))

      const [last] = await applied([refund(till, 1, unit + rounding, rounding, 'original_method')])
      const byMethod = cash ? { card, cash } : { card }
      const refunds = [entry(till.cardId, card)]
      if (cash) refunds.push(entry(`${till.orderId}:cash`, cash))
      expect(last.refund).toEqual({ totalMinor: card + cash, byMethod, refunds })
      expect(first.refund!.totalMinor + last.refund!.totalMinor).toBe(500)
      expect(await medusaRefunds(till.orderId)).toEqual([unit / 100, unit / 100])
      expect(await refundRows(till.orderId)).toEqual([
        { total_minor: unit, cash_rounding_minor: 0, by_method: { cash: unit } },
        { total_minor: unit, cash_rounding_minor: rounding, by_method: byMethod },
      ])
    })

    it('CR14: version 1 refuses cashRoundingMinor before recording or issuing a refund', async () => {
      const till = await sell(124, 2, 2)
      const [result] = await post([refund(till, 2, 250, 2, 'cash', 1)])
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: expect.stringContaining('cashRoundingMinor: unknown field for order.refund version 1') } })
      expect(await refundRows(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it('CR15: the emptying refund spreads a negative rounding across the remaining split', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.50' } })
      const till = await sell(32, 10, -20, 272)
      const [first] = await applied([refund(till, 1, 32)])
      expect(first.refund).toEqual(cashResult(till, 32))
      const [second] = await applied([refund(till, 8, 256, undefined, 'original_method')])
      expect(second.refund).toEqual({ totalMinor: 256, byMethod: { card: 256 }, refunds: [entry(till.cardId, 256)] })

      const [last] = await applied([refund(till, 1, 12, -20, 'original_method')])
      expect(last.refund).toEqual({ totalMinor: 12, byMethod: { card: 12 }, refunds: [entry(till.cardId, 12)] })
      expect(first.refund!.totalMinor + second.refund!.totalMinor + last.refund!.totalMinor).toBe(300)
      expect((await medusaRefunds(till.orderId)).sort((left, right) => left - right)).toEqual([0.32, 0.32, 2.56])
      expect((await refundRows(till.orderId)).at(-1)).toEqual({ total_minor: 32, cash_rounding_minor: -20, by_method: { card: 12 } })
    })

    it("CR16: GET /tally/v1/orders shows each refund's cash rounding (#765)", async () => {
      for (const [unit, rounding] of [[124, 2], [126, -2]]) {
        const till = await sell(unit, 2, rounding)
        await applied([refund(till, 2, 250, rounding)])
        const page = await api.get(`/tally/v1/orders?ids=${till.orderId}&allChannels=true`, { headers })
        const refunds = page.data.orders[0].refunds
        expect(refunds).toHaveLength(1)
        expect(refunds[0]).toMatchObject({ amountMinor: unit * 2, cashRoundingMinor: rounding })
      }

      const partial = await sell(124, 2, 2)
      await applied([refund(partial, 1, 124)])
      await applied([refund(partial, 1, 126, 2)])
      const rows = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
        .where({ order_id: partial.orderId }).select('medusa_refund_id', 'cash_rounding_minor')
      const page = await api.get(`/tally/v1/orders?ids=${partial.orderId}&allChannels=true`, { headers })
      const refunds = page.data.orders[0].refunds
      expect(refunds).toHaveLength(2)
      for (const rounding of [0, 2]) {
        const row = rows.find(entry => Number(entry.cash_rounding_minor) === rounding)
        expect(row).toBeDefined()
        const matched = refunds.find((entry: { id: string }) => entry.id === row!.medusa_refund_id)
        if (rounding) expect(matched).toMatchObject({ amountMinor: 124, cashRoundingMinor: 2 })
        else {
          expect(matched).toMatchObject({ amountMinor: 124 })
          expect(matched).not.toHaveProperty('cashRoundingMinor')
        }
      }

      const mixed = await sell(1048, 1, 2, 500)
      await applied([refund(mixed, 1, 1050, 2, 'original_method')])
      const mixedPage = await api.get(`/tally/v1/orders?ids=${mixed.orderId}&allChannels=true`, { headers })
      expect(mixedPage.data.orders[0].refunds).toHaveLength(1)
      expect(mixedPage.data.orders[0].refunds[0]).toMatchObject({ amountMinor: 1048, cashRoundingMinor: 2 })

      const old = await sell(124, 2, 2)
      await applied([refund(old, 2, 248, undefined, 'cash', 1)])
      const oldPage = await api.get(`/tally/v1/orders?ids=${old.orderId}&allChannels=true`, { headers })
      expect(oldPage.data.orders[0].refunds).toHaveLength(1)
      expect(oldPage.data.orders[0].refunds[0]).not.toHaveProperty('cashRoundingMinor')
    })

    it('CR18: GET /tally/v1/orders shows a rounding-only refund as its own entry (#780)', async () => {
      const till = await sell(124, 2, 2)
      const first = goodwill(till), second = refund(till, 2, 2, 2)
      await applied([first])
      await applied([second])
      const rows = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
        .where({ order_id: till.orderId }).select('command_id', 'id', 'medusa_refund_id')
      const paid = rows.find(row => row.command_id === first.id), roundingOnly = rows.find(row => row.command_id === second.id)
      expect(paid?.medusa_refund_id).toEqual(expect.any(String))
      expect(roundingOnly?.medusa_refund_id).toBeNull()
      const page = await api.get(`/tally/v1/orders?ids=${till.orderId}&allChannels=true`, { headers })
      const [order] = page.data.orders
      expect(order.refunds).toHaveLength(2)
      expect(order.refunds[0]).toMatchObject({ id: paid!.medusa_refund_id, amountMinor: 248, lines: [] })
      expect(order.refunds[0]).not.toHaveProperty('cashRoundingMinor')
      expect(order.refunds[1]).toEqual({ id: roundingOnly!.id, amountMinor: 0, cashRoundingMinor: 2,
        lines: [{ orderLineId: till.lineId, quantity: 2, netMinor: expect.any(Number), taxMinor: expect.any(Number) }] })
      expect(order.refunds.reduce((sum: number, entry: { cashRoundingMinor?: number }) => sum + (entry.cashRoundingMinor ?? 0), 0))
        .toBe(order.cashRoundingMinor)

      const full = await sell(124, 2, 2)
      await applied([refund(full, 2, 250, 2)])
      const fullPage = await api.get(`/tally/v1/orders?ids=${full.orderId}&allChannels=true`, { headers })
      expect(fullPage.data.orders[0].refunds).toEqual([expect.objectContaining({ amountMinor: 248, cashRoundingMinor: 2 })])
    })

    it('CR17: tally-refunds list prints the cash rounding of a parked v2 refund', async () => {
      const built = '../../.medusa/server/src'
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`) as typeof import('../../src/workflows/tally-order-refund/admin')
      const refundsScript = require(`${built}/scripts/tally-refunds`).default as typeof import('../../src/scripts/tally-refunds').default
      const till = await sell(124, 2, 2)
      const submission = refund(till, 2, 250, 2)
      const money = jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const logger = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
      try {
        const response = await api.post('/tally/v1/commands', { commands: [submission] }, { headers, validateStatus: () => true })
        expect(response.status).toBe(409)
        expect(response.data).toMatchObject({ code: 'needs_admin', id: submission.id, reason: 'money_unconfirmed' })

        const { parked } = await listParkedRefunds(container)
        expect(parked).toHaveLength(1)
        expect(parked[0].command_id).toBe(submission.id)
        expect(Number(parked[0].cash_rounding_minor)).toBe(2)
        expect(Number(parked[0].total_minor)).toBe(248)

        logger.mockClear()
        await refundsScript({ container, args: ['list'] } as never)
        expect(logger).toHaveBeenCalledWith(expect.stringContaining('2.48 eur, cash rounding 0.02 eur, step refund, reason money_unconfirmed'))
      } finally {
        logger.mockRestore()
        money.mockRestore()
      }
    })

    it('CR-Q1: the quote includes positive cash rounding in the refund total', async () => {
      const till = await sell(124, 2, 2)
      const response = await quote(refund(till, 2, 0, 2).payload)
      expect(response.status).toBe(200)
      expect(response.data).toMatchObject({ ok: true, totalMinor: 250, roundingMinor: 2 })
      expect(await refundRows(till.orderId)).toEqual([])
      const [result] = await applied([refund(till, 2, 250, 2)])
      expect(result.refund).toEqual(cashResult(till, 250))
    })

    it('CR-Q2: the quote includes negative cash rounding in the refund total', async () => {
      const till = await sell(126, 2, -2)
      const response = await quote(refund(till, 2, 0, -2).payload)
      expect(response.status).toBe(200)
      expect(response.data).toMatchObject({ ok: true, totalMinor: 250, roundingMinor: -2 })
      expect(await refundRows(till.orderId)).toEqual([])
      const [result] = await applied([refund(till, 2, 250, -2)])
      expect(result.refund).toEqual(cashResult(till, 250))
    })

    it('CR-Q3: the quote and command reject incorrect cash rounding with the same error', async () => {
      const till = await sell(124, 2, 2)
      const { data: quoted } = await quote(refund(till, 2, 0, 3).payload)
      expect(quoted).toMatchObject({ ok: false, code: 'amount_mismatch', message: expect.any(String),
        data: { expectedRoundingMinor: 2, requestedRoundingMinor: 3 } })
      const { code, message, data } = quoted
      const [result] = await post([refund(till, 2, 251, 3)])
      expect(result.status).toBe('rejected')
      expect(result).toHaveProperty('released', true)
      expect(result.error).toEqual({ code, message, data })
      expect(await refundRows(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })
  },
})
