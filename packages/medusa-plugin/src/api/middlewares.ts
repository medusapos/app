import { authenticate, defineMiddlewares } from '@medusajs/framework/http'
import type { MedusaNextFunction, MedusaRequest, MedusaResponse, MiddlewareRoute } from '@medusajs/framework/http'
import type { ConfigModule } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, parseCorsOrigins } from '@medusajs/framework/utils'
import cors from 'cors'
import { json } from 'express'
import { terminalWebhookGuard } from '../modules/tally-terminal/webhook-guard'
import type { PosRoute } from '../policies/define'
import { limitPosRoleBody, requirePosRolePermission } from '../policies/pos-role-permission'
import { TALLY_POS_USE } from '../policies/tally-pos'
import { MAX_BODY_BYTES } from './tally/v1/commands/process'

// The commands route skips Medusa's body parsers and parses here, so its over-size answer stays on this
// route: Medusa's errorHandler hook is app-wide and would take over the host store's own error handling.
const parseCommandsJson = json({ limit: MAX_BODY_BYTES })
const commandsBody = (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) =>
  parseCommandsJson(req, res, (err?: { type?: string }) => {
    if (err?.type !== 'entity.too.large') return next(err)
    res.status(413).json({ code: 'body_too_large', maxBytes: MAX_BODY_BYTES, message: `Request body over ${MAX_BODY_BYTES} bytes` })
  })

const tallyCors = (method: 'GET' | 'POST') => (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
  const config = req.scope.resolve<ConfigModule>(ContainerRegistrationKeys.CONFIG_MODULE)
  return cors({
    origin: parseCorsOrigins(config.projectConfig.http.adminCors),
    credentials: true,
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Tally-Protocol'],
    methods: [method, 'OPTIONS'],
  })(req, res, next)
}

// Customer display (TallyUI ADR-085): the till side carries its device in two headers; the display side has no
// login and carries its token in one header, so its routes take CORS only.
type Verb = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
const displayCors = (method: Verb, headers: string[]) => (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
  const config = req.scope.resolve<ConfigModule>(ContainerRegistrationKeys.CONFIG_MODULE)
  return cors({
    origin: parseCorsOrigins(config.projectConfig.http.adminCors),
    credentials: true,
    allowedHeaders: ['Content-Type', 'X-Tally-Protocol', ...headers],
    methods: [method, 'OPTIONS'],
  })(req, res, next)
}
// Every display entry names its methods, so its matcher is exact, never a prefix of another route.
const tillDisplayRoute = (matcher: string, method: Verb, bodyParser?: { sizeLimit: string }): PosRoute[] => [
  { matcher, methods: [method, 'OPTIONS'], middlewares: [displayCors(method, ['Authorization', 'X-Tally-Device-Id', 'X-Tally-Device-Key'])] },
  { matcher, methods: [method], ...(bodyParser ? { bodyParser } : {}), middlewares: [authenticate('user', ['bearer', 'session'])] },
  { matcher, methods: [method], policies: [TALLY_POS_USE] },
]
const displaySideRoute = (matcher: string, method: Verb): MiddlewareRoute =>
  ({ matcher, methods: [method, 'OPTIONS'], middlewares: [displayCors(method, ['X-Tally-Display-Token'])] })

// What a login with a POS role needs on Medusa's own admin routes: the deletes of three records, every write of a
// product, a variant, their images or a product file, and the routes that run a workflow. A POS role's product:update
// grants only a product's title, status and categories: other fields, image links, batch and import need it from another role.
// For a customer a POS role may send only the details and address fields below. Every other write at or below a
// customer's address, whether Medusa has a route there or not, needs customer:update from another role; the two
// deletes need their own permission.
// The POS roles only read orders and draft orders; `*` right after the name also covers the list's own address.
// The till doesn't read an order's list of changes, its line items or its shipping options at Medusa's own addresses.
// Always `middlewares`, never `policies`: a `policies` entry would bind every role in the store.
const posRoleRoute = (method: Verb, matcher: string, ...permissions: string[]): MiddlewareRoute => ({
  matcher, methods: [method],
  middlewares: [requirePosRolePermission(...permissions.map(key => {
    const [resource, operation] = key.split(':')
    return { resource, operation }
  }))],
})
const productUpdate = { resource: 'product', operation: 'update' }
const productUpdateRoute = (matcher: string, ...fields: string[]): MiddlewareRoute => ({
  matcher, methods: ['POST'], middlewares: [requirePosRolePermission(productUpdate), limitPosRoleBody(productUpdate, "A POS role may change only a product's", fields)],
})
const customerUpdate = { resource: 'customer', operation: 'update' }
const customerFields = ['email', 'first_name', 'last_name', 'phone', 'company_name']
const addressFields = ['address_name', 'is_default_shipping', 'is_default_billing', 'company', 'first_name', 'last_name',
  'address_1', 'address_2', 'city', 'country_code', 'province', 'postal_code', 'phone']
