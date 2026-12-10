import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import {
  capturePaymentWorkflow, completeOrderWorkflow, convertDraftOrderWorkflow, createOrderFulfillmentWorkflow,
  createOrderPaymentCollectionWorkflow, markPaymentCollectionAsPaid,
} from '@medusajs/medusa/core-flows'
import { NeedsAdminError } from './needs-admin-error'
import { fulfillmentGroups } from './plan'
import { couponResumeWorkflow, takeBackStockWorkflow } from './workflow'
import { linkTerminalCollections, recordTerminalLegs, type PreparedLegs } from './terminal-legs'

// The provider markPaymentCollectionAsPaid uses (core-flows systemPaymentProviderId).
export const SYSTEM_PROVIDER_ID = 'pp_system_default'

export async function resumeOrderCreate(container: MedusaContainer, orderId: string,
  paymentAmount: number, locationId: string, shippingOptionId: string,
  terminal: { providerId?: string; legs: PreparedLegs['legs'] } = { legs: [] }) {
  const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'order', filters: { id: orderId }, fields: ['id', 'status', 'is_draft_order', 'metadata',
      'payment_collections.id', 'payment_collections.status', 'fulfillments.id', 'fulfillments.canceled_at',
      'payment_collections.payment_sessions.id', 'payment_collections.payment_sessions.status',
      'payment_collections.payment_sessions.provider_id', 'payment_collections.payments.provider_id',
      'payment_collections.payments.id', 'payment_collections.payments.captured_at',
      'items.id', 'items.quantity', 'items.requires_shipping', 'items.detail.quantity', 'items.detail.fulfilled_quantity'],
  })
  if (order.status === 'completed') return
  // A card leg's collection (ADR 0027) is ours, but its capture is left to the capture phase (run.ts).
  const isTerminal = (collection: (typeof order.payment_collections)[number]) => terminal.providerId !== undefined &&
    [...collection.payment_sessions, ...collection.payments].some(item => item.provider_id === terminal.providerId)
  // Resume only drives states the recipe itself creates; an admin's refund, provider or cancel needs an admin.
  for (const collection of order.payment_collections) {
    if (isTerminal(collection)) continue
    if (['not_paid', 'completed', 'canceled', 'failed'].includes(collection.status)) continue
    if (collection.status !== 'authorized' && collection.status !== 'awaiting') {
      throw new NeedsAdminError(orderId, `payment collection ${collection.id} is ${collection.status}`)
    }
    const provider = [...collection.payment_sessions, ...collection.payments]
      .find(item => item.provider_id !== SYSTEM_PROVIDER_ID)?.provider_id
    if (provider !== undefined) {
      throw new NeedsAdminError(orderId, `payment collection ${collection.id} uses provider ${provider}`)
    }
  }
  const canceled = order.fulfillments.find(fulfillment => fulfillment.canceled_at)
  if (canceled) throw new NeedsAdminError(orderId, `fulfillment ${canceled.id} is canceled`)
  await couponResumeWorkflow(container).run({ input: { orderId } })
  if (order.is_draft_order) {
    await convertDraftOrderWorkflow(container).run({ input: { id: orderId } })
  }
  // ADR 0003 amendment, #22 review: skip dead collections; the sale was paid at the till.
  let collections = order.payment_collections.filter(collection => collection.status !== 'canceled' && collection.status !== 'failed' && !isTerminal(collection))
  // A sale discounted to 0 (ADR-062) has no collection: Medusa cannot capture 0.
  if (!collections.length && paymentAmount > 0) {
    const { result } = await createOrderPaymentCollectionWorkflow(container).run({ input: { order_id: orderId, amount: paymentAmount } })
    collections = result
  }
  for (const collection of collections) {
    if (collection.status === 'completed') continue
    if (collection.status === 'not_paid') {
      await markPaymentCollectionAsPaid(container).run({ input: { order_id: orderId, payment_collection_id: collection.id } })
    } else {
      // A crash between authorising and capturing leaves the collection authorized; a provider that authorises asynchronously leaves it awaiting with a pending session.
      const paymentIds = new Set<string>(collection.payments.filter(payment => payment.captured_at === null).map(payment => payment.id))
      for (const session of collection.payment_sessions) {
        if (session.status === 'pending') {
          const payment = await container.resolve(Modules.PAYMENT).authorizePaymentSession(session.id, {})
          paymentIds.add(payment!.id)
        }
      }
      for (const payment_id of paymentIds) await capturePaymentWorkflow(container).run({ input: { payment_id } })
    }
  }
  const remaining = order.items.map(item => ({ ...item,
    quantity: Number(item.quantity) - Number(item.detail.fulfilled_quantity),
  })).filter(item => item.quantity > 0)
  for (const items of fulfillmentGroups(remaining)) {
    await createOrderFulfillmentWorkflow(container).run({ input: {
      order_id: orderId, items, location_id: locationId, shipping_option_id: shippingOptionId, no_notification: true,
    } })
  }
  if (order.metadata?.tally_stock_topups && !order.metadata.tally_stock_topups_reversed) {
    await takeBackStockWorkflow(container).run({ input: { orderId } })
  }
  await linkTerminalCollections(container, orderId, terminal.legs.map(leg => leg.paymentCollectionId))
  await recordTerminalLegs(container, orderId, terminal.legs.map(leg => leg.rowId))
  await completeOrderWorkflow(container).run({ input: { orderIds: [orderId] } })
}
