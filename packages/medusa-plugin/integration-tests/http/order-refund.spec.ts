import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, MedusaError, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import { commandFingerprint } from '../../src/workflows/tally-order-create/fingerprint'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'
import { loadSessionFigures } from '../../src/workflows/tally-register-command/figures'
import { TALLY_REGISTER_MODULE } from '../../src/modules/tally-register'
import type TallyRegisterModuleService from '../../src/modules/tally-register/service'
import type { RegisterClosureSubmitV7Payload } from '../../src/modules/tally-register/types'
import { sessionTakesMoney } from '../../src/modules/tally-register/session-open'
import type { RefundPayloadWithRounding } from '../../src/workflows/tally-order-refund/cash-rounding'
import { loadRefundOrder, refundEligibilityAndPrice } from '../../src/workflows/tally-order-refund/execute'
import { Migration20261124120000 } from '../../src/modules/tally-register/migrations/Migration20261124120000'
import Stripe, { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'
import { expectNoAmountToPay } from './money-not-sent-harness'

jest.setTimeout(240000)
const openedAt = '2026-01-01T08:00:00.000Z'
const closedAt = '2026-01-01T10:00:00.000Z'
const built = '../../.medusa/server/src'

const refundMessages = {
  session_closed: 'The register session closed before this refund was finished here.',
  money_unconfirmed: 'The store could not confirm whether this refund went through. A manager must check it in the store admin.',
  refund_unrecorded: "This order's refunds do not match the till's records. A manager must check them in the store admin.",
  park_unrecorded: 'The store could not finish recording this refund. A manager must check it in the store admin.',
  payment_provider: "This sale's payment needs a manager to handle the refund in the store admin.",
  admin_check: 'A manager must check this refund in the store admin.',
}
const parkedRefund = (id: string, reason: keyof typeof refundMessages) => ({ code: 'needs_admin', id, reason, message: refundMessages[reason] })
// query.graph rows, read loosely: the assertions check their shape.
type Row = Record<string, any>
type Rows = { data: Row[] }

// RBAC on, so the manager check (ADR 0026 decision 7) runs for real; registered before the runner reads medusa-config.
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let data: Awaited<ReturnType<typeof seed>>

    async function login(roleId?: string) {
      const email = `refund-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      if (roleId) await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: roleId } })
      const response = await api.post('/auth/user/emailpass', { email, password })
      expect(response.status).toBe(200)
      return { Authorization: `Bearer ${response.data.token}`, 'X-Tally-Protocol': '1' }
    }
    beforeEach(async () => {
      container = getContainer()
      data = await seed(container)
      headers = await login('role_super_admin')
    })
    afterEach(() => jest.restoreAllMocks())

    function command<P>(type: string, payload: P, version = 1) {
      return { id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 }
    }
    function post(commands: unknown[], as = headers) {
      return api.post('/tally/v1/commands', { commands }, { headers: as, validateStatus: () => true })
    }
    const quote = (payload: Record<string, unknown>, as = headers) =>
      api.post(`/tally/v1/orders/${payload.orderId}/refund-quote`, payload, { headers: as, validateStatus: () => true })
    async function applied(commands: unknown[]) {
      const response = await post(commands)
      expect(response.data.results?.map(result => result.status)).toEqual(commands.map(() => 'applied'))
      return response.data.results
    }
    /**
     * An open session and a 10.00 EUR sale of variant A in it, paid card 6.00 + cash 4.00 (or all cash). A till discount
     * (gross, as v3 sends it) comes off the line and the cash, with the sale's tax after it.
     */
    async function tillSale(cashOnly = false, discount?: { minor: number; taxMinor: number }, registerId: string = randomUUID()) {
      const session = { sessionId: randomUUID(), registerId }
      const cardId = randomUUID()
      const cashId = randomUUID()
      const clientLineId = randomUUID()
      const d = discount?.minor ?? 0, totalMinor = 1000 - d, taxMinor = discount?.taxMinor ?? 160
      const payments = cashOnly ? [{ clientPaymentId: cashId, method: 'cash', amountMinor: totalMinor, tenderedMinor: 1200, changeMinor: 1200 - totalMinor }]
        : [{ clientPaymentId: cardId, method: 'card', amountMinor: 600 },
          { clientPaymentId: cashId, method: 'cash', amountMinor: totalMinor - 600, tenderedMinor: 500, changeMinor: 1100 - totalMinor }]
      const sale = command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId: session.sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity: 1, unitPriceMinor: 1000, ...(d ? { discountMinor: d } : {}) }],
        ...(d ? { discountMinor: d } : {}), subtotalMinor: totalMinor - taxMinor, taxMinor, totalMinor, payments,
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000, discountMinor: d, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor,
            discounts: d ? [{ discountId: 'd', label: 'Till discount', amountMinor: d }] : [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: totalMinor - taxMinor, taxMinor, grossMinor: totalMinor }],
      }, 3)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id'], filters: { id: orderId } }) as unknown as Rows
      return { ...session, sale, orderId, lineId: order.items[0].id as string, cardId, cashId }
    }
    function refund(till: Pick<Awaited<ReturnType<typeof tillSale>>, 'orderId' | 'registerId' | 'sessionId' | 'lineId'>, payload: Record<string, unknown> = {}) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: till.orderId, registerId: till.registerId,
        sessionId: till.sessionId, lines: [{ orderLineId: till.lineId, quantity: 1, restock: true }], shippingMinor: 0,
        adjustmentMinor: 0, totalMinor: 1000, destination: 'original_method', reason: 'Wrong size', createdAt: openedAt, ...payload })
    }
    async function medusaRefunds(orderId: string) {
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['payment_collections.payments.id', 'payment_collections.payments.refunds.id', 'payment_collections.payments.refunds.amount'],
        filters: { id: orderId } }) as unknown as Rows
      return (order.payment_collections as Row[]).flatMap(collection => (collection.payments as Row[]).flatMap(payment =>
        (payment.refunds as Row[]).map(entry => ({ paymentId: payment.id, amount: Number(entry.amount) }))))
    }
    async function returns(orderId: string) {
      const { data: rows } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'return',
        fields: ['id', 'status', 'location_id', 'items.quantity', 'items.received_quantity', 'items.damaged_quantity'],
        filters: { order_id: orderId } }) as unknown as Rows
      return rows
    }
    async function stockA() {
      const { data: [level] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'inventory_level',
        fields: ['stocked_quantity'], filters: { inventory_item_id: data.inventoryA, location_id: data.berlinId } }) as unknown as Rows
      return Number(level.stocked_quantity)
    }
    const commandRow = (id: string) => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_command').where({ id }).first()
    const resolve = async (id: string, ...args: string[]) => {
      const script = require(`${built}/scripts/tally-ledger-resolve`) as typeof import('../../src/scripts/tally-ledger-resolve')
      await script.default({ container, args: [id, ...args] } as never)
    }
    const refundsScript = async (...args: (string | number)[]) => {
      const script = require(`${built}/scripts/tally-refunds`) as typeof import('../../src/scripts/tally-refunds')
      await script.default({ container, args } as never)
    }

    async function parkedReceived(close = true) {
      const till = await tillSale(true)
      const stock = await stockA()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      expect(await stockA()).toBe(stock + 1)
      expect(await commandRow(order.id)).toMatchObject({ needs_admin_reason: { step: 'refund', reason: 'money_unconfirmed' } })
      if (close) {
        await applied([command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId,
          registerId: till.registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 1100 }, counted: { cash: 1100 },
          periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1000,
          perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0',
          orderIds: [till.sale.payload.clientOrderId], movementIds: [] }, 3),
        command('register.session.transition', { sessionId: till.sessionId, status: 'closed', at: closedAt, counted: { cash: 1100 } })])
        await resolve(order.id, 'resume', 'money-not-sent')
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin',
          needs_admin_reason: { step: 'session', reason: 'session_closed' } })
      }
      const row = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ command_id: order.id }).first()
      expect(row.received_at).not.toBeNull()
      return { till, order, row }
    }

    /**
     * The remainder order (ADR 0026 decision 5): three one-unit lines at 0.99 ex 19% (gross 1.1781 each), paid 3.53 cash.
     * With free, a fourth line z of variant D at 0 (#546).
     */
    async function remainderSale(charge?: 'fee' | 'shipping', free = false) {
      const session = { sessionId: randomUUID(), registerId: randomUUID() }
      const clientLineIds = [randomUUID(), randomUUID(), randomUUID(), ...(free ? [randomUUID()] : [])]
      const fees = charge === 'fee' ? [{ clientFeeId: randomUUID(), name: 'Bag', amountMinor: 100, taxStatus: 'taxable', taxMinor: 19 }] : []
      const shipping = charge === 'shipping' ? [{ clientShippingId: randomUUID(), name: 'Delivery', amountMinor: 500, taxStatus: 'taxable', taxMinor: 95 }] : []
      const netMinor = 297 + (charge === 'fee' ? 100 : charge === 'shipping' ? 500 : 0)
      const taxMinor = 56 + (charge === 'fee' ? 19 : charge === 'shipping' ? 95 : 0), totalMinor = netMinor + taxMinor
      const sale = command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: false, sessionId: session.sessionId,
        lines: [data.variantA, data.variantB, data.variantC, ...(free ? [data.variantD] : [])].map((variantId, index) =>
          ({ clientLineId: clientLineIds[index], variantId, quantity: 1, unitPriceMinor: index === 3 ? 0 : 99 })),
        ...(fees.length ? { fees } : {}), ...(shipping.length ? { shipping } : {}),
        subtotalMinor: 297, taxMinor, totalMinor,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor, tenderedMinor: totalMinor + 47, changeMinor: 47 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: false, subtotalMinor: 297, discountMinor: 0, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: clientLineIds.map((clientLineId, index) => ({ clientLineId, amountMinor: index === 3 ? 0 : 99, discounts: [] })),
          ...(fees.length ? { fees: fees.map(({ clientFeeId, amountMinor }) => ({ clientFeeId, amountMinor })) } : {}),
          ...(shipping.length ? { shipping: shipping.map(({ clientShippingId, amountMinor }) => ({ clientShippingId, amountMinor })) } : {}) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: totalMinor }],
      }, charge ? 5 : 3)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['total', 'items.id', 'items.metadata', 'items.variant_id', 'payment_collections.payments.id', 'payment_collections.payments.amount'],
        filters: { id: orderId } }) as unknown as Rows
      const [payment] = (order.payment_collections as Row[]).flatMap(collection => collection.payments as Row[])
      expect([Number(payment.amount), order.items.length]).toEqual([totalMinor / 100, charge === 'fee' || free ? 4 : 3])
      const productLines = (order.items as Row[]).filter(item => !item.metadata?.tally_fee_uuid)
      const full = command('order.refund', { clientRefundId: randomUUID(), orderId, ...session,
        lines: productLines.map(item => ({ orderLineId: item.id, quantity: 1, restock: true })), shippingMinor: 0,
        adjustmentMinor: 0, totalMinor: 353, destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
      return { ...session, orderId, paymentId: payment.id as string, full,
        feeId: (order.items as Row[]).find(item => item.metadata?.tally_fee_uuid)?.id as string | undefined,
        freeId: (order.items as Row[]).find(item => free && item.variant_id === data.variantD)?.id as string | undefined }
    }
    /**
     * #565: one line of variant A at quantity 2, 10.00 EUR each tax inclusive (19%), paid 20.00 cash. #583: any quantity, and
     * an optional gross line discount (v3, as tillSale sends it). Net is round(gross ÷ 1.19): 2000 → 1681, 3000 → 2521, 1900 → 1597.
     */
    async function twoOfA(quantity = 2, d = 0, countedFloatMinor = 100, externalMinor = 0,
      card?: { clientPaymentId: string; method: string; reference?: string }) {
      const session = { sessionId: randomUUID(), registerId: randomUUID() }, clientLineId = randomUUID()
      const totalMinor = 1000 * quantity - d, netMinor = Math.round(totalMinor * 100 / 119), taxMinor = totalMinor - netMinor
      const cashMinor = totalMinor - externalMinor
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        sessionId: session.sessionId, lines: [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor: 1000, ...(d ? { discountMinor: d } : {}) }],
        ...(d ? { discountMinor: d } : {}), subtotalMinor: netMinor, taxMinor, totalMinor,
        payments: card ? [{ ...card, amountMinor: 1000 }, { clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor - 1000 }]
          : [...(externalMinor ? [{ clientPaymentId: randomUUID(), method: 'external', amountMinor: externalMinor }] : []),
            { clientPaymentId: randomUUID(), method: 'cash', amountMinor: cashMinor, tenderedMinor: cashMinor, changeMinor: 0 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000 * quantity, discountMinor: d, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor,
            discounts: d ? [{ discountId: 'd', label: 'Till discount', amountMinor: d }] : [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: totalMinor }] }, 3)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id'], filters: { id: orderId } }) as unknown as Rows
      return { ...session, clientOrderId: sale.payload.clientOrderId, orderId, lineId: order.items[0].id as string }
    }
    /** An Admin refund made once the next till command is priced (after its return is requested), so the receive parks it. */
    function refundAfterPricing(paymentId: string, amount: number) {
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const original = workflow.requestReturn
      jest.spyOn(workflow, 'requestReturn').mockImplementationOnce(async (...args) => {
        await original(...args)
        const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
        await refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount, note: 'by hand' } })
      })
    }
    async function stockOf(inventoryItemId: string) {
      const { data: [level] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'inventory_level',
        fields: ['stocked_quantity'], filters: { inventory_item_id: inventoryItemId, location_id: data.berlinId } }) as unknown as Rows
      return Number(level.stocked_quantity)
    }

    it('I10: the remainder over HTTP: the 3.53 order refunded in full at 353 is applied with one Medusa refund of 3.53', async () => {
      const till = await remainderSale()
      expect((await post([till.full])).data.results).toEqual([{ id: till.full.id, status: 'applied', refund: { totalMinor: 353,
        byMethod: { cash: 353 }, refunds: [{ id: expect.stringMatching(/^tref_.+:0$/), paymentId: expect.any(String), totalMinor: 353,
          state: 'succeeded' }] } }])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 3.53 }])
    })

    it.each([
      ['F6-two-then-last', 2, 235, 118], ['F6-one-then-two', 1, 117, 236],
    ] as const)('%s: sequential partial returns refund exactly 353', async (_tag, count, firstMinor, lastMinor) => {
      const till = await remainderSale()
      const first = { ...till.full, payload: { ...till.full.payload, lines: till.full.payload.lines.slice(0, count), totalMinor: firstMinor } }
      expect((await applied([first]))[0].refund.totalMinor).toBe(firstMinor)
      const last = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: till.full.payload.lines.slice(count), totalMinor: lastMinor })
      expect((await applied([last]))[0].refund.totalMinor).toBe(lastMinor)
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((a, b) => b - a))
        .toEqual([firstMinor / 100, lastMinor / 100].sort((a, b) => b - a))
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' }), expect.objectContaining({ status: 'received' })])
    })

    it('F6-fee: product lines refund 353 of a 472 payment; the gross 119 fee is not a line', async () => {
      const till = await remainderSale('fee')
      expect(till.feeId).toEqual(expect.any(String))
      const fee = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: [{ orderLineId: till.feeId!, quantity: 1, restock: true }], totalMinor: 119 })
      expect((await post([fee])).data.results).toEqual([{ id: fee.id, status: 'rejected', released: true, error: { code: 'quantity_exceeds',
        message: expect.any(String), data: { lines: [{ orderLineId: till.feeId, quantity: 1, refundableQuantity: 0 }] } } }])
      expect((await applied([till.full]))[0].refund.totalMinor).toBe(353)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 3.53 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
    })

    it('F6-adjustment-then-last: goodwill of 1 on an order with 5.00 net shipping leaves the lines at 353', async () => {
      const till = await remainderSale('shipping')
      const goodwill = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: [], adjustmentMinor: 1, totalMinor: 1 })
      expect((await applied([goodwill]))[0].refund.totalMinor).toBe(1)
      expect((await applied([till.full]))[0].refund.totalMinor).toBe(353)
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((a, b) => a - b)).toEqual([0.01, 3.53])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
    })

    it('I-546-1: the ADR N1 sale: a at 117, b and c at 118, then the free z alone is a stock-only return with no Medusa refund', async () => {
      const till = await remainderSale('shipping', true)
      expect(till.freeId).toEqual(expect.any(String))
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      for (const [index, line] of till.full.payload.lines.filter(entry => entry.orderLineId !== till.freeId).entries()) {
        const totalMinor = index === 0 ? 117 : 118
        const one = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines: [line], totalMinor })
        expect((await applied([one]))[0].refund.totalMinor).toBe(totalMinor)
      }
      const stock = await stockOf(data.inventoryD)
      const money = jest.spyOn(workflow, 'moneyStep')
      const z = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: [{ orderLineId: till.freeId!, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 0 })
      expect((await post([z])).data).toEqual({ results: [{ id: z.id, status: 'applied', refund: { totalMinor: 0, byMethod: {}, refunds: [] } }] })
      expect(money).not.toHaveBeenCalled()
      expect((await medusaRefunds(till.orderId)).sort((a, b) => a.amount - b.amount))
        .toEqual([1.17, 1.18, 1.18].map(amount => ({ paymentId: till.paymentId, amount })))
      const received = (await returns(till.orderId)).filter(entry => entry.status === 'received')
      expect(received).toHaveLength(4)
      expect(await stockOf(data.inventoryD)).toBe(stock + 1)
      const row = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ command_id: z.id }).first()
      expect(row).toMatchObject({ status: 'applied', medusa_refund_id: null, money_started_at: null, received_at: expect.any(Date) })
    })

    // #547 (desk 2026-11-24): earlier goodwill no row puts on a line lets Refund all pass at what is left.
    const differsMessage = "The refund total differs from the store's."
    const capMessage = 'The refund is more than the money the order has left to refund.'
    const detailFields = ['items.id', 'items.detail.return_requested_quantity', 'items.detail.return_received_quantity',
      'items.detail.return_dismissed_quantity', 'items.detail.written_off_quantity']

    it('clamp: Admin goodwill, Refund all at what is left', async () => {
      const till = await remainderSale()
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'goodwill in Admin' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      // An admin's own refund is baselined; one with no baseline is refused up front (I9).
      await refundsScript('baseline', till.orderId, hand.id, 'goodwill', 'in', 'Admin')
      const over = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID() })
      expect((await post([over])).data.results).toEqual([{ id: over.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
        message: differsMessage, data: { expectedMinor: 353, serverMinor: 352 } } }])
      const full = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), totalMinor: 352 })
      expect((await applied([full]))[0].refund).toMatchObject({ totalMinor: 352, byMethod: { cash: 352 } })
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((a, b) => a - b)).toEqual([0.01, 3.52])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
      expect((await loadSessionFigures(container, till.sessionId))?.refundsTotalMinor).toBe(352)
      const row = await knex('tally_refund').where({ command_id: full.id }).first()
      expect(row.lines.map((line: Row) => [line.netMinor, line.taxMinor])).toEqual([[99, 19], [98, 19], [98, 19]])
    })

    const outsideMessage = 'This order has a refund made outside the till (Medusa shows more refunded than the till recorded). Finish it in Medusa Admin.'
    it('R3-outside: an Admin refund with no baseline refuses Refund all up front: no row, no return, no stock moved', async () => {
      const till = await remainderSale()
      const stock = [await stockOf(data.inventoryA), await stockOf(data.inventoryC)]
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'goodwill in Admin' } })
      const full = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), totalMinor: 352 })
      expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'order_state',
        message: outsideMessage, data: { reason: 'refunded_outside_till', outsideMinor: 1 } } }])
      expect(await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ order_id: till.orderId })).toEqual([])
      expect(await returns(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 0.01 }])
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual(stock)
    })

    it('clamp: Admin return blocks the clamp', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const lines = [till.full.payload.lines[0]]
      const returnId = await workflow.beginReturn(container, { orderId: till.orderId, locationId: data.berlinId, note: 'return in Admin',
        refundRowId: 'tref_admin_return' })
      await workflow.requestReturn(container, { returnId, lines })
      await workflow.receiveStep(container, { returnId, lines })
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.18, note: 'return in Admin' } })
      const hand = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('refund').where({ payment_id: till.paymentId }).first('id')
      await refundsScript('baseline', till.orderId, hand.id, 'return', 'in', 'Admin')
      // No row knows the return: two lines price at 236 on a cap of 235, and the 118 looks like goodwill (G = 353 − 235).
      // Medusa's returned quantity on line a keeps the clamp off. (All three lines stop earlier, at money_drift.)
      const rest = till.full.payload.lines.slice(1)
      const two = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines: rest, totalMinor: 236 })
      expect((await post([two])).data.results).toEqual([{ id: two.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
        message: capMessage, data: { expectedMinor: 236, serverMinor: 235 } } }])
      const left = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines: rest, totalMinor: 235 })
      expect((await post([left])).data.results).toEqual([{ id: left.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
        message: differsMessage, data: { expectedMinor: 235, serverMinor: 236 } } }])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 1.18 }])
    })

    it('clamp: own returns never block', async () => {
      const till = await remainderSale()
      const [a, b, c] = till.full.payload.lines
      const part = (lines: unknown[], totalMinor: number, adjustmentMinor = 0) => command('order.refund', { ...till.full.payload,
        clientRefundId: randomUUID(), lines, adjustmentMinor, totalMinor })
      expect((await applied([part([a], 117)]))[0].refund.totalMinor).toBe(117)
      expect((await applied([part([{ ...b, restock: false }], 118)]))[0].refund.totalMinor).toBe(118)
      expect((await applied([part([], 1, 1)]))[0].refund.totalMinor).toBe(1)
      // Received counts once; a dismiss lands in both return_dismissed and written_off, and only the first is counted.
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', fields: detailFields,
        filters: { id: till.orderId } }) as unknown as Rows
      const detail = (id: string) => { const found = (order.items as Row[]).find(item => item.id === id)!.detail
        return [found.return_requested_quantity, found.return_received_quantity, found.return_dismissed_quantity, found.written_off_quantity].map(Number) }
      expect([detail(a.orderLineId), detail(b.orderLineId), detail(c.orderLineId)]).toEqual([[0, 1, 0, 0], [0, 0, 1, 1], [0, 0, 0, 0]])
      // Goodwill clamps the last line to C = 353 − 117 − 118 − 1 = 117.
      expect((await applied([part([c], 117)]))[0].refund.totalMinor).toBe(117)
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((x, y) => x - y)).toEqual([0.01, 1.17, 1.17, 1.18])
    })

    /** #565: the sale's lines by variant (a = A, stocked; b = B, not stocked; c = C, stocked), and a return of a received in Admin. */
    async function adminReturnOfA() {
      const till = await remainderSale()
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['items.id', 'items.variant_id'], filters: { id: till.orderId } }) as unknown as Rows
      const lineOf = (variantId: string) => till.full.payload.lines.find((entry: Row) =>
        entry.orderLineId === (order.items as Row[]).find(item => item.variant_id === variantId)!.id)!
      const [a, b, c] = [lineOf(data.variantA), lineOf(data.variantB), lineOf(data.variantC)]
      const stock = [await stockOf(data.inventoryA), await stockOf(data.inventoryC)]
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const returnId = await workflow.beginReturn(container, { orderId: till.orderId, locationId: data.berlinId, note: 'return in Admin',
        refundRowId: 'tref_admin_return' })
      await workflow.requestReturn(container, { returnId, lines: [a] })
      await workflow.receiveStep(container, { returnId, lines: [a] })
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual([stock[0] + 1, stock[1]])
      return { till, a, b, c, stock: [stock[0] + 1, stock[1]] }
    }
    const tillRefunds = (orderId: string) => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ order_id: orderId })

    it('I-565-1: an Admin return of line a, no refund: Refund all refuses quantity_exceeds; no row, return, stock move or refund', async () => {
      const { till, a, stock } = await adminReturnOfA()
      const full = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID() })
      expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'quantity_exceeds',
        message: expect.any(String), data: { lines: [{ orderLineId: a.orderLineId, quantity: 1, refundableQuantity: 0 }] } } }])
      expect(await tillRefunds(till.orderId)).toEqual([])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual(stock)
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it('I-565-2: an Admin return of line a: the till refunds b and c, restocked once; a refund of a then refuses', async () => {
      const { till, a, b, c, stock } = await adminReturnOfA()
      const rest = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines: [b, c], totalMinor: 236 })
      expect((await applied([rest]))[0].refund.totalMinor).toBe(236)
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual([stock[0], stock[1] + 1])
      const again = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines: [a], totalMinor: 117 })
      expect((await post([again])).data.results).toEqual([{ id: again.id, status: 'rejected', released: true, error: { code: 'quantity_exceeds',
        message: expect.any(String), data: { lines: [{ orderLineId: a.orderLineId, quantity: 1, refundableQuantity: 0 }] } } }])
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual([stock[0], stock[1] + 1])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 2.36 }])
      expect(await tillRefunds(till.orderId)).toHaveLength(1)
      expect(await returns(till.orderId)).toHaveLength(2)
    })

    it("I-1324-1: GET /tally/v1/orders returns each till refund's lines and none on an Admin refund", async () => {
      const till = await remainderSale()
      const [firstLine, ...others] = till.full.payload.lines
      const part = (lines: unknown[], totalMinor: number) => command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines, totalMinor })
      const first = part([firstLine], 117), second = part(others, 236)
      await applied([first])
      await applied([second])
      const note = 'goodwill in Admin'
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const admin = await knex('refund').where({ payment_id: till.paymentId, note }).whereNull('deleted_at').first('id')
      const expected: Row[] = [{ id: admin.id, amountMinor: 1, reason: note }]
      for (const refund of [first, second]) {
        const row = await knex('tally_refund').where({ command_id: refund.id }).first('medusa_refund_id', 'lines')
        const lines = row.lines.map(({ orderLineId, quantity, netMinor, taxMinor }) => ({ orderLineId, quantity, netMinor, taxMinor }))
        expect(lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity }))).toEqual(
          (refund === first ? [firstLine] : others).map(({ orderLineId, quantity }) => ({ orderLineId, quantity })))
        expected.push({ id: row.medusa_refund_id, amountMinor: refund.payload.totalMinor, reason: 'Wrong size', lines })
      }
      const list = (query: string) => api.get(`/tally/v1/orders?${query}&allChannels=true`, { headers, validateStatus: () => true })
      const response = await list(`page=1&perPage=1&ids=${till.orderId}`)
      expect(response.status).toBe(200)
      expect(response.data.orders).toHaveLength(1)
      const [order] = response.data.orders
      expect(order.id).toBe(till.orderId)
      const byAmount = (left: Row, right: Row) => left.amountMinor - right.amountMinor
      expect(order.refunds.sort(byAmount)).toEqual(expected)
      const unfiltered = await list(`search=${order.reference}`)
      expect(unfiltered.status).toBe(200)
      expect(unfiltered.data.orders.map(order => order.id)).toEqual([till.orderId])
      expect(unfiltered.data.orders[0].refunds.sort(byAmount)).toEqual(expected)
    })

    it('I-1324-2: ids lists only the named orders and refuses a bad list', async () => {
      const first = await remainderSale(), second = await remainderSale()
      const list = (ids: string) => api.get(`/tally/v1/orders?ids=${ids}&allChannels=true`, { headers, validateStatus: () => true })
      const one = await list(first.orderId)
      expect(one.status).toBe(200)
      expect(one.data.total).toBe(1)
      expect(one.data.orders.map(order => order.id)).toEqual([first.orderId])
      const both = await list(`${first.orderId},${second.orderId}`)
      expect(both.status).toBe(200)
      expect(both.data.orders.map(order => order.id).sort()).toEqual([first.orderId, second.orderId].sort())
      for (const ids of ['', Array(101).fill(first.orderId).join(',')]) {
        const bad = await list(ids)
        expect(bad.status).toBe(400)
        expect(bad.data).toEqual({ code: 'invalid_query', message: 'ids must be 1 to 100 comma-separated order ids' })
      }
    })

    it('I-565-3: till-only history: line a, then the rest at the remainder; one restock per line', async () => {
      const till = await remainderSale()
      const stock = [await stockOf(data.inventoryA), await stockOf(data.inventoryC)]
      const [first, ...others] = till.full.payload.lines
      const part = (lines: unknown[], totalMinor: number) => command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines, totalMinor })
      expect((await applied([part([first], 117)]))[0].refund.totalMinor).toBe(117)
      expect((await applied([part(others, 236)]))[0].refund.totalMinor).toBe(236)
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual([stock[0] + 1, stock[1] + 1])
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((x, y) => x - y)).toEqual([1.17, 2.36])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' }), expect.objectContaining({ status: 'received' })])
    })

    it("I-565-4: a quantity-2 line refunded one unit then one unit applies both; the till's own return counts once", async () => {
      const till = await twoOfA()
      const stock = await stockA()
      const unit = (totalMinor: number) => command('order.refund', { clientRefundId: randomUUID(), orderId: till.orderId,
        registerId: till.registerId, sessionId: till.sessionId, lines: [{ orderLineId: till.lineId, quantity: 1, restock: true }],
        shippingMinor: 0, adjustmentMinor: 0, totalMinor, destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
      // The unit gross of 10.00 gives 1000 minor units, leaving 2000 − 1000 = 1000 for the last unit.
      expect((await applied([unit(1000)]))[0].refund.totalMinor).toBe(1000)
      expect(await stockA()).toBe(stock + 1)
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
      expect((await applied([unit(1000)]))[0].refund.totalMinor).toBe(1000)
      expect(await stockA()).toBe(stock + 2)
      expect((await returns(till.orderId)).map(row => row.status)).toEqual(['received', 'received'])
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((x, y) => x - y)).toEqual([10, 10])
      const third = unit(1000)
      expect((await post([third])).data.results).toEqual([{ id: third.id, status: 'rejected', released: true, error: { code: 'quantity_exceeds',
        message: expect.any(String), data: { lines: [{ orderLineId: till.lineId, quantity: 1, refundableQuantity: 0 }] } } }])
      expect([await stockA(), (await returns(till.orderId)).length, (await medusaRefunds(till.orderId)).length]).toEqual([stock + 2, 2, 2])
    })

    it.each([['I-C7-1', true], ['I-C7-2', false]] as const)('%s: orders preserve the as-sold split and count the return (restock=%s)', async (_tag, restock) => {
      const till = await twoOfA()
      const readLine = async () => (await api.get(`/tally/v1/orders?ids=${till.orderId}&allChannels=true`, { headers })).data.orders[0].lines[0]
      const sold = { id: till.lineId, soldTotalMinor: 1681, soldTaxMinor: 319 }
      expect(await readLine()).toMatchObject({ ...sold, totalMinor: 1681, taxMinor: 319, returnedQuantity: 0 })

      const unit = unitsOf(till, 1, 1000)
      unit.payload.lines[0].restock = restock
      expect((await applied([unit]))[0].refund.totalMinor).toBe(1000)
      const after = await readLine()
      expect(after).toMatchObject({ ...sold, returnedQuantity: 1 })
      if (restock) expect(after.totalMinor + after.taxMinor).not.toBe(2000)
    })

    /** #583: one unit refund of `till`'s single line, priced at totalMinor. */
    const unitsOf = (till: { orderId: string; registerId: string; sessionId: string; lineId: string }, quantity: number, totalMinor: number, shippingMinor = 0) =>
      command('order.refund', { clientRefundId: randomUUID(), orderId: till.orderId, registerId: till.registerId, sessionId: till.sessionId,
        lines: [{ orderLineId: till.lineId, quantity, restock: true }], shippingMinor, adjustmentMinor: 0, totalMinor,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
    /** #583: 3 × 0.99 EUR ex 19% on one line of variant A, no shipping, paid 3.53 cash (gross 3.5343). */
    async function threeAtNinetyNine() {
      return unitsAtNinetyNine(3)
    }
    async function unitsAtNinetyNine(quantity: number, shippingNetMinor?: number, unitPriceMinor = 99) {
      const session = { sessionId: randomUUID(), registerId: randomUUID() }, clientLineId = randomUUID()
      const shippingTaxMinor = shippingNetMinor === undefined ? 0 : Math.round(shippingNetMinor * 0.19)
      const shipping = shippingNetMinor === undefined ? [] : [{ clientShippingId: randomUUID(), name: 'Delivery',
        amountMinor: shippingNetMinor, taxStatus: 'taxable', taxMinor: shippingTaxMinor }]
      const subtotalMinor = unitPriceMinor * quantity, netMinor = subtotalMinor + (shippingNetMinor ?? 0)
      const taxMinor = Math.round(unitPriceMinor * 0.19 * quantity) + shippingTaxMinor, totalMinor = netMinor + taxMinor
      const tenderedMinor = Math.ceil(totalMinor / 100) * 100
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: false,
        sessionId: session.sessionId, lines: [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor }],
        ...(shipping.length ? { shipping } : {}),
        subtotalMinor, taxMinor, totalMinor,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor, tenderedMinor, changeMinor: tenderedMinor - totalMinor }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: false, subtotalMinor, discountMinor: 0, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: subtotalMinor, discounts: [] }],
          ...(shipping.length ? { shipping: shipping.map(({ clientShippingId, amountMinor }) => ({ clientShippingId, amountMinor })) } : {}) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: totalMinor }] }, shipping.length ? 5 : 3)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id'], filters: { id: orderId } }) as unknown as Rows
      return { ...session, orderId, lineId: order.items[0].id as string }
    }

    it('I-583-1: 3 × 10.00 incl. 19% on one line refunds 1, 1, 1 unit at 1000 each; Medusa\'s shrunk totals do not reprice them', async () => {
      const till = await twoOfA(3)
      // As sold: gross 3000, net round(3000 − 478.99) = 2521, tax 479. Unit 1: round(2521/3) + round(479/3) = 840 + 160 = 1000;
      // unit 2: (round(5042/3) − 840) + (round(958/3) − 160) = 841 + 159 = 1000; unit 3 is the last: 3000 − 2000 = 1000.
      for (const n of [1, 2, 3]) {
        expect((await applied([unitsOf(till, 1, 1000)]))[0].refund.totalMinor).toBe(1000)
        expect(await returns(till.orderId)).toHaveLength(n)
      }
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([10, 10, 10])
    })

    it('I-583-2: 3 × 0.99 ex 19% on one line refunds 1 unit at 117 = floor(117.81), then the last two at 236: 353, the line as sold', async () => {
      const till = await threeAtNinetyNine()
      // As sold: gross 3 × 0.99 × 1.19 = 3.5343, net round(353.43 − 56.43) = 297, tax round(353.43) − 297 = 56.
      // The first unit refunds 117 = floor(117.81), then the last two take 236 = 353 − 117.
      expect((await applied([unitsOf(till, 1, 117)]))[0].refund.totalMinor).toBe(117)
      expect((await applied([unitsOf(till, 2, 236)]))[0].refund.totalMinor).toBe(236)
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((x, y) => x - y)).toEqual([1.17, 2.36])
    })

    // Per-unit figures from C1–C4 in price.unit.spec.ts.
    it.each([
      { quantity: 3, total: 353, units: [117, 118, 118] },
      { quantity: 7, total: 825, units: [117, 118, 118, 118, 118, 117, 119] },
      { quantity: 10, total: 1178, units: [117, 118, 118, 118, 117, 118, 118, 118, 118, 118] },
      { quantity: 20, total: 2356, units: [117, 118, 118, 118, 117, 118, 118, 118, 118, 117, 118, 118, 118, 118, 117, 118, 118, 118, 118, 118] },
    ])('I-1407-1: refunding $quantity units one at a time leaves no store credit', async ({ quantity, total, units }) => {
      const till = await unitsAtNinetyNine(quantity)
      const summary = knexOf()('order_summary').where({ order_id: till.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
      let refunded = 0
      for (let k = 1; k <= quantity; k++) {
        const excess = Math.max(0, quantity * 11781 - 100 * total)
        const cap = (j: number) => Math.floor(Math.max(0, j * 11781 - excess) / 100)
        const totalMinor = k === quantity ? total - refunded : cap(k) - cap(k - 1)
        expect(totalMinor).toBe(units[k - 1])
        const [result] = await applied([unitsOf(till, 1, totalMinor)])
        expect(result.refund.totalMinor).toBe(totalMinor)
        refunded += result.refund.totalMinor
        const { totals } = await summary.clone()
        expect(totals.credit_line_total).toBe(0)
        if (k === quantity) expect(Math.abs(totals.pending_difference)).toBeLessThan(0.01)
      }
      const refunds = await medusaRefunds(till.orderId)
      expect(refunds.reduce((sum, entry) => sum + Math.round(entry.amount * 100), 0)).toBe(total)
    })

    it('I-1407-3: the floor cap uses exact shipping when refunding one unit at a time', async () => {
      const till = await unitsAtNinetyNine(10, 333)
      const summary = knexOf()('order_summary').where({ order_id: till.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
      // Per-unit figures from C28 in price.unit.spec.ts. Medusa holds shipping at 3.9627 of the 15.74 paid.
      // Desk ruling 2026-12-18 (#1450): the last unit refunds 1.19 so the customer gets back exactly 11.78 of what they paid; the sub-minor credit Medusa books is the lesser wrong. Do not "fix" this to 11.77.
      const units = [117, 118, 118, 117, 118, 118, 118, 118, 117, 119]
      const pending = [-0.0044, -0.0025, -0.0006, -0.0087, -0.0068, -0.0049, -0.003, -0.0011, -0.0092, 0.0027]
      const refunded = [1.17, 2.35, 3.53, 4.70, 5.88, 7.06, 8.24, 9.42, 10.59, 11.78]
      for (const [index, totalMinor] of units.entries()) {
        const [result] = await applied([unitsOf(till, 1, totalMinor)])
        expect(result.refund.totalMinor).toBe(totalMinor)
        const { totals } = await summary.clone()
        expect(totals.credit_line_total).toBeCloseTo(index === units.length - 1 ? 0.0027 : 0, 6)
        expect(totals.pending_difference).toBeCloseTo(pending[index], 6)
        expect(totals.refunded_total).toBeCloseTo(refunded[index], 6)
      }
      const refunds = await medusaRefunds(till.orderId)
      expect(refunds.reduce((sum, entry) => sum + Math.round(entry.amount * 100), 0)).toBe(1178)
      const rows = await knexOf()('order_credit_line').where({ order_id: till.orderId }).whereNull('deleted_at')
      expect(rows.length).toBe(1)
      expect(rows[0].amount).toBe('0.0027')
      expect(rows[0].reference).toBe('payment_collection')
      const { data: { order } } = await api.get(`/admin/orders/${till.orderId}?fields=id,payment_status,summary,*credit_lines`, { headers })
      // #1450 measurement: the sub-minor credit leaves a fully returned order partially_refunded in Admin
      expect(order.payment_status).toBe('partially_refunded')
      expect(order.summary.paid_total).toBeCloseTo(15.74, 6)
      expect(order.summary.refunded_total).toBeCloseTo(11.78, 6)
      expect(order.summary.credit_line_total).toBeCloseTo(0.0027, 6)
      expect(order.summary.pending_difference).toBeCloseTo(0.0027, 6)
      expect(order.credit_lines.length).toBe(1)
      expect(order.credit_lines[0].amount).toBeCloseTo(0.0027, 6)
      expect(order.credit_lines[0].reference).toBe('payment_collection')
    })

    it('I-1450-F2: the one-minor minimum on the first of twelve 0.01 EUR units leaves a 0.01 credit line listed after a full refund', async () => {
      const till = await unitsAtNinetyNine(12, undefined, 1)
      const summary = knexOf()('order_summary').where({ order_id: till.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
      // Exact gross 0.1428, paid 0.14. Unit 1 floors to zero (1.19 - 0.28 minor) before the minimum.
      const units = [1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 2]
      const pending = [0.0009, -0.001, -0.0029, -0.0048, -0.0067, -0.0086, -0.0005, -0.0024, -0.0043, -0.0062, -0.0081, 0]
      const refunded = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.09, 0.10, 0.11, 0.12, 0.14]
      for (let k = 1; k <= 12; k++) {
        const [refusal] = (await post([unitsOf(till, 1, 0)])).data.results
        expect(refusal.status).toBe('rejected')
        expect(refusal.error.code).toBe('amount_mismatch')
        expect(refusal.error.data.expectedMinor).toBe(0)
        const totalMinor = refusal.error.data.serverMinor
        expect(totalMinor).toBe(units[k - 1])
        if (k === 1) expect(totalMinor).toBe(1)
        const [result] = await applied([unitsOf(till, 1, totalMinor)])
        expect(result.refund.totalMinor).toBe(totalMinor)
        const { totals } = await summary.clone()
        expect(totals.credit_line_total).toBeCloseTo(k === 1 ? 0.01 : 0, 6)
        expect(totals.pending_difference).toBeCloseTo(pending[k - 1], 6)
        expect(totals.refunded_total).toBeCloseTo(refunded[k - 1], 6)
      }
      const refunds = await medusaRefunds(till.orderId)
      expect(refunds.reduce((sum, entry) => sum + Math.round(entry.amount * 100), 0)).toBe(14)
      const rows = await knexOf()('order_credit_line').where({ order_id: till.orderId })
      // Medusa copies the credit line into each order version; one logical 0.01 credit made by the first unit's 1-minor minimum
      expect(rows.length).not.toBe(0)
      for (const row of rows) {
        expect(row.amount).toBe('0.01')
        expect(row.reference).toBe('payment_collection')
      }
      const { data: { order } } = await api.get(`/admin/orders/${till.orderId}?fields=id,payment_status,summary,*credit_lines`, { headers })
      expect(order.payment_status).toBe('refunded')
      expect(order.summary.paid_total).toBeCloseTo(0.14, 6)
      expect(order.summary.refunded_total).toBeCloseTo(0.14, 6)
      expect(order.summary.credit_line_total).toBe(0)
      expect(order.summary.pending_difference).toBe(0)
      // #1450 measurement: the 0.01 credit line stays listed although the totals net to zero
      expect(order.credit_lines.length).toBe(1)
      expect(order.credit_lines[0].amount).toBeCloseTo(0.01, 6)
      expect(order.credit_lines[0].reference).toBe('payment_collection')
    })

    it('I-1450-C28S: the C28 order with its shipping refunded in the last refund gives back all 15.74 and keeps the exact shipping as a credit line', async () => {
      const till = await unitsAtNinetyNine(10, 333)
      const summary = knexOf()('order_summary').where({ order_id: till.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
      for (const totalMinor of [117, 118, 118, 117, 118, 118, 118, 118, 117]) {
        const [result] = await applied([unitsOf(till, 1, totalMinor)])
        expect(result.refund.totalMinor).toBe(totalMinor)
      }
      const [refusal] = (await post([unitsOf(till, 1, 0, 396)])).data.results
      expect(refusal.status).toBe('rejected')
      expect(refusal.error.code).toBe('amount_mismatch')
      expect(refusal.error.data).toEqual({ expectedMinor: 0, serverMinor: 515 })
      const [last] = await applied([unitsOf(till, 1, refusal.error.data.serverMinor, 396)])
      expect(last.refund.totalMinor).toBe(515)
      const { totals } = await summary.clone()
      const rows = await knexOf()('order_credit_line').where({ order_id: till.orderId }).whereNull('deleted_at')
      const { data: { order } } = await api.get(`/admin/orders/${till.orderId}?fields=id,payment_status,summary,*credit_lines`, { headers })
      const refunds = await medusaRefunds(till.orderId)
      expect(totals.credit_line_total).toBeCloseTo(3.9627, 6)
      expect(totals.pending_difference).toBe(0)
      expect(totals.refunded_total).toBeCloseTo(15.74, 6)
      expect(totals.paid_total).toBeCloseTo(15.74, 6)
      expect(totals.current_order_total).toBe(0)
      // #1450 measurement: Medusa books the refunded exact shipping (3.9627) as a live credit line although the order reads refunded; refund-failed refuses orders with a live credit line (see the refund-failed issue)
      expect(rows.length).toBe(1)
      expect(rows[0].amount).toBe('3.9627')
      expect(rows[0].reference).toBe('payment_collection')
      expect(order.payment_status).toBe('refunded')
      expect(order.summary.paid_total).toBeCloseTo(15.74, 6)
      expect(order.summary.refunded_total).toBeCloseTo(15.74, 6)
      expect(order.summary.credit_line_total).toBeCloseTo(3.9627, 6)
      expect(order.summary.pending_difference).toBe(0)
      expect(order.credit_lines.length).toBe(1)
      expect(order.credit_lines[0].amount).toBeCloseTo(3.9627, 6)
      expect(order.credit_lines[0].reference).toBe('payment_collection')
      expect(refunds.reduce((sum, entry) => sum + Math.round(entry.amount * 100), 0)).toBe(1574)
    })

    it('I-1407-2: a fully refunded order refuses one more minor unit without adding a refund', async () => {
      const till = await threeAtNinetyNine()
      const full = unitsOf(till, 3, 353)
      await applied([full])
      const excess = command('order.refund', { ...full.payload, clientRefundId: randomUUID(), lines: [], adjustmentMinor: 1, totalMinor: 1 })
      expect((await post([excess])).data.results).toEqual([{ id: excess.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
        message: capMessage, data: { expectedMinor: 1, serverMinor: 0 } } }])
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([3.53])
      expect(await tillRefunds(till.orderId).pluck('command_id')).toEqual([full.id])
    })

    it('I-583-3: 2 × 10.00 incl. 19% with a 1.00 line discount refunds 950 then 950: the payment, the discount counted once', async () => {
      const till = await twoOfA(2, 100)
      // As sold: gross 2000 − 100 = 1900; tax (2000 − 100)/1.19 × 0.19 = 303.36, net round(1596.64) = 1597, tax 303.
      // The discounted unit gross is 1900 / 2 = 950, leaving 950 for the last unit.
      expect((await applied([unitsOf(till, 1, 950)]))[0].refund.totalMinor).toBe(950)
      expect((await applied([unitsOf(till, 1, 950)]))[0].refund.totalMinor).toBe(950)
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((x, y) => x - y)).toEqual([9.5, 9.5])
    })

    it('I-G5a-1: an order-target coupon of 1.00 on 2 × 10.00 incl. 19% refunds 950 then 950, the coupon counted once', async () => {
      const code = `coupon-refund-${randomUUID()}`
      const promotion = await container.resolve(Modules.PROMOTION).createPromotions({
        code, type: 'standard', status: 'active', is_tax_inclusive: true,
        application_method: { type: 'fixed', target_type: 'order', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const session = { sessionId: randomUUID(), registerId: randomUUID() }, clientLineId = randomUUID()
      await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 })])
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        sessionId: session.sessionId, lines: [{ clientLineId, variantId: data.variantA, quantity: 2, unitPriceMinor: 1000 }],
        coupons: [{ code, couponId: promotion.id, discountMinor: 84, discountTaxMinor: 16 }], subtotalMinor: 1597, taxMinor: 303, totalMinor: 1900,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1900, tenderedMinor: 1900, changeMinor: 0 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 2000, discountMinor: 100, taxMinor: 303,
          totalMinor: 1900, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 2000, discounts: [] }], coupons: [{ code, amountMinor: 100 }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 1597, taxMinor: 303, grossMinor: 1900 }] }, 6)
      const response = await post([sale])
      expect(response.data).toEqual(expect.objectContaining({ results: [expect.objectContaining({ status: 'applied' })] }))
      const orderId = response.data.results[0].serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id', 'items.adjustments.*'], filters: { id: orderId } }) as unknown as Rows
      expect(order.items).toMatchObject([{ adjustments: [{ promotion_id: promotion.id }] }])
      const till = { ...session, orderId, lineId: order.items[0].id as string }
      expect((await applied([unitsOf(till, 1, 950)]))[0].refund.totalMinor).toBe(950)
      expect((await applied([unitsOf(till, 1, 950)]))[0].refund.totalMinor).toBe(950)
      expect((await medusaRefunds(orderId)).map(entry => entry.amount).sort((left, right) => left - right)).toEqual([9.5, 9.5])
    })

    it('I-G5b-1: buy 1 get 1 free on 2 × 10.00 incl. 19% stores one 10.00 adjustment and refunds 500 then 500', async () => {
      const code = `coupon-refund-${randomUUID()}`
      const promotions = container.resolve(Modules.PROMOTION)
      const variant = await container.resolve(Modules.PRODUCT).retrieveProductVariant(data.variantA)
      const rules = [{ attribute: 'items.product.id', operator: 'in' as const, values: [variant.product_id!] }]
      const promotion = await promotions.createPromotions({
        code, type: 'buyget', status: 'active', limit: 1,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'each', value: 100,
          max_quantity: 1, buy_rules_min_quantity: 1, apply_to_quantity: 1, buy_rules: rules, target_rules: rules },
      })
      const session = { sessionId: randomUUID(), registerId: randomUUID() }, clientLineId = randomUUID()
      await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 })])
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        sessionId: session.sessionId, lines: [{ clientLineId, variantId: data.variantA, quantity: 2, unitPriceMinor: 1000 }],
        coupons: [{ code, couponId: promotion.id, discountMinor: 840, discountTaxMinor: 160 }], subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000, tenderedMinor: 1000, changeMinor: 0 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 2000, discountMinor: 1000, taxMinor: 160,
          totalMinor: 1000, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 2000, discounts: [] }], coupons: [{ code, amountMinor: 1000 }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 840, taxMinor: 160, grossMinor: 1000 }] }, 6)
      const response = await post([sale])
      expect(response.data).toMatchObject({ results: [{ status: 'applied' }] })
      const orderId = response.data.results[0].serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id', 'items.adjustments.*'], filters: { id: orderId } }) as unknown as Rows
      expect(order.items).toMatchObject([{ adjustments: [{ promotion_id: promotion.id, code, is_tax_inclusive: true }] }])
      expect(Number(order.items[0].adjustments[0].amount)).toBe(10)
      expect(Number((await promotions.retrievePromotion(promotion.id)).used)).toBe(1)
      const till = { ...session, orderId, lineId: order.items[0].id as string }
      expect((await applied([unitsOf(till, 1, 500)]))[0].refund.totalMinor).toBe(500)
      expect((await applied([unitsOf(till, 1, 500)]))[0].refund.totalMinor).toBe(500)
      expect((await medusaRefunds(orderId)).map(entry => entry.amount)).toEqual([5, 5])
    })

    it('I-1282-1: stores a 1.00 coupon as 0.34/0.33/0.33 and refunds the first two lines at 966 then 967', async () => {
      const code = `coupon-refund-${randomUUID()}`
      const promotion = await container.resolve(Modules.PROMOTION).createPromotions({
        code, type: 'standard', status: 'active', is_tax_inclusive: true,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const session = { sessionId: randomUUID(), registerId: randomUUID() }
      const lines = Array.from({ length: 3 }, () => ({ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }))
      const totalMinor = 2900, netMinor = Math.round(totalMinor * 100 / 119), taxMinor = totalMinor - netMinor
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        sessionId: session.sessionId, lines, coupons: [{ code, couponId: promotion.id, discountMinor: 84, discountTaxMinor: 16 }],
        subtotalMinor: netMinor, taxMinor, totalMinor,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor, tenderedMinor: totalMinor, changeMinor: 0 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 3000, discountMinor: 100, taxMinor, totalMinor,
          orderDiscountMinor: 0, lines: lines.map(({ clientLineId }) => ({ clientLineId, amountMinor: 1000, discounts: [] })), coupons: [{ code, amountMinor: 100 }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: totalMinor }] }, 6)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id', 'items.metadata', 'items.adjustments.*'], filters: { id: orderId } }) as unknown as Rows
      const items = lines.map(line => order.items.find((item: Row) => item.metadata.tally_line_uuid === line.clientLineId))
      expect(items.map(item => item.adjustments.map((adj: Row) => Number(adj.amount)))).toEqual([[0.34], [0.33], [0.33]])
      for (const [index, minor] of [966, 967].entries()) {
        expect((await applied([unitsOf({ ...session, orderId, lineId: items[index].id }, 1, minor)]))[0].refund.totalMinor).toBe(minor)
      }
      expect((await medusaRefunds(orderId)).map(entry => entry.amount).sort((left, right) => left - right)).toEqual([9.66, 9.67])
    })

    it("I-583-4: before any refund, loadRefundOrder's as-sold lines equal Medusa's live split of the same items", async () => {
      const { loadRefundOrder } = require(`${built}/workflows/tally-order-refund/execute`) as typeof import('../../src/workflows/tally-order-refund/execute')
      const { connectorSplit } = require(`${built}/workflows/tally-order-refund/price`) as typeof import('../../src/workflows/tally-order-refund/price')
      for (const till of [await twoOfA(3), await threeAtNinetyNine(), await twoOfA(2, 100)]) {
        const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['total', 'items.id', 'items.raw_total', 'items.raw_tax_total'], filters: { id: till.orderId } }) as unknown as Rows
        const live = (order.items as Row[]).map(item => ({ id: item.id, ...connectorSplit(item.raw_total.value, item.raw_tax_total.value, 2) }))
        const lines = (await loadRefundOrder(container, till.orderId))!.lines
        expect(lines.map(({ id, netMinor, taxMinor }) => ({ id, netMinor, taxMinor }))).toEqual(live)
      }
    })

    it('I-583-5: 2 × 10.00 incl. 19% with 1 unit returned in Admin and no refund: the till refunds the other at 999', async () => {
      const till = await twoOfA()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const lines = [{ orderLineId: till.lineId, quantity: 1, restock: true }]
      const returnId = await workflow.beginReturn(container, { orderId: till.orderId, locationId: data.berlinId, note: 'return in Admin',
        refundRowId: 'tref_admin_return' })
      await workflow.requestReturn(container, { returnId, lines })
      await workflow.receiveStep(container, { returnId, lines })
      const stock = await stockA()
      // As sold: net 1681, tax 319; the Admin unit is the first: 841 + 160 = 1001, so the other is (1681 − 841) + (319 − 160) = 999.
      // No Medusa refund was made, so nothing is outside the till (outsideRefundsMinor 0).
      expect((await applied([unitsOf(till, 1, 999)]))[0].refund.totalMinor).toBe(999)
      expect(await stockA()).toBe(stock + 1)
      expect(await medusaRefunds(till.orderId)).toEqual([expect.objectContaining({ amount: 9.99 })])
    })

    it('F3-parked: a received row holds back 117 from the cap and its line money leaves 236 for the last two', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const first = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([first])).data).toEqual(parkedRefund(first.id, 'money_unconfirmed'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: first.id }).first()
      expect(row).toMatchObject({ status: 'needs_admin', medusa_refund_id: null })
      expect(row.received_at).not.toBeNull()
      expect(Number(row.total_minor)).toBe(117)
      const over = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: till.full.payload.lines.slice(1), adjustmentMinor: 117, totalMinor: 353 })
      expect((await post([over])).data.results).toEqual([{ id: over.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
        message: expect.any(String), data: { expectedMinor: 353, serverMinor: 236 } } }])
      const last = command('order.refund', { ...over.payload, clientRefundId: randomUUID(), adjustmentMinor: 0, totalMinor: 236 })
      expect((await applied([last]))[0].refund.totalMinor).toBe(236)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 2.36 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' }), expect.objectContaining({ status: 'received' })])
    })

    it('A-no-row: a failure before beginning the return deletes its row; all three lines still refund 353', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'beginReturn').mockRejectedValueOnce(new TypeError('begin probe'))
      const first = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([first])).data.results[0]).toMatchObject({ status: 'rejected', released: true, error: { code: 'internal_error' } })
      expect(await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ command_id: first.id }).first()).toBeUndefined()
      expect(await returns(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      const full = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID() })
      expect((await applied([full]))[0].refund.totalMinor).toBe(353)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 3.53 }])
    })

    it('A-request-fails: a first attempt whose request fails cancels its return and deletes its row; a new refund still refunds 353', async () => {
      const till = await remainderSale()
      const stock = await stockOf(data.inventoryA)
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'requestReturn').mockRejectedValueOnce(new TypeError('request probe'))
      expect((await post([till.full])).data.results[0]).toMatchObject({ status: 'rejected', released: true, error: { code: 'internal_error' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_refund').where({ command_id: till.full.id }).first()).toBeUndefined()
      expect(await knex('return').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ deleted_at: expect.any(Date) })])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockOf(data.inventoryA)).toBe(stock)
      const full = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID() })
      expect((await applied([full]))[0].refund.totalMinor).toBe(353)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 3.53 }])
    })

    it('I9: a Medusa refund made outside the plugin is refused up front (#547): no row, no return, no stock moves, no refund', async () => {
      const till = await remainderSale()
      const stock = [await stockOf(data.inventoryA), await stockOf(data.inventoryC)]
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'by hand' } })
      // The receive park for a refund made while a command runs is F5-apply (received=false), B1 and B3.
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 118 } }
      expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state',
        message: outsideMessage, data: { reason: 'refunded_outside_till', outsideMinor: 1 } } }])
      expect(await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ command_id: order.id }).first()).toBeUndefined()
      expect(await returns(till.orderId)).toEqual([])
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual(stock)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 0.01 }])
    })

    it('I1: a card + cash sale refunded in full by a manager with restock: to the original methods, received, restocked', async () => {
      const before = await stockA()
      const till = await tillSale()
      expect(await stockA()).toBe(before - 1)
      expect((await loadSessionFigures(container, till.sessionId))?.expected).toEqual({ cash: 500, card: 600 })
      const order = refund(till)
      const response = await post([order])
      expect(response.status).toBe(200)
      expect(response.data.results).toEqual([{ id: order.id, status: 'applied', refund: { totalMinor: 1000,
        byMethod: { card: 600, cash: 400 }, refunds: [
          { id: expect.stringMatching(/^tref_.+:0$/), paymentId: till.cardId, totalMinor: 600, state: 'succeeded' },
          { id: expect.stringMatching(/^tref_.+:1$/), paymentId: till.cashId, totalMinor: 400, state: 'succeeded' },
        ] } }])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received', location_id: data.berlinId,
        items: [expect.objectContaining({ quantity: 1, received_quantity: 1, damaged_quantity: 0 })] })])
      expect(await stockA()).toBe(before)
      expect(await loadSessionFigures(container, till.sessionId)).toEqual({ expected: { cash: 100, card: 0 }, salesCount: 1,
        refundsTotalMinor: 1000 })

      // I2: a second refund of the refunded line refuses quantity_exceeds and writes nothing to Medusa.
      const again = refund(till)
      expect((await post([again])).data.results).toEqual([{ id: again.id, status: 'rejected', released: true, error: { code: 'quantity_exceeds',
        message: expect.any(String), data: { lines: [{ orderLineId: till.lineId, quantity: 1, refundableQuantity: 0 }] } } }])
      expect(await medusaRefunds(till.orderId)).toHaveLength(1)
      expect(await returns(till.orderId)).toHaveLength(1)

      // I3: a resend is a duplicate of the same result; a new command with I1's clientRefundId is Amendment 3's refusal.
      expect((await post([order])).data.results).toEqual([{ ...response.data.results[0], status: 'duplicate' }])
      const reused = { ...refund(till), payload: order.payload }
      const refundId = response.data.results[0].refund.refunds[0].id.split(':')[0]
      expect((await post([reused])).data.results).toEqual([{ id: reused.id, status: 'rejected', error: { code: 'invalid_payload',
        message: `clientRefundId: ${order.payload.clientRefundId} is already refund ${refundId}` } }])
      expect(await medusaRefunds(till.orderId)).toHaveLength(1)
    })

    it('I4: restock false records the item as damaged and leaves stock as the sale left it', async () => {
      const till = await tillSale()
      const after = await stockA()
      const order = refund(till, { lines: [{ orderLineId: till.lineId, quantity: 1, restock: false }] })
      expect((await post([order])).data.results[0]).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } })
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received',
        items: [expect.objectContaining({ quantity: 1, received_quantity: 1, damaged_quantity: 1 })] })])
      expect(await stockA()).toBe(after)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
    })

    it('D1: a line with a 2.00 till discount refunds 8.00, its discounted price; asking its 10.00 list price is amount_mismatch', async () => {
      // 8.00 gross at 19% inclusive: net round(8.00 / 1.19) = 6.72, tax 1.28.
      const till = await tillSale(true, { minor: 200, taxMinor: 128 })
      const listPrice = refund(till, { destination: 'cash' })
      expect((await post([listPrice])).data.results).toEqual([{ id: listPrice.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
        message: expect.any(String), data: { expectedMinor: 1000, serverMinor: 800 } } }])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      const order = refund(till, { destination: 'cash', totalMinor: 800 })
      expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'applied', refund: { totalMinor: 800,
        byMethod: { cash: 800 }, refunds: [{ id: expect.stringMatching(/^tref_.+:0$/), paymentId: till.cashId, totalMinor: 800,
          state: 'succeeded' }] } }])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 8 }])
    })

    it('I5: a failure after the receive parks needs_admin; resend is in progress; resume applies with one refund and one restock', async () => {
      const before = await stockA()
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const parked = await commandRow(order.id)
      expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { orderId: till.orderId,
        clientRefundId: order.payload.clientRefundId, step: 'refund', reason: 'money_unconfirmed', message: expect.stringMatching(/^money probe\. /) } })
      expect(parked.needs_admin_reason.message.endsWith("An earlier attempt at this refund may still be running: wait a few minutes, then look at the order's refunds in Medusa. A till sale is paid through Medusa's manual payment, so Medusa only records a refund and sends no money; the till hands the money back. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. If it does not, use tally-ledger-resolve resume money-not-sent to record it. Do this before the register session closes: until then the session's expected figures leave this refund out, so the count will not match (cash shows short by the refund's cash part).")).toBe(true)
      expect(await stockA()).toBe(before)
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      // A new command id with the parked clientRefundId is in progress too, and starts no second workflow.
      const reused = { ...refund(till), payload: order.payload }
      expect((await post([reused])).data).toEqual({ code: 'in_progress', id: reused.id })
      expect(await commandRow(reused.id)).toBeUndefined()
      expect(await returns(till.orderId)).toHaveLength(1)
      await resolve(order.id, 'resume', 'money-not-sent')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied',
        refund: { totalMinor: 1000, byMethod: { card: 600, cash: 400 } } } })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ items: [expect.objectContaining({ received_quantity: 1 })] })])
      expect(await stockA()).toBe(before)
      expect((await post([order])).data.results[0]).toMatchObject({ status: 'duplicate', refund: { totalMinor: 1000 } })
    })

    it('C-session-closed / F4: closure figures are read under the lock; resume changes no money, stock or figures', async () => {
      const till = await tillSale(true)
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      expect(row.received_at).not.toBeNull()
      const submission = command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId,
        registerId: till.registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1000,
        perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0',
        orderIds: [till.sale.payload.clientOrderId], movementIds: [] }, 3)
      await applied([command('register.session.transition', { sessionId: till.sessionId, status: 'closed',
        at: closedAt, counted: { cash: 1100 } })])
      const figuresModule = require(`${built}/workflows/tally-register-command/figures`) as typeof import('../../src/workflows/tally-register-command/figures')
      const original = figuresModule.loadSessionFigures
      jest.spyOn(figuresModule, 'loadSessionFigures').mockImplementationOnce(async (...args) => {
        // A second transaction cannot lock this session while the closure computes its expected figures.
        await expect(knex.transaction(trx => trx('tally_register_session').where({ id: row.session_id }).forUpdate().noWait().first()))
          .rejects.toMatchObject({ code: '55P03' })
        return original(...args)
      })
      await applied([submission])
      const figures = await loadSessionFigures(container, till.sessionId), stock = await stockA()
      expect(figures?.expected).toEqual({ cash: 1100 })
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin',
        needs_admin_reason: { step: 'session', reason: 'session_closed',
          message: `session_closed: refund ${row.id} did not finish before its register session closed; this run moved no money and no stock. Do not pay the customer yet: they may already have this money. Compare the payment provider's own records with the order's refunds in Medusa, check whether the customer was paid another way, and work out what they are still owed. If Medusa shows this refund, or they are still owed all of it, use tally-ledger-resolve move to take it to an open session. If a part of it is already recorded, move is refused: see medusapos/app#1494.` } })
      const resend = await post([order])
      expect([resend.status, resend.data]).toEqual([409, parkedRefund(order.id, 'money_unconfirmed')])
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', medusa_refund_id: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
      expect(await loadSessionFigures(container, till.sessionId)).toEqual(figures)
    })

    it('N2: a hand refund invalidates session_closed proof on resend, including after a refused apply', async () => {
      const { till, order, row } = await parkedReceived()
      expect(row.money_started_at).toBeNull()
      const before = await post([order])
      expect([before.status, before.data]).toEqual([409, parkedRefund(order.id, 'session_closed')])

      const { loadRefundOrder } = require(`${built}/workflows/tally-order-refund/execute`) as typeof import('../../src/workflows/tally-order-refund/execute')
      const paymentId = (await loadRefundOrder(container, till.orderId))!.payment!.id
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: Number(row.total_minor) / 100, note: 'by hand' } })
      const after = await post([order])
      expect([after.status, after.data]).toEqual([409, parkedRefund(order.id, 'money_unconfirmed')])

      const medusa = await knexOf()('refund').where({ payment_id: paymentId }).whereNull('deleted_at').first('id')
      await expect(resolve(order.id, 'apply', medusa.id)).rejects.toThrow(/session is closed.*stays parked/)
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'session_closed' } })
      const final = await post([order])
      expect([final.status, final.data]).toEqual([409, parkedRefund(order.id, 'money_unconfirmed')])
    })

    it('N3: unknown and missing reasons use the fixed admin_check notice, never stored text', async () => {
      const { order } = await parkedReceived(false)
      const { reason, ...stored } = (await commandRow(order.id)).needs_admin_reason
      expect(reason).toBe('money_unconfirmed')
      for (const fields of [{ reason: 'brand_new_reason' }, {}]) {
        await knexOf()('tally_command').where({ id: order.id }).update({ needs_admin_reason: JSON.stringify({
          ...stored, ...fields, message: 'internal tally-ledger-resolve detail',
        }) })
        const resend = await post([order])
        expect([resend.status, resend.data]).toEqual([409, parkedRefund(order.id, 'admin_check')])
        expect(JSON.stringify(resend.data)).not.toContain('internal')
      }
    })

    it.each([true, false])('F1-apply-closed: apply refuses a filed closure without moving figures (closed=%s)', async closed => {
      const till = await tillSale(true)
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      expect(row.received_at).not.toBeNull()
      await applied([command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId,
        registerId: till.registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1000,
        perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0',
        orderIds: [till.sale.payload.clientOrderId], movementIds: [] }, 3)])
      if (closed) await applied([command('register.session.transition', { sessionId: till.sessionId, status: 'closed',
        at: closedAt, counted: { cash: 1100 } })])
      const { loadRefundOrder } = require(`${built}/workflows/tally-order-refund/execute`) as typeof import('../../src/workflows/tally-order-refund/execute')
      const paymentId = (await loadRefundOrder(container, till.orderId))!.payment!.id
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: Number(row.total_minor) / 100, note: 'by hand' } })
      const medusa = await knex('refund').where({ payment_id: paymentId }).whereNull('deleted_at').first('id')
      const figures = await loadSessionFigures(container, till.sessionId), stock = await stockA()
      await expect(resolve(order.id, 'apply', medusa.id)).rejects.toThrow(/session is closed.*stays parked/)
      expect(await knex('tally_refund').where({ id: row.id }).first()).toEqual(row)
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: {
        step: 'session', reason: 'session_closed',
        message: `session_closed: refund ${row.id} did not finish before its register session closed; this run moved no money and no stock. Do not pay the customer yet: they may already have this money. Compare the payment provider's own records with the order's refunds in Medusa, check whether the customer was paid another way, and work out what they are still owed. If Medusa shows this refund, or they are still owed all of it, use tally-ledger-resolve move to take it to an open session. If a part of it is already recorded, move is refused: see medusapos/app#1494.` } })
      expect(await loadSessionFigures(container, till.sessionId)).toEqual(figures)
      expect(await stockA()).toBe(stock)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId, amount: Number(row.total_minor) / 100 }])
    })

    it('F2-apply-twice: one Medusa refund can be recorded by only one till refund', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const orders = till.full.payload.lines.slice(0, 2).map((line, index) => command('order.refund', {
        ...till.full.payload, clientRefundId: randomUUID(), lines: [line], totalMinor: index === 0 ? 117 : 118 }))
      for (const order of orders) {
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      }
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const first = await knex('tally_refund').where({ command_id: orders[0].id }).first()
      const second = await knex('tally_refund').where({ command_id: orders[1].id }).first(), parked = await commandRow(orders[1].id)
      expect(first.received_at).not.toBeNull()
      expect(second.received_at).not.toBeNull()
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.17, note: 'by hand' } })
      const medusa = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await resolve(orders[0].id, 'apply', medusa.id)
      expect(await knex('tally_refund').where({ id: first.id }).first()).toMatchObject({ status: 'applied', medusa_refund_id: medusa.id })
      expect(await commandRow(orders[0].id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 117 } } })
      await expect(resolve(orders[1].id, 'apply', medusa.id)).rejects.toThrow(`Refund ${medusa.id} is already recorded by refund ${first.id}; nothing written`)
      expect(await knex('tally_refund').where({ id: second.id }).first()).toEqual(second)
      expect(await commandRow(orders[1].id)).toEqual(parked)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 1.17 }])
    })

    it('F3-filed-closure: a filed closure refuses new refunds and movements before the session transitions', async () => {
      const till = await tillSale(true)
      await applied([command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId,
        registerId: till.registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1000,
        perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0',
        orderIds: [till.sale.payload.clientOrderId], movementIds: [] }, 3)])
      const order = refund(till)
      expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: {
        code: 'no_open_session', message: expect.any(String), data: { sessionId: till.sessionId } } }])
      const movement = command('register.movement.record', { movementId: randomUUID(), sessionId: till.sessionId,
        type: 'paid_out', amountMinor: 5, reason: 'payout', createdAt: closedAt })
      expect((await post([movement])).data.results[0]).toMatchObject({ id: movement.id, status: 'rejected', error: { code: 'register_session_closed' } })
    })

    it('F3-counting-resume: a counting session without a closure finishes a received refund and counts it', async () => {
      const till = await tillSale(true)
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      expect(row.received_at).not.toBeNull()
      await applied([command('register.session.transition', { sessionId: till.sessionId, status: 'counting', at: closedAt })])
      await resolve(order.id, 'resume', 'money-not-sent')
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'applied' })
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: Number(row.total_minor) / 100 }])
      expect(await loadSessionFigures(container, till.sessionId)).toEqual({ expected: { cash: 100 }, salesCount: 1, refundsTotalMinor: 1000 })
    })

    it('T-takeover-closed: a takeover of an expired claim whose session closed parks session_closed, moving no money or stock', async () => {
      const till = await tillSale()
      const stock = await stockA()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'requestReturn').mockRejectedValueOnce(new Error('request probe'))
      jest.spyOn(workflow, 'cancelReturn').mockRejectedValueOnce(new Error('cancel probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      const [begun] = await returns(till.orderId)
      expect(row).toMatchObject({ return_id: begun.id, received_at: null, medusa_refund_id: null })
      // The first worker died holding its claim: the row and command stay in_progress past the lease.
      await knex('tally_refund').where({ id: row.id }).update({ status: 'in_progress' })
      await knex('tally_command').where({ id: order.id }).update({ status: 'in_progress', needs_admin_reason: null,
        updated_at: knex.raw("now() - interval '1 hour'") })
      await applied([command('register.session.transition', { sessionId: till.sessionId, status: 'closed',
        at: closedAt, counted: { cash: 500 } })])
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'session_closed'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'session',
        reason: 'session_closed', message: expect.stringMatching(/^session_closed: refund /) } })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', received_at: null,
        medusa_refund_id: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'open' })])
      expect(await stockA()).toBe(stock)
    })

    // #543 window 1: a run that died between beginReturn and recording its id. The row is in_progress with no return_id,
    // its open return carries the row's tag, and the command's claim is past its lease.
    async function crashed() {
      const before = await stockA()
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'requestReturn').mockRejectedValueOnce(new Error('request probe'))
      jest.spyOn(workflow, 'cancelReturn').mockRejectedValueOnce(new Error('cancel probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      const begun = await knex('return').where({ order_id: till.orderId }).first()
      expect(begun).toMatchObject({ id: row.return_id, status: 'open', metadata: { tally_refund_id: row.id } })
      await knex('tally_refund').where({ id: row.id }).update({ status: 'in_progress', return_id: null })
      await knex('tally_command').where({ id: order.id }).update({ status: 'in_progress', needs_admin_reason: null,
        updated_at: knex.raw("now() - interval '1 hour'") })
      return { before, till, workflow, order, knex, row, begun }
    }

    it('W1-reuse: a retry records the open return its row began instead of beginning a second: one return, one refund', async () => {
      const { before, till, order, knex, row, begun } = await crashed()
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'applied', return_id: begun.id })
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'received' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    for (const [name, metadata] of [['untagged', null], ['other row', { tally_refund_id: 'tref_someone_else' }]] as const) {
      it(`W1-foreign: ${name}: an open return that is not this row's is never reused; the retry refuses and leaves it open`, async () => {
        const { till, order, knex, row, begun } = await crashed()
        await knex('return').where({ id: begun.id }).update({ metadata })
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
        expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
        expect(await knex('return').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: begun.id,
          status: 'open', metadata })])
        expect(await medusaRefunds(till.orderId)).toEqual([])
      })
    }

    it('W1-not-reused: cancelled: a cancelled tagged return stays cancelled; the retry begins a new one and finishes', async () => {
      const { before, till, workflow, order, knex, begun } = await crashed()
      await workflow.cancelReturn(container, begun.id)
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      // Medusa cancels a return request by soft-deleting the return; it stays so, and the refund has a second return.
      expect(await knex('return').where({ id: begun.id }).first()).toMatchObject({ deleted_at: expect.any(Date) })
      const after = await returns(till.orderId)
      expect(after).toEqual([expect.objectContaining({ status: 'received' })])
      const second = after[0]
      expect(second.id).not.toBe(begun.id)
      expect(await knex('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ status: 'applied',
        return_id: second.id })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('W1-not-reused: not open: a tagged return whose status is no longer open is not reused; the retry refuses as today', async () => {
      const { till, order, knex, row, begun } = await crashed()
      await knex('return').where({ id: begun.id }).update({ status: 'requested' })
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
      expect(await knex('return').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: begun.id,
        status: 'requested', metadata: { tally_refund_id: row.id } })])
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it('W1-lookup-fails-parks: a lookup that throws parks at the return step and never deletes the row', async () => {
      const { till, workflow, order, knex, row, begun } = await crashed()
      jest.spyOn(workflow, 'findOwnOpenReturn').mockRejectedValueOnce(new Error('lookup probe'))
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return',
        message: 'lookup probe' } })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'open' })])
    })

    // #543 round 2: an open tagged return is reused only while its active request change is empty.
    const activeChanges = (knex: any, returnId: string) => knex('order_change')
      .where({ return_id: returnId }).whereIn('status', ['pending', 'requested']).whereNull('deleted_at')
    it('R2-no-change: a tagged return left without an active change (death inside the begin) is cancelled; a second return finishes the refund', async () => {
      const { before, till, order, knex, row, begun } = await crashed()
      const ids = await activeChanges(knex, begun.id).pluck('id')
      expect(ids).toHaveLength(1)
      await knex('order_change_action').whereIn('order_change_id', ids).delete()
      await knex('order_change').whereIn('id', ids).delete()
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      const recorded = await knex('tally_refund').where({ id: row.id }).first()
      expect(recorded).toMatchObject({ status: 'applied' })
      expect(recorded.return_id).not.toBe(begun.id)
      expect(await returns(till.orderId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: begun.id, status: 'canceled' }),
        expect.objectContaining({ id: recorded.return_id, status: 'received' })]))
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    // #565b: the orphan of R2-no-change, made by crashed() with its active change deleted.
    async function orphaned() {
      const crash = await crashed()
      const ids = await activeChanges(crash.knex, crash.begun.id).pluck('id')
      await crash.knex('order_change_action').whereIn('order_change_id', ids).delete()
      await crash.knex('order_change').whereIn('id', ids).delete()
      return crash
    }

    it('O1-cancel-fails-parks: an orphan whose cancel throws parks at the return step; no second return, no money, no stock', async () => {
      const { till, workflow, order, knex, row, begun } = await orphaned()
      const stock = await stockA()
      jest.spyOn(workflow, 'cancelOrphanReturn').mockRejectedValueOnce(new Error('orphan cancel probe'))
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return',
        message: expect.stringMatching(new RegExp(`${begun.id}.*orphan cancel probe`)) } })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'open' })])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
    })

    it('O2-other-tag: an open return with no items and no change tagged with another row is never cancelled; the retry behaves as today', async () => {
      const { before, till, order, knex, row, begun } = await orphaned()
      await knex('return').where({ id: begun.id }).update({ metadata: { tally_refund_id: 'tref_someone_else' } })
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      const recorded = await knex('tally_refund').where({ id: row.id }).first()
      expect(recorded).toMatchObject({ status: 'applied' })
      expect(recorded.return_id).not.toBe(begun.id)
      expect(await returns(till.orderId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: begun.id, status: 'open' }),
        expect.objectContaining({ id: recorded.return_id, status: 'received' })]))
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('R2-actions: a tagged return whose request holds an Admin\'s items is not reused; the retry refuses and leaves them', async () => {
      const { till, order, knex, row, begun } = await crashed()
      const stock = await stockA()
      const { requestItemReturnWorkflow } = require('@medusajs/medusa/core-flows')
      await requestItemReturnWorkflow(container).run({ input: { return_id: begun.id, items: [{ id: till.lineId, quantity: 1 }] } })
      const [changeId] = await activeChanges(knex, begun.id).pluck('id')
      const actions = async () => (await knex('order_change_action').where({ order_change_id: changeId }).whereNull('deleted_at')).length
      expect(await actions()).toBe(1)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
      expect(await knex('return').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: begun.id, status: 'open' })])
      expect(await actions()).toBe(1)
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
    })

    it('R2-reuse-request-fails: a reused return whose request fails is cancelled and the refund stays parked', async () => {
      const { till, workflow, order, knex, row, begun } = await crashed()
      const stock = await stockA()
      jest.spyOn(workflow, 'requestReturn').mockRejectedValueOnce(new MedusaError(MedusaError.Types.NOT_ALLOWED, 'request probe'))
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', result: null, needs_admin_reason: { step: 'return',
        message: expect.stringContaining('request probe') } })
      expect(await knex('return').where({ id: begun.id }).first()).toMatchObject({ deleted_at: expect.any(Date) })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
    })

    // #543 window 2: a run paused inside a Medusa step, still holding the order lock, until the test lets it go.
    type Workflow = typeof import('../../src/workflows/tally-order-refund/workflow')
    function paused(step: 'moneyStep' | 'receiveStep' | 'requestReturn' | 'cancelOrphanReturn', dies = false) {
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      const original = workflow[step] as (...args: unknown[]) => Promise<unknown>
      let entered!: () => void, release!: () => void
      const reached = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      jest.spyOn(workflow, step).mockImplementationOnce((async (...args: unknown[]) => {
        entered()
        await gate
        if (dies) throw new Error('dead run: the step never ran')
        return original(...args)
      }) as never)
      return { reached, release }
    }
    const knexOf = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const ageClaim = (id: string) => knexOf()('tally_command').where({ id }).update({ updated_at: knexOf().raw("now() - interval '1 hour'") })
    // The backends holding the order's refund lock (takeOrderLock's two keys) in this database; `waiting`: blocked on a row lock.
    const lockHolders = async (orderId: string, waiting = false): Promise<number[]> => (await knexOf().raw(`select l.pid from pg_locks l
      join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.objsubid = 2
      and l.database = (select oid from pg_database where datname = current_database()) and l.classid = hashtext('tally_refund')::oid
      and l.objid = hashtext(?)::oid${waiting ? " and a.wait_event_type = 'Lock'" : ''}`, [orderId])).rows.map((r: Row) => r.pid)
    async function untilHeld(orderId: string, waiting = false) {
      for (let n = 0; n < 150; n++) {
        const pids = await lockHolders(orderId, waiting)
        if (pids.length) return pids
        await new Promise(done => setTimeout(done, 100))
      }
      throw new Error(`No run holds order ${orderId}'s refund lock`)
    }
    // #573: ends the backend holding the order's lock (a dead run's trx) and waits until the lock is free.
    async function terminateHolder(orderId: string) {
      const pids = await lockHolders(orderId)
      expect(pids).toHaveLength(1)
      expect((await knexOf().raw('select pg_terminate_backend(?) as ended', [pids[0]])).rows[0].ended).toBe(true)
      for (let n = 0; n < 50 && (await lockHolders(orderId)).length; n++) await new Promise(done => setTimeout(done, 100))
      expect(await lockHolders(orderId)).toEqual([])
    }
    // The refund row and its command, byte for byte.
    const bytes = async (commandId: string) => Promise.all(['tally_refund t where command_id', 'tally_command t where id'].map(async from =>
      (await knexOf().raw(`select row_to_json(t)::text as json from ${from} = ?`, [commandId])).rows[0]?.json))
    // Line 1 is only sent for pricing after line 0 is refunded.
    const oneLine = (till: Awaited<ReturnType<typeof remainderSale>>, n: number) => command('order.refund', { ...till.full.payload,
      clientRefundId: randomUUID(), lines: [till.full.payload.lines[n]], totalMinor: n === 0 ? 117 : 118 })

    const splitSale = () => twoOfA(3, 0, undefined, undefined, { clientPaymentId: randomUUID(), method: 'card' })
    const cashRefund = (till: Awaited<ReturnType<typeof splitSale>>) => refund(till, { destination: 'cash' })
    const askedQuantity = (lineId: string, quantity: number) => knexOf()('order_item').where({ item_id: lineId })
      .update({ return_requested_quantity: quantity, raw_return_requested_quantity: { value: String(quantity), precision: 20 } })
    async function expectNoRefund(orderId: string, stock: number) {
      expect(await knexOf()('tally_refund').where({ order_id: orderId })).toEqual([])
      expect(await medusaRefunds(orderId)).toEqual([])
      expect(await returns(orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
    }

    it.each([[1, 'cash'], [2, 'cash'], [2, 'card']] as const)('L1: v%d %s quantity refusal survives the reason going away', async (version, method) => {
      const restore = installFakeStripeFetch()
      try {
        fakeStripe.reset()
        const cardId = randomUUID()
        let card: { clientPaymentId: string; method: string; reference?: string } = { clientPaymentId: cardId, method: 'card' }
        if (method === 'card') {
          fakeStripe.addReader('tmr_A', { location: 'tml_test' })
          const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId: cardId, amountMinor: 1000,
            currency: 'eur', readerId: 'tmr_A' }, { headers })
          expect(collect).toMatchObject({ ok: true, state: 'pending' })
          fakeStripe.present('tmr_A', '4242424242424242')
          const query = new URLSearchParams({ clientPaymentId: cardId, paymentIntentId: collect.paymentIntentId })
          expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
          card = { clientPaymentId: cardId, method: 'external', reference: collect.paymentIntentId }
        }
        const till = await twoOfA(3, 0, undefined, undefined, card), stock = await stockA()
        const order = { ...refund(till, { destination: method === 'cash' ? 'cash' : 'original_method' }), version }
        await askedQuantity(till.lineId, 3)
        const first = await post([order])
        expect(first.status).toBe(200)
        expect(first.data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: {
          code: 'quantity_exceeds', message: 'A line asks for more than its refundable quantity, or is not on the order.',
          data: { lines: [{ orderLineId: till.lineId, quantity: 1, refundableQuantity: 0 }] } } }])
        expect(await commandRow(order.id)).toMatchObject({ status: 'rejected', result: first.data.results[0] })
        await expectNoRefund(till.orderId, stock)
        await askedQuantity(till.lineId, 0)
        const replay = await post([order])
        expect([replay.status, replay.data]).toEqual([200, first.data])
        await expectNoRefund(till.orderId, stock)
        expect(fakeStripe.counters.refunds).toBe(0)
        if (method === 'cash') {
          const [next] = await applied([{ ...order, id: randomUUID() }])
          expect(next.refund).toMatchObject({ totalMinor: 1000, byMethod: { cash: 1000 } })
          expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
          expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
          expect(await stockA()).toBe(stock + 1)
        }
      } finally { restore() }
    })

    it('L2 and L4: a lost answer replays once and a different payload or reused client id cannot refund again', async () => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA()
      const [first] = await applied([order])
      expect(first).not.toHaveProperty('released')
      expect(first.refund.totalMinor).toBe(1000)
      const stored = await commandRow(order.id)
      expect((await post([order])).data.results).toEqual([{ ...first, status: 'duplicate' }])
      const changed = { ...order, payload: { ...order.payload, reason: 'Different reason' } }
      expect((await post([changed])).data.results).toEqual([{ id: order.id, status: 'rejected', error: {
        code: 'idempotency_mismatch', message: `Command ${order.id} was already used for a different payload.` } }])
      expect(await commandRow(order.id)).toEqual(stored)
      const reused = { ...order, id: randomUUID() }, refundId = first.refund.refunds[0].id.split(':')[0]
      expect((await post([reused])).data.results).toEqual([{ id: reused.id, status: 'rejected', error: {
        code: 'invalid_payload', message: `clientRefundId: ${order.payload.clientRefundId} is already refund ${refundId}` } }])
      expect(await commandRow(reused.id)).toBeUndefined()
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
      expect(await stockA()).toBe(stock + 1)
    })

    it.each(['missing', 'canceled', 'own payment'])('L5: stores the order refusal (%s)', async reason => {
      const till = await splitSale(), stock = await stockA(), order = cashRefund(till)
      const sale = () => knexOf()('order').where({ id: till.orderId })
      if (reason === 'missing') await sale().update({ deleted_at: knexOf().fn.now() })
      if (reason === 'canceled') await sale().update({ status: 'canceled' })
      if (reason === 'own payment') await sale().update({ metadata: knexOf().raw("metadata - 'tally_client_id'") })
      const error = reason === 'missing' ? { code: 'not_till_order', message: 'This order was not taken at a till.' }
        : reason === 'canceled' ? { code: 'order_state', message: 'This order is canceled.', data: { state: 'canceled' } }
        : { code: 'order_state', message: 'This order was not paid at a till, so its refund goes back to its own payment, not to cash.', data: { reason: 'own_payment_only' } }
      const result = { id: order.id, status: 'rejected', released: true, error }
      expect((await post([order])).data.results).toEqual([result])
      expect(await commandRow(order.id)).toMatchObject({ status: 'rejected', result })
      if (reason === 'missing') await sale().update({ deleted_at: null })
      expect((await post([order])).data.results).toEqual([result])
      await expectNoRefund(till.orderId, stock)
    })

    it('L6: order refusals leave an expired claim and its begun refund untouched', async () => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA()
      const pause = paused('requestReturn'), first = post([order])
      const sale = () => knexOf()('order').where({ id: till.orderId })
      try {
        await pause.reached
        await ageClaim(order.id)
        const saved = await sale().first('deleted_at', 'metadata', 'status')
        const before = await bytes(order.id), beforeReturns = await returns(till.orderId)
        for (const fields of [{ deleted_at: new Date() }, { status: 'canceled' }, { metadata: knexOf().raw("metadata - 'tally_client_id'") }]) {
          await sale().update(fields)
          const replay = await post([order])
          expect([replay.status, replay.data]).toEqual([409, { code: 'in_progress', id: order.id }])
          expect(await bytes(order.id)).toEqual(before)
          await sale().update(saved)
          expect(await medusaRefunds(till.orderId)).toEqual([])
          expect(await returns(till.orderId)).toEqual(beforeReturns)
          expect(await stockA()).toBe(stock)
        }
      } finally { pause.release() }
      expect((await first).data.results[0]).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await returns(till.orderId)).toHaveLength(1)
      expect(await stockA()).toBe(stock + 1)
    })

    it.each(['platform', 'transient'])('L7: first return fails (%s), then the till resends', async failure => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      jest.spyOn(workflow, 'beginReturn').mockRejectedValueOnce(failure === 'platform'
        ? new MedusaError(MedusaError.Types.NOT_ALLOWED, 'Cannot begin return') : new Error('Try later'))
      const first = await post([order])
      await expectNoRefund(till.orderId, stock)
      if (failure === 'platform') {
        expect(first.status).toBe(200)
        expect(first.data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: {
          code: 'platform_error', message: 'not_allowed: Cannot begin return', data: { platformCode: 'not_allowed', platformMessage: 'Cannot begin return' } } }])
        expect(await commandRow(order.id)).toMatchObject({ status: 'rejected', result: first.data.results[0] })
        expect((await post([order])).data).toEqual(first.data)
        await expectNoRefund(till.orderId, stock)
      } else {
        expect([first.status, first.data]).toEqual([503, { code: 'transient', id: order.id, message: 'Temporary failure, retry later.' }])
        expect(await commandRow(order.id)).toBeUndefined()
        expect((await applied([order]))[0].refund.totalMinor).toBe(1000)
        expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
        expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
        expect(await stockA()).toBe(stock + 1)
      }
    })

    it('L8: a concurrent copy cannot run past the first refusal', async () => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA()
      await askedQuantity(till.lineId, 3)
      const hold = await knexOf().transaction()
      await hold('tally_register_session').where({ id: till.sessionId }).forUpdate().first()
      const first = post([order])
      try {
        await untilHeld(till.orderId, true)
        const other = await post([order])
        expect([other.status, other.data]).toEqual([409, { code: 'in_progress', id: order.id }])
      } finally { await hold.rollback() }
      const { data: answer } = await first
      expect(answer.results[0]).toMatchObject({ id: order.id, status: 'rejected', released: true, error: { code: 'quantity_exceeds' } })
      expect(await commandRow(order.id)).toMatchObject({ status: 'rejected', result: answer.results[0] })
      await askedQuantity(till.lineId, 0)
      expect((await post([order])).data).toEqual(answer)
      await expectNoRefund(till.orderId, stock)
    })

    it('L8: a refusal carries no mark when another command recorded the same client id after the first look', async () => {
      const till = await splitSale(), order = cashRefund(till)
      await applied([order])
      const recorded = () => knexOf()('tally_refund').where({ command_id: order.id })
      const reused = { ...order, id: randomUUID() }
      // The first look finds nothing; the record appears between that look and the order lock.
      await recorded().update({ client_refund_id: randomUUID() })
      await knexOf()('order').where({ id: till.orderId }).update({ status: 'canceled' })
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE), claim = ledger.claim.bind(ledger)
      const spy = jest.spyOn(ledger, 'claim').mockImplementationOnce(async input => {
        await recorded().update({ client_refund_id: order.payload.clientRefundId })
        return claim(input)
      })
      const answer = await post([reused])
      expect(spy).toHaveBeenCalledTimes(1)
      expect([answer.status, answer.data]).toEqual([409, { code: 'in_progress', id: reused.id }])
      expect(await commandRow(reused.id)).toBeUndefined()
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
    })

    it('L8: a refusal carries no mark when an older copy recorded its refund while this one was pricing', async () => {
      const finished = await splitSale(), model = cashRefund(finished)
      await applied([model])
      const till = await splitSale(), order = cashRefund(till)
      await askedQuantity(till.lineId, 3)
      const hold = await knexOf().transaction()
      await hold('tally_register_session').where({ id: till.sessionId }).forUpdate().first()
      const answer = post([order])
      try {
        // This copy has looked for a record, found none and waits for the session.
        await untilHeld(till.orderId, true)
        await knexOf().raw(`insert into tally_refund select (jsonb_populate_record(r, ?::jsonb)).* from tally_refund r where r.command_id = ?`,
          [JSON.stringify({ id: `tref_${randomUUID()}`, command_id: order.id, client_refund_id: order.payload.clientRefundId, order_id: till.orderId,
            status: 'in_progress', return_id: null, received_at: null, medusa_refund_id: null, money_started_at: null }), model.id])
      } finally { await hold.rollback() }
      const { status, data } = await answer
      expect([status, data]).toEqual([409, { code: 'in_progress', id: order.id }])
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress', result: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it('L8: a refused copy keeps the command when an older copy recorded its refund after the first look', async () => {
      const finished = await splitSale(), model = cashRefund(finished)
      await applied([model])
      const till = await splitSale(), order = cashRefund(till)
      // Refused before the lock, so the look under the lock is the one that finds the record.
      await knexOf()('order').where({ id: till.orderId }).update({ status: 'canceled' })
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE), claim = ledger.claim.bind(ledger)
      const spy = jest.spyOn(ledger, 'claim').mockImplementationOnce(async input => {
        await knexOf().raw(`insert into tally_refund select (jsonb_populate_record(r, ?::jsonb)).* from tally_refund r where r.command_id = ?`,
          [JSON.stringify({ id: `tref_${randomUUID()}`, command_id: order.id, client_refund_id: order.payload.clientRefundId, order_id: till.orderId,
            status: 'in_progress', return_id: null, received_at: null, medusa_refund_id: null, money_started_at: null }), model.id])
        return claim(input)
      })
      const answer = await post([order])
      expect(spy).toHaveBeenCalledTimes(1)
      expect([answer.status, answer.data]).toEqual([409, { code: 'in_progress', id: order.id }])
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress', result: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it.each(['write fails', 'claim lost'])('L9: a refusal that cannot be recorded carries no mark (%s)', async failure => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA()
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      const token = randomUUID(), complete = ledger.complete.bind(ledger)
      jest.spyOn(ledger, 'complete').mockImplementationOnce(async (id, claimToken, result) => {
        if (failure === 'write fails') throw new Error('Refusal write failed')
        await knexOf()('tally_command').where({ id, claim_token: claimToken }).update({ claim_token: token })
        return complete(id, claimToken, result)
      })
      await askedQuantity(till.lineId, 3)
      expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', error: { code: 'quantity_exceeds',
        message: 'A line asks for more than its refundable quantity, or is not on the order.',
        data: { lines: [{ orderLineId: till.lineId, quantity: 1, refundableQuantity: 0 }] } } }])
      expect(ledger.complete).toHaveBeenCalledTimes(1)
      if (failure === 'write fails') expect(await commandRow(order.id)).toBeUndefined()
      else expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress', claim_token: token, result: null })
      await expectNoRefund(till.orderId, stock)
    })

    it('W2-long-run: a retry past the lease answers in_progress and keeps the command; the first run\'s result lands once', async () => {
      const before = await stockA()
      const till = await tillSale()
      const pause = paused('moneyStep')
      const order = refund(till)
      const first = post([order])
      try {
        await pause.reached
        const claimed = await commandRow(order.id)
        await ageClaim(order.id)
        const retry = await post([order])
        expect([retry.status, retry.data]).toEqual([409, { code: 'in_progress', id: order.id }])
        const kept = await commandRow(order.id)
        expect(kept).toMatchObject({ status: 'in_progress', claim_token: expect.any(String) })
        expect(kept.claim_token).not.toBe(claimed.claim_token)
      } finally {
        pause.release()
      }
      const response = await first
      expect(response.data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied', refund: expect.objectContaining({ totalMinor: 1000 }) })])
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: response.data.results[0] })
      expect((await post([order])).data.results).toEqual([{ ...response.data.results[0], status: 'duplicate' }])
      expect(await knexOf()('tally_refund').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ status: 'applied' })])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('W2-long-park: a lease takeover preserves the park reason, resume parks again and apply settles it', async () => {
      const till = await remainderSale()
      const pause = paused('receiveStep')
      const order = oneLine(till, 0)
      const first = post([order])
      try {
        await pause.reached
        // A refund made outside the plugin while the run waits: the check before the money parks it refund_unrecorded.
        const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
        await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'by hand' } })
        await ageClaim(order.id)
        expect((await post([order])).data).toEqual({ code: 'in_progress', id: order.id })
        expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
      } finally {
        pause.release()
      }
      expect((await first).data).toEqual(parkedRefund(order.id, 'refund_unrecorded'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { orderId: till.orderId,
        clientRefundId: order.payload.clientRefundId, step: 'refund', reason: 'refund_unrecorded' } })
      const hand = await knexOf()('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await refundsScript('baseline', till.orderId, hand.id, 'test', 'reason')
      await resolve(order.id, 'resume')
      const parked = await commandRow(order.id)
      expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund' } })
      expect(parked.needs_admin_reason).not.toHaveProperty('reason')
      expect((await knexOf()('tally_refund').where({ command_id: order.id }).first()).received_at).toEqual(expect.any(Date))
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([0.01])
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.17, note: 'by hand' } })
      const payment = await knexOf()('refund').where({ payment_id: till.paymentId }).whereNot({ id: hand.id }).whereNull('deleted_at').first('id')
      await resolve(order.id, 'apply', payment.id)
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 117 } } })
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((a, b) => a - b)).toEqual([0.01, 1.17])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received',
        items: [expect.objectContaining({ quantity: 1, received_quantity: 1 })] })])
    })

    it('L1: a run whose lock is lost before the money stops at its next step; the retry pays once', async () => {
      const before = await stockA()
      const till = await tillSale()
      const pause = paused('receiveStep')
      const order = refund(till)
      const first = post([order])
      try {
        await pause.reached
        await terminateHolder(till.orderId)
      } finally {
        pause.release()
      }
      const response = await first
      expect([response.status, response.data]).toEqual([503, { code: 'transient', id: order.id, message: 'Temporary failure, retry later.' }])
      // The zombie's receive landed; its probe at the money step stopped it before the intent.
      const row = await knexOf()('tally_refund').where({ command_id: order.id }).first()
      expect(row).toMatchObject({ status: 'in_progress', received_at: expect.any(Date), money_started_at: null, medusa_refund_id: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied',
        refund: expect.objectContaining({ totalMinor: 1000 }) })])
      expect(await knexOf()('tally_refund').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: row.id, status: 'applied' })])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: row.return_id, status: 'received',
        items: [expect.objectContaining({ received_quantity: 1 })] })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('L1b: a lost-lock run never rewrites its row: its park stops before writing; a retry applies once', async () => {
      const till = await tillSale()
      const pause = paused('receiveStep', true)
      const order = refund(till)
      const first = post([order])
      let row: string | undefined
      try {
        await pause.reached
        ;[row] = await bytes(order.id)
        await terminateHolder(till.orderId)
      } finally {
        pause.release()
      }
      await first
      expect(row).toEqual(expect.stringContaining('"status":"in_progress"'))
      expect((await bytes(order.id))[0]).toBe(row)
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
    })

    it('O4-lock-lost-in-cancel: a run whose lock is lost while cancelling the orphan never begins a second return; the retry applies once', async () => {
      const { before, till, order, knex, row, begun } = await orphaned()
      const stock = await stockA()
      const pause = paused('cancelOrphanReturn')
      const first = post([order])
      try {
        await pause.reached
        await terminateHolder(till.orderId)
      } finally {
        pause.release()
      }
      const response = await first
      expect([response.status, response.data]).toEqual([503, { code: 'transient', id: order.id, message: 'Temporary failure, retry later.' }])
      // The zombie's cancel landed; its probe after the orphan loop stopped it before a second begin.
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'canceled' })])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
      expect((await post([order])).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      const recorded = await knex('tally_refund').where({ id: row.id }).first()
      expect(recorded).toMatchObject({ status: 'applied' })
      expect(recorded.return_id).not.toBe(begun.id)
      expect(await returns(till.orderId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: begun.id, status: 'canceled' }),
        expect.objectContaining({ id: recorded.return_id, status: 'received' })]))
      expect(await returns(till.orderId)).toHaveLength(2)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('L2: a run whose lock is lost inside the money step never pays twice: the retry parks money_unconfirmed', async () => {
      // 1.17 of a 3.53 payment, so Medusa's captured-amount cap cannot hide a second refund.
      const till = await remainderSale()
      const pause = paused('moneyStep')
      const order = oneLine(till, 0)
      const first = post([order])
      let retry: Row | undefined, parked: Row | undefined, during: Row[] | undefined
      try {
        await pause.reached
        await terminateHolder(till.orderId)
        await ageClaim(order.id)
        retry = (await post([order])).data
        parked = await commandRow(order.id)
        during = await medusaRefunds(till.orderId)
      } finally {
        pause.release()
      }
      await first
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 1.17 }])
      expect(retry).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund', reason: 'money_unconfirmed',
        message: expect.stringContaining('tally-ledger-resolve resume money-not-sent') } })
      expect(during).toEqual([])
      // The zombie's money moved and is recorded; its probe before applied stopped it.
      expect(await knexOf()('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ status: 'needs_admin',
        medusa_refund_id: expect.any(String) })
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 117 } } })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 1.17 }])
    })

    it('L3: a lost-lock run whose money step throws keeps its intent; runs park money_unconfirmed until resume money-not-sent', async () => {
      const before = await stockA()
      const till = await tillSale()
      const pause = paused('moneyStep', true)
      const order = refund(till)
      const first = post([order])
      try {
        await pause.reached
        await terminateHolder(till.orderId)
      } finally {
        pause.release()
      }
      await first
      const row = await knexOf()('tally_refund').where({ command_id: order.id }).first()
      expect(row).toMatchObject({ status: 'in_progress', received_at: expect.any(Date), money_started_at: expect.any(Date), medusa_refund_id: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      await ageClaim(order.id)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const unconfirmed = { status: 'needs_admin', needs_admin_reason: { refundId: row.id, step: 'refund', reason: 'money_unconfirmed' } }
      expect(await commandRow(order.id)).toMatchObject(unconfirmed)
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject(unconfirmed)
      expect(await medusaRefunds(till.orderId)).toEqual([])
      await resolve(order.id, 'resume', 'money-not-sent')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 1000 } } })
      expect(await knexOf()('tally_refund').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: row.id, status: 'applied' })])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: row.return_id, status: 'received' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('L4: a zombie\'s park after the retry applied leaves the row applied', async () => {
      const till = await tillSale()
      const pause = paused('receiveStep', true)
      const order = refund(till)
      const first = post([order])
      let retry: Row | undefined
      try {
        await pause.reached
        await terminateHolder(till.orderId)
        await ageClaim(order.id)
        retry = (await post([order])).data
      } finally {
        pause.release()
      }
      await first
      expect(await knexOf()('tally_refund').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ status: 'applied' })])
      expect(retry?.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
    })

    // #576: the sale's payment moved to a provider that would send money; the guard stops before anything is written.
    async function otherProvider(orderId: string, providerId = 'pp_stripe_stripe') {
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['payment_collections.payments.id'], filters: { id: orderId } }) as unknown as Rows
      const ids = (order.payment_collections as Row[]).flatMap(collection => (collection.payments as Row[]).map(payment => payment.id))
      expect(await knexOf()('payment').whereIn('id', ids).update({ provider_id: providerId })).toBe(ids.length)
    }
    const providerMessage = (payment: string, commandId: string) => `The plugin cannot send this refund, because it cannot refund payment ${payment} (provider pp_stripe_stripe) of this sale. ` +
      "The customer may already have all or part of this money. Compare the payment provider's own records for every payment of this sale with the order's refunds in Medusa, and work out what the customer is still owed before anyone pays them. " +
      `The returned goods are not recorded yet: run tally-ledger-resolve ${commandId} receive first. ` +
      "What can be recorded, and how: see payment_provider in the plugin's README."

    it('G1: a refund of a sale paid through another provider is refused order_state: no row, no return, no refund', async () => {
      const till = await tillSale()
      await otherProvider(till.orderId)
      const order = refund(till)
      expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state',
        message: "This sale was paid through pp_stripe_stripe, which the till can't refund. Refund it in Medusa Admin.",
        data: { paymentProvider: 'pp_stripe_stripe' } } }])
      expect(await knexOf()('tally_refund').where({ order_id: till.orderId })).toEqual([])
      expect(await returns(till.orderId)).toEqual([])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(['in_progress', 'needs_admin']).not.toContain((await commandRow(order.id))?.status)
    })

    it('G2 / L10: resume of a parked refund whose sale moved to another provider re-parks payment_provider, writing nothing', async () => {
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      jest.spyOn(workflow, 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'receive' } })
      const [row] = await bytes(order.id)
      const before = await returns(till.orderId), stock = await stockA()
      await otherProvider(till.orderId)
      await expect(resolve(order.id, 'resume')).rejects.toThrow('stays parked (payment_provider)')
      expect((await bytes(order.id))[0]).toBe(row)
      const entry = await commandRow(order.id)
      expectNoAmountToPay(entry.needs_admin_reason.message)
      expect(entry).toMatchObject({ status: 'needs_admin', result: null, needs_admin_reason: { step: 'payment',
        reason: 'payment_provider', message: providerMessage(JSON.parse(row).medusa_refunds[0].paymentId, order.id) } })
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'payment_provider'))
      expect(await stockA()).toBe(stock)
      expect(await returns(till.orderId)).toEqual(before)
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it('G3: money-not-sent refuses a started cash refund on another provider and preserves its park', async () => {
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
      const started = (await knexOf()('tally_refund').where({ command_id: order.id }).first()).money_started_at
      expect(started).toEqual(expect.any(Date))
      const before = await bytes(order.id)
      await otherProvider(till.orderId)
      expect(await medusaRefunds(till.orderId)).toEqual([])
      const refusal = resolve(order.id, 'resume', 'money-not-sent')
      await expect(refusal).rejects.toThrow(/pp_stripe_stripe.*cannot send this refund again.*nothing written/)
      await refusal.catch((error: Error) => expectNoAmountToPay(error.message))
      expect((await knexOf()('tally_refund').where({ command_id: order.id }).first()).money_started_at).toEqual(started)
      expect(await bytes(order.id)).toEqual(before)
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it('G4: resume keeps a started cash refund unconfirmed when the payment has a refused provider', async () => {
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const started = (await knexOf()('tally_refund').where({ command_id: order.id }).first()).money_started_at
      expect(started).toEqual(expect.any(Date))
      await otherProvider(till.orderId)
      expect(await medusaRefunds(till.orderId)).toEqual([])
      await resolve(order.id, 'resume')
      expect(await knexOf()('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ status: 'needs_admin', money_started_at: started })
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund', reason: 'money_unconfirmed' } })
      expect(await medusaRefunds(till.orderId)).toEqual([])
    })

    it.each(['unstarted', 'money_started_at', 'medusa_refund_id'])('G5: resume of an old refund on another provider (%s)', async marker => {
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      const unstarted = marker === 'unstarted'
      jest.spyOn(workflow, unstarted ? 'receiveStep' : 'moneyStep').mockRejectedValueOnce(new Error('park probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, unstarted ? 'admin_check' : 'money_unconfirmed'))
      const [row] = await knexOf()('tally_refund').where({ command_id: order.id }).update({
        medusa_refunds: '[]', ...(marker === 'medusa_refund_id' && { money_started_at: null, medusa_refund_id: 'ref_old' })
      }).returning('*')
      expect(row.money_started_at).toEqual(marker === 'money_started_at' ? expect.any(Date) : null)
      expect(row.medusa_refund_id).toBe(marker === 'medusa_refund_id' ? 'ref_old' : null)
      const before = await bytes(order.id)
      await otherProvider(till.orderId)
      if (unstarted) {
        await expect(resolve(order.id, 'resume')).rejects.toThrow('stays parked (payment_provider)')
        expect((await bytes(order.id))[0]).toBe(before[0])
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'payment_provider' } })
        expect(await medusaRefunds(till.orderId)).toEqual([])
        return
      }
      const message = `Refund ${row.id}: this refund began before the plugin recorded which payment it is for, ` +
        "and that payment is no longer one the plugin refunds through. Its money may already have been sent. " +
        "Check the payment provider's own records and the order's refunds in Medusa before anyone pays the customer. Moved no money."
      for (const args of [[], ['money-not-sent']]) {
        await expect(resolve(order.id, 'resume', ...args)).rejects.toThrow(message)
        expect(await bytes(order.id)).toEqual(before)
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
        expect(await medusaRefunds(till.orderId)).toEqual([])
      }
    })

    it('U1: a zombie whose request throws while a retry holds the row never cancels the return or deletes the row', async () => {
      const till = await tillSale()
      const zombie = paused('requestReturn', true)
      const order = refund(till)
      const first = post([order])
      let retried: Promise<Awaited<ReturnType<typeof post>>> | undefined
      let held = { release: () => {} } as ReturnType<typeof paused>
      try {
        await zombie.reached
        // The retry waits before its own request, while the begun return still has an active change Medusa can cancel.
        held = paused('requestReturn')
        await terminateHolder(till.orderId)
        await ageClaim(order.id)
        retried = post([order])
        await held.reached
        zombie.release()
        expect((await first).data).toEqual({ code: 'transient', id: order.id, message: 'Temporary failure, retry later.' })
        expect(await knexOf()('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ status: 'in_progress' })
        expect(await knexOf()('return').where({ order_id: till.orderId }).whereNull('deleted_at')).toHaveLength(1)
      } finally {
        zombie.release()
        held.release()
      }
      expect((await retried!).data.results).toEqual([expect.objectContaining({ id: order.id, status: 'applied' })])
      const row = await knexOf()('tally_refund').where({ command_id: order.id }).first()
      expect(row).toMatchObject({ status: 'applied' })
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: row.return_id, status: 'received' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
    })

    it('M1: resume money-not-sent refuses an unrecorded Medusa refund and any other park, writing nothing', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = oneLine(till, 0)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'by hand' } })
      const unconfirmed = await bytes(order.id)
      await expect(resolve(order.id, 'resume', 'money-not-send')).rejects.toThrow('Usage: medusa exec tally-ledger-resolve.js')
      await expect(resolve(order.id, 'resume', 'money-not-sent')).rejects.toThrow(
        'Medusa shows a refund this row has not recorded; check it and use tally-ledger-resolve apply <medusaRefundId>; nothing written')
      expect(await bytes(order.id)).toEqual(unconfirmed)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 0.01 }])
      // Intent set, no refund recorded, Medusa shows one: plain resume parks refund_unrecorded.
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund', reason: 'refund_unrecorded' } })
      const unrecorded = await bytes(order.id)
      await expect(resolve(order.id, 'resume', 'money-not-sent')).rejects.toThrow(
        'is not parked money_unconfirmed; resume money-not-sent is only for that. Use tally-ledger-resolve resume, or apply <medusaRefundId>; nothing written')
      expect(await bytes(order.id)).toEqual(unrecorded)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 0.01 }])
    })

    it('W2-takeover-before-row: a copy that lost its claim cannot start the refund', async () => {
      const till = await remainderSale(), stock = await stockA()
      const order = oneLine(till, 0)
      const hold = await knexOf().transaction()
      await hold.raw('select id from tally_register_session where id = ? for update', [till.sessionId])
      const first = post([order])
      try {
        await untilHeld(till.orderId, true)
        await ageClaim(order.id)
        expect((await post([order])).data).toEqual({ code: 'in_progress', id: order.id })
        expect(await commandRow(order.id)).toBeUndefined()
      } finally { await hold.rollback() }
      const reply = await first
      expect([reply.status, reply.data]).toEqual([409, { code: 'in_progress', id: order.id }])
      expect(await commandRow(order.id)).toBeUndefined()
      await expectNoRefund(till.orderId, stock)
      expect((await applied([order]))[0].refund.totalMinor).toBe(117)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 1.17 }])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ status: 'received',
        items: [expect.objectContaining({ quantity: 1, received_quantity: 1 })] })])
    })

    it('W2-crash-between-parks: a row parked before a crash whose command park never landed is re-parked by the retry; resume finishes it once', async () => {
      const { before, till, order, knex, row, begun } = await crashed()
      // The crash came after the row's park and before the command's: the row is needs_admin, its command in_progress and stale.
      await knex('tally_refund').where({ id: row.id }).update({ status: 'needs_admin', return_id: begun.id })
      await knex('tally_command').where({ id: order.id }).update({ claim_token: randomUUID() })
      const stock = await stockA()
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'park_unrecorded'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { refundId: row.id,
        step: 'park', reason: 'park_unrecorded' } })
      expect(await knex('tally_refund').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: row.id,
        status: 'needs_admin', return_id: begun.id, received_at: null, medusa_refund_id: null })])
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
      // Not received, so apply refuses; resume runs the missing steps on the same row and return.
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 1000 } } })
      expect(await knex('tally_refund').where({ order_id: till.orderId })).toEqual([expect.objectContaining({ id: row.id, status: 'applied' })])
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'received' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('W2-busy-other: a new command blocked by another refund of the order is released as today, then claims fresh', async () => {
      const till = await remainderSale(), stock = await stockA()
      const { data: [sale] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['items.id', 'items.variant_id'], filters: { id: till.orderId } }) as unknown as Rows
      const lineA = sale.items.find((line: Row) => line.variant_id === data.variantA).id
      const pause = paused('moneyStep')
      const holder = oneLine(till, 0), blocked = oneLine(till, 1)
      const first = post([holder])
      try {
        await pause.reached
        expect((await post([blocked])).data).toEqual({ code: 'in_progress', id: blocked.id })
        expect(await commandRow(blocked.id)).toBeUndefined()
        expect(await knexOf()('tally_refund').where({ command_id: blocked.id }).first()).toBeUndefined()
      } finally {
        pause.release()
      }
      expect((await first).data.results).toEqual([expect.objectContaining({ id: holder.id, status: 'applied',
        refund: expect.objectContaining({ totalMinor: 117 }) })])
      expect((await post([blocked])).data.results).toEqual([expect.objectContaining({ id: blocked.id, status: 'applied',
        refund: expect.objectContaining({ totalMinor: 118 }) })])
      expect(await returns(till.orderId)).toHaveLength(2)
      expect(await stockA()).toBe(stock + till.full.payload.lines.slice(0, 2).filter(line => line.orderLineId === lineA).length)
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount).sort((a, b) => a - b)).toEqual([1.17, 1.18])
    })

    // #571: a till refund whose money moved but has no medusa_refund_id is named for tally-ledger-resolve, not sent to Admin.
    const pendingRefusal = async (resumeFirst: boolean) => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const original = workflow.moneyStep
      jest.spyOn(workflow, 'moneyStep').mockImplementationOnce(async (...args) => {
        await original(...args)
        throw new Error('record probe')
      })
      const first = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([first])).data).toEqual(parkedRefund(first.id, 'money_unconfirmed'))
      if (resumeFirst) {
        await resolve(first.id, 'resume')
        expect(await commandRow(first.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'refund_unrecorded' } })
      }
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_refund').where({ command_id: first.id }).first()).toMatchObject({ medusa_refund_id: null })
      const beforeReturns = await returns(till.orderId)
      // Medusa shows 117 the rows do not record, so the last two lines are refused before the cap (which held the 117 back twice).
      const last = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: till.full.payload.lines.slice(1), totalMinor: 236 })
      expect((await post([last])).data.results).toEqual([{ id: last.id, status: 'rejected', released: true, error: { code: 'order_state',
        message: `An earlier refund of this order moved money but is not recorded yet (command ${first.id}). Finish it with tally-ledger-resolve <command> apply <medusaRefundId>, or resume, then refund again.`,
        data: { reason: 'refund_pending_resolve', outsideMinor: 117, commandIds: [first.id] } } }])
      expect(await knex('tally_refund').where({ command_id: last.id }).first()).toBeUndefined()
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 1.17 }])
      expect(await returns(till.orderId)).toEqual(beforeReturns)
    }

    it('N3-double-subtraction: a refund_unrecorded row whose money moved is refused up front, never priced against the cap (#547, #571)', async () => {
      await pendingRefusal(true)
    })

    it('N3-money-unconfirmed: a row parked money_unconfirmed is named for tally-ledger-resolve, not Admin (#571)', async () => {
      await pendingRefusal(false)
    })

    it('N3-not-started: a row parked before its money step, with an Admin refund of the same amount, is refunded_outside_till (#571)', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const spy = jest.spyOn(workflow, 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
      const first = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      try {
        expect((await post([first])).data).toEqual(parkedRefund(first.id, 'admin_check'))
      } finally {
        spy.mockRestore()
      }
      expect(await commandRow(first.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'receive' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_refund').where({ command_id: first.id }).first()).toMatchObject({ money_started_at: null, medusa_refund_id: null })
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.17, note: 'goodwill in Admin' } })
      // Medusa shows 117 no row records, but the parked row's money never started, so the refusal sends the operator to Admin.
      const last = command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(),
        lines: till.full.payload.lines.slice(1), totalMinor: 236 })
      expect((await post([last])).data.results).toEqual([{ id: last.id, status: 'rejected', released: true, error: { code: 'order_state',
        message: outsideMessage, data: { reason: 'refunded_outside_till', outsideMinor: 117 } } }])
      expect(await knex('tally_refund').where({ command_id: last.id }).first()).toBeUndefined()
    })

    it('T-counting-apply: apply in a counting session without a closure records one Medusa refund and counts it', async () => {
      const till = await tillSale(true)
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      expect(row.received_at).not.toBeNull()
      await applied([command('register.session.transition', { sessionId: till.sessionId, status: 'counting', at: closedAt })])
      const { loadRefundOrder } = require(`${built}/workflows/tally-order-refund/execute`) as typeof import('../../src/workflows/tally-order-refund/execute')
      const paymentId = (await loadRefundOrder(container, till.orderId))!.payment!.id
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: 10, note: 'by hand' } })
      const medusa = await knex('refund').where({ payment_id: paymentId }).whereNull('deleted_at').first('id')
      await resolve(order.id, 'apply', medusa.id)
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'applied', medusa_refund_id: medusa.id })
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 1000 } } })
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId, amount: 10 }])
      expect(await loadSessionFigures(container, till.sessionId)).toEqual({ expected: { cash: 100 }, salesCount: 1, refundsTotalMinor: 1000 })
    })

    it('T-resume-after-filed-closure: resume after a closure is filed, session still open, parks session_closed with no money', async () => {
      const { till, order, row } = await parkedReceived(false)
      await applied([command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId,
        registerId: till.registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1000,
        perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0',
        orderIds: [till.sale.payload.clientOrderId], movementIds: [] }, 3)])
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_session').where({ id: row.session_id }).first('status')).toEqual({ status: 'open' })
      const figures = await loadSessionFigures(container, till.sessionId), stock = await stockA()
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'session', reason: 'session_closed' } })
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'needs_admin', medusa_refund_id: null })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
      expect(await loadSessionFigures(container, till.sessionId)).toEqual(figures)
    })

    it.each([false, true])('F5-apply: an unreceived row or a different Medusa amount writes nothing (received=%s)', async received => {
      const till = await remainderSale()
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      if (received) jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      else refundAfterPricing(till.paymentId, 0.01)
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([order])).data).toEqual(parkedRefund(order.id, received ? 'money_unconfirmed' : 'refund_unrecorded'))
      if (received) await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'by hand' } })
      const row = await knex('tally_refund').where({ command_id: order.id }).first(), parked = await commandRow(order.id)
      expect(row).toMatchObject({ status: 'needs_admin', medusa_refund_id: null })
      expect(row.received_at !== null).toBe(received)
      expect(Number(row.total_minor)).toBe(117)
      const medusa = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      const stock = [await stockOf(data.inventoryA), await stockOf(data.inventoryC)], beforeReturns = await returns(till.orderId)
      const figures = await loadSessionFigures(container, till.sessionId)
      await expect(resolve(order.id, 'apply', medusa.id)).rejects.toThrow(received
        ? `Refund ${medusa.id} is 1, refund ${row.id} is 117; nothing written`
        : `Refund ${row.id} has not been received; run tally-ledger-resolve ${order.id} receive first, or return <returnId> same if its goods were returned in Medusa Admin`)
      expect(await knex('tally_refund').where({ id: row.id }).first()).toEqual(row)
      expect(await commandRow(order.id)).toEqual(parked)
      expect([await stockOf(data.inventoryA), await stockOf(data.inventoryC)]).toEqual(stock)
      expect(await returns(till.orderId)).toEqual(beforeReturns)
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 0.01 }])
      expect(await loadSessionFigures(container, till.sessionId)).toEqual(figures)
    })

    it('S1-apply-own-id: apply keeps a row\'s own Medusa refund and refuses a different one', async () => {
      const till = await remainderSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.17, note: 'by hand' } })
      const r1 = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await knex('tally_refund').where({ command_id: order.id }).update({ medusa_refund_id: r1.id })
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.17, note: 'by hand' } })
      const r2 = await knex('refund').where({ payment_id: till.paymentId }).whereNot({ id: r1.id }).whereNull('deleted_at').first('id')
      const row = await knex('tally_refund').where({ command_id: order.id }).first(), parked = await commandRow(order.id)
      expect(row).toMatchObject({ status: 'needs_admin', medusa_refund_id: r1.id })
      expect(row.received_at).not.toBeNull()
      expect(Number(row.total_minor)).toBe(117)
      await expect(resolve(order.id, 'apply', r2.id)).rejects.toThrow(
        `Refund ${row.id} already records Medusa refund ${r1.id}; use resume; nothing written`)
      expect(await knex('tally_refund').where({ id: row.id }).first()).toEqual(row)
      expect(await commandRow(order.id)).toEqual(parked)
      await expect(resolve(order.id, 'apply', r1.id)).resolves.toBeUndefined()
      expect(await knex('tally_refund').where({ id: row.id }).first()).toMatchObject({ status: 'applied', medusa_refund_id: r1.id })
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
    })

    it('I5b: a failure right after the return is begun parks with the return recorded; resume reuses it: one return, one refund', async () => {
      const before = await stockA()
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'requestReturn').mockRejectedValueOnce(new Error('request probe'))
      jest.spyOn(workflow, 'cancelReturn').mockRejectedValueOnce(new Error('cancel probe'))
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
      const [begun] = await returns(till.orderId)
      expect(begun).toMatchObject({ status: 'open' })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ return_id: begun.id, status: 'needs_admin' })
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ id: begun.id, status: 'received' })])
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(before)
    })

    it('I6: a refund Medusa made but the row never recorded is never made twice: resume parks refund_unrecorded', async () => {
      const till = await tillSale()
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const original = workflow.moneyStep
      jest.spyOn(workflow, 'moneyStep').mockImplementationOnce(async (...args) => {
        await original(...args)
        throw new Error('record probe')
      })
      const order = refund(till)
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      expect(await medusaRefunds(till.orderId)).toHaveLength(1)
      await resolve(order.id, 'resume')
      expect(await medusaRefunds(till.orderId)).toHaveLength(1)
      const parked = await commandRow(order.id)
      expect(parked.status).toBe('needs_admin')
      expect(parked.needs_admin_reason).toMatchObject({ step: 'refund', reason: 'refund_unrecorded',
        message: expect.stringMatching(/^refund_unrecorded/) })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ status: 'needs_admin', medusa_refund_id: null })
    })

    it.each([['M1-move-default', false], ['M2-move-named', true]] as const)('%s: finishes in an open session without changing the closed one', async (_tag, named) => {
      const { till, order, row } = await parkedReceived()
      const service = container.resolve(Modules.ORDER)
      const { metadata } = await service.retrieveOrder(till.orderId)
      expect(metadata?.tally_payments).toBeDefined()
      const logger = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
      const figures = await loadSessionFigures(container, till.sessionId), stock = await stockA()
      const medusa = await medusaRefunds(till.orderId)
      expect(medusa).toEqual([])
      const next = { sessionId: randomUUID(), registerId: named ? randomUUID() : till.registerId }
      await applied([command('register.session.open', { ...next, openedAt, countedFloatMinor: 2000 })])
      const before = await loadSessionFigures(container, next.sessionId)
      await resolve(order.id, 'move', ...(named ? [next.sessionId] : []))
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result: { status: 'applied' } })
      const moved = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund').where({ id: row.id }).first()
      expect(moved).toMatchObject({ status: 'applied', session_id: next.sessionId, received_at: row.received_at, return_id: row.return_id })
      expect((await service.retrieveOrder(till.orderId)).metadata).toEqual({ ...metadata, tally_refund_moves: [{
        refundId: row.id, commandId: order.id, fromSessionId: till.sessionId, toSessionId: next.sessionId,
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      }] })
      expect(logger).toHaveBeenCalledWith(expect.stringContaining(`moved from session ${till.sessionId} to ${next.sessionId}`))
      if (named) expect(logger).toHaveBeenCalledWith(expect.stringContaining(
        `cash leaves register ${next.registerId}'s drawer, not the sale's register ${till.registerId}`))
      expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: expect.any(String), amount: 10 }])
      expect(await stockA()).toBe(stock)
      expect(await returns(till.orderId)).toEqual([expect.objectContaining({ items: [expect.objectContaining({ received_quantity: 1 })] })])
      expect(await loadSessionFigures(container, till.sessionId)).toEqual(figures)
      expect(await loadSessionFigures(container, next.sessionId)).toEqual({ expected: { cash: before!.expected.cash - 1000 },
        salesCount: 0, refundsTotalMinor: 1000 })
    })

    it.each(['still open', 'counting', 'filed closure', 'no open session', 'money recorded'])('M3-move-refusals: %s', async scenario => {
      const { till, order } = await parkedReceived(scenario !== 'still open')
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const next = { sessionId: randomUUID(), registerId: randomUUID() }
      if (scenario !== 'no open session') {
        await applied([command('register.session.open', { ...next, openedAt, countedFloatMinor: 2000 })])
      }
      if (scenario === 'counting') await applied([command('register.session.transition', { sessionId: next.sessionId, status: 'counting', at: closedAt })])
      if (scenario === 'filed closure') {
        await applied([command('register.closure.submit', { closureId: randomUUID(), ...next, number: 1, openedAt, closedAt,
          tillExpected: { cash: 2000 }, counted: { cash: 2000 }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
          perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
          softwareVersion: '1.0', orderIds: [], movementIds: [] }, 3)])
      }
      if (scenario === 'money recorded') await knex('tally_refund').where({ command_id: order.id }).update({ medusa_refund_id: 'ref_recorded' })
      const row = await knex('tally_refund').where({ command_id: order.id }).first(), parked = await commandRow(order.id)
      const refusal = resolve(order.id, 'move', ...(scenario === 'no open session' ? [] : [next.sessionId]))
      await expect(refusal).rejects.toThrow('nothing written')
      if (scenario === 'still open') await expect(refusal).rejects.toThrow('use resume')
      if (scenario === 'counting') await expect(refusal).rejects.toThrow('status counting')
      if (scenario === 'filed closure') await expect(refusal).rejects.toThrow('status open')
      if (scenario === 'no open session') await expect(refusal).rejects.toThrow(`Register ${till.registerId} has no open session`)
      expect(await knex('tally_refund').where({ id: row.id }).first()).toEqual(row)
      expect(await commandRow(order.id)).toEqual(parked)
      expect((await container.resolve(Modules.ORDER).retrieveOrder(till.orderId)).metadata).not.toHaveProperty('tally_refund_moves')
    })

    it.each([
      ['B1-baseline', 'a hand refund baseline preserves metadata and resume parks after receiving the goods'],
      ['B4-baseline-fails-closed', 'a hand refund baseline preserves metadata and is required on resume'],
    ])('%s: %s', async tag => {
      const till = await remainderSale()
      refundAfterPricing(till.paymentId, 0.01)
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'refund_unrecorded'))
      expect(await commandRow(order.id)).toMatchObject({ needs_admin_reason: { reason: 'refund_unrecorded' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      const service = container.resolve(Modules.ORDER)
      const { metadata } = await service.retrieveOrder(till.orderId)
      expect(metadata?.tally_payments).toBeDefined()
      await refundsScript('baseline', till.orderId, hand.id, 'test', 'reason')
      expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin' })
      expect((await service.retrieveOrder(till.orderId)).metadata).toEqual({ ...metadata, tally_refund_baselines: [{
        refundId: hand.id, amountMinor: 1, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/), reason: 'test reason',
      }] })
      if (tag === 'B4-baseline-fails-closed') {
        // The service merges metadata; undefined removes this key when the JSON is stored.
        await service.updateOrders(till.orderId, { metadata: { ...metadata, tally_refund_baselines: undefined } })
        expect((await service.retrieveOrder(till.orderId)).metadata).toEqual(metadata)
        expect((await service.retrieveOrder(till.orderId)).metadata).not.toHaveProperty('tally_refund_baselines')
        await resolve(order.id, 'resume')
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'refund_unrecorded' } })
        expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId: till.paymentId, amount: 0.01 }])
        return
      }
      await resolve(order.id, 'resume')
      const parked = await commandRow(order.id)
      expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund' } })
      expect(parked.needs_admin_reason).not.toHaveProperty('reason')
      expect((await knex('tally_refund').where({ command_id: order.id }).first()).received_at).toEqual(expect.any(Date))
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([0.01])
    })

    it.each(['another payment', 'recorded', 'already baselined', 'amount guard'])('B2-baseline-refusals: %s', async scenario => {
      const till = await remainderSale()
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      let paymentId = till.paymentId
      if (scenario === 'another payment') paymentId = (await remainderSale()).paymentId
      if (scenario === 'recorded') await applied([order])
      else if (scenario === 'amount guard') {
        const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
        const original = workflow.moneyStep
        jest.spyOn(workflow, 'moneyStep').mockImplementationOnce(async (...args) => {
          await original(...args)
          throw new Error('record probe')
        })
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      } else {
        const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
        await refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: 0.01, note: 'by hand' } })
      }
      const medusa = await knex('refund').where({ payment_id: paymentId }).whereNull('deleted_at').first('id')
      if (scenario === 'already baselined') await refundsScript('baseline', till.orderId, medusa.id, 'test reason')
      const service = container.resolve(Modules.ORDER)
      const { metadata } = await service.retrieveOrder(till.orderId)
      const refusal = refundsScript('baseline', till.orderId, medusa.id, 'test reason')
      await expect(refusal).rejects.toThrow('nothing written')
      if (scenario === 'recorded') await expect(refusal).rejects.toThrow('own money')
      if (scenario === 'amount guard') {
        const row = await knex('tally_refund').where({ command_id: order.id }).first()
        await expect(refusal).rejects.toThrow(row.id)
        await expect(refusal).rejects.toThrow(`tally-ledger-resolve.js ${order.id} apply ${medusa.id}`)
        await expect(refusal).rejects.toThrow('or hand-made only if it was made for something else')
        await resolve(order.id, 'resume')
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'refund_unrecorded' } })
        expect(await medusaRefunds(till.orderId)).toEqual([{ paymentId, amount: 1.17 }])
      }
      expect((await service.retrieveOrder(till.orderId)).metadata).toEqual(metadata)
    })

    it('B3-hand-made: resume parks after the hand-made baseline, then unbaseline and apply settle the refund', async () => {
      const till = await remainderSale()
      refundAfterPricing(till.paymentId, 1.17)
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'refund_unrecorded'))
      expect(await commandRow(order.id)).toMatchObject({ needs_admin_reason: { reason: 'refund_unrecorded' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await expect(refundsScript('baseline', till.orderId, hand.id, 'test reason')).rejects.toThrow('nothing written')
      await refundsScript('baseline', till.orderId, hand.id, 'hand-made', 'test', 'reason')
      expect((await container.resolve(Modules.ORDER).retrieveOrder(till.orderId)).metadata?.tally_refund_baselines).toEqual([{
        refundId: hand.id, amountMinor: 117, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/), reason: 'test reason',
      }])
      await resolve(order.id, 'resume')
      const parked = await commandRow(order.id)
      expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund' } })
      expect(parked.needs_admin_reason).not.toHaveProperty('reason')
      expect((await knex('tally_refund').where({ command_id: order.id }).first()).received_at).toEqual(expect.any(Date))
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([1.17])
      await refundsScript('unbaseline', order.id, hand.id, 'Pat Lee', 'paid by hand')
      await resolve(order.id, 'apply', hand.id)
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([1.17])
    })

    it.each([false, true])('B5-baseline-needs-reason: hand-made flag %s', async handMade => {
      const till = await remainderSale()
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'by hand' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await expect(refundsScript('baseline', till.orderId, hand.id, ...(handMade ? ['hand-made'] : []))).rejects.toThrow('nothing written')
      expect((await container.resolve(Modules.ORDER).retrieveOrder(till.orderId)).metadata).not.toHaveProperty('tally_refund_baselines')
    })

    it('B6-baseline-refuses-dashed-word: --hand-made is not swallowed into the reason', async () => {
      const till = await remainderSale()
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 0.01, note: 'by hand' } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await expect(refundsScript('baseline', till.orderId, hand.id, '--hand-made', 'test', 'reason')).rejects.toThrow('nothing written')
      expect((await container.resolve(Modules.ORDER).retrieveOrder(till.orderId)).metadata).not.toHaveProperty('tally_refund_baselines')
    })

    it('B7-baseline-numeric-word: a number from yargs joins the reason', async () => {
      const till = await remainderSale()
      refundAfterPricing(till.paymentId, 0.01)
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'refund_unrecorded'))
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await refundsScript('baseline', till.orderId, hand.id, 'ticket', 1234)
      const { metadata } = await container.resolve(Modules.ORDER).retrieveOrder(till.orderId)
      expect((metadata?.tally_refund_baselines as { reason: string }[])[0].reason).toBe('ticket 1234')
    })

    it('B8 apply and money-not-sent refuse a hand-made baseline until unbaseline and apply settle it', async () => {
      const till = await remainderSale()
      const order = { ...till.full, payload: { ...till.full.payload, lines: [till.full.payload.lines[0]], totalMinor: 117 } }
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
      expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
      const knex = knexOf()
      const row = await knex('tally_refund').where({ command_id: order.id }).first()
      expect(row.received_at).toEqual(expect.any(Date))
      const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
      await refundPaymentWorkflow(container).run({ input: { payment_id: till.paymentId, amount: 1.17, note: 'by hand' } })
      const hand = await knex('refund').where({ payment_id: till.paymentId }).whereNull('deleted_at').first('id')
      await refundsScript('baseline', till.orderId, hand.id, 'hand-made', 'test', 'reason')
      const snapshot = async () => ({
        command: await commandRow(order.id),
        tally: await knex('tally_refund').where({ command_id: order.id }).first(),
        refunds: await knex('refund').where({ payment_id: till.paymentId }).orderBy('id'),
        transactions: await knex('order_transaction').where({ order_id: till.orderId }).orderBy('id'),
        summaries: await knex('order_summary').where({ order_id: till.orderId }).orderBy('id'),
        metadata: (await knex('order').where({ id: till.orderId }).first('metadata')).metadata,
      })
      const before = await snapshot(), calls = fakeStripe.counters.refunds
      expect(before.command).toMatchObject({ status: 'needs_admin' })
      await expect(resolve(order.id, 'apply', hand.id)).rejects.toThrow(new Error(`Refund ${hand.id} is baselined on order ${till.orderId}, so it already counts as a refund made outside the till; nothing written`))
      expect(await snapshot()).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
      await expect(resolve(order.id, 'resume', 'money-not-sent')).rejects.toThrow(/customer may already have this money.*; nothing written$/)
      expect(await snapshot()).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
      await refundsScript('unbaseline', order.id, hand.id, 'Pat Lee', 'paid by hand')
      await resolve(order.id, 'apply', hand.id)
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      expect((await medusaRefunds(till.orderId)).map(entry => entry.amount)).toEqual([1.17])
    })

    it('L1-list: parked refunds with order, session, money and reason, then moved refunds with current status', async () => {
      const logger = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
      await refundsScript('list')
      expect(logger).toHaveBeenCalledWith('no parked refunds')
      const { till, order, row } = await parkedReceived()
      const other = await tillSale(true)
      await applied([refund(other)])
      const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`) as typeof import('../../src/workflows/tally-order-refund/admin')
      const { display_id } = await container.resolve(Modules.ORDER).retrieveOrder(till.orderId)
      const { parked: rows, moved } = await listParkedRefunds(container)
      expect(moved).toEqual([])
      expect(rows).toEqual([expect.objectContaining({ id: row.id, command_id: order.id, order_id: till.orderId, display_id,
        session_id: till.sessionId, session_status: 'closed', closure_filed: true, currency_code: 'eur',
        step: 'session', reason: 'session_closed', updated_at: row.updated_at })])
      expect(Number(rows[0].total_minor)).toBe(1000)
      logger.mockClear()
      await refundsScript('list')
      expect(logger).toHaveBeenCalledTimes(2)
      expect(logger).toHaveBeenCalledWith(`refund ${row.id}, command ${order.id}, order ${till.orderId} (#${display_id}), session ${till.sessionId} (closed, closure filed: true), 10.00 eur, step session, reason session_closed, updated_at ${row.updated_at.toISOString()}`)
      const next = { sessionId: randomUUID(), registerId: till.registerId }
      await applied([command('register.session.open', { ...next, openedAt, countedFloatMinor: 2000 })])
      await resolve(order.id, 'move')
      const listed = await listParkedRefunds(container)
      expect(listed.parked).toEqual([])
      expect(listed.moved).toEqual([{ id: row.id, command_id: order.id, order_id: till.orderId, display_id,
        from_session_id: till.sessionId, to_session_id: next.sessionId, at: expect.any(String), status: 'applied' }])
      logger.mockClear()
      await refundsScript('list')
      expect(logger.mock.calls).toEqual([['no parked refunds'], ['moved refunds'], [
        `refund ${row.id}, command ${order.id}, order ${till.orderId} (#${display_id}), from session ${till.sessionId}, to session ${next.sessionId}, at ${listed.moved[0].at}, status applied`,
      ]])
    })

    describe('refund quote (contract 28)', () => {
      it('Q1: quotes a full till refund without starting it', async () => {
        const sale = await tillSale()
        const { payload } = refund(sale, { totalMinor: 0 })
        const response = await quote(payload)
        expect(response.status).toBe(200)
        expect(response.data).toMatchObject({ ok: true, totalMinor: 1000, roundingMinor: 0, quotedAt: expect.any(String),
          lines: [{ orderLineId: sale.lineId, quantity: 1, restock: true, stockOnly: false }] })
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        const [result] = await applied([command('order.refund', { ...payload, totalMinor: 1000 }, 2)])
        expect(result.refund.totalMinor).toBe(1000)
      })

      it('Q2: C28 quotes each unit at the cumulative floor cap', async () => {
        const till = await unitsAtNinetyNine(10, 333)
        for (const totalMinor of [117, 118, 118, 117, 118, 118, 118, 118, 117, 119]) {
          const { data: quoted } = await quote(unitsOf(till, 1, 0).payload)
          expect(quoted).toMatchObject({ ok: true, totalMinor })
          const [result] = await applied([unitsOf(till, 1, quoted.totalMinor)])
          expect(result.refund.totalMinor).toBe(quoted.totalMinor)
        }
      })

      it('Q3: quotes the free line alone as a stock-only return at zero', async () => {
        const till = await remainderSale('shipping', true)
        const priced = till.full.payload.lines.filter(line => line.orderLineId !== till.freeId)
        for (const [index, line] of priced.entries()) {
          const totalMinor = index === 0 ? 117 : 118
          await applied([command('order.refund', { ...till.full.payload, clientRefundId: randomUUID(), lines: [line], totalMinor }, 2)])
        }
        const payload = { ...till.full.payload, lines: [{ orderLineId: till.freeId!, quantity: 1, restock: true }], totalMinor: 0 }
        expect((await quote(payload)).data).toMatchObject({ ok: true, totalMinor: 0, lines: [{ stockOnly: true }] })
        const [result] = await applied([command('order.refund', payload, 2)])
        expect(result.refund.totalMinor).toBe(0)
      })

      it('Q4: quotes an adjustment without lines', async () => {
        const till = await tillSale()
        const { payload } = refund(till, { lines: [], adjustmentMinor: 100, totalMinor: 0 })
        expect((await quote(payload)).data).toMatchObject({ ok: true, totalMinor: 100 })
        await applied([command('order.refund', { ...payload, totalMinor: 100 }, 2)])
      })

      it('Q5: returns the command refusal for shipping over the gross cap', async () => {
        const till = await remainderSale('shipping')
        const payload = { ...till.full.payload, lines: [], shippingMinor: 596, totalMinor: 0 }
        const { data: quoted } = await quote(payload)
        expect(quoted).toMatchObject({ ok: false, code: 'amount_mismatch',
          message: 'The shipping refunded is more than the order has left to refund.', data: expect.any(Object) })
        const { code, message, data } = quoted
        const order = command('order.refund', { ...payload, totalMinor: data.expectedMinor }, 2)
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code, message, data } }])
      })

      it('Q7: rejects a different order in the path and malformed lines', async () => {
        const sale = await tillSale(), other = await tillSale()
        const { payload } = refund(sale, { totalMinor: 0 })
        const mismatch = await api.post(`/tally/v1/orders/${other.orderId}/refund-quote`, payload, { headers, validateStatus: () => true })
        expect(mismatch.status).toBe(400)
        expect(mismatch.data).toEqual({ code: 'invalid_payload', message: 'orderId: expected the order in the path' })
        const malformed = await quote({ ...payload, lines: 'x' })
        expect(malformed.status).toBe(400)
        expect(malformed.data.code).toBe('invalid_payload')
      })

      it('Q-prop: the command on the same state agrees with the quote', async () => {
        let seed = 20261218
        const mulberry32 = () => {
          let t = seed += 0x6d2b79f5
          t = Math.imul(t ^ t >>> 15, t | 1)
          t ^= t + Math.imul(t ^ t >>> 7, t | 61)
          return ((t ^ t >>> 14) >>> 0) / 4294967296
        }
        let ready = 0, refused = 0
        for (let i = 0; i < 10; i++) {
          const till = await remainderSale('shipping')
          const remaining = [...till.full.payload.lines]
          if (mulberry32() < 0.4) {
            const lines = remaining.splice(Math.floor(mulberry32() * remaining.length), 1)
            const earlier = { ...till.full.payload, clientRefundId: randomUUID(), lines, totalMinor: 0 }
            const { data: first } = await quote(earlier)
            expect(first.ok).toBe(true)
            await applied([command('order.refund', { ...earlier, totalMinor: first.totalMinor }, 2)])
          }
          const mask = 1 + Math.floor(mulberry32() * ((1 << remaining.length) - 1))
          const lines = remaining.filter((_, index) => mask & (1 << index)).map(line => ({ ...line, restock: mulberry32() < 0.5 }))
          const payload = { ...till.full.payload, lines, totalMinor: 0,
            shippingMinor: [0, 0, 100, 595, 596][Math.floor(mulberry32() * 5)],
            adjustmentMinor: [0, 0, 50][Math.floor(mulberry32() * 3)],
            destination: ['original_method', 'cash'][Math.floor(mulberry32() * 2)] }
          const { data: quoted } = await quote(payload)
          const totalMinor = quoted.ok ? quoted.totalMinor : quoted.code === 'amount_mismatch' ? quoted.data.expectedMinor : 0
          const order = command('order.refund', { ...payload, clientRefundId: randomUUID(), totalMinor }, 2)
          const [result] = (await post([order])).data.results
          if (quoted.ok) {
            expect(result.status).toBe('applied')
            expect(result.refund.totalMinor).toBe(quoted.totalMinor)
            ready++
          } else {
            expect(quoted.ok).toBe(false)
            const { code, message, data } = quoted
            expect(result.status).toBe('rejected')
            expect(result.error).toStrictEqual({ code, message, ...(data === undefined ? {} : { data }) })
            refused++
          }
        }
        expect(ready).toBeGreaterThanOrEqual(3)
        expect(refused).toBeGreaterThanOrEqual(1)
      })
    })

    describe('I7: refusals', () => {
      it('a user without approve_variance (RBAC on) is forbidden', async () => {
        await tallyPosRoles({ container, args: [] })
        const [cashierRole] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
        const cashier = await login(cashierRole.id)
        const till = await tillSale()
        const order = refund(till), stock = await stockA()
        const refusal = { id: order.id, status: 'rejected', released: true, error: { code: 'forbidden',
          message: 'The login that sent this refund may not refund. Nothing was paid back. A manager must make the refund again.' } }
        expect((await post([order], cashier)).data.results).toEqual([refusal])
        expect(await commandRow(order.id)).toMatchObject({ status: 'rejected', result: refusal })
        await expectNoRefund(till.orderId, stock)
      })

      it('L3: a parked refund replays for a cashier, including a version this store no longer accepts', async () => {
        const { order, till } = await parkedReceived(false), stock = await stockA()
        await tallyPosRoles({ container, args: [] })
        const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
        const cashier = await login(role.id)
        const received = await returns(till.orderId)
        expect(received).toEqual([expect.objectContaining({ status: 'received' })])
        const manager = await post([order])
        expect([manager.status, manager.data]).toEqual([409, parkedRefund(order.id, 'money_unconfirmed')])
        for (const version of [order.version, 99]) {
          const resend = { ...order, version }
          // Model a command originally parked by a server that supported this version.
          if (version === 99) await knexOf()('tally_command').where({ id: order.id }).update({
            fingerprint: commandFingerprint(resend as unknown as Parameters<typeof commandFingerprint>[0]),
          })
          const before = await bytes(order.id)
          const reply = await post([resend], cashier)
          expect([reply.status, reply.data]).toEqual([409, manager.data])
          expect(await bytes(order.id)).toEqual(before)
          expect(await medusaRefunds(till.orderId)).toEqual([])
          expect(await returns(till.orderId)).toEqual(received)
          expect(await stockA()).toBe(stock)
        }
      })

      it('L4: bad payload, client time and version refuse before claiming', async () => {
        const till = await splitSale(), order = cashRefund(till), stock = await stockA()
        for (const [invalid, code] of [
          [{ ...order, payload: { ...order.payload, reason: '' } }, 'invalid_payload'],
          [{ ...order, createdAt: '2019-12-01T00:00:00Z' }, 'invalid_payload'],
          [{ ...order, version: 99 }, 'unsupported_version'],
        ] as const) {
          const reply = await post([invalid])
          expect(reply.data.results).toEqual([{ id: order.id, status: 'rejected', error: expect.objectContaining({ code }) }])
          expect(await commandRow(order.id)).toBeUndefined()
          await expectNoRefund(till.orderId, stock)
        }
      })

      it('Q6: a cashier without approve_variance is forbidden a refund quote', async () => {
        await tallyPosRoles({ container, args: [] })
        const [cashierRole] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
        const cashier = await login(cashierRole.id)
        const till = await tillSale()
        const response = await quote(refund(till, { totalMinor: 0 }).payload, cashier)
        expect(response.status).toBe(200)
        expect(response.data).toEqual({ ok: false, code: 'forbidden', message: 'Only a manager may refund a sale.' })
        expect(await medusaRefunds(till.orderId)).toEqual([])
      })

      it.each(['counting', 'closed'])('a %s session is no_open_session', async status => {
        const till = await tillSale()
        await applied([command('register.session.transition', { sessionId: till.sessionId, status, at: closedAt,
          ...(status === 'closed' ? { counted: { cash: 500 } } : {}) })])
        const order = refund(till)
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: {
          code: 'no_open_session', message: expect.any(String), data: { sessionId: till.sessionId } } }])
        expect(await returns(till.orderId)).toEqual([])
      })

      it('a wrong totalMinor is amount_mismatch with both figures', async () => {
        const till = await tillSale()
        const order = refund(till, { totalMinor: 999 })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: expect.any(String), data: { expectedMinor: 999, serverMinor: 1000 } } }])
        expect(await returns(till.orderId)).toEqual([])
      })
    })

    describe('same-channel non-till orders (AUDIT 19)', () => {
      async function webSale() {
        const till = await tillSale()
        const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['metadata', 'payment_collections.payments.id'], filters: { id: till.orderId } }) as unknown as Rows
        await knexOf()('order').where({ id: till.orderId }).update({ metadata: JSON.stringify(
          Object.fromEntries(Object.entries(order.metadata).filter(([key]) => !key.startsWith('tally_')))) })
        return { ...till, paymentId: order.payment_collections[0].payments[0].id as string }
      }
      // A storefront order on the till's channel (store API cart, then complete, on the system provider), captured and not
      // fulfilled: a webSale() comes from a till sale, which is fulfilled at create.
      async function storeOrder(quantity: number) {
        const { data: { api_key: key } } = await api.post('/admin/api-keys', { title: 'Storefront', type: 'publishable' }, { headers })
        await api.post(`/admin/api-keys/${key.id}/sales-channels`, { add: [data.channelId] }, { headers })
        const store = { headers: { 'x-publishable-api-key': key.token } }
        const { data: { cart } } = await api.post('/store/carts', { region_id: data.regionId, email: `web-${randomUUID()}@example.com`,
          items: [{ variant_id: data.variantA, quantity }], shipping_address: { first_name: 'Web', last_name: 'Order',
            address_1: 'Alexanderplatz 3', city: 'Berlin', postal_code: '10178', country_code: 'de' } }, store)
        await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: data.berlinShippingOptionId }, store)
        const { data: { payment_collection: collection } } = await api.post('/store/payment-collections', { cart_id: cart.id }, store)
        await api.post(`/store/payment-collections/${collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, store)
        const { data: completed } = await api.post(`/store/carts/${cart.id}/complete`, {}, store)
        expect(completed.type).toBe('order')
        const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['total', 'items.id', 'payment_collections.payments.id'], filters: { id: completed.order.id } }) as unknown as Rows
        const paymentId = order.payment_collections[0].payments[0].id as string
        expect((await api.post(`/admin/payments/${paymentId}/capture`, {}, { headers })).status).toBe(200)
        const session = { sessionId: randomUUID(), registerId: randomUUID() }
        await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 })])
        return { ...session, orderId: order.id as string, lineId: order.items[0].id as string, paymentId, unitMinor: Math.round(Number(order.total) * 100) / quantity }
      }
      const notFulfilled = (id: string) => ({ id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'not_fulfilled' },
        message: "This order's items haven't been handed over yet, so the till can't take them back. Refund it in Medusa Admin." } })

      it('SC1: a full web refund goes to its own payment, receives stock and records the cashier without moving session figures', async () => {
        const sale = await webSale()
        const { data: { user } } = await api.get('/admin/users/me', { headers })
        expect(user.id).toEqual(expect.any(String))
        const figures = await loadSessionFigures(container, sale.sessionId), stock = await stockA()
        const order = refund(sale)
        const [result] = await applied([order])
        const row = await knexOf()('tally_refund').where({ command_id: order.id }).first()
        expect(row).toMatchObject({ session_id: sale.sessionId, by_method: {} })
        expect(result).toEqual({ id: order.id, status: 'applied', refund: { totalMinor: 1000, byMethod: {}, ownPaymentMinor: 1000,
          refunds: [{ id: `${row.id}:0`, paymentId: sale.paymentId, totalMinor: 1000, state: 'succeeded' }] } })
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 10 }])
        expect(await knexOf()('refund').where({ id: row.medusa_refund_id }).first('created_by')).toEqual({ created_by: user.id })
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ id: row.return_id, status: 'received', location_id: data.berlinId,
          items: [expect.objectContaining({ quantity: 1, received_quantity: 1, damaged_quantity: 0 })] })])
        expect(await knexOf()('return').where({ id: row.return_id }).first('created_by')).toEqual({ created_by: user.id })
        expect(await stockA()).toBe(stock + 1)
        expect(await loadSessionFigures(container, sale.sessionId)).toEqual({ ...figures, refundsTotalMinor: 0 })
        expect((await post([order])).data.results).toEqual([{ ...result, status: 'duplicate' }])
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 10 }])
      })

      it('SC2: a web adjustment the order does not owe is refused as a credit line; the line still refunds, then nothing more', async () => {
        const sale = await webSale()
        const adjustment = refund(sale, { lines: [], adjustmentMinor: 400, totalMinor: 400 })
        expect((await post([adjustment])).data.results).toEqual([{ id: adjustment.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        const full = (await applied([refund(sale)]))[0].refund
        expect(full).toMatchObject({ totalMinor: 1000, ownPaymentMinor: 1000 })
        expect(full.byMethod).toEqual({})
        const excess = refund(sale, { lines: [], adjustmentMinor: 1, totalMinor: 1 })
        expect((await post([excess])).data.results).toEqual([{ id: excess.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: expect.any(String), data: { expectedMinor: 1, serverMinor: 0 } } }])
        expect((await medusaRefunds(sale.orderId)).map(entry => entry.amount)).toEqual([10])
      })

      it('SC3: a prior Admin refund is baselined once and reduces the refundable line to 700', async () => {
        const sale = await webSale()
        expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 3 }, { headers })).status).toBe(200)
        const admin = await knexOf()('refund').where({ payment_id: sale.paymentId }).first('id')
        const full = refund(sale)
        expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: expect.any(String), data: { expectedMinor: 1000, serverMinor: 700 } } }])
        const remaining = (await applied([refund(sale, { totalMinor: 700 })]))[0].refund
        expect(remaining).toMatchObject({ totalMinor: 700, ownPaymentMinor: 700 })
        expect(remaining.byMethod).toEqual({})
        expect((await medusaRefunds(sale.orderId)).map(entry => entry.amount).sort()).toEqual([3, 7])
        const { metadata } = await knexOf()('order').where({ id: sale.orderId }).first('metadata')
        expect(metadata.tally_refund_baselines).toEqual([{ refundId: admin.id, amountMinor: 300, at: expect.any(String), reason: expect.any(String) }])
      })

      it('SC3-quote: without the baseline write, the pricing counts a prior Admin refund in memory and writes nothing', async () => {
        const sale = await webSale(), knex = knexOf()
        expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 3 }, { headers })).status).toBe(200)
        const admin = await knex('refund').where({ payment_id: sale.paymentId }).first()
        expect(admin.raw_amount).toEqual({ value: '3', precision: 20 })
        const full = refund(sale), payload = full.payload as RefundPayloadWithRounding
        const order = await loadRefundOrder(container, sale.orderId)
        await knex.transaction(async trx => {
          const session = await trx('tally_register_session').where({ id: payload.sessionId }).first('id', 'register_id', 'status')
          const takesMoney = await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows)
          expect(await refundEligibilityAndPrice(container, trx, order!, payload, session, takesMoney, { writeBaselines: false }))
            .toMatchObject({ ok: false, code: 'amount_mismatch', data: { expectedMinor: 1000, serverMinor: 700 } })
          expect(await refundEligibilityAndPrice(container, trx, order!, { ...payload, totalMinor: 700 }, session, takesMoney,
            { writeBaselines: false })).toMatchObject({ ok: true, totalMinor: 700 })
        })
        const before = await knex('order').where({ id: sale.orderId }).first('metadata')
        expect(before.metadata.tally_refund_baselines).toBeUndefined()
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect((await medusaRefunds(sale.orderId)).map(entry => entry.amount)).toEqual([3])

        expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: expect.any(String), data: { expectedMinor: 1000, serverMinor: 700 } } }])
        const { metadata } = await knex('order').where({ id: sale.orderId }).first('metadata')
        expect(metadata.tally_refund_baselines).toEqual([{ refundId: admin.id, amountMinor: 300, at: expect.any(String), reason: expect.any(String) }])
      })

      it('Q-baseline: a full refund quote counts an Admin refund without writing its baseline', async () => {
        const sale = await webSale(), knex = knexOf()
        expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 3 }, { headers })).status).toBe(200)
        const { payload } = refund(sale, { totalMinor: 0 })
        expect((await quote(payload)).data).toMatchObject({ ok: true, totalMinor: 700 })
        const { metadata } = await knex('order').where({ id: sale.orderId }).first('metadata')
        expect(metadata.tally_refund_baselines).toBeUndefined()
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        await applied([command('order.refund', { ...payload, totalMinor: 700 }, 2)])
      })

      it('SC10-baseline: an uncaptured payment is refused nothing_to_refund before any baseline is written', async () => {
        const sale = await webSale(), knex = knexOf()
        await knex('capture').where({ payment_id: sale.paymentId }).delete()
        await knex('payment').where({ id: sale.paymentId }).update({ captured_at: null })
        const full = refund(sale)
        await knex('refund').insert({ id: `ref_${randomUUID()}`, payment_id: sale.paymentId, amount: 1,
          raw_amount: { value: '1', precision: 20 }, created_at: knex.fn.now(), updated_at: knex.fn.now() })
        expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'nothing_to_refund',
          message: expect.any(String) } }])
        const { metadata } = await knex('order').where({ id: sale.orderId }).first('metadata')
        expect(metadata.tally_refund_baselines).toBeUndefined()
      })

      it('SC4: an Admin refund after a till adjustment still refuses refunded_outside_till', async () => {
        const sale = await webSale()
        const returnId = await adminReturn(sale.orderId, sale.lineId, 1)
        const adjustment = refund(sale, { lines: [], adjustmentMinor: 100, totalMinor: 100 })
        expect((await applied([adjustment]))[0].refund.totalMinor).toBe(100)
        expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 1 }, { headers })).status).toBe(200)
        const last = refund(sale, { lines: [], adjustmentMinor: 800, totalMinor: 800 })
        expect((await post([last])).data.results).toEqual([{ id: last.id, status: 'rejected', released: true, error: { code: 'order_state',
          message: outsideMessage, data: { reason: 'refunded_outside_till', outsideMinor: 100 } } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId }).select('command_id')).toEqual([{ command_id: adjustment.id }])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ id: returnId, status: 'received' })])
        expect((await medusaRefunds(sale.orderId)).map(entry => entry.amount)).toEqual([1, 1])
      })

      it('SC5: a web order on another sales channel with an unsupported provider is refused', async () => {
        const sale = await webSale()
        await otherChannel(sale.orderId)
        await otherProvider(sale.orderId, 'pp_paypal_paypal')
        const order = refund(sale)
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state',
          message: "This sale was paid through pp_paypal_paypal, which the till can't refund. Refund it in Medusa Admin.",
          data: { paymentProvider: 'pp_paypal_paypal' } } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('SC6: a web order with another payment provider is refused without offering another tender', async () => {
        const sale = await webSale()
        await otherProvider(sale.orderId, 'pp_paypal_paypal')
        const order = refund(sale)
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state',
          message: "This sale was paid through pp_paypal_paypal, which the till can't refund. Refund it in Medusa Admin.",
          data: { paymentProvider: 'pp_paypal_paypal' } } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('SC7: a web order cannot be refunded to cash', async () => {
        const sale = await webSale()
        const order = refund(sale, { destination: 'cash' })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state',
          message: 'This order was not paid at a till, so its refund goes back to its own payment, not to cash.', data: { reason: 'own_payment_only' } } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('SC8: a web order cannot hand back cash rounding even when its metadata carries it', async () => {
        const sale = await webSale(), knex = knexOf()
        await knex('order').where({ id: sale.orderId }).update({ metadata: knex.raw('metadata || ?::jsonb',
          [JSON.stringify({ tally_cash_roundings: [{ paymentId: sale.cashId, minor: 2 }] })]) })
        const order = { ...refund(sale, { cashRoundingMinor: 2, totalMinor: 1002 }), version: 2 }
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: 'This sale took no cash rounding to hand back.', data: { expectedRoundingMinor: 0, requestedRoundingMinor: 2 } } }])
      })

      it('SC9: a web refund still needs an open register session', async () => {
        const sale = await webSale()
        await applied([command('register.session.transition', { sessionId: sale.sessionId, status: 'closed', at: closedAt, counted: { cash: 100 } })])
        const order = refund(sale)
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'no_open_session',
          message: 'This refund needs an open session of its register.', data: { sessionId: sale.sessionId } } }])
      })

      it('SC10: an uncaptured web payment refuses the refund without moving money or stock', async () => {
        const sale = await webSale(), knex = knexOf(), stock = await stockA()
        await knex('capture').where({ payment_id: sale.paymentId }).delete()
        await knex('payment').where({ id: sale.paymentId }).update({ captured_at: null })
        const full = refund(sale)
        expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'nothing_to_refund',
          message: expect.any(String) } }])
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await stockA()).toBe(stock)
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('SC11: a partially captured web payment refunds the full line only for the captured money', async () => {
        const sale = await webSale(), knex = knexOf(), stock = await stockA()
        await knex('capture').where({ payment_id: sale.paymentId }).update({ amount: 6, raw_amount: { value: '6', precision: 20 } })
        const full = refund(sale)
        expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: expect.any(String), data: { expectedMinor: 1000, serverMinor: 600 } } }])
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await stockA()).toBe(stock)
        expect(await medusaRefunds(sale.orderId)).toEqual([])

        const remaining = (await applied([refund(sale, { totalMinor: 600 })]))[0].refund
        expect(remaining).toMatchObject({ totalMinor: 600, ownPaymentMinor: 600 })
        expect(remaining.byMethod).toEqual({})
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 6 }])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
        expect(await stockA()).toBe(stock + 1)
      })

      it('SC12: a prior Admin refund reduces the captured remainder on a partially captured web payment', async () => {
        const sale = await webSale(), knex = knexOf()
        await knex('capture').where({ payment_id: sale.paymentId }).update({ amount: 8, raw_amount: { value: '8', precision: 20 } })
        expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 3 }, { headers })).status).toBe(200)
        const full = refund(sale)
        expect((await post([full])).data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
          message: expect.any(String), data: { expectedMinor: 1000, serverMinor: 500 } } }])
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])

        const remaining = (await applied([refund(sale, { totalMinor: 500 })]))[0].refund
        expect(remaining).toMatchObject({ totalMinor: 500, ownPaymentMinor: 500 })
        expect((await medusaRefunds(sale.orderId)).map(entry => entry.amount).sort()).toEqual([3, 5])
      })

      it('SC10b: an uncaptured web payment refuses a stock-only ask before writing a refund row, a return or stock', async () => {
        const sale = await webSale(), knex = knexOf()
        await knex('capture').where({ payment_id: sale.paymentId }).delete()
        await knex('payment').where({ id: sale.paymentId }).update({ captured_at: null })
        const stock = await stockA()
        const stockOnly = refund(sale, { totalMinor: 0 })
        expect((await post([stockOnly])).data.results).toEqual([{ id: stockOnly.id, status: 'rejected', released: true, error: { code: 'nothing_to_refund',
          message: expect.any(String) } }])
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await stockA()).toBe(stock)
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('SC14 (#1501): a parked web refund repaid in Admin is received and parks on resume, then settles once', async () => {
        const sale = await webSale(), knex = knexOf(), stock = await stockA()
        const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
        jest.spyOn(workflow, 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
        const order = refund(sale)
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'admin_check'))
        expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 10 }, { headers })).status).toBe(200)
        const hand = await knex('refund').where({ payment_id: sale.paymentId }).whereNull('deleted_at').first('id')
        await refundsScript('baseline', sale.orderId, hand.id, 'hand-made', 'test reason')
        await resolve(order.id, 'resume')
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund', message: expect.stringContaining(hand.id) } })
        expect(await knex('tally_refund').where({ command_id: order.id }).first()).toMatchObject({ received_at: expect.any(Date), money_started_at: null })
        expect(await stockA()).toBe(stock + 1)
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 10 }])
        await refundsScript('unbaseline', order.id, hand.id, 'Pat Lee', 'paid by hand')
        await resolve(order.id, 'apply', hand.id)
        expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
        expect(await stockA()).toBe(stock + 1)
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 10 }])
      })

      it('SC13: a web order on the till channel with no payment at all is refused nothing_to_refund without a row, a return or stock', async () => {
        const sale = await webSale(), knex = knexOf(), stock = await stockA()
        const graph = async () => (await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['payment_collections.id', 'payment_collections.payments.id'], filters: { id: sale.orderId } }) as unknown as Rows).data[0]
        const collections = (await graph()).payment_collections as Row[]
        expect(collections).toHaveLength(1)
        await container.resolve(ContainerRegistrationKeys.LINK).dismiss(collections.map(collection => ({
          [Modules.ORDER]: { order_id: sale.orderId }, [Modules.PAYMENT]: { payment_collection_id: collection.id } })))
        expect(((await graph()).payment_collections ?? []).flatMap((collection: Row) => collection?.payments ?? [])).toEqual([])
        const full = refund(sale)
        const response = await post([full])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: full.id, status: 'rejected', released: true, error: { code: 'nothing_to_refund',
          message: expect.any(String) } }])
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await stockA()).toBe(stock)
        const { metadata } = await knex('order').where({ id: sale.orderId }).first('metadata')
        expect(metadata.tally_refund_baselines).toBeUndefined()
      })

      it('SC14: an unfulfilled web order is refused not_fulfilled without a row, a return, stock or money, and nothing is parked', async () => {
        const sale = await storeOrder(1), stock = await stockA()
        for (const order of [refund(sale as never, { totalMinor: sale.unitMinor }), refund(sale as never, { totalMinor: sale.unitMinor })]) {
          expect((await post([order])).data.results).toEqual([notFulfilled(order.id)])
        }
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await stockA()).toBe(stock)
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('SC15: a web order with one of two units fulfilled refunds that unit, then refuses the unfulfilled one', async () => {
        const sale = await storeOrder(2)
        expect((await api.post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: data.berlinId,
          items: [{ id: sale.lineId, quantity: 1 }] }, { headers })).status).toBe(200)
        const stock = await stockA()
        const [first] = await applied([refund(sale as never, { totalMinor: sale.unitMinor })])
        expect(first.refund).toMatchObject({ totalMinor: sale.unitMinor, byMethod: {}, ownPaymentMinor: sale.unitMinor })
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: sale.unitMinor / 100 }])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received', location_id: data.berlinId })])
        expect(await stockA()).toBe(stock + 1)

        const second = refund(sale as never, { totalMinor: sale.unitMinor })
        expect((await post([second])).data.results).toEqual([notFulfilled(second.id)])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId }).select('command_id')).toEqual([{ command_id: first.id }])
        expect(await returns(sale.orderId)).toHaveLength(1)
        expect(await stockA()).toBe(stock + 1)
        expect(await medusaRefunds(sale.orderId)).toHaveLength(1)
      })

      // N1: units an earlier counted refund holds, but that Medusa's returned quantity does not show yet, are not free.
      async function fulfilledOrder(quantity: number, fulfilled: number) {
        const sale = await storeOrder(quantity)
        expect((await api.post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: data.berlinId,
          items: [{ id: sale.lineId, quantity: fulfilled }] }, { headers })).status).toBe(200)
        const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
        const unit = (payload: Record<string, unknown> = {}) => refund(sale as never, { totalMinor: sale.unitMinor, ...payload })
        return { sale, workflow, unit, stock: await stockA() }
      }
      async function adminReturn(orderId: string, lineId: string, quantity: number) {
        const created = await api.post('/admin/returns', { order_id: orderId, location_id: data.berlinId }, { headers })
        expect(created.status).toBe(200)
        const returnId = created.data.return.id, route = `/admin/returns/${returnId}`
        const items = [{ id: lineId, quantity }]
        expect((await api.post(`${route}/request-items`, { items }, { headers })).status).toBe(200)
        expect((await api.post(`${route}/request`, {}, { headers })).status).toBe(200)
        expect((await api.post(`${route}/receive`, {}, { headers })).status).toBe(200)
        expect((await api.post(`${route}/receive-items`, { items }, { headers })).status).toBe(200)
        expect((await api.post(`${route}/receive/confirm`, {}, { headers })).status).toBe(200)
        return returnId
      }

      it('Q1a: a fully paid same-channel manual-payment order refuses an amount-only refund as a credit line', async () => {
        const { sale, unit } = await fulfilledOrder(2, 2), knex = knexOf()
        expect(await knex('payment').where({ id: sale.paymentId }).first('provider_id')).toEqual({ provider_id: 'pp_system_default' })
        const order = unit({ lines: [], adjustmentMinor: 100, totalMinor: 100 })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        expect(await knex('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
        expect(await knex('order_credit_line').where({ order_id: sale.orderId })).toEqual([])
      })

      it('Q1b: after an Admin return the till refunds exactly what the web order owes, but not one minor unit more', async () => {
        const { sale, unit } = await fulfilledOrder(2, 2), knex = knexOf(), order = { order_id: sale.orderId }
        const returnId = await adminReturn(sale.orderId, sale.lineId, 1)
        const summary = knex('order_summary').where(order).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
        expect((await summary.clone()).totals.pending_difference).toBe(-11.9)
        const excess = unit({ lines: [], adjustmentMinor: 1191, totalMinor: 1191 })
        expect((await post([excess])).data.results).toEqual([{ id: excess.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        expect(await knex('tally_refund').where(order)).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ id: returnId, status: 'received' })])
        expect(await knex('order_credit_line').where(order)).toEqual([])
        const [result] = await applied([unit({ lines: [], adjustmentMinor: 1190, totalMinor: 1190 })])
        expect(result.refund).toMatchObject({ totalMinor: 1190, ownPaymentMinor: 1190 })
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
        expect(await knex('order_credit_line').where(order)).toEqual([])
        expect((await summary).totals).toMatchObject({ refunded_total: 11.9, credit_line_total: 0, pending_difference: 0 })
      })
      // B, a second unit, is refused before anything is written.
      async function refused(order: Awaited<ReturnType<typeof fulfilledOrder>>, a: { id: string }) {
        const { sale, unit, stock } = order
        const before = await returns(sale.orderId)
        const b = unit()
        expect((await post([b])).data.results).toEqual([notFulfilled(b.id)])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId }).pluck('command_id')).toEqual([a.id])
        expect(await returns(sale.orderId)).toEqual(before)
        expect(await stockA()).toBe(stock)
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      }
      // B is refused; then A finishes once.
      async function refusedThenFinished(order: Awaited<ReturnType<typeof fulfilledOrder>>, a: { id: string }, finish: () => Promise<unknown>) {
        const { sale, stock } = order
        await refused(order, a)
        await finish()
        expect(await commandRow(a.id)).toMatchObject({ status: 'applied' })
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received',
          items: [expect.objectContaining({ quantity: 1, received_quantity: 1 })] })])
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: sale.unitMinor / 100 }])
        expect(await stockA()).toBe(stock + 1)
      }
      async function parkedBeforeReturn(order: Awaited<ReturnType<typeof fulfilledOrder>>) {
        jest.spyOn(order.workflow, 'findOwnOpenReturn').mockRejectedValueOnce(new Error('lookup probe'))
        const a = order.unit()
        expect((await post([a])).data).toEqual(parkedRefund(a.id, 'admin_check'))
        expect(await commandRow(a.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
        expect(await knexOf()('tally_refund').where({ command_id: a.id }).first()).toMatchObject({ status: 'needs_admin', return_id: null })
        expect(await returns(order.sale.orderId)).toEqual([])
        return a
      }

      it.each(['parked', 'interrupted', 'till retry'])('a %s refund waits for the Admin request to be cancelled and restocks once on resume', async state => {
        const order = await fulfilledOrder(2, 1), { sale, stock } = order
        const item = await parkedBeforeReturn(order), knex = knexOf()
        const refundRow = () => knex('tally_refund').where({ command_id: item.id }).first()
        const { id } = await refundRow()
        // Admin requests the only fulfilled unit while the till refund is parked.
        const created = await api.post('/admin/returns', { order_id: sale.orderId, location_id: data.berlinId }, { headers })
        expect(created.status).toBe(200)
        const other = created.data.return.id, route = `/admin/returns/${other}`
        expect((await api.post(`${route}/request-items`, { items: [{ id: sale.lineId, quantity: 1 }] }, { headers })).status).toBe(200)
        expect((await api.post(`${route}/request`, {}, { headers })).status).toBe(200)
        if (state !== 'parked') {
          await knex('tally_refund').where({ id }).update({ status: 'in_progress' })
          await knex('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null })
          await ageClaim(item.id)
        }
        if (state === 'till retry') expect((await post([item])).data).toEqual(parkedRefund(item.id, 'admin_check'))
        else await resolve(item.id, 'resume')
        expect(await refundRow()).toMatchObject({ id, status: 'needs_admin', return_id: null, received_at: null, money_started_at: null })
        const entry = await commandRow(item.id)
        expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return', reason: 'goods_returned', refundId: id } })
        expect(entry.needs_admin_reason.message).toContain(`Return ${other} is requested.`)
        expect(entry.needs_admin_reason.message).toContain('This run moved no money and no stock')
        expect(entry.needs_admin_reason.message).toContain(`tally-ledger-resolve ${item.id} resume`)
        expect(await knex('return').where({ order_id: sale.orderId }).whereNot({ id: other })).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await stockA()).toBe(stock)

        expect((await api.post(`/admin/returns/${other}/cancel`, {}, { headers })).status).toBe(200)
        await resolve(item.id, 'resume')
        const finished = await refundRow()
        expect(finished).toMatchObject({ id, status: 'applied', return_id: expect.any(String) })
        expect(finished.return_id).not.toBe(other)
        expect(await returns(sale.orderId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: finished.return_id, status: 'received' })]))
        expect(await commandRow(item.id)).toMatchObject({ status: 'applied' })
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: sale.unitMinor / 100 }])
        expect(await stockA()).toBe(stock + 1)
      })

      it('N1a: 1 of 2 fulfilled, A parked at the return step with no return: B is refused not_fulfilled; resume of A applies once', async () => {
        const order = await fulfilledOrder(2, 1)
        const a = await parkedBeforeReturn(order)
        await refusedThenFinished(order, a, () => resolve(a.id, 'resume'))
      })

      it('N1b: 1 of 2 fulfilled, A died between its row and its return: B is refused not_fulfilled; A resent completes once', async () => {
        const order = await fulfilledOrder(2, 1)
        const a = await parkedBeforeReturn(order)
        const knex = knexOf()
        await knex('tally_refund').where({ command_id: a.id }).update({ status: 'in_progress' })
        await knex('tally_command').where({ id: a.id }).update({ status: 'in_progress', needs_admin_reason: null,
          updated_at: knex.raw("now() - interval '1 hour'") })
        await refusedThenFinished(order, a, async () =>
          expect((await post([a])).data.results).toEqual([expect.objectContaining({ id: a.id, status: 'applied' })]))
      })

      it('N1c: 1 of 2 fulfilled, A parked with its return begun but nothing requested: B is refused not_fulfilled; resume of A applies once', async () => {
        const order = await fulfilledOrder(2, 1)
        jest.spyOn(order.workflow, 'requestReturn').mockRejectedValueOnce(new Error('request probe'))
        jest.spyOn(order.workflow, 'cancelReturn').mockRejectedValueOnce(new Error('cancel probe'))
        const a = order.unit()
        expect((await post([a])).data).toEqual(parkedRefund(a.id, 'admin_check'))
        const [begun] = await returns(order.sale.orderId)
        expect(begun).toMatchObject({ status: 'open', items: [] })
        expect(await knexOf()('tally_refund').where({ command_id: a.id }).first()).toMatchObject({ status: 'needs_admin', return_id: begun.id })
        await refusedThenFinished(order, a, () => resolve(a.id, 'resume'))
      })

      it('N1d: 2 of 2 fulfilled, a received earlier refund is not counted twice: both units refund', async () => {
        const { sale, unit, stock } = await fulfilledOrder(2, 2)
        await applied([unit()])
        await applied([unit()])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received' }), expect.objectContaining({ status: 'received' })])
        expect(await medusaRefunds(sale.orderId)).toHaveLength(2)
        expect(await stockA()).toBe(stock + 2)
      })

      it('N1d: 2 of 2 fulfilled, an earlier refund parked with its return requested is not counted twice: B refunds, then A resumes once a manager says B is other goods', async () => {
        const { sale, workflow, unit, stock } = await fulfilledOrder(2, 2)
        jest.spyOn(workflow, 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
        const a = unit()
        expect((await post([a])).data).toEqual(parkedRefund(a.id, 'admin_check'))
        expect(await knexOf()('tally_refund').where({ command_id: a.id }).first()).toMatchObject({ status: 'needs_admin', received_at: null })
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'requested', items: [expect.objectContaining({ quantity: 1 })] })])
        const [own] = await returns(sale.orderId)
        await applied([unit()])
        const other = (await returns(sale.orderId)).find(row => row.id !== own.id)!
        await resolve(a.id, 'resume')
        const parked = await commandRow(a.id)
        expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'goods_returned' } })
        expect(parked.needs_admin_reason.message).toContain(other.id)
        expect(await medusaRefunds(sale.orderId)).toHaveLength(1)
        expect(await stockA()).toBe(stock + 1)
        await resolve(a.id, 'return', other.id, 'other')
        await resolve(a.id, 'resume')
        expect(await commandRow(a.id)).toMatchObject({ status: 'applied' })
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received' }), expect.objectContaining({ status: 'received' })])
        expect(await medusaRefunds(sale.orderId)).toHaveLength(2)
        expect(await stockA()).toBe(stock + 2)
      })

      it('N1e: an earlier refund with no lines, parked or in progress, holds no units: later unit refunds apply', async () => {
        const { sale, workflow, unit } = await fulfilledOrder(3, 3)
        await adminReturn(sale.orderId, sale.lineId, 1)
        const stock = await stockA()
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        const a = unit({ lines: [], adjustmentMinor: 100, totalMinor: 100 })
        expect((await post([a])).data).toEqual(parkedRefund(a.id, 'money_unconfirmed'))
        expect(await knexOf()('tally_refund').where({ command_id: a.id }).first()).toMatchObject({ status: 'needs_admin', lines: [] })
        await applied([unit()])
        await knexOf()('tally_refund').where({ command_id: a.id }).update({ status: 'in_progress' })
        await applied([unit()])
        expect(await medusaRefunds(sale.orderId)).toHaveLength(2)
        expect(await stockA()).toBe(stock + 2)
      })

      // A parked at the receive with its return requested in Medusa (the second N1d test's shape).
      async function parkedRequested(order: Awaited<ReturnType<typeof fulfilledOrder>>) {
        jest.spyOn(order.workflow, 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
        const a = order.unit()
        expect((await post([a])).data).toEqual(parkedRefund(a.id, 'admin_check'))
        const [requested] = await returns(order.sale.orderId)
        expect(requested).toMatchObject({ status: 'requested', items: [expect.objectContaining({ quantity: 1 })] })
        return { a, returnId: requested.id as string }
      }

      it('N1f: 1 of 2 fulfilled, A parked with its return requested, then the return canceled in Admin: B is refused; resume of A parks again', async () => {
        const order = await fulfilledOrder(2, 1), { sale, stock } = order
        const { a, returnId } = await parkedRequested(order)
        expect((await api.post(`/admin/returns/${returnId}/cancel`, {}, { headers })).status).toBe(200)
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'canceled' })])
        await refused(order, a)
        await resolve(a.id, 'resume')
        expect(await commandRow(a.id)).toMatchObject({ status: 'needs_admin' })
        expect(await knexOf()('tally_refund').where({ command_id: a.id }).first())
          .toMatchObject({ status: 'needs_admin', received_at: null, money_started_at: null, medusa_refund_id: null })
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'canceled' })])
        expect(await stockA()).toBe(stock)
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('N1g: 2 of 2 fulfilled, an earlier return received in Medusa whose row missed received_at is not counted twice: B refunds', async () => {
        const { sale, unit, stock } = await fulfilledOrder(2, 2)
        const [a] = await applied([unit()])
        await knexOf()('tally_refund').where({ command_id: a.id }).update({ received_at: null })
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received' })])
        await applied([unit()])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received' }), expect.objectContaining({ status: 'received' })])
        expect(await medusaRefunds(sale.orderId)).toHaveLength(2)
        expect(await stockA()).toBe(stock + 2)
      })

      it("N1h: 1 of 2 fulfilled, A's return requested but its request change unconfirmed and the quantity not bumped: B is refused", async () => {
        const order = await fulfilledOrder(2, 1), knex = knexOf()
        const { a, returnId } = await parkedRequested(order)
        // The crash shape inside Medusa's confirm: the return's status written, the change and its quantities not.
        await knex('order_change').where({ return_id: returnId, change_type: 'return_request' }).update({ status: 'requested', confirmed_at: null })
        await knex('order_item').where({ item_id: order.sale.lineId })
          .update({ return_requested_quantity: 0, raw_return_requested_quantity: { value: '0', precision: 20 } })
        await refused(order, a)
      })

      async function otherChannel(orderId: string) {
        const channel = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: 'Another sales channel' })
        expect(await knexOf()('order').where({ id: orderId }).update({ sales_channel_id: channel.id })).toBe(1)
      }

      async function stripeWebPayment(paymentId: string) {
        const { id } = await new Stripe('sk_test_fake').paymentIntents.create({ amount: 1190, currency: 'eur' })
        fakeStripe.setIntentStatus(id, 'succeeded')
        expect(await knexOf()('payment').where({ id: paymentId }).update({ provider_id: 'pp_stripe_terminal', data: { id, currency: 'eur' } })).toBe(1)
        return id
      }

      let restoreFetch: (() => void) | undefined
      afterEach(() => {
        restoreFetch?.()
        restoreFetch = undefined
      })

      async function flaggedWebRefund(failed = true, flagged = true) {
        restoreFetch = installFakeStripeFetch()
        fakeStripe.reset()
        const { sale, unit } = await fulfilledOrder(1, 1), knex = knexOf()
        await otherChannel(sale.orderId)
        const pi = await stripeWebPayment(sale.paymentId), order = unit({ totalMinor: 1190 })
        await applied([order])
        expect(fakeStripe.refunds()).toEqual([expect.objectContaining({ payment_intent: pi, amount: 1190 })])
        if (failed) fakeStripe.setRefundStatus(fakeStripe.refunds()[0].id, 'failed')
        if (flagged) expect(await knex('tally_refund').where({ command_id: order.id }).update({ stripe_mismatch_at: knex.fn.now() })).toBe(1)
        const undo = () => require(`${built}/workflows/tally-order-refund/refund-failed`).refundFailed(container, order.id)
        const marker = async () => (await knex('tally_refund').where({ command_id: order.id }).first('stripe_mismatch_at')).stripe_mismatch_at
        const metadata = async () => (await knex('order').where({ id: sale.orderId }).first('metadata')).metadata
        return { sale, knex, pi, undo, marker, metadata, id: order.id }
      }

      const later = () => new Date(Date.now() + 11 * 60_000)
      async function webSweep(now: Date) {
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        try {
          await require(`${built}/modules/tally-terminal/refund-reconcile`).reconcileWebStripeRefunds(container, now)
          return warn.mock.calls.map(([text]) => text).filter(text => text.startsWith('tally refund sweep:'))
        } finally { warn.mockRestore() }
      }

      it('WS1: flags a failed web Stripe till refund, which refund-failed then undoes', async () => {
        await storeOrder(1)
        const { sale: { orderId, paymentId }, pi, marker, metadata, undo } = await flaggedWebRefund(true, false), now = later()
        expect(await webSweep(now)).toEqual([`tally refund sweep: ${orderId} payment ${paymentId} PaymentIntent ${pi}: stripe_less, Stripe 0, Medusa 1190`])
        expect(await marker()).not.toBeNull()
        expect((await metadata()).tally_refund_mismatches).toEqual([{ paymentId, stripeMinor: 0, medusaMinor: 1190, paymentIntentId: pi, kind: 'stripe_less', at: expect.any(String) }])
        await undo()
        expect(await medusaRefunds(orderId)).toEqual([])
        const resolved = await metadata()
        expect(await webSweep(now)).toEqual([])
        const settled = await metadata()
        expect(settled).toEqual({
          ...resolved,
          tally_refund_mismatches: [...resolved.tally_refund_mismatches, {
            paymentId, stripeMinor: 0, medusaMinor: 0, paymentIntentId: pi, kind: 'match', at: now.toISOString(),
          }],
        })
        expect(await webSweep(now)).toEqual([])
        expect(await metadata()).toEqual(settled)
      })

      it('WS2: leaves a succeeded web Stripe till refund unflagged', async () => {
        const { marker, metadata } = await flaggedWebRefund(false, false)
        expect(await webSweep(later())).toEqual([])
        expect(await marker()).toBeNull()
        expect((await metadata())?.tally_refund_mismatches).toBeUndefined()
      })

      it('WS3: flags nothing when the payment\'s Stripe registration cannot be read', async () => {
        const { sale, pi, marker, metadata } = await flaggedWebRefund(true, false)
        await otherProvider(sale.orderId, 'pp_stripe_nosuch')
        expect(await webSweep(later())).toEqual([`tally refund sweep: ${pi} skipped: read_or_write_failed`])
        expect(await marker()).toBeNull()
        expect((await metadata())?.tally_refund_mismatches).toBeUndefined()
      })

      it('WS4: skips a refund inside the settle window and one older than 30 days', async () => {
        const { knex, id, marker, metadata } = await flaggedWebRefund(true, false)
        await webSweep(new Date())
        expect(await marker()).toBeNull()
        expect((await metadata())?.tally_refund_mismatches).toBeUndefined()
        expect(await knex('tally_refund').where({ command_id: id }).update({ created_at: new Date(Date.now() - 31 * 86400_000) })).toBe(1)
        await webSweep(later())
        expect(await marker()).toBeNull()
        expect((await metadata())?.tally_refund_mismatches).toBeUndefined()
      })

      it('RF1: undoes a failed web Stripe item refund while the session is open, exactly once', async () => {
        const { sale, knex, undo, id } = await flaggedWebRefund(), order = { order_id: sale.orderId }
        expect(await knex('tally_register_session').where({ id: sale.sessionId }).first('status')).toEqual({ status: 'open' })
        const { payment_collection_id } = await knex('payment').where({ id: sale.paymentId }).first('payment_collection_id')
        const state = async () => ({
          refunds: await knex('refund').where({ payment_id: sale.paymentId }), live: await medusaRefunds(sale.orderId),
          collection: await knex('payment_collection').where({ id: payment_collection_id }).first(),
          summary: await knex('order_summary').where(order).whereNull('deleted_at').orderBy('version', 'desc').first(),
          transactions: await knex('order_transaction').where(order).orderBy('id'), credit: await knex('order_credit_line').where(order),
          corrections: await knex('tally_register_closure_correction'), row: await knex('tally_refund').where({ command_id: id }).first(),
          metadata: await knex('order').where({ id: sale.orderId }).first('metadata'),
        })
        const result = await undo(), after = await state()
        expect(result.correctionId).toBeNull()
        expect(after.refunds).toEqual([expect.objectContaining({ id: result.refundId, deleted_at: expect.any(Date) })])
        expect(after.live).toEqual([])
        expect(Number(after.collection.refunded_amount)).toBe(0)
        expect(after.summary.totals).toMatchObject({ refunded_total: 0, pending_difference: -11.9, transaction_total: 11.9 })
        expect(after.credit).toEqual([])
        expect(after.corrections).toEqual([])
        expect(after.row.medusa_refunds).toEqual([expect.objectContaining({ refundId: result.refundId, failedAt: expect.any(String) })])
        await expect(undo()).rejects.toThrow('already undone')
        expect(await state()).toEqual(after)
      })

      it('RF2: refuses an unreadable Stripe registration without removing the refund', async () => {
        const { sale, pi, undo } = await flaggedWebRefund()
        await otherProvider(sale.orderId, 'pp_stripe_nosuch')
        await expect(undo()).rejects.toThrow(new Error(`Stripe could not be read for PaymentIntent ${pi}; nothing written`))
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
      })

      it('RF3: reads the parent Stripe registration for a method variant', async () => {
        const { sale, undo } = await flaggedWebRefund()
        await otherProvider(sale.orderId, 'pp_stripe-ideal_terminal')
        await undo()
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('RF4: refuses a web Stripe refund that still shows succeeded', async () => {
        const { sale, undo } = await flaggedWebRefund(false)
        await expect(undo()).rejects.toThrow('No failed refund of 1190')
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
      })

      it('RF5: refuses a web Stripe undo whose refund moved till tender', async () => {
        const { sale, knex, undo, id } = await flaggedWebRefund()
        expect(await knex('tally_refund').where({ command_id: id }).update({ by_method: { card: 1190 } })).toBe(1)
        await expect(undo()).rejects.toThrow(new Error(`Refund command ${id} moved till tender (card) but its payment has no till card record; it needs a manual correction; nothing written`))
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
      })

      it('OC1: an item refund of another channel\'s fulfilled web order adds no credit line and restocks at the till\'s location', async () => {
        const { sale, unit, stock } = await fulfilledOrder(1, 1), knex = knexOf()
        const link = await knex('order_fulfillment').where({ order_id: sale.orderId }).whereNull('deleted_at').first('fulfillment_id')
        expect(await knex('fulfillment').where({ id: link.fulfillment_id }).update({ location_id: data.spareId })).toBe(1)
        await otherChannel(sale.orderId)
        const [result] = await applied([unit({ totalMinor: 1190 })])
        expect(result.refund.totalMinor).toBe(1190)
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received', location_id: data.berlinId })])
        expect(await stockA()).toBe(stock + 1)
        expect(await knex('order_credit_line').where({ order_id: sale.orderId })).toEqual([])
        const { totals } = await knex('order_summary').where({ order_id: sale.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
        expect(totals).toMatchObject({ refunded_total: 11.9, credit_line_total: 0, current_order_total: 0, pending_difference: 0 })
      })

      it('OC2: a Stripe web payment on another channel is refunded once through Stripe for the exact amount', async () => {
        fakeStripe.reset()
        const { sale, unit, stock } = await fulfilledOrder(1, 1), knex = knexOf()
        await otherChannel(sale.orderId)
        const intent = await stripeWebPayment(sale.paymentId)
        const [result] = await applied([unit({ totalMinor: 1190 })])
        expect(result.refund.totalMinor).toBe(1190)
        expect(fakeStripe.refunds()).toEqual([expect.objectContaining({ payment_intent: intent, amount: 1190 })])
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
        expect(await returns(sale.orderId)).toEqual([expect.objectContaining({ status: 'received', location_id: data.berlinId })])
        expect(await stockA()).toBe(stock + 1)
        expect(await knex('order_credit_line').where({ order_id: sale.orderId })).toEqual([])
        const { totals } = await knex('order_summary').where({ order_id: sale.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
        expect(totals).toMatchObject({ refunded_total: 11.9, credit_line_total: 0, current_order_total: 0, pending_difference: 0 })
      })

      it('OC3: an amount-only refund of another channel\'s fully paid order is refused as a credit line', async () => {
        const { sale, unit } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        const order = unit({ lines: [], adjustmentMinor: 100, totalMinor: 100 })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
      })

      const webCardMoneyUnconfirmed = "This refund goes back to the customer's payment method through Stripe; the till hands nothing back. Check the PaymentIntent's refunds in the Stripe Dashboard and the order's refunds in Medusa. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. If neither shows it, check whether the customer was paid another way, and work out what they are still owed before anyone pays them. Only if they are still owed all of it, refund it in Medusa Admin, then apply that refund: resume money-not-sent is refused for a Stripe payment the till did not take. If Stripe shows the refund but Medusa does not, do not refund it again in Medusa Admin; leave the refund parked and see medusapos/app#1491."

      it('OC4: a parked Stripe web refund names Stripe and refuses money-not-sent', async () => {
        fakeStripe.reset()
        const { sale, workflow, unit } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        await stripeWebPayment(sale.paymentId)
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        const order = unit({ totalMinor: 1190 })
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
        const parked = await commandRow(order.id)
        expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: {
          reason: 'money_unconfirmed', message: `money probe. ${webCardMoneyUnconfirmed}` } })
        await expect(resolve(order.id, 'resume', 'money-not-sent')).rejects.toThrow(new Error(`Refund ${parked.needs_admin_reason.refundId}: payment ${sale.paymentId} is a Stripe payment the till did not take, so the plugin cannot read its Stripe refunds. Check the PaymentIntent in the Stripe Dashboard and the order's refunds in Medusa: if Medusa shows the refund, use tally-ledger-resolve apply <medusaRefundId>; if neither shows it, check whether the customer was paid another way, and work out what they are still owed before anyone pays them. Only if they are still owed all of it, refund it in Medusa Admin, then apply that refund. Moved no money; it stays parked`))
        expect(await commandRow(order.id)).toEqual(parked)
        expect(fakeStripe.refunds()).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('OC4a: moving a started web refund from a closed session keeps its money unconfirmed', async () => {
        fakeStripe.reset()
        const { sale, workflow, unit } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        await stripeWebPayment(sale.paymentId)
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        const order = unit({ totalMinor: 1190 })
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
        const row = await knexOf()('tally_refund').where({ command_id: order.id }).first()
        await applied([command('register.session.transition', { sessionId: sale.sessionId, status: 'closed', at: closedAt, counted: { cash: 100 } })])
        await resolve(order.id, 'resume')
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: {
          reason: 'session_closed', message: `session_closed: refund ${row.id} did not finish before its register session closed; this run moved no money and no stock. Do not pay the customer yet: they may already have this money. Compare the payment provider's own records with the order's refunds in Medusa, check whether the customer was paid another way, and work out what they are still owed. If Medusa shows this refund, or they are still owed all of it, use tally-ledger-resolve move to take it to an open session. If a part of it is already recorded, move is refused: see medusapos/app#1494.` } })
        expect(fakeStripe.refunds()).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])

        const next = { sessionId: randomUUID(), registerId: sale.registerId }
        await applied([command('register.session.open', { ...next, openedAt, countedFloatMinor: 100 })])
        await resolve(order.id, 'move', next.sessionId)
        expect(await knexOf()('tally_refund').where({ id: row.id }).first('session_id')).toEqual({ session_id: next.sessionId })
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: {
          reason: 'money_unconfirmed', message: webCardMoneyUnconfirmed } })
        expect(fakeStripe.refunds()).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('OC4b: a refused second provider leaves a started web Stripe refund unconfirmed on resume', async () => {
        fakeStripe.reset()
        const { sale, workflow, unit } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        await stripeWebPayment(sale.paymentId)
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        const order = unit({ totalMinor: 1190 })
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
        const knex = knexOf(), payment = await knex('payment').where({ id: sale.paymentId }).first()
        await knex('payment').insert({ ...payment, id: randomUUID(), provider_id: 'pp_paypal_paypal', payment_session_id: randomUUID() })
        await resolve(order.id, 'resume')
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: {
          reason: 'money_unconfirmed', message: webCardMoneyUnconfirmed } })
        expect(fakeStripe.refunds()).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
      })

      it('OC5: an adjustment on top of a returned unit is refused as a credit line', async () => {
        const { sale, unit } = await fulfilledOrder(2, 2)
        await otherChannel(sale.orderId)
        const order = unit({ adjustmentMinor: 100, totalMinor: 1290 })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
      })

      it('OC6: an amount-only refund cannot use money owed for a parked item refund', async () => {
        const { sale, workflow, unit } = await fulfilledOrder(2, 2)
        await otherChannel(sale.orderId)
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        const first = unit({ totalMinor: 1190 })
        expect((await post([first])).data).toEqual(parkedRefund(first.id, 'money_unconfirmed'))
        const second = unit({ lines: [], adjustmentMinor: 1190, totalMinor: 1190 })
        expect((await post([second])).data.results).toEqual([{ id: second.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await knexOf()('order_credit_line').where({ order_id: sale.orderId })).toEqual([])
      })

      it('OC7: an amount-only Stripe web refund on the same channel is refused as a credit line', async () => {
        fakeStripe.reset()
        const { sale, unit } = await fulfilledOrder(1, 1)
        await stripeWebPayment(sale.paymentId)
        const order = unit({ lines: [], adjustmentMinor: 100, totalMinor: 100 })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state', data: { reason: 'credit_line' },
          message: 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.' } }])
        expect(fakeStripe.refunds()).toEqual([])
      })

      it('OC8: an Admin refund on a Stripe web payment can be baselined', async () => {
        fakeStripe.reset()
        const { sale } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        await stripeWebPayment(sale.paymentId)
        const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
        await refundPaymentWorkflow(container).run({ input: { payment_id: sale.paymentId, amount: 1, note: 'goodwill in Admin' } })
        const hand = await knexOf()('refund').where({ payment_id: sale.paymentId }).whereNull('deleted_at').first('id')
        await refundsScript('baseline', sale.orderId, hand.id, 'test', 'reason')
        expect((await container.resolve(Modules.ORDER).retrieveOrder(sale.orderId)).metadata?.tally_refund_baselines).toEqual([
          { refundId: hand.id, amountMinor: 100, at: expect.any(String), reason: 'test reason' }])
      })

      it('C3 removes a hand-made web Stripe baseline and applies the single refund', async () => {
        fakeStripe.reset()
        const { sale, workflow, unit } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        const pi = await stripeWebPayment(sale.paymentId), order = unit({ totalMinor: 1190 })
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
        const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
        await refundPaymentWorkflow(container).run({ input: { payment_id: sale.paymentId, amount: 11.9, note: 'by hand' } })
        const hand = await knexOf()('refund').where({ payment_id: sale.paymentId }).whereNull('deleted_at').first('id')
        await refundsScript('baseline', sale.orderId, hand.id, 'hand-made', 'test reason')
        await refundsScript('unbaseline', order.id, hand.id, 'Pat Lee', 'wrong', 'baseline')
        await resolve(order.id, 'apply', hand.id)
        expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
        expect(fakeStripe.refunds()).toEqual([expect.objectContaining({ payment_intent: pi, amount: 1190 })])
        expect(await medusaRefunds(sale.orderId)).toEqual([{ paymentId: sale.paymentId, amount: 11.9 }])
      })

      it('C9 U7 keeps an automatic web Stripe baseline even 15 seconds before the parked row', async () => {
        fakeStripe.reset()
        const { sale, workflow, unit } = await fulfilledOrder(2, 2), knex = knexOf()
        await otherChannel(sale.orderId)
        await stripeWebPayment(sale.paymentId)
        const { refundPaymentWorkflow } = require('@medusajs/medusa/core-flows')
        await refundPaymentWorkflow(container).run({ input: { payment_id: sale.paymentId, amount: 11.9, note: 'before the till' } })
        const hand = await knex('refund').where({ payment_id: sale.paymentId }).whereNull('deleted_at').first('id')
        jest.spyOn(workflow, 'moneyStep').mockRejectedValueOnce(new Error('money probe'))
        const order = unit({ totalMinor: 1190 })
        expect((await post([order])).data).toEqual(parkedRefund(order.id, 'money_unconfirmed'))
        const tally = () => knex('tally_refund').where({ command_id: order.id }).first()
        await knex('refund').where({ id: hand.id }).update({ created_at: new Date((await tally()).created_at.getTime() - 15_000) })
        const snapshot = async () => ({
          command: await commandRow(order.id), tally: await tally(), stripe: fakeStripe.refunds(),
          refunds: await knex('refund').where({ payment_id: sale.paymentId }).orderBy('id'),
          transactions: await knex('order_transaction').where({ order_id: sale.orderId }).orderBy('id'),
          summaries: await knex('order_summary').where({ order_id: sale.orderId }).orderBy('id'),
          metadata: (await knex('order').where({ id: sale.orderId }).first('metadata')).metadata,
        })
        const before = await snapshot()
        expect(before.metadata.tally_refund_baselines).toMatchObject([{ refundId: hand.id, amountMinor: 1190 }])
        await expect(refundsScript('unbaseline', order.id, hand.id, 'Pat', 'wrong baseline'))
          .rejects.toThrow(new Error(`Command ${order.id}, Medusa refund ${hand.id}: Automatic baseline before the first till refund of order ${sale.orderId}; leave it in place; nothing written`))
        expect(await snapshot()).toEqual(before)
      })

      it('OC9: an OXXO item refund is left to Medusa Admin without writing a refund or return', async () => {
        const { sale, unit } = await fulfilledOrder(1, 1)
        await otherChannel(sale.orderId)
        await otherProvider(sale.orderId, 'pp_stripe-oxxo_stripe')
        const order = unit({ totalMinor: 1190 })
        expect((await post([order])).data.results).toEqual([{ id: order.id, status: 'rejected', released: true, error: { code: 'order_state',
          message: "This sale was paid through pp_stripe-oxxo_stripe, which the till can't refund. Refund it in Medusa Admin.",
          data: { paymentProvider: 'pp_stripe-oxxo_stripe' } } }])
        expect(await knexOf()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
        expect(await medusaRefunds(sale.orderId)).toEqual([])
        expect(await returns(sale.orderId)).toEqual([])
      })
    })

    describe('web orders part-paid with store credit', () => {
      type Tax = 'incl' | 'excl'
      type Units = Partial<Record<'A' | 'B', number>>
      interface Web { orderId: string; paymentId: string; A: string; B: string; session: { sessionId: string; registerId: string } }
      const open = { openStoreCreditMinor: 1000, openPaymentMinor: 0 }
      const admin = async (url: string, body: Row = {}) => {
        const response = await api.post(`/admin/${url}`, body, { headers })
        expect(response.status).toBe(200)
        return response.data as Row
      }

      /** A storefront order of 2 × A (10.00) and 1 × B (5.00), 19 %, with this much store credit; its payment is captured and its goods handed over. */
      async function sold(tax: Tax, creditMajor = 10): Promise<Web> {
        const { createCartCreditLinesWorkflow } = require('@medusajs/medusa/core-flows')
        for (const [attribute, value] of tax === 'incl' ? [['currency_code', 'eur'], ['region_id', data.regionId]] : []) {
          const { data: { price_preferences: [found] } } = await api.get(`/admin/price-preferences?attribute=${attribute}&value=${value}`, { headers })
          await (found ? admin(`price-preferences/${found.id}`, { is_tax_inclusive: true }) : admin('price-preferences', { attribute, value, is_tax_inclusive: true }))
        }
        const { api_key: key } = await admin('api-keys', { title: 'Storefront', type: 'publishable' })
        await admin(`api-keys/${key.id}/sales-channels`, { add: [data.channelId] })
        const store = { headers: { 'x-publishable-api-key': key.token } }
        const { data: { cart } } = await api.post('/store/carts', { region_id: data.regionId, email: `web-${randomUUID()}@example.com`,
          items: [{ variant_id: data.variantA, quantity: 2 }, { variant_id: data.variantB, quantity: 1 }],
          shipping_address: { first_name: 'Web', last_name: 'Order', address_1: 'Alexanderplatz 3', city: 'Berlin', postal_code: '10178', country_code: 'de' } }, store)
        await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: data.berlinShippingOptionId }, store)
        if (creditMajor) await createCartCreditLinesWorkflow(container).run({ input: [{ cart_id: cart.id, amount: creditMajor, reference: 'store-credit', reference_id: 'sc_test' }] })
        const { data: { payment_collection: collection } } = await api.post('/store/payment-collections', { cart_id: cart.id }, store)
        await api.post(`/store/payment-collections/${collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, store)
        const { data: completed } = await api.post(`/store/carts/${cart.id}/complete`, {}, store)
        expect(completed.type).toBe('order')
        const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['items.id', 'items.variant_id', 'payment_collections.payments.id', 'payment_collections.payments.amount'], filters: { id: completed.order.id } }) as unknown as Rows
        const [payment] = order.payment_collections[0].payments
        expect(Number(payment.amount)).toBe((tax === 'incl' ? 25 : 29.75) - creditMajor)
        await admin(`payments/${payment.id}/capture`)
        const lineOf = (variantId: string) => order.items.find((item: Row) => item.variant_id === variantId).id as string
        const web = { orderId: order.id as string, paymentId: payment.id as string, A: lineOf(data.variantA), B: lineOf(data.variantB),
          session: { sessionId: randomUUID(), registerId: randomUUID() } }
        await admin(`orders/${web.orderId}/fulfillments`, { location_id: data.berlinId, items: [{ id: web.A, quantity: 2 }, { id: web.B, quantity: 1 }] })
        await applied([command('register.session.open', { ...web.session, openedAt, countedFloatMinor: 100 })])
        return web
      }
      const itemsOf = (web: Web, units: Units) => (Object.entries(units) as ['A' | 'B', number][]).map(([name, quantity]) => ({ id: web[name], quantity }))
      async function requestInAdmin(web: Web, units: Units) {
        const { return: { id } } = await admin('returns', { order_id: web.orderId, location_id: data.berlinId })
        await admin(`returns/${id}/request-items`, { items: itemsOf(web, units) })
        await admin(`returns/${id}/request`)
        return id as string
      }
      async function returnInAdmin(web: Web, units: Units) {
        const id = await requestInAdmin(web, units)
        await admin(`returns/${id}/receive`)
        await admin(`returns/${id}/receive-items`, { items: itemsOf(web, units) })
        await admin(`returns/${id}/receive/confirm`)
        return id
      }
      function back(web: Web, units: Units, totalMinor: number, fields: Record<string, unknown> = open) {
        const { type, payload } = refund({ orderId: web.orderId, lineId: web.A, ...web.session } as never, {
          lines: itemsOf(web, units).map(({ id, quantity }) => ({ orderLineId: id, quantity, restock: true })), totalMinor, ...fields })
        return command(type, payload, 2)
      }
      const rejected = (id: string, error: Row) => ({ id, status: 'rejected', released: true, error: { message: expect.any(String), ...error } })
      const money = async (web: Web) => (await medusaRefunds(web.orderId)).map(entry => entry.amount)
      /** Amounts of the order's credit lines as the order stands now. */
      const creditLines = async (web: Web) => (await knexOf()('order_credit_line as c').join('order as o', { 'o.id': 'c.order_id', 'o.version': 'c.version' })
        .where('c.order_id', web.orderId).whereNull('c.deleted_at').select('c.amount')).map(row => Number(row.amount))
      async function untouched(web: Web, refunds: number[] = []) {
        expect(await money(web)).toEqual(refunds)
        expect(await knexOf()('tally_refund').where({ order_id: web.orderId })).toEqual([])
        expect(await creditLines(web)).toEqual([10])
      }
      /** Asks for the quote without knowing any figure, sends exactly what it answers, and checks the money moved. */
      async function refundsExactly(web: Web, units: Units, totalMinor: number, earlier: number[] = []) {
        const asked = back(web, units, 0, { openStoreCreditMinor: 0, openPaymentMinor: 0 })
        const { data: quoted } = await quote(asked.payload)
        expect(quoted).toMatchObject({ ok: true, totalMinor, ...open })
        expect(quoted.lines.reduce((sum: number, line: Row) => sum + line.netMinor + line.taxMinor, 0)).toBe(totalMinor)
        const item = back(web, units, totalMinor)
        const [result] = await applied([item])
        expect(result.refund).toMatchObject({ totalMinor, byMethod: {}, ownPaymentMinor: totalMinor })
        expect((await money(web)).sort((a, b) => a - b)).toEqual([...earlier, totalMinor / 100].sort((a, b) => a - b))
        expect(await creditLines(web)).toEqual([10])
        return { item, result }
      }

      it.each([['incl', 1500], ['excl', 1975]] as const)('rows 1, 2 and I: everything back (%s tax) pays exactly the card money left, once', async (tax, totalMinor) => {
        const web = await sold(tax), stock = await stockA()
        const { item, result } = await refundsExactly(web, { A: 2, B: 1 }, totalMinor)
        const payment = await knexOf()('payment').where({ id: web.paymentId }).first('amount')
        expect(await money(web)).toEqual([Number(payment.amount)])
        expect(await stockA()).toBe(stock + 2)
        expect((await post([item])).data.results).toEqual([{ ...result, status: 'duplicate' }])
        expect(await money(web)).toEqual([totalMinor / 100])
      })

      it('rows 1b and F1 to F3: a cent too much, and the open figures missing or wrong, pay nothing', async () => {
        const web = await sold('incl'), all = { A: 2, B: 1 }
        const over = back(web, all, 1501)
        expect((await post([over])).data.results).toEqual([rejected(over.id, { code: 'amount_mismatch', data: { expectedMinor: 1501, serverMinor: 1500, ...open } })])

        const message = "After this refund 10.00 stays open as store credit. Settle that in Medusa Admin. This till can't show the amount yet: update the app, then refund again."
        const error = { code: 'order_state', message, data: { state: 'store_credit_open', ...open } }
        const old = { ...back(web, all, 1500, {}), version: 1 }, one = back(web, all, 1500, { openStoreCreditMinor: 1000 })
        expect((await post([old, one])).data.results).toEqual([rejected(old.id, error), rejected(one.id, error)])
        expect((await quote(old.payload)).data).toMatchObject({ ok: false, ...error })

        const wrong = back(web, all, 1500, { openStoreCreditMinor: 999, openPaymentMinor: 0 })
        expect((await post([wrong])).data.results).toEqual([rejected(wrong.id, { code: 'amount_mismatch', data: { expectedMinor: 1500, serverMinor: 1500, ...open } })])
        expect((await quote(wrong.payload)).data).toMatchObject({ ok: true, totalMinor: 1500, ...open })
        await untouched(web)
        expect(await returns(web.orderId)).toEqual([])
        await applied([back(web, all, 1500)])
        expect(await money(web)).toEqual([15])
      })

      it.each([['incl', 1500], ['excl', 1975]] as const)('row 5: B received in Medusa Admin without money, then 2 × A (%s tax)', async (tax, totalMinor) => {
        const web = await sold(tax)
        await returnInAdmin(web, { B: 1 })
        await refundsExactly(web, { A: 2 }, totalMinor)
      })

      it.each([['incl', 5, 1000], ['excl', 5.95, 1380]] as const)('row 6: B received and refunded in Medusa Admin, then 2 × A (%s tax)', async (tax, paid, totalMinor) => {
        const web = await sold(tax)
        await returnInAdmin(web, { B: 1 })
        await admin(`payments/${web.paymentId}/refund`, { amount: paid })
        await refundsExactly(web, { A: 2 }, totalMinor, [paid])
      })

      it.each([['unpaid', 0, 785], ['refunded', 5.95, 190]] as const)('row 7: B received in Medusa Admin and %s, one A refunded at the till, then the last A', async (_state, paid, totalMinor) => {
        const web = await sold('excl')
        await returnInAdmin(web, { B: 1 })
        if (paid) await admin(`payments/${web.paymentId}/refund`, { amount: paid })
        // The till refuses a part refund of such an order, so the earlier one is priced here.
        const pricing = require(`${built}/workflows/tally-order-refund/price`) as typeof import('../../src/workflows/tally-order-refund/price')
        jest.spyOn(pricing, 'priceRefund').mockReturnValueOnce({ ok: true, totalMinor: 1190,
          lines: [{ orderLineId: web.A, quantity: 1, restock: true, netMinor: 1000, taxMinor: 190 }] })
        await applied([back(web, { A: 1 }, 1190)])
        await refundsExactly(web, { A: 1 }, totalMinor, [...(paid ? [paid] : []), 11.9])
      })

      it('row 8: only some of the items are refused, and B returned in Medusa Admin does not stand for an A', async () => {
        const web = await sold('incl')
        const error = { code: 'order_state', data: { state: 'store_credit' },
          message: 'This order was partly paid with store credit. The till can refund it once everything left on it comes back. Refund part of it in Medusa Admin.' }
        for (const units of [{ A: 2 }, { B: 1 }, { A: 1, B: 1 }]) {
          const some = back(web, units, 1000)
          expect((await quote(some.payload)).data).toMatchObject({ ok: false, ...error })
          expect((await post([some])).data.results).toEqual([rejected(some.id, error)])
        }
        await returnInAdmin(web, { B: 1 })
        const one = back(web, { A: 1 }, 1000)
        expect((await post([one])).data.results).toEqual([rejected(one.id, error)])
        await untouched(web)
      })

      it('row 21: a return only requested in Medusa Admin is refused until it is received', async () => {
        const web = await sold('incl')
        const id = await requestInAdmin(web, { B: 1 })
        const item = back(web, { A: 2 }, 1500)
        expect((await post([item])).data.results).toEqual([rejected(item.id, { code: 'order_state', data: { reason: 'return_requested' } })])
        await untouched(web)
        await admin(`returns/${id}/cancel`)
        await refundsExactly(web, { A: 2, B: 1 }, 1500)
      })

      it('row 25: everything back in Medusa Admin: an amount without items pays the card money left, with both figures right', async () => {
        const web = await sold('incl')
        await returnInAdmin(web, { A: 2, B: 1 })
        const without = back(web, {}, 1500, { adjustmentMinor: 1500 })
        expect((await post([without])).data.results).toEqual([rejected(without.id, { code: 'order_state', data: { state: 'store_credit_open', ...open } })])
        await untouched(web)
        const item = back(web, {}, 1500, { adjustmentMinor: 1500, ...open })
        expect((await quote(item.payload)).data).toMatchObject({ ok: true, totalMinor: 1500, ...open, lines: [] })
        await applied([item])
        expect(await money(web)).toEqual([15])
        expect(await creditLines(web)).toEqual([10])
      })

      it('an order without store credit answers no open figure, and refuses one above 0', async () => {
        const web = await sold('incl', 0)
        const { data: quoted } = await quote(back(web, { A: 1 }, 1000, {}).payload)
        expect(quoted).toMatchObject({ ok: true, totalMinor: 1000 })
        expect(Object.keys(quoted).filter(key => key.startsWith('open'))).toEqual([])
        const named = back(web, { A: 1 }, 1000)
        expect((await post([named])).data.results).toEqual([rejected(named.id, { code: 'order_state', data: { state: 'no_store_credit' } })])
        expect(await money(web)).toEqual([])
        await applied([back(web, { A: 1 }, 1000, {})])
        expect(await money(web)).toEqual([10])
      })

      it('a stopped refund whose goods came back in Medusa Admin names what is owed without the open store credit, and resume pays it', async () => {
        const web = await sold('incl')
        const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
        jest.spyOn(workflow, 'findOwnOpenReturn').mockRejectedValueOnce(new Error('lookup probe'))
        const item = back(web, { A: 2, B: 1 }, 1500)
        expect((await post([item])).data).toEqual(parkedRefund(item.id, 'admin_check'))
        const id = await returnInAdmin(web, { A: 2, B: 1 })
        await resolve(item.id, 'resume')
        expect(await commandRow(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'goods_returned' } })
        const log = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
        await resolve(item.id, 'return', id, 'same')
        expect(log.mock.calls.flat().join('\n')).toContain('Medusa shows 15.00 owed on this order, without the 10.00 that stays open as store credit. Resume pays 15.00.')
        expect(await money(web)).toEqual([])
        await resolve(item.id, 'resume')
        expect(await commandRow(item.id)).toMatchObject({ status: 'applied' })
        expect(await money(web)).toEqual([15])
        expect(await creditLines(web)).toEqual([10])
      })
    })

    it('I8: a closure after a cash refund counts it: periodRefundsTotalMinor and expected cash', async () => {
      const till = await tillSale(true)
      expect((await post([refund(till)])).data.results[0]).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 1000 } } })
      const figures = await loadSessionFigures(container, till.sessionId)
      expect(figures).toMatchObject({ expected: { cash: 100 }, refundsTotalMinor: 1000 })
      const submission = command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId,
        registerId: till.registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 100 }, counted: { cash: 100 },
        periodSalesTotalMinor: 1000, periodRefundsTotalMinor: figures!.refundsTotalMinor, perpetualSalesTotalMinor: 1000,
        perpetualRefundsTotalMinor: 1000, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0',
        orderIds: [till.sale.payload.clientOrderId], movementIds: [] })
      const results = await applied([command('register.session.transition', { sessionId: till.sessionId, status: 'closed',
        at: closedAt, counted: { cash: 100 } }), submission])
      expect(results[1].register.closure).toMatchObject({ expected: { cash: 100 } })
      expect(results[1].register.counters).toMatchObject({ perpetualRefundsTotalMinor: 1000 })
      expect(submission.payload.periodRefundsTotalMinor).toBe(1000)
    })

    it("I8: a refund made in another register's session counts there, not in the sale's session", async () => {
      const till = await tillSale(true)
      const other = { sessionId: randomUUID(), registerId: randomUUID() }
      await applied([command('register.session.open', { ...other, openedAt, countedFloatMinor: 2000 })])
      expect((await post([refund(till, other)])).data.results[0]).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 1000 } } })
      expect(await loadSessionFigures(container, till.sessionId)).toEqual({ expected: { cash: 1100 }, salesCount: 1 })
      expect(await loadSessionFigures(container, other.sessionId)).toEqual({ expected: { cash: 1000 }, salesCount: 0,
        refundsTotalMinor: 1000 })
    })

    describe('refunds named at the close', () => {
      const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      type Drawer = { sessionId: string; registerId: string; clientOrderId?: string }
      type Fields = Partial<RegisterClosureSubmitV7Payload>

      async function emptyDrawer() {
        const drawer = { sessionId: randomUUID(), registerId: randomUUID() }
        await applied([command('register.session.open', { ...drawer, openedAt, countedFloatMinor: 10000 })])
        return drawer
      }

      async function refundedSale(externalMinor = 0) {
        const drawer = await twoOfA(2, 0, 10000, externalMinor)
        const order = unitsOf(drawer, 1, 800)
        order.payload.adjustmentMinor = -200
        const [result] = await applied([order])
        expect(result.refund.byMethod).toEqual(externalMinor ? { external: externalMinor, cash: 800 - externalMinor } : { cash: 800 })
        return { drawer, id: order.payload.clientRefundId }
      }

      const transition = (drawer: Drawer, counted: Record<string, number>) =>
        command('register.session.transition', { sessionId: drawer.sessionId, status: 'closed', at: closedAt, counted })
      const submit = (drawer: Drawer, counted: Record<string, number>, fields: Fields, version = 7) =>
        command('register.closure.submit', { closureId: randomUUID(), sessionId: drawer.sessionId, registerId: drawer.registerId,
          number: 1, openedAt, closedAt, tillExpected: counted, counted, periodSalesTotalMinor: drawer.clientOrderId ? 2000 : 0,
          perpetualSalesTotalMinor: drawer.clientOrderId ? 2000 : 0, periodRefundsTotalMinor: 0, perpetualRefundsTotalMinor: 0,
          unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: drawer.clientOrderId ? [drawer.clientOrderId] : [],
          movementIds: [], ...fields }, version)
      async function file(submission: ReturnType<typeof submit>) {
        const [{ register }] = await applied([submission])
        const row = await pg()('tally_register_closure').where({ id: submission.payload.closureId }).first()
        expect(register.closure).toMatchObject({ expected: row.expected, variance: row.variance, approvalVerified: false })
        return row
      }
      async function close(drawer: Drawer, counted: Record<string, number>, fields: Fields, version = 7) {
        await applied([transition(drawer, counted)])
        return file(submit(drawer, counted, fields, version))
      }

      it('R1: the first drawer counts its named refund once', async () => {
        const { drawer, id } = await refundedSale()
        expect(await close(drawer, { cash: 11200 }, { refundIds: [id, id] })).toMatchObject({
          refund_ids: [id], expected: { cash: 11200 }, variance: { cash: 0 } })
        expect((await close(await emptyDrawer(), { cash: 10000 }, { refundIds: [] })).expected).toEqual({ cash: 10000 })
      })

      it('R2: the next drawer pays the refund, and the original period keeps its total', async () => {
        const { drawer, id } = await refundedSale()
        const first = await close(drawer, { cash: 12000 }, { refundIds: [] })
        const second = await close(await emptyDrawer(), { cash: 9200 }, {
          refundIds: [id], periodRefundsTotalMinor: 800, perpetualRefundsTotalMinor: 800 })
        expect([first.refund_ids, second.refund_ids]).toEqual([[], [id]])
        expect([first.expected, second.expected]).toEqual([{ cash: 12000 }, { cash: 9200 }])
        expect([first.variance, second.variance]).toEqual([{ cash: 0 }, { cash: 0 }])
        expect([first, second].map(row => Number(row.period_refunds_total_minor))).toEqual([800, 0])
        expect([first, second].map(row => Number(row.perpetual_refunds_total_minor))).toEqual([800, 0])
        const read = await api.get(`/tally/v1/registers/${drawer.registerId}`, { headers })
        expect(read.data.session).toMatchObject({ id: drawer.sessionId, expected: { cash: 12000 } })
      })

      it('R3: older tills use their own session and store null for the list', async () => {
        const { drawer } = await refundedSale()
        expect(await close(drawer, { cash: 11200 }, {}, 5)).toMatchObject({ expected: { cash: 11200 }, refund_ids: null })
        expect(await close(await emptyDrawer(), { cash: 10000 }, {}, 5)).toMatchObject({ expected: { cash: 10000 }, refund_ids: null })
      })

      it('R4: an empty list leaves an applied session refund out of expected', async () => {
        const { drawer } = await refundedSale()
        expect((await loadSessionFigures(container, drawer.sessionId))?.expected).toEqual({ cash: 11200 })
        expect(await close(drawer, { cash: 12000 }, { refundIds: [] })).toMatchObject({ expected: { cash: 12000 }, refund_ids: [] })
      })

      it('R5: a second claim cannot store or count the same refund', async () => {
        const { drawer, id } = await refundedSale()
        const first = await close(await emptyDrawer(), { cash: 9200 }, { refundIds: [id] })
        const second = await close(drawer, { cash: 12000 }, { refundIds: [id] })
        expect([first.refund_ids, second.refund_ids]).toEqual([[id], []])
        expect([first.expected, second.expected]).toEqual([{ cash: 9200 }, { cash: 12000 }])
      })

      it('R5: a later close without a list skips a refund another drawer claimed', async () => {
        const { drawer, id } = await refundedSale()
        await close(await emptyDrawer(), { cash: 9200 }, { refundIds: [id] })
        expect((await loadSessionFigures(container, drawer.sessionId))?.expected).toEqual({ cash: 11200 })
        const second = await close(drawer, { cash: 12000 }, {})
        expect(second).toMatchObject({ expected: { cash: 12000 }, refund_ids: null })
        expect(Number(second.period_refunds_total_minor)).toBe(800)
      })

      it('R5: simultaneous closes on different registers store and count exactly one claim', async () => {
        const { id } = await refundedSale()
        const drawers = [await emptyDrawer(), await emptyDrawer()]
        const counted = { cash: 9600 } // Within the approval threshold whichever drawer wins.
        await applied(drawers.map(drawer => transition(drawer, counted)))
        const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
        const figuresInput = service.figuresInput.bind(service)
        const locked: boolean[] = []
        jest.spyOn(service, 'figuresInput').mockImplementation(async (...args) => {
          const input = await figuresInput(...args)
          if (input && !input.closure) {
            const { rows } = await pg().raw("select pg_try_advisory_xact_lock(hashtext('tally_register_closure.held_payments')) as available")
            locked.push(!rows[0].available)
          }
          return input
        })
        const rows = await Promise.all(drawers.map(drawer => file(submit(drawer, counted, { refundIds: [id] }))))
        expect(locked).toEqual([true, true])
        expect(rows.map(row => [row.refund_ids, row.expected, row.variance])).toEqual(expect.arrayContaining([
          [[id], { cash: 9200 }, { cash: 400 }], [[], { cash: 10000 }, { cash: -400 }],
        ]))
      })

      it('R6: unknown and needs_admin ids are stored and deduct nothing', async () => {
        const { till, row } = await parkedReceived(false)
        expect(row.status).toBe('needs_admin')
        const refundIds = [randomUUID(), row.client_refund_id]
        const closed = await close({ ...till, clientOrderId: till.sale.payload.clientOrderId }, { cash: 1100 }, {
          refundIds, periodSalesTotalMinor: 1000, perpetualSalesTotalMinor: 1000 })
        expect(closed).toMatchObject({ expected: { cash: 1100 }, refund_ids: refundIds })
        expect(Number(closed.period_refunds_total_minor)).toBe(0)
      })

      it('R7: a split uses the stored amount for each method despite a different till figure', async () => {
        const { drawer, id } = await refundedSale(500)
        const closed = await close(drawer, { cash: 11200, external: 0 }, {
          refundIds: [id], tillExpected: { cash: 11400, external: 400 }, periodRefundsTotalMinor: 200 })
        expect(closed.expected).toEqual({ cash: 11200, external: 0 })
        expect(closed.variance).toEqual({ cash: 0, external: 0 })
        expect(Number(closed.period_refunds_total_minor)).toBe(800)
      })

      it('R8: the part returned to the store’s own payment lowers no till method', async () => {
        const { drawer, id } = await refundedSale()
        // Of the 800 refunded, only 300 went through the till.
        await pg()('tally_refund').where({ client_refund_id: id }).update({ by_method: { cash: 300 } })
        const closed = await close(drawer, { cash: 11700 }, { refundIds: [id] })
        expect(closed.expected).toEqual({ cash: 11700 })
        expect(Number(closed.period_refunds_total_minor)).toBe(300)
      })

      it('R9: with a missing sale the gate uses the till’s expected', async () => {
        const { drawer, id } = await refundedSale()
        const closed = await close(drawer, { cash: 13200 }, { refundIds: [id], unsyncedCount: 1, unsyncedTotalMinor: 2000,
          orderIds: [drawer.clientOrderId, randomUUID()] })
        expect(closed).toMatchObject({ expected: { cash: 13200 }, variance: { cash: 0 }, refund_ids: [id] })
      })

      it('R10: one close adds its held payment and deducts its named refund', async () => {
        const { drawer, id } = await refundedSale()
        const heldPayments = [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 }]
        const closed = await close(drawer, { cash: 11800 }, { heldPayments, refundIds: [id] })
        expect(closed).toMatchObject({ expected: { cash: 11800 }, variance: { cash: 0 }, held_payments: heldPayments, refund_ids: [id] })
      })
    })

    describe("C544: a closure stores the server's period refunds and keeps the till's when they differ", () => {
      const knex = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      type Till = Awaited<ReturnType<typeof tillSale>>
      // The register's refunds counter starts at 5000, and the till's perpetual refunds are 5000 plus its period figure.
      const submit = (till: Till, refundsMinor: number, cash = 1100, extra: Record<string, unknown> = {}, version = 3) =>
        command('register.closure.submit', { closureId: randomUUID(), sessionId: till.sessionId, registerId: till.registerId,
          number: 1, openedAt, closedAt, tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 1000,
          periodRefundsTotalMinor: refundsMinor, perpetualSalesTotalMinor: 1000, perpetualRefundsTotalMinor: 5000 + refundsMinor,
          unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [till.sale.payload.clientOrderId],
          movementIds: [], ...extra }, version)
      const closureRow = (id: string) => knex()('tally_register_closure').where({ id }).first()
      const registerRow = (id: string) => knex()('tally_register').where({ id }).first()
      async function close(till: Till, submission: ReturnType<typeof submit>, cash = 1100) {
        const [, { register }] = await applied([command('register.session.transition', { sessionId: till.sessionId,
          status: 'closed', at: closedAt, counted: { cash } }), submission])
        const row = await closureRow(submission.payload.closureId)
        return { register, row, stored: { period: Number(row.period_refunds_total_minor), perpetual: Number(row.perpetual_refunds_total_minor),
          till: row.till_period_refunds_total_minor === null ? null : Number(row.till_period_refunds_total_minor),
          register: Number((await registerRow(till.registerId)).perpetual_refunds_total_minor) } }
      }
      async function sale(registerId?: string) {
        const till = await tillSale(true, undefined, registerId)
        if (!registerId) expect(await knex()('tally_register').where({ id: till.registerId }).update({ perpetual_refunds_total_minor: 5000 })).toBe(1)
        return till
      }
      async function refunded(registerId?: string) {
        const till = await sale(registerId)
        expect((await post([refund(till)])).data.results[0]).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 1000 } } })
        return till
      }

      it.each([0, 1000])('C544-equal: till and server both %d: stored as sent, no till column, no refunds', async minor => {
        const till = minor ? await refunded() : await sale()
        const { register, stored } = await close(till, submit(till, minor, 1100 - minor), 1100 - minor)
        expect(stored).toEqual({ period: minor, perpetual: 5000 + minor, till: null, register: 5000 + minor })
        expect(register.closure).not.toHaveProperty('refunds')
      })

      it('C544-till-over: till 1000, server 0: stores 0, keeps 1000, shifts perpetual down, warns', async () => {
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        const till = await sale()
        const { register, stored } = await close(till, submit(till, 1000))
        expect(stored).toEqual({ period: 0, perpetual: 5000, till: 1000, register: 5000 })
        expect(register.closure.refunds).toEqual({ tillMinor: 1000, serverMinor: 0 })
        expect(register.counters.perpetualRefundsTotalMinor).toBe(5000)
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${till.sessionId}.*refunds 1000 .*server's 0`)))
      })

      it('C544-till-under: a refund applied in the session, till sends 0: stores 1000, keeps 0, shifts perpetual up', async () => {
        const till = await refunded()
        const { register, stored } = await close(till, submit(till, 0, 100), 100)
        expect(stored).toEqual({ period: 1000, perpetual: 6000, till: 0, register: 6000 })
        expect(register.closure.refunds).toEqual({ tillMinor: 0, serverMinor: 1000 })
      })

      it.each([
        ['C544-unsynced', 3, (till: Till) => ({ unsyncedCount: 1, unsyncedTotalMinor: 500, orderIds: [till.sale.payload.clientOrderId, randomUUID()] })],
        ['C544-v2', 2, () => ({})],
        ['C544-unsynced-base', 3, (till: Till) => ({ unsyncedCount: 1, unsyncedTotalMinor: 500, perpetualRefundsTotalMinor: 7000,
          orderIds: [till.sale.payload.clientOrderId, randomUUID()] })],
      ] as const)("%s: the till's figures are stored as sent", async (_tag, version, extra) => {
        const till = await sale()
        const { register, stored } = await close(till, submit(till, 1000, 1100, extra(till), version))
        const perpetual = 'perpetualRefundsTotalMinor' in extra(till) ? 7000 : 6000
        expect(stored).toEqual({ period: 1000, perpetual, till: null, register: perpetual })
        expect(register.closure).not.toHaveProperty('refunds')
      })

      it('C544-unsynced-claim: an unsynced claim the server disproves stores the server\'s figure, as till-over', async () => {
        const till = await sale()
        const { register, stored } = await close(till, submit(till, 1000, 1100, { unsyncedCount: 1, unsyncedTotalMinor: 500 }))
        expect(stored).toEqual({ period: 0, perpetual: 5000, till: 1000, register: 5000 })
        expect(register.closure.refunds).toEqual({ tillMinor: 1000, serverMinor: 0 })
      })

      it('C544-chain: after a till-over closure the till keeps its high base, and the next closure stays on the counter', async () => {
        const first = await sale()
        const one = await close(first, submit(first, 1000))
        expect(one.stored).toEqual({ period: 0, perpetual: 5000, till: 1000, register: 5000 })
        const second = await sale(first.registerId)
        const two = await close(second, submit(second, 0, 1100, { number: 2, perpetualRefundsTotalMinor: 6000 }))
        expect(two.stored).toEqual({ period: 0, perpetual: 5000, till: null, register: 5000 })
        expect(two.stored.perpetual - one.stored.perpetual).toBe(two.stored.period)
      })

      it('C544-race: two closures of one register queued on its lock each store the counter at insert plus their period', async () => {
        const transition = (till: Till) => applied([command('register.session.transition', { sessionId: till.sessionId,
          status: 'closed', at: closedAt, counted: { cash: 100 } })])
        const first = await refunded()
        await transition(first)
        const second = await refunded(first.registerId)
        await transition(second)
        const waiting = async (n: number) => {
          for (let i = 0; i < 200; i++) {
            const { rows: [{ count }] } = await knex().raw(`select count(*)::int as count from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`)
            if (count >= n) return
            await new Promise(resolve => setTimeout(resolve, 50))
          }
          throw new Error(`fewer than ${n} commands wait on the register lock`)
        }
        // Hold the register row so both closures pass their gates first and then queue on its lock in order.
        const hold = await knex().transaction()
        const submissions = [submit(first, 1000, 100), submit(second, 1000, 100, { number: 2, perpetualRefundsTotalMinor: 7000 })]
        let responses: Promise<Awaited<ReturnType<typeof post>>>[]
        try {
          await hold('tally_register').where({ id: first.registerId }).forUpdate().first()
          responses = [post([submissions[0]])]
          await waiting(1)
          responses.push(post([submissions[1]]))
          await waiting(2)
        } finally { await hold.commit() }
        expect((await Promise.all(responses)).map(response => response.data.results[0].status)).toEqual(['applied', 'applied'])
        const rows = await Promise.all(submissions.map(submission => closureRow(submission.payload.closureId)))
        expect(rows.map(row => [Number(row.period_refunds_total_minor), Number(row.perpetual_refunds_total_minor)]))
          .toEqual([[1000, 6000], [1000, 7000]])
        expect(Number((await registerRow(first.registerId)).perpetual_refunds_total_minor)).toBe(7000)
      })

      it.each([
        ['C544-resend', false, 1000, 1100, { period: 0, perpetual: 5000, till: 1000, register: 5000 }],
        ['C544-resend-under', true, 0, 100, { period: 1000, perpetual: 6000, till: 0, register: 6000 }],
      ] as const)('%s: a resend returns the same refunds and changes neither the closure nor the register', async (_tag, refund, minor, cash, expected) => {
        const till = refund ? await refunded() : await sale()
        const submission = submit(till, minor, cash)
        const { register, row, stored } = await close(till, submission, cash)
        expect(stored).toEqual(expected)
        const counters = await registerRow(till.registerId)
        const [resent] = await applied([{ ...submission, id: randomUUID() }])
        expect(resent.register.closure).toEqual(register.closure)
        expect((await post([submission])).data.results[0]).toMatchObject({ status: 'duplicate', register: { closure: register.closure } })
        expect(await closureRow(submission.payload.closureId)).toEqual(row)
        expect(await registerRow(till.registerId)).toEqual(counters)
      })

      it("C544-history: closure history reads both figures, and leaves the till's out when it is null", async () => {
        const over = await sale(), equal = await sale()
        await close(over, submit(over, 1000))
        await close(equal, submit(equal, 0))
        const read = async (till: Till) => (await api.get(`/tally/v1/registers/${till.registerId}/closures`, { headers })).data.closures[0]
        expect(await read(over)).toMatchObject({ periodRefundsTotalMinor: 0, tillPeriodRefundsTotalMinor: 1000 })
        const plain = await read(equal)
        expect(plain.periodRefundsTotalMinor).toBe(0)
        expect(plain).not.toHaveProperty('tillPeriodRefundsTotalMinor')
      })

      it('C544-migration: down then up on a database holding a closure keeps the row and brings the column back null', async () => {
        const till = await sale()
        const submission = submit(till, 0)
        await close(till, submission)
        const before = await closureRow(submission.payload.closureId)
        const migration = new Migration20261124120000(undefined as never, undefined as never)
        const columns = async () => Object.keys(await knex()('tally_register_closure').columnInfo())
        const run = async (step: 'up' | 'down') => {
          migration.reset()
          await migration[step]()
          for (const sql of migration.getQueries()) await knex().raw(sql as string)
        }
        try {
          await run('down')
          expect(await columns()).not.toContain('till_period_refunds_total_minor')
          const { till_period_refunds_total_minor: _dropped, ...rest } = before
          expect(await closureRow(submission.payload.closureId)).toEqual(rest)
          await run('up')
          expect(await columns()).toContain('till_period_refunds_total_minor')
          expect(await closureRow(submission.payload.closureId)).toEqual({ ...before, till_period_refunds_total_minor: null })
        } finally {
          if (!(await columns()).includes('till_period_refunds_total_minor')) await run('up')
        }
      })
    })
  },
})
