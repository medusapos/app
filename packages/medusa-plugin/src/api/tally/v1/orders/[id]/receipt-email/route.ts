import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { NotificationDTO } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_TERMINAL_MODULE } from '../../../../../../modules/tally-terminal'
import type TallyTerminalModuleService from '../../../../../../modules/tally-terminal/service'
import { buildReceiptNotification, isTillOrder, parseReceiptEmailBody, RECEIPT_EMAIL_PENDING_MS, RECEIPT_EMAIL_TRIGGER,
  receiptEmailKeyPrefix } from '../../receipt-email'

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const parsed = parseReceiptEmailBody(req.body)
  if (!parsed.ok) return res.status(400).json({ code: 'invalid_payload', message: parsed.message })
  const { value } = parsed
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({
    entity: 'order',
    fields: ['id', 'display_id', 'currency_code', 'created_at', 'is_draft_order', 'metadata', 'total', 'raw_total', 'raw_subtotal',
      'raw_tax_total', 'raw_discount_total', 'raw_shipping_total', 'items.id', 'items.title', 'items.variant_title',
      'items.metadata', 'items.is_tax_inclusive', 'items.tax_lines.rate', 'items.adjustments.raw_amount', 'items.adjustments.is_tax_inclusive',
      'items.detail.return_received_quantity', 'items.detail.return_dismissed_quantity', 'shipping_methods.id', 'shipping_methods.raw_amount',
      'shipping_methods.metadata', 'shipping_methods.is_tax_inclusive', 'shipping_methods.tax_lines.rate', 'shipping_methods.adjustments.raw_amount',
      'payment_collections.payments.canceled_at', 'payment_collections.payments.refunds.raw_amount',
      'billing_address.first_name', 'billing_address.last_name', 'billing_address.company',
      'items.variant_sku', 'items.raw_quantity', 'items.raw_unit_price', 'items.raw_total'],
    filters: { id: req.params.id },
  })
  if (!order || !isTillOrder(order)) {
    return res.status(404).json({ code: 'order_not_found', message: 'This order is not known to the store.' })
  }

  // Providers are synced from config at boot. No public module method reads them, and sending
  // without a provider writes a failed notification and throws the same plain Error as a send failure.
  if (!req.scope.hasRegistration(Modules.NOTIFICATION) || !await req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)('notification_provider')
    .where({ is_enabled: true }).whereNull('deleted_at').whereRaw('? = any(channels)', ['email']).first()) {
    return res.status(503).json({
      code: 'receipt_email_unavailable', message: "This store has no email provider set up, so it can't email receipts.",
    })
  }

  // The till's record keeps a reader payment the store has not captured. It is on no order yet when order.create stopped
  // early, so it is found by the order's own payment ids. An app without the module has none.
  const stored = order.metadata?.tally_payments
  const paymentIds = (Array.isArray(stored) ? stored : []).map(entry => entry?.clientPaymentId).filter(id => typeof id === 'string')
  const uncaptured = paymentIds.length && req.scope.hasRegistration(TALLY_TERMINAL_MODULE)
    ? await req.scope.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE).listTallyTerminalPayments({
      client_payment_id: paymentIds, capture_state: { $ne: 'captured' }, $or: [{ order_id: order.id }, { order_id: null }] }) : []

  let notification
  try {
    const notifications = req.scope.resolve(Modules.NOTIFICATION)
    let key: string | undefined
    if (value.clientEmailId !== undefined) {
      // Every try has a key of its own, as a key is used once: a try that failed keeps its record, and the next one is sent.
      const prefix = receiptEmailKeyPrefix(order.id, value.email, value.clientEmailId)
      const receipts: Array<NotificationDTO & { idempotency_key?: string | null }> = await notifications.listNotifications(
        { resource_id: order.id, to: value.email, trigger_type: RECEIPT_EMAIL_TRIGGER }, { take: null })
      const tries = receipts.filter(entry => entry.idempotency_key?.startsWith(prefix))
      const sent = tries.find(entry => entry.status === 'success')
      if (sent) return res.status(202).json({ notificationId: sent.id, savedToBilling: false })
      const waiting = tries.some(entry => entry.status === 'pending' && Date.now() - new Date(entry.created_at).getTime() < RECEIPT_EMAIL_PENDING_MS)
      if (waiting) throw new Error('an earlier try is still under way')
      key = prefix + (Math.max(0, ...tries.map(entry => Number(entry.idempotency_key!.slice(prefix.length)))) + 1)
    }
    notification = await notifications.createNotifications(
      buildReceiptNotification(order, value.email, uncaptured.map(record => record.client_payment_id), key))
    // Two requests at the same moment choose the same key, and only one of them sends.
    if (!notification) throw new Error('another request is sending it')
  } catch (error) {
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`Receipt email for order ${order.id} failed: ${message}`)
    return res.status(502).json({ code: 'receipt_email_failed', message: "The store's email provider didn't send the receipt." })
  }
  // saveToBilling is not applied yet: updating the order email can create or re-link a customer.
  return res.status(202).json({ notificationId: notification.id, savedToBilling: false })
}
