import { randomUUID } from 'node:crypto'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { refundPaymentWorkflow } from '@medusajs/medusa/core-flows'
import type { MedusaSuiteOptions } from '@medusajs/test-utils'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

const openedAt = '2026-01-01T08:00:00.000Z'
const built = '../../.medusa/server/src'

export function expectNoAmountToPay(message: string) {
  expect(message).not.toMatch(/\d+[.,]\d\d/)
  expect(message).not.toMatch(/refund it in Medusa Admin|refund only|still to pay/i)
}

export function moneyNotSentHarness({ api, getContainer }: Pick<MedusaSuiteOptions, 'api' | 'getContainer'>) {
  let container: MedusaContainer, data: Awaited<ReturnType<typeof seed>>, headers: Record<string, string>, restoreFetch: () => void
  beforeAll(() => { restoreFetch = installFakeStripeFetch() })
  afterAll(() => restoreFetch())
  beforeEach(async () => {
    fakeStripe.reset()
    fakeStripe.addReader('tmr_A', { location: 'tml_test' })
    fakeStripe.addReader('tmr_B', { location: 'tml_test' })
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
  afterEach(() => jest.restoreAllMocks())

  const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const command = (type: string, payload: Record<string, unknown>, version = 1) => ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 })
  const send = async (item: ReturnType<typeof command>) => (await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })).data
  const result = async (item: ReturnType<typeof command>) => (await send(item)).results[0]
  const row = (id: string) => db()('tally_refund').where({ command_id: id }).first()
  const ledger = (id: string) => db()('tally_command').where({ id }).first()
  const resolve = (id: string, ...args: string[]) => require(`${built}/scripts/tally-ledger-resolve`).default({ container, args: [id, ...args] })
  const baseline = (orderId: string, refundId: string, ...flags: string[]) => require(`${built}/scripts/tally-refunds`).default({ container, args: ['baseline', orderId, refundId, ...flags, 'test reason'] })
  const applyStripe = (id: string) => (require(`${built}/workflows/tally-order-refund/apply-stripe`) as typeof import('../../src/workflows/tally-order-refund/apply-stripe')).applyStripe(container, id)

  async function open() {
    const sessionId = randomUUID(), registerId = randomUUID()
    expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
    return { sessionId, registerId }
  }

  async function sell(quantity = 3, unitPriceMinor = 400, cardMinor = quantity * unitPriceMinor, secondCardMinor = 0) {
    const { sessionId, registerId } = await open(), clientLineId = randomUUID()
    const totalMinor = quantity * unitPriceMinor, subtotalMinor = Math.round(totalMinor / 1.19), taxMinor = totalMinor - subtotalMinor
    const payments: Record<string, unknown>[] = [], intents: string[] = []
    for (const amountMinor of [cardMinor, secondCardMinor]) {
      if (!amountMinor) continue
      const clientPaymentId = randomUUID(), readerId = intents.length ? 'tmr_B' : 'tmr_A'
      const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor, currency: 'eur', readerId }, { headers })
      expect(collect).toMatchObject({ ok: true, state: 'pending' })
      fakeStripe.present(readerId, '4242424242424242')
      const query = new URLSearchParams({ clientPaymentId, paymentIntentId: collect.paymentIntentId })
      expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
      payments.push({ clientPaymentId, method: 'external', amountMinor, reference: collect.paymentIntentId })
      intents.push(collect.paymentIntentId)
    }
    const cash = totalMinor - cardMinor - secondCardMinor
    if (cash) payments.push({ clientPaymentId: randomUUID(), method: 'cash', amountMinor: cash })
    const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId,
      lines: [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor }], subtotalMinor, taxMinor, totalMinor, payments,
      display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: totalMinor, discountMinor: 0, taxMinor, totalMinor,
        orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor, discounts: [] }] },
      taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }] }, 3))
    expect(sale).toMatchObject({ status: 'applied', serverRefs: { totalMinor } })
    const orderId: string = sale.serverRefs.orderId
    const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
      fields: ['items.id', 'payment_collections.payments.id', 'payment_collections.payments.provider_id', 'payment_collections.payments.payment_session_id'] })
    const live = order.payment_collections!.flatMap(collection => collection!.payments!)
    const terminal = await db()('tally_terminal_payment').where({ order_id: orderId }).select('payment_intent_id', 'payment_session_id')
    const cards = intents.map(pi => {
      const session = terminal.find(part => part.payment_intent_id === pi)!.payment_session_id
      return { pi, id: live.find(part => part?.payment_session_id === session)!.id }
    })
    return { orderId, sessionId, registerId, lineId: order.items![0]!.id, cards,
      system: live.find(part => part?.provider_id === 'pp_system_default')?.id, ids: live.map(part => part!.id) }
  }
  type Sale = Awaited<ReturnType<typeof sell>>
  function refund(sale: Sale, quantity = 1, totalMinor = 400, destination = 'original_method', adjustmentMinor = 0) {
    return command('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId,
      lines: quantity ? [{ orderLineId: sale.lineId, quantity, restock: true }] : [], shippingMinor: 0, adjustmentMinor, totalMinor,
      destination, reason: 'Wrong size', createdAt: openedAt })
  }
  const goodwill = (sale: Sale, minor: number, destination: string) => refund(sale, 0, minor, destination, minor)
  const medusa = (sale: Sale) => db()('refund').whereIn('payment_id', sale.ids).whereNull('deleted_at').orderBy('created_at')
  const stripe = (sale: Sale) => fakeStripe.refunds().filter(re => sale.cards.some(card => card.pi === re.payment_intent))

  async function paidOut(sale: Sale) {
    const card = stripe(sale).filter(re => !['failed', 'canceled'].includes(re.status)).reduce((sum, re) => sum + re.amount, 0)
    const cash = (await medusa(sale)).filter(part => part.payment_id === sale.system)
    return card + cash.reduce((sum, part) => sum + Math.round(Number(part.amount) * 100), 0)
  }
  async function snapshot(sale: Sale) {
    const order = { order_id: sale.orderId }
    const tally = await db()('tally_refund').where(order).orderBy('id')
    return {
      tally, commands: await db()('tally_command').whereIn('id', tally.map(part => part.command_id)).orderBy('id'),
      refunds: await db()('refund').whereIn('payment_id', sale.ids).orderBy('id'),
      transactions: await db()('order_transaction').where(order).orderBy('id'),
      metadata: (await db()('order').where({ id: sale.orderId }).first('metadata')).metadata,
      stripe: stripe(sale),
    }
  }
  async function age(sale: Sale, table: 'refund' | 'tally_refund' | 'stripe', id: string, seconds: number, from?: Date) {
    if (table === 'stripe') {
      const re = stripe(sale).find(part => part.id === id)!
      fakeStripe.setRefundCreated(id, (from ? Math.floor(from.getTime() / 1000) : re.created) - seconds)
    } else {
      const created_at = from ? new Date(from.getTime() - seconds * 1000) : db().raw("created_at - ? * interval '1 second'", [seconds])
      expect(await db()(table).where({ id }).update({ created_at })).toBe(1)
    }
  }

  async function first(sale: Sale) {
    const a = refund(sale)
    expect(await result(a)).toMatchObject({ status: 'applied', refund: { totalMinor: 400, byMethod: { external: 400 } } })
    return { a, re: stripe(sale).at(-1)!.id }
  }
  async function adminRefund(sale: Sale, major: number, paymentId = sale.cards[0].id) {
    const before = (await medusa(sale)).map(part => part.id)
    await refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: major, note: 'by hand' } })
    return (await medusa(sale)).find(part => !before.includes(part.id))!.id as string
  }
  async function dashboard(sale: Sale, minor: number, idempotencyKey?: string) {
    const re = fakeStripe.addDashboardRefund(sale.cards[0].pi, minor, { idempotencyKey })
    return { re: re.id, ...await applyStripe(re.id) }
  }
  async function never(sale: Sale, afterFirst = false, item = refund(sale)) {
    const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
    const real = steps.moneyStep, spy = jest.spyOn(steps, 'moneyStep')
    if (afterFirst) spy.mockImplementationOnce(real)
    spy.mockImplementationOnce(async () => { throw new Error('card refund interrupted') })
    expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
    spy.mockRestore()
    return item
  }
  async function loseThis(sale: Sale, item = refund(sale)) {
    const before = stripe(sale)
    fakeStripe.loseNextRefund()
    expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
    expect(stripe(sale)).toEqual([...before, expect.objectContaining({ amount: 400, status: 'succeeded' })])
    return item
  }

  async function undoFailed(sale: Sale, commandId: string) {
    await closeFailed(sale)
    return finishUndo(sale, commandId)
  }

  async function closeFailed(sale: Sale) {
    await require(`${built}/modules/tally-terminal/refund-reconcile`).reconcileTerminalRefunds(container, new Date(Date.now() + 15 * 60_000))
    const { sessionId, registerId } = sale, counted = { cash: 100, external: 0 }, closedAt = '2026-01-01T18:00:00.000Z'
    expect(await result(command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted }))).toMatchObject({ status: 'applied' })
    expect(await result(command('register.closure.submit', { closureId: randomUUID(), sessionId, registerId, number: 1, openedAt, closedAt, counted,
      tillExpected: counted, periodSalesTotalMinor: 1200, periodRefundsTotalMinor: 400, perpetualSalesTotalMinor: 1200,
      perpetualRefundsTotalMinor: 400, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [sale.orderId], movementIds: [] }))).toMatchObject({ status: 'applied' })
  }

  async function finishUndo(sale: Sale, commandId: string) {
    await require(`${built}/workflows/tally-order-refund/refund-failed`).refundFailed(container, commandId)
    return { ...sale, ...await open() }
  }

  async function sequenceSale() {
    // A rejected return can leave loseNextRefund armed. The fake keeps its id sequence across resets.
    fakeStripe.reset()
    fakeStripe.addReader('tmr_A', { location: 'tml_test' })
    await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryA, data.berlinId, 6)
    return sell(6, 400, 2000)
  }

  async function sendInterrupted(item: ReturnType<typeof refund>, lost: boolean) {
    if (lost) {
      fakeStripe.loseNextRefund()
      return send(item)
    }
    const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
    const spy = jest.spyOn(steps, 'moneyStep').mockRejectedValueOnce(new Error('card refund interrupted'))
    try {
      const response = await send(item)
      if (response.code === 'needs_admin') expect(spy).toHaveBeenCalledTimes(1)
      return response
    } finally { spy.mockRestore() }
  }

  async function ageOrder(sale: Sale) {
    const earlier = (iso: string) => new Date(Date.parse(iso) - 120_000).toISOString()
    const shift = (column: string) => db().raw("?? - interval '2 minutes'", [column])
    const dates = { created_at: shift('created_at'), updated_at: shift('updated_at') }
    await db()('refund').whereIn('payment_id', sale.ids).update(dates)
    for (const part of await db()('tally_refund').where({ order_id: sale.orderId })) {
      for (const entry of part.medusa_refunds) {
        if (entry.startedAt) entry.startedAt = earlier(entry.startedAt)
        if (entry.failedAt) entry.failedAt = earlier(entry.failedAt)
      }
      expect(await db()('tally_refund').where({ id: part.id }).update({
        ...dates, received_at: shift('received_at'), money_started_at: shift('money_started_at'),
        stripe_mismatch_at: shift('stripe_mismatch_at'), medusa_refunds: JSON.stringify(part.medusa_refunds),
      })).toBe(1)
    }
    const order = db()('order').where({ id: sale.orderId })
    const { metadata } = await order.clone().first('metadata')
    if (metadata?.tally_refund_baselines) {
      for (const entry of metadata.tally_refund_baselines) entry.at = earlier(entry.at)
      expect(await order.update({ metadata })).toBe(1)
    }
    for (const re of stripe(sale)) await age(sale, 'stripe', re.id, 120)
  }

  return { sequenceSale, sendInterrupted, ageOrder, db, send, result, row, ledger, resolve, baseline, applyStripe, sell, refund, goodwill, medusa, stripe,
    command, open, closeFailed, finishUndo,
    paidOut, snapshot, age, first, adminRefund, dashboard, never, loseThis, undoFailed }
}