const addressRoute = (matcher: string, operation: 'create' | 'update'): MiddlewareRoute => {
  const action = { resource: 'customer_address', operation }
  return { matcher, methods: ['POST'], middlewares: [
    requirePosRolePermission(action), limitPosRoleBody(action, "A POS role may set only an address's", addressFields),
  ] }
}
/** Every customer write but those with an entry of their own; `matcher` leaves those out. */
const otherCustomerWrites = (matcher: RegExp, ...methods: Verb[]): MiddlewareRoute =>
  ({ matcher, methods, middlewares: [limitPosRoleBody(customerUpdate)] })
const posRoleRoutes: MiddlewareRoute[] = [
  { matcher: '/admin/customers/:id', methods: ['POST'], middlewares: [
    requirePosRolePermission(customerUpdate), limitPosRoleBody(customerUpdate, "A POS role may change only a customer's", customerFields),
  ] },
  addressRoute('/admin/customers/:id/addresses', 'create'),
  addressRoute('/admin/customers/:id/addresses/:address_id', 'update'),
  posRoleRoute('DELETE', '/admin/customers/:id', 'customer:delete'),
  posRoleRoute('DELETE', '/admin/customers/:id/addresses/:address_id', 'customer_address:delete'),
  otherCustomerWrites(/^\/admin\/customers\/[^/]+\/(?!addresses(\/[^/]+)?\/?$)./i, 'POST'),
  otherCustomerWrites(/^\/admin\/customers\/[^/]+\/(?!addresses\/[^/]+\/?$)./i, 'DELETE'),
  otherCustomerWrites(/^\/admin\/customers\/[^/]+(\/|$)/i, 'PUT', 'PATCH'),
  posRoleRoute('DELETE', '/admin/inventory-items/:id', 'inventory_item:delete'),
  posRoleRoute('DELETE', '/admin/price-lists/:id', 'price_list:delete'),
  posRoleRoute('DELETE', '/admin/tax-rates/:id', 'tax_rate:delete'),
  posRoleRoute('POST', '/admin/draft-orders*', 'order:update'),
  posRoleRoute('DELETE', '/admin/draft-orders*', 'order:update'),
  posRoleRoute('GET', '/admin/orders/:id/changes', 'order_change:read'),
  posRoleRoute('GET', '/admin/orders/:id/line-items', 'order_item:read'),
  posRoleRoute('GET', '/admin/orders/:id/shipping-options', 'shipping_option:read'),
  productUpdateRoute('/admin/products/:id', 'title', 'status', 'categories'),
  productUpdateRoute('/admin/products/:id/images/:image_id/variants/batch'),
  productUpdateRoute('/admin/products/:id/variants/:variant_id/images/batch'),
  posRoleRoute('POST', '/admin/products/:id/variants/:variant_id', 'product_variant:update'),
  { matcher: '/admin/products/batch', methods: ['POST'], middlewares: [limitPosRoleBody(productUpdate)] },
  ...['/admin/products/import', '/admin/products/imports',
    '/admin/products/import/:transaction_id/confirm', '/admin/products/imports/:transaction_id/confirm',
  ].map((matcher): MiddlewareRoute => ({
    matcher, methods: ['POST'], middlewares: [
      requirePosRolePermission({ resource: 'product', operation: 'create' }, productUpdate), limitPosRoleBody(productUpdate),
    ],
  })),
  posRoleRoute('POST', '/admin/workflows-executions/:workflow_id/run', 'workflow_execution:create'),
  posRoleRoute('POST', '/admin/workflows-executions/:workflow_id/steps/success', 'workflow_execution:update'),
  posRoleRoute('POST', '/admin/workflows-executions/:workflow_id/steps/failure', 'workflow_execution:update'),
]

