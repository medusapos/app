import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_LEDGER_MODULE } from '../../tally-ledger'
import { TALLY_TERMINAL_MODULE } from '..'
import { isStripeFamily, terminalWebhookGuard, tillWebhookTarget } from '../webhook-guard'

const intent = { type: 'payment_intent.succeeded', data: { object: {
  object: 'payment_intent', id: 'pi_private', metadata: { session_id: 'payses_private' },
} } }

describe('tillWebhookTarget', () => {
  it('reads the PaymentIntent id and session id', () => {
    expect(tillWebhookTarget(intent)).toEqual({ intentId: 'pi_private', sessionId: 'payses_private' })
  })
  it('charge event reads data.object.payment_intent', () => {
    expect(tillWebhookTarget({ type: 'charge.succeeded', data: { object: { id: 'ch_1', payment_intent: 'pi_1' } } }))
      .toEqual({ intentId: 'pi_1', sessionId: null })
  })
  it.each([{}, 'not an object', null, { data: { object: { payment_intent: 'ch_1' } } }])('returns nulls for %p', body => {
    expect(tillWebhookTarget(body)).toEqual({ intentId: null, sessionId: null })
  })
  it.each([{}, { session_id: '' }])('ignores empty metadata %p', metadata => {
    expect(tillWebhookTarget({ data: { object: { ...intent.data.object, metadata } } })).toEqual({ intentId: 'pi_private', sessionId: null })
  })
})

describe('isStripeFamily', () => {
  it.each([['stripe_terminal', true], ['stripe-ideal_web', true], ['system_default', false], ['stripefoo_x', false], [undefined, false],
    ['stripe', true], ['stripe-ideal', true], ['stripe_', false], ['stripefoo', false], ['stripe-ideal_web_x', true]])(
    '%p -> %p', (provider, expected) => expect(isStripeFamily(provider)).toBe(expected))
})

function fixture({ terminalModule = true, terminalOption = true } = {}) {
  const rows = jest.fn().mockResolvedValue([])
  const sessions = jest.fn().mockResolvedValue([])
  const warn = jest.fn()
  const services = {
    [TALLY_TERMINAL_MODULE]: { listTallyTerminalPayments: rows },
    [TALLY_LEDGER_MODULE]: { getPluginOptions: () => ({ terminal: terminalOption ? { providerId: 'pp_stripe_terminal' } : undefined }) },
    [Modules.PAYMENT]: { listPaymentSessions: sessions },
    [ContainerRegistrationKeys.LOGGER]: { warn },
  }
  const scope = { hasRegistration: (key: string) => key === TALLY_TERMINAL_MODULE && terminalModule, resolve: jest.fn(key => services[key]) }
  const res = { sendStatus: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const run = (body: unknown = intent) => terminalWebhookGuard({ params: { provider: 'stripe_terminal' }, body, scope } as unknown as MedusaRequest,
    res as unknown as MedusaResponse, next)
  return { rows, sessions, warn, scope, res, next, run }
}

describe('terminalWebhookGuard', () => {
  it('no PI: passes through with no lookup', async () => {
    const guard = fixture()
    await guard.run({ data: { object: { metadata: intent.data.object.metadata } } })
    expect(guard.next).toHaveBeenCalledTimes(1)
    expect(guard.scope.resolve).not.toHaveBeenCalled()
  })
  it('no terminal option: T2 never runs', async () => {
    const guard = fixture({ terminalOption: false })
    await guard.run()
    expect(guard.rows).toHaveBeenCalledTimes(1)
    expect(guard.sessions).not.toHaveBeenCalled()
    expect(guard.next).toHaveBeenCalledTimes(1)
  })
  it('no terminal module: T1 never runs', async () => {
    const guard = fixture({ terminalModule: false })
    guard.sessions.mockResolvedValue([{ provider_id: 'pp_stripe_terminal' }])
    await guard.run()
    expect(guard.rows).not.toHaveBeenCalled()
    expect(guard.sessions).toHaveBeenCalledTimes(1)
    expect(guard.res.sendStatus).toHaveBeenCalledWith(200)
    expect(guard.next).not.toHaveBeenCalled()
  })
  it('at most two lookups, T1 first; a T1 hit skips T2', async () => {
    const guard = fixture()
    guard.rows.mockResolvedValueOnce([{ id: 'tterm_1' }])
    await guard.run()
    expect(guard.rows).toHaveBeenCalledTimes(1)
    expect(guard.sessions).not.toHaveBeenCalled()
    expect(guard.res.sendStatus).toHaveBeenCalledWith(200)
    expect(guard.next).not.toHaveBeenCalled()
    await guard.run()
    expect(guard.next).toHaveBeenCalledTimes(1)
    expect(guard.rows).toHaveBeenCalledTimes(2)
    expect(guard.sessions).toHaveBeenCalledTimes(1)
    expect(guard.rows.mock.invocationCallOrder[1]).toBeLessThan(guard.sessions.mock.invocationCallOrder[0])
    expect(guard.rows).toHaveBeenLastCalledWith({ payment_intent_id: ['pi_private'] }, { select: ['id'], take: 1 })
    expect(guard.sessions).toHaveBeenCalledWith({ id: 'payses_private' }, { select: ['id', 'provider_id'], take: 1 })
  })
  it('lookup error answers 503, logs one line without the body, nothing queued', async () => {
    const guard = fixture()
    guard.sessions.mockRejectedValue(new Error('database offline'))
    await guard.run()
    expect(guard.warn.mock.calls).toEqual([['terminal webhook guard: lookup failed (database offline); answered 503']])
    for (const value of [intent.type, intent.data.object.object, intent.data.object.id, intent.data.object.metadata.session_id]) {
      expect(guard.warn.mock.calls[0][0]).not.toContain(value)
    }
    expect(guard.res.status).toHaveBeenCalledWith(503)
    expect(guard.res.json).toHaveBeenCalledWith({ message: 'terminal webhook guard: store unavailable' })
    expect(guard.next).not.toHaveBeenCalled()
  })
})
