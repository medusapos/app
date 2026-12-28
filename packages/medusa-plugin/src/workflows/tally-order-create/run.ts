import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MathBN, Modules } from '@medusajs/framework/utils'
import type { CommandEnvelope, CommandResult, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { RegisterSessionUnknownWarning } from '../../modules/tally-ledger/command-result'
import { TALLY_REGISTER_MODULE } from '../../modules/tally-register'
import type TallyRegisterModuleService from '../../modules/tally-register/service'
import { escapeLike, normaliseCustomerEmail, pickCustomer } from './customer-email'
import { exactTotalMinor } from './cash-rounding'
import type { OrderCreatePayloadV3 } from './fiscal-figures'
import { currencyDecimals, majorToMinor, minorToMajor } from './money'
import { NeedsAdminError } from './needs-admin-error'
import { customerWarnings, figuresWarnings, planOrderCreate, totalWarnings } from './plan'
import { resumeOrderCreate } from './resume'
import { pickSaleRegion, saleChannelId } from './sale-region'
import { mergeStockTopUps, planStockTopUp, stockWarnings as warningsForStock } from './stock'
import { StoreConfigurationError } from './store-configuration-error'
import { captureTerminalLegs, pairTerminalLegs, prepareTerminalLegs, terminalRowsFor, type PreparedLegs } from './terminal-legs'
import { tallyOrderCreateWorkflow, type StockTopUp } from './workflow'
import type { CouponWrite } from '../tally-coupons/order-coupons'

export type TallyPluginOptions = {
  salesChannelId?: string; locationId?: string; shippingOptionId?: string
  // Opt in to the experimental product change journal; disabled by default.
  experimentalSync?: boolean
  // Cash variance requiring a manager approval at register contract 3; defaults to 500 minor units.
  approvalThresholdMinor?: number
  // Refuse register contracts below this version; unset accepts every supported version.
  minRegisterContract?: number
  // Payment provider ids that are card terminals (Settings › Card readers); none by default.
  terminalProviders?: string[]
  // A Stripe smart reader for the till (ADR 0027): the payment-stripe registration, its Terminal location and the
  // readers tills may use. Unset, every terminal route answers store_configuration.
  terminal?: {
    providerId: string; locationId: string; readerIds?: string[]; defaultReaderId?: string; lockToDefault?: boolean
  }
}

export async function liveOrderFor(container: MedusaContainer, clientOrderId: string) {
  return container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order').select('id', 'status')
    .whereRaw("metadata->>'tally_client_id' = ?", [clientOrderId])
    .whereNull('deleted_at').whereNot('status', 'canceled').first()
}

function stockLine(variant: { id: string; manage_inventory: boolean
  inventory_items: Array<{ inventory_item_id: string; required_quantity: unknown }> }) {
  return {
    variantId: variant.id, manageInventory: variant.manage_inventory,
    items: variant.inventory_items.map(item => ({ inventoryItemId: item.inventory_item_id, requiredQuantity: Number(item.required_quantity) })),
  }
}

export async function runOrderCreate(
  container: MedusaContainer,
  command: CommandEnvelope<OrderCreatePayload>,
  options: TallyPluginOptions = {},
  ledger?: { claimToken: string; carriedTopUps: StockTopUp[] }, coupons: CouponWrite[] = []
): Promise<CommandResult> {
  const payload = command.payload
  const catalogueLines = payload.lines.filter((line): line is typeof line & { variantId: string } => !('custom' in line))
  const v3 = payload as OrderCreatePayloadV3
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const existing = await liveOrderFor(container, payload.clientOrderId)
  let orderId = existing?.id
  // Card legs on a Stripe smart reader (ADR 0027); execute holds their leg locks.
  const legs = pairTerminalLegs(payload, await terminalRowsFor(container, payload))
  const restMajor = (terminal: PreparedLegs) =>
    Number(minorToMajor(exactTotalMinor(payload) - terminal.terminalMinor, currencyDecimals(payload.currency)))
  if (!existing) for (const coupon of payload.coupons ?? []) {
    if (!coupons.some(write => write.couponCode === coupon.code)) throw new Error(`coupon writes missing for ${coupon.code}`)
  }
  let stockWarnings: ReturnType<typeof planStockTopUp>['warnings'] = []
  if (existing?.status !== 'completed') {
    // An existing order may already be paid, so its configuration failures stay transient (ADR 0004).
    const configurationError = (message: string) =>
      existing ? new Error(message) : new StoreConfigurationError(message)
    const salesChannelId = await saleChannelId(query, options)
    const { data: channels } = await query.graph({
      entity: 'sales_channels', fields: ['id', 'stock_locations.id', 'stock_locations.address.*'],
      filters: { id: salesChannelId ?? [] },
    })
    if (!channels[0]) {
      throw configurationError('Missing sales channel; set plugin option salesChannelId')
    }
    // Only a live, published product in the sale's channel sells; any other variant is the planner's stored unknown_variant.
    const sellable = (variant: { product?: { status?: string; deleted_at?: unknown; sales_channels?: ({ id: string } | null)[] | null } | null }) =>
      !!variant.product && !variant.product.deleted_at && variant.product.status === 'published' &&
      !!variant.product.sales_channels?.some(channel => channel?.id === channels[0].id)
    const channelLocations = channels[0].stock_locations ?? []
    // A location the till or the operator names must exist and belong to the sale's channel (ruling 19).
    const locationSource = payload.locationId != null ? 'payload.locationId'
      : options.locationId != null ? 'plugin option locationId' : undefined
    const locationId = payload.locationId ?? options.locationId ?? channelLocations[0]?.id
    const { data: locations } = await query.graph({
      entity: 'stock_location', fields: ['id', 'address.*'], filters: { id: locationId ?? [] },
    })
    const location = locations[0]
    if (locationSource && !location) {
      throw configurationError(`${locationSource}: no stock location with this id`)
    }
    if (locationSource && !channelLocations.some(channelLocation => channelLocation?.id === location.id)) {
      throw configurationError(`${locationSource}: this stock location is not assigned to the sale's sales channel`)
    }
    if (!location?.address) {
      throw configurationError(locationSource ? `${locationSource}: this stock location has no address`
        : 'Missing stock location or address; set plugin option locationId')
    }
    const { data: shippingVariants } = await query.graph({
      entity: 'product_variant', fields: ['id', 'product.id', 'product.shipping_profile.id', 'inventory_items.inventory.requires_shipping',
        'product.status', 'product.deleted_at', 'product.sales_channels.id'],
      filters: { id: catalogueLines.map(line => line.variantId) },
    })
    // A resumed order's items are fixed, so every line keeps its profile even if its product is no longer sellable.
    const considered = existing ? shippingVariants : shippingVariants.filter(sellable)
    const profileIds = [...new Set(considered.flatMap(variant =>
      variant.product?.shipping_profile?.id ? [variant.product.shipping_profile.id] : []
    ))]
    if (profileIds.length > 1) {
      throw configurationError(`This sale's products use several shipping profiles (${profileIds.join(', ')}); POS sales need one profile per sale, so put these products on one shipping profile`)
    }
    // Medusa 2.21 ships a line whose product has a profile or whose inventory requires shipping (prepare-line-item-data.js:23-29).
    const unprofiled = considered.find(variant => !variant.product?.shipping_profile?.id &&
      variant.inventory_items?.some(item => item?.inventory?.requires_shipping))
    if (unprofiled) {
      throw configurationError(`Product ${unprofiled.product?.id} (variant ${unprofiled.id}) requires shipping but has no shipping profile; put it on a shipping profile`)
    }
    const profileId = profileIds[0]
    const { data: shippingOptions } = await query.graph({
      entity: 'shipping_option', fields: ['id', 'created_at', 'shipping_profile_id', 'service_zone.fulfillment_set.location.id'],
      ...(options.shippingOptionId ? { filters: { id: options.shippingOptionId } } : {}),
    })
    let shippingOptionId = options.shippingOptionId
    if (shippingOptionId) {
      const option = shippingOptions.find(option => option.id === shippingOptionId)
      if (!option) {
        throw configurationError('plugin option shippingOptionId: no shipping option with this id')
      }
      if (profileId && option.shipping_profile_id !== profileId) {
        throw configurationError(`Shipping option ${shippingOptionId} (plugin option shippingOptionId) uses shipping profile ${option.shipping_profile_id}, but the sale's products use ${profileId}`)
      }
    } else {
      const locationOptions = shippingOptions.filter(option => option.service_zone?.fulfillment_set?.location?.id === location.id)
      if (!locationOptions.length) {
        throw configurationError('Missing shipping option; set plugin option shippingOptionId')
      }
      // Medusa createOrderFulfillmentWorkflow rejects shipped items whose product profile differs from the option's.
      shippingOptionId = locationOptions.filter(option => !profileId || option.shipping_profile_id === profileId)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())[0]?.id
      if (!shippingOptionId) {
        throw configurationError(`No shipping option at stock location ${location.id} uses shipping profile ${profileId}; add one, or set plugin option shippingOptionId`)
      }
    }
    let byId: { id: string } | null = null
    const createOrder = async (normalised: string | null): Promise<CommandResult | undefined> => {
      const { data: regions } = await query.graph({ entity: 'region', fields: ['id', 'currency_code', 'countries.iso_2', 'metadata'] })
      const region = pickSaleRegion(regions, payload.currency, location.address.country_code)
      const { data: variants } = await query.graph({
        entity: 'product_variant', fields: ['id', 'manage_inventory', 'allow_backorder',
          'product.status', 'product.deleted_at', 'product.sales_channels.id',
          'inventory_items.inventory_item_id', 'inventory_items.required_quantity'],
        filters: { id: catalogueLines.map(line => line.variantId) },
      })
      const { address_1, address_2, city, country_code, province, postal_code, phone } = location.address
      const customer = normalised !== null ? pickCustomer(await container.resolve(Modules.CUSTOMER).listCustomers({
        email: { $ilike: escapeLike(normalised) },
      }, { take: null }), normalised) : byId
      const planned = planOrderCreate(payload, {
        customer,
        commandId: command.id, salesChannelId: channels[0].id,
        location: { id: location.id, address: { address_1, address_2, city, country_code, province, postal_code, phone } },
        region: region ? {
          metadata: region.metadata,
          id: region.id, currency_code: region.currency_code, country_codes: region.countries.map(country => country.iso_2),
        } : { id: '', currency_code: '', country_codes: [] },
        variants: Object.fromEntries(variants.filter(sellable).map(variant => [variant.id, { id: variant.id }])),
      }, command.version)
      if (planned.ok === false) {
        if (planned.rejection.code === 'unsupported_currency' || planned.rejection.code === 'store_configuration') {
          throw new StoreConfigurationError(planned.rejection.message, planned.rejection.code)
        }
        return { id: command.id, status: 'rejected', error: planned.rejection }
      }
      const terminal = await prepareTerminalLegs(container, payload, legs, undefined)
      if ('error' in terminal) return { id: command.id, status: 'rejected', error: terminal.error }
      const { data: levels } = await query.graph({
        entity: 'inventory_level', fields: ['inventory_item_id', 'location_id', 'stocked_quantity', 'reserved_quantity'],
        filters: { inventory_item_id: variants.flatMap(variant => variant.inventory_items.map(item => item.inventory_item_id)), location_id: location.id },
      })
      const stock = planStockTopUp(catalogueLines, variants.map(stockLine),
        levels.map(level => ({ inventoryItemId: level.inventory_item_id, stocked: Number(level.stocked_quantity), reserved: Number(level.reserved_quantity) })))
      const topUps = mergeStockTopUps(ledger?.carriedTopUps ?? [], stock.topUps.map(topUp => ({
        inventory_item_id: topUp.inventoryItemId, location_id: location.id, shortfall: topUp.shortfall,
      })))
      if (topUps.length) planned.plan.draftOrder.metadata.tally_stock_topups = topUps
      if (coupons.length) planned.plan.draftOrder.metadata.tally_coupons = coupons
      const { result } = await tallyOrderCreateWorkflow(container).run({ input: {
        ledger: ledger ? { commandId: command.id, claimToken: ledger.claimToken } : null, carriedTopUps: ledger?.carriedTopUps ?? [],
        draftOrder: planned.plan.draftOrder, terminalLegs: terminal.legs,
        paymentAmount: terminal.legs.length ? restMajor(terminal) : Number(planned.plan.paymentAmount),
        locationId: planned.plan.locationId, shippingOptionId, stockTopUps: stock.topUps, missingLevels: stock.missingLevels,
      } })
      orderId = result.orderId
    }
    if (orderId) {
      // The order exists, so a card leg that no longer checks out needs an admin, not a rejection.
      const terminal = await prepareTerminalLegs(container, payload, legs, orderId)
      if ('error' in terminal) throw new NeedsAdminError(orderId, terminal.error.message)
      await resumeOrderCreate(container, orderId, restMajor(terminal), locationId, shippingOptionId,
        { providerId: options.terminal?.providerId, legs: terminal.legs })
    } else {
      const customerId = v3.customer?.customerId
      byId = customerId === undefined ? null : (await query.graph({
        entity: 'customer', fields: ['id'], filters: { id: customerId },
      })).data[0] ?? null
      const normalised = byId === null && typeof payload.customer?.email === 'string' && payload.customer.email !== ''
        ? normaliseCustomerEmail(payload.customer.email) : null
      // Lock order: tally_order advisory lock → tally_customer:<email> → stock locks.
      const rejected = normalised === null ? await createOrder(null)
        : await container.resolve(Modules.LOCKING).execute(`tally_customer:${normalised}`, () => createOrder(normalised))
      if (rejected) return rejected
    }
  }
  // The capture phase also runs on a resend of a completed order, so a crash before it captures once (ADR 0027).
  // An order that existed before this command may have been captured by hand since: a second look asks Stripe first.
  const captureWarnings = await captureTerminalLegs(container, orderId!, legs.map(leg => leg.row.id), !!existing)
  const { data: [order] } = await query.graph({
    entity: 'order', fields: ['id', 'display_id', 'total', 'raw_total', 'raw_tax_total', 'raw_discount_subtotal', 'metadata', 'customer_id',
      ...(command.version >= 5 ? ['items.metadata', 'items.raw_subtotal', 'shipping_methods.raw_subtotal'] : [])], filters: { id: orderId },
  })
  if (order.metadata?.tally_stock_topups) {
    const topUps = order.metadata.tally_stock_topups as StockTopUp[]
    const { data: variants } = await query.graph({
      entity: 'product_variant', fields: ['id', 'manage_inventory', 'inventory_items.inventory_item_id', 'inventory_items.required_quantity'],
      filters: { id: catalogueLines.map(line => line.variantId) },
    })
    const sold = new Map<string, number>()
    for (const line of catalogueLines) sold.set(line.variantId, (sold.get(line.variantId) ?? 0) + line.quantity)
    stockWarnings = warningsForStock(variants.filter(variant => variant.manage_inventory).map(stockLine),
      sold, topUps.map(topUp => ({ inventoryItemId: topUp.inventory_item_id, shortfall: topUp.shortfall })))
  }
  const decimals = currencyDecimals(payload.currency)
  const serverMinor = majorToMinor(order.raw_total.value, decimals)
  const serverTax = majorToMinor(order.raw_tax_total.value, decimals)
  const chargesNet = command.version >= 5 ? majorToMinor(MathBN.sum(0,
    ...order.items.filter(item => item.metadata?.tally_fee_uuid).map(item => item.raw_subtotal.value),
    ...order.shipping_methods.map(method => method.raw_subtotal.value)
  ).toString(), decimals) : 0
  const serverSubtotal = serverMinor - serverTax - chargesNet
  const tillCustomerId = typeof order.metadata?.tally_customer_id === 'string' ? order.metadata.tally_customer_id : undefined
  const sessionId = typeof order.metadata?.tally_session_id === 'string' ? order.metadata.tally_session_id : undefined
  const sessionWarnings: RegisterSessionUnknownWarning[] = sessionId !== undefined
    && !await container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE).isKnownSession(sessionId)
    ? [{ code: 'register_session_unknown', sessionId }] : []
  const warnings = [...totalWarnings(exactTotalMinor(payload), serverMinor), ...(command.version >= 3 ? figuresWarnings(
    { subtotalMinor: payload.subtotalMinor, taxMinor: payload.taxMinor, discountMinor: (payload.discountMinor ?? 0)
      + (command.version >= 6 ? (payload.coupons ?? []).reduce((sum, coupon) => sum + coupon.discountMinor, 0) : 0) },
    { subtotalMinor: serverSubtotal, taxMinor: serverTax,
      ...(command.version >= 4 ? { discountMinor: majorToMinor(order.raw_discount_subtotal.value, decimals) } : {}) }
  ) : []), ...customerWarnings(tillCustomerId, order.customer_id), ...stockWarnings, ...sessionWarnings, ...captureWarnings] as NonNullable<CommandResult['warnings']>
  return {
    id: command.id, status: 'applied',
    serverRefs: { orderId: order.id, displayId: String(order.display_id), totalMinor: serverMinor },
    ...(warnings.length ? { warnings } : {}),
  }
}