export default defineMiddlewares<PosRoute>({
  routes: [
    { matcher: '/admin/tally/terminal', methods: ['GET'], policies: [{ resource: 'store', operation: 'read' }] },
    { matcher: '/admin/tally/terminal', methods: ['PUT', 'DELETE'], policies: [{ resource: 'store', operation: 'update' }] },
    ...posRoleRoutes,
    { matcher: '/hooks/payment/:provider', methods: ['POST'], middlewares: [terminalWebhookGuard] },
    { matcher: '/tally/v1/commands', middlewares: [tallyCors('POST')] },
    {
      matcher: '/tally/v1/commands',
      methods: ['POST'],
      bodyParser: false,
      middlewares: [authenticate('user', ['bearer', 'session']), commandsBody],
    },
    // Policies need a separate entry: sharing one would run the check before authenticate.
    { matcher: '/tally/v1/commands', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/info', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/info', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/info', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/permissions', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/permissions', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/permissions', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/payment-providers', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/payment-providers', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/payment-providers', methods: ['GET'], policies: [TALLY_POS_USE] },
    // The till's Stripe smart reader (ADR 0027).
    ...([['collect', 'POST'], ['status', 'GET'], ['find', 'GET'], ['cancel', 'POST'], ['readers', 'GET']] as const).flatMap(([path, method]) => [
      { matcher: `/tally/v1/terminal/${path}`, middlewares: [tallyCors(method)] },
      { matcher: `/tally/v1/terminal/${path}`, methods: [method], middlewares: [authenticate('user', ['bearer', 'session'])] },
      { matcher: `/tally/v1/terminal/${path}`, methods: [method], policies: [TALLY_POS_USE] },
    ] as MiddlewareRoute[]),
    { matcher: '/tally/v1/register-approvals', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/register-approvals', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/register-approvals', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/device-clear-approvals', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/device-clear-approvals', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/device-clear-approvals', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/release-approvals', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/release-approvals', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/release-approvals', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/stock-levels', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/stock-levels', methods: ['GET', 'POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/stock-levels', methods: ['GET', 'POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/promotions', methods: ['GET', 'OPTIONS'], middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/promotions', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/promotions', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/promotions/preview', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/promotions/preview', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/promotions/preview', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/register-names', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/register-names', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/register-names', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/registers/:id', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/registers/:id', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/registers/:id', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/registers/:id/closures', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/registers/:id/closures', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/registers/:id/closures', methods: ['GET'], policies: [TALLY_POS_USE] },
    // These CORS entries name their methods, so /closures/:id stays exact and off /closures/:id/recount.
    { matcher: '/tally/v1/closures/:id', methods: ['GET', 'OPTIONS'], middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/closures/:id', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/closures/:id', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/closures/:id/recount', methods: ['POST', 'OPTIONS'], middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/closures/:id/recount', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/closures/:id/recount', methods: ['POST'], policies: [TALLY_POS_USE] },
    // A matcher without methods is a prefix, so this CORS entry names its methods to stay off /orders/:id/receipt-email.
    { matcher: '/tally/v1/orders', methods: ['GET', 'OPTIONS'], middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/orders', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/orders', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/refund-checks', methods: ['GET', 'OPTIONS'], middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/refund-checks', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/refund-checks', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/payment-outcomes', methods: ['POST', 'OPTIONS'], middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/payment-outcomes', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/payment-outcomes', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/orders/:id/receipt-email', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/orders/:id/receipt-email', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/orders/:id/receipt-email', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/orders/:id/note', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/orders/:id/note', methods: ['GET', 'POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/orders/:id/note', methods: ['GET', 'POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/orders/:id/refund-quote', middlewares: [tallyCors('POST')] },
    { matcher: '/tally/v1/orders/:id/refund-quote', methods: ['POST'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/orders/:id/refund-quote', methods: ['POST'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/changes', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/changes', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/changes', methods: ['GET'], policies: [TALLY_POS_USE] },
    { matcher: '/tally/v1/changes/tick', middlewares: [tallyCors('GET')] },
    { matcher: '/tally/v1/changes/tick', methods: ['GET'], middlewares: [authenticate('user', ['bearer', 'session'])] },
    { matcher: '/tally/v1/changes/tick', methods: ['GET'], policies: [TALLY_POS_USE] },
    ...tillDisplayRoute('/tally/v1/display-devices', 'POST'),
    ...tillDisplayRoute('/tally/v1/display-codes', 'POST'),
    ...tillDisplayRoute('/tally/v1/display-pairings', 'GET'),
    ...tillDisplayRoute('/tally/v1/display-pairings/:claimId/confirm', 'POST'),
    ...tillDisplayRoute('/tally/v1/display-pairings/:claimId/decline', 'POST'),
    ...tillDisplayRoute('/tally/v1/displays', 'GET'),
    ...tillDisplayRoute('/tally/v1/displays/:displayId', 'DELETE'),
    ...tillDisplayRoute('/tally/v1/displays/:displayId/signals', 'POST'),
    // Over the snapshot cap (204 800 bytes of JSON), so an over-cap body reaches the handler and answers too_large.
    ...tillDisplayRoute('/tally/v1/displays/:displayId/snapshot', 'PUT', { sizeLimit: '256kb' }),
    ...tillDisplayRoute('/tally/v1/display-signals/drain', 'POST'),
    displaySideRoute('/tally/v1/display/claim', 'POST'),
    displaySideRoute('/tally/v1/display/collect', 'POST'),
    displaySideRoute('/tally/v1/display/renew', 'POST'),
    displaySideRoute('/tally/v1/display/signals', 'POST'),
    displaySideRoute('/tally/v1/display/signals/drain', 'POST'),
    displaySideRoute('/tally/v1/display/snapshot', 'GET'),
    displaySideRoute('/tally/v1/display/info', 'GET'),
  ],
})
