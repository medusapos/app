import type { CampaignBudgetDTO, PromotionDTO, PromotionRuleDTO } from '@medusajs/framework/types'
import { tillCoupons } from '../coupon-list'

const options = { now: Date.parse('2026-11-27T12:00:00Z'), currency: 'EUR', channelId: 'till', loadTruncated: false }
const method = { id: 'method', target_type: 'items', type: 'percentage', value: 10 } as const
const promotion: PromotionDTO = { id: 'promo', code: 'TEN', is_automatic: false, type: 'standard', status: 'active', application_method: method }
const rule = (operator: PromotionRuleDTO['operator'], value: string, attribute = 'sales_channel_id'): PromotionRuleDTO =>
  ({ id: 'rule', attribute, operator, values: [{ id: 'value', value }] })
const campaign = (type: CampaignBudgetDTO['type'], used = 2, limit = 2) => ({ id: 'campaign', budget: { id: 'budget', type, used, limit } })

it('lists only the six public fields, including the campaign end', () => {
  const ends_at = new Date(options.now + 1)
  const result = tillCoupons([{ ...promotion, rules: [rule('eq', 'till')], campaign: { id: 'campaign', name: 'Winter', ends_at } }], options)
  expect(result).toStrictEqual({ limit: 100, truncated: false, coupons: [
    { code: 'TEN', label: 'Winter', type: 'percentage', value: 10, currency: null, endsAt: ends_at.toISOString() },
  ] })
})

it('lists an order-target code', () => {
  const order: PromotionDTO = { ...promotion, application_method: { ...method, target_type: 'order' } }
  const coupon = { code: 'TEN', label: null, type: 'percentage', value: 10, currency: null, endsAt: null }
  expect(tillCoupons([order], options).coupons).toStrictEqual([coupon])
  expect(tillCoupons([order], { ...options, all: true }).coupons).toMatchObject([{ ...coupon, usable: true }])
})

it.each<[string, Partial<PromotionDTO>]>([
  ['automatic', { is_automatic: true }], ['draft', { status: 'draft' }], ['inactive', { status: 'inactive' }],
  ['not started', { campaign: { id: 'campaign', starts_at: new Date(options.now + 1) } }],
  ['ended', { campaign: { id: 'campaign', ends_at: new Date(options.now - 1) } }],
  ['ends now', { campaign: { id: 'campaign', ends_at: new Date(options.now) } }],
  ['buyget', { type: 'buyget' }],
  ['shipping', { application_method: { ...method, target_type: 'shipping_methods' } }],
  ['own limit', { used: 1, limit: 1 }], ['usage exhausted', { campaign: campaign('usage') }],
  ['spend exhausted', { campaign: campaign('spend') }], ['attribute spend', { campaign: campaign('spend_by_attribute', 1.5) }],
  ['unknown budget', { campaign: campaign('future' as CampaignBudgetDTO['type'], 0) }],
  ['per-customer usage', { campaign: campaign('use_by_attribute') }],
  ['another channel', { rules: [rule('in', 'other')] }], ['excluded channel', { rules: [rule('ne', 'till')] }],
  ['unknown channel operator', { rules: [rule('gt', 'other')] }],
  ['other currency', { application_method: { ...method, type: 'fixed', currency_code: 'usd' } }], ['no code', { code: '' }],
])('excludes %s', (_reason, fields) => {
  expect(tillCoupons([{ ...promotion, ...fields }], options).coupons).toEqual([])
})

it.each<[string, Partial<PromotionDTO>]>([
  ['allowed channel', { rules: [rule('in', 'till')] }], ['customer group', { rules: [rule('in', 'members', 'customer.groups.id')] }],
  ['zero budget limit', { campaign: campaign('usage', 5, 0) }], ['spend left', { campaign: campaign('spend', 1) }],
])('lists %s without exposing rules or budgets', (_reason, fields) => {
  expect(tillCoupons([{ ...promotion, ...fields }], options).coupons).toEqual([
    { code: 'TEN', label: null, type: 'percentage', value: 10, currency: null, endsAt: null },
  ])
})

it('matches the stored currency of percentage coupons but returns null currency', () => {
  const percent = { ...promotion, application_method: { ...method, currency_code: 'usd' } }
  expect(tillCoupons([percent], { ...options, currency: 'eur' }).coupons).toEqual([])
  expect(tillCoupons([percent], { ...options, currency: 'usd' }).coupons).toMatchObject([{ code: 'TEN', currency: null }])
})

it('reports fixed amounts in minor units and stored currency, percentages unscaled', () => {
  const fixed: PromotionDTO = { ...promotion, code: 'FIVE', application_method: { ...method, type: 'fixed', value: 5, currency_code: 'EUR' } }
  expect(tillCoupons([fixed], { ...options, currency: 'eur' }).coupons).toEqual([])
  expect(tillCoupons([promotion, fixed], { ...options, currency: undefined }).coupons).toMatchObject([
    { code: 'FIVE', value: 500, currency: 'EUR' }, { code: 'TEN', value: 10, currency: null },
  ])
})

it.each([100, 101])('sorts before capping %i usable codes', count => {
  const codes = Array.from({ length: count }, (_, index) => `code-${String(index).padStart(3, '0')}`)
  const result = tillCoupons(codes.map(code => ({ ...promotion, code })).reverse(), options)
  expect(result.coupons.map(row => row.code)).toEqual(codes.slice(0, 100))
  expect(result.truncated).toBe(count > 100)
})

it('reports a truncated load even when only three coupons pass', () => {
  const codes = ['A', 'B', 'C']
  const result = tillCoupons(codes.map(code => ({ ...promotion, code })), { ...options, loadTruncated: true })
  expect(result.coupons.map(row => row.code)).toEqual(codes)
  expect(result.truncated).toBe(true)
})

it('all mode lists inactive, draft, ended, not-started and exhausted codes with usable false', () => {
  const starts_at = new Date(options.now + 1)
  const { coupons } = tillCoupons([
    { ...promotion, code: 'inactive', status: 'inactive' }, { ...promotion, code: 'draft', status: 'draft' },
    { ...promotion, code: 'ended', campaign: { id: 'campaign', ends_at: new Date(options.now) } },
    { ...promotion, code: 'not-started', campaign: { id: 'campaign', starts_at } },
    { ...promotion, code: 'exhausted', used: 2, limit: 2 },
  ], { ...options, all: true })
  expect(coupons.map(({ code, status, startsAt, usage, usable }) => [code, status, startsAt, usage, usable])).toEqual([
    ['draft', 'draft', null, null, false], ['ended', 'active', null, null, false],
    ['exhausted', 'active', null, { used: 2, limit: 2 }, false], ['inactive', 'inactive', null, null, false],
    ['not-started', 'active', starts_at.toISOString(), null, false],
  ])
})

it('all mode usage comes from the promotion limit first, then a usage budget, else null', () => {
  const { coupons } = tillCoupons([
    { ...promotion, code: 'own', limit: 4, campaign: campaign('usage') },
    { ...promotion, code: 'usage', campaign: campaign('usage', 1, 5) },
    { ...promotion, code: 'unlimited', campaign: { id: 'campaign', budget: { id: 'budget', type: 'usage', limit: null } } },
    { ...promotion, code: 'spend', campaign: campaign('spend') }, { ...promotion, code: 'none' },
    { ...promotion, code: 'attribute-spend', campaign: campaign('spend_by_attribute') },
    { ...promotion, code: 'attribute-use', campaign: campaign('use_by_attribute') },
    { ...promotion, code: 'unknown', campaign: campaign('future' as CampaignBudgetDTO['type']) },
  ], { ...options, all: true })
  expect(coupons.map(({ code, usage }) => [code, usage])).toEqual([
    ['attribute-spend', null], ['attribute-use', null], ['none', null], ['own', { used: 0, limit: 4 }],
    ['spend', null], ['unknown', null], ['unlimited', { used: 0, limit: null }], ['usage', { used: 1, limit: 5 }],
  ])
})

it('all mode still drops other-channel, buyget, shipping-method and other-currency codes', () => {
  expect(tillCoupons([
    { ...promotion, rules: [rule('in', 'other')] }, { ...promotion, type: 'buyget' },
    { ...promotion, application_method: { ...method, target_type: 'shipping_methods' } },
    { ...promotion, application_method: { ...method, currency_code: 'usd' } },
    { ...promotion, application_method: { ...method, type: 'fixed' } }, { ...promotion, is_automatic: true },
  ], { ...options, all: true }).coupons).toEqual([])
})

it('all mode marks a usable code usable true with the same six fields as picker mode', () => {
  const [picker] = tillCoupons([promotion], options).coupons
  expect(tillCoupons([promotion], { ...options, all: true }).coupons).toStrictEqual([
    { ...picker, id: promotion.id, status: 'active', startsAt: null, usage: null, usable: true },
  ])
})
