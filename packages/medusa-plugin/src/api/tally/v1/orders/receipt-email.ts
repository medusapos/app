import type { CreateNotificationDTO } from '@medusajs/framework/types'
import { decorateCartTotals, validateEmail } from '@medusajs/framework/utils'
import { currencyDecimals, majorToMinor } from '../../../../workflows/tally-order-create/money'
import { medusaSumMinor } from '../../../../workflows/tally-order-refund/price'

// The store's email provider maps this id to its own template.
export const RECEIPT_EMAIL_TEMPLATE = 'tally-pos-receipt'
export const RECEIPT_EMAIL_TRIGGER = 'tally.receipt_email'
// The longest address SMTP allows (RFC 5321 path limit).
export const MAX_EMAIL_LENGTH = 254
export const MAX_CLIENT_EMAIL_ID_LENGTH = 64
// A send without a result after this long stopped half way, so the next try sends again: well past the till's 30-second limit.
export const RECEIPT_EMAIL_PENDING_MS = 5 * 60_000

export type ReceiptEmailRequest = { email: string; saveToBilling: boolean; clientEmailId?: string }
/** What the keys of one email's tries start with; the number of the try follows. As JSON, no id can pass for the start of another. */
export const receiptEmailKeyPrefix = (orderId: string, to: string, clientEmailId: string) =>
  `${RECEIPT_EMAIL_TRIGGER}:${JSON.stringify([orderId, to, clientEmailId])}:`

export function parseReceiptEmailBody(body: unknown): { ok: true; value: ReceiptEmailRequest } | { ok: false; message: string } {
  const plain = typeof body === 'object' && body !== null &&
    (Object.getPrototypeOf(body) === Object.prototype || Object.getPrototypeOf(body) === null)
  const payload = (plain ? body : {}) as Record<string, unknown>
  const errors: string[] = []
  let validEmail = typeof payload.email === 'string' && payload.email.length > 0 && payload.email.length <= MAX_EMAIL_LENGTH
  if (validEmail) {
    try { validateEmail(payload.email as string) } catch { validEmail = false }
  }
  if (!validEmail) errors.push('email: expected an email address of at most 254 characters')
  if ('saveToBilling' in payload && typeof payload.saveToBilling !== 'boolean') errors.push('saveToBilling: expected a boolean')
  const { clientEmailId } = payload
  if ('clientEmailId' in payload && !(typeof clientEmailId === 'string' && clientEmailId.length > 0 &&
    clientEmailId.length <= MAX_CLIENT_EMAIL_ID_LENGTH)) errors.push('clientEmailId: expected a string of 1 to 64 characters')
  if (errors.length) return { ok: false, message: errors.join('; ') }
  return { ok: true, value: { email: payload.email as string, saveToBilling: (payload.saveToBilling ?? false) as boolean,
    ...(clientEmailId !== undefined && { clientEmailId: clientEmailId as string }) } }
}

type Raw = { value: string | number }
type Rows<T> = Array<T | null> | null
type Charge = { is_tax_inclusive?: boolean; tax_lines?: Rows<{ rate: number }>
  adjustments?: Rows<{ raw_amount: Raw; is_tax_inclusive?: boolean }> }
type ReceiptItem = Charge & { id: string; title: string; variant_title?: string | null; variant_sku?: string | null
  raw_quantity: Raw; raw_unit_price: Raw; raw_total: Raw; metadata?: Record<string, unknown> | null
  detail?: { return_received_quantity?: unknown; return_dismissed_quantity?: unknown } | null }
export type ReceiptOrder = {
  id: string; display_id: number; currency_code: string; created_at: string | Date; is_draft_order?: boolean | null
  metadata?: Record<string, unknown> | null
  raw_total: Raw; raw_subtotal: Raw; raw_tax_total: Raw; raw_discount_total: Raw; raw_shipping_total: Raw
  items?: Rows<ReceiptItem>
  shipping_methods?: Rows<Charge & { id: string; raw_amount: Raw; metadata?: Record<string, unknown> | null }>
  billing_address?: { first_name?: string | null; last_name?: string | null; company?: string | null } | null
  payment_collections?: Rows<{ payments?: Rows<{ canceled_at?: unknown; refunds?: Rows<{ raw_amount: Raw }> }> }>
}

export function isTillOrder(order: { is_draft_order?: boolean | null; metadata?: Record<string, unknown> | null }): boolean {
  return typeof order.metadata?.tally_client_id === 'string' && order.is_draft_order !== true
}

export type ReceiptEmailData = {
  order: { id: string; displayId: string; clientOrderId: string; createdAt: string; currencyCode: string; exponent: number
    items: Array<{ title: string; variantTitle: string | null; sku: string | null; quantity: number; unitPriceMinor: number; totalMinor: number
      returnedQuantity: number }>
    subtotalMinor: number; taxTotalMinor: number; discountTotalMinor: number; shippingTotalMinor: number; totalMinor: number
    refundedMinor: number
    payments: ReceiptPayment[]; note: string | null; customer: { name: string | null; company: string | null }
    customerTaxIds: ReceiptTaxId[] }
  posTotals: Record<string, unknown> | null
}

export type ReceiptTaxId = { type: string; value: string; country?: string }
export type ReceiptPayment = { method: string; methodId: string | null; amountMinor: number; tenderedMinor: number | null; changeMinor: number | null }

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))

// The stored values as they are; labels are the template's job, from WCPOS_TAX_ID_LABELS in @tallyui/pos.
function receiptTaxIds(stored: unknown): ReceiptTaxId[] {
  if (!Array.isArray(stored)) return []
  return stored.flatMap((entry): ReceiptTaxId[] => {
    if (!isPlainObject(entry)) return []
    const { type, value, country } = entry
    if (typeof type !== 'string' || !type || typeof value !== 'string' || !value) return []
    return [typeof country === 'string' ? { type, value, country } : { type, value }]
  })
}

// The amounts the till recorded. Only these fields: the stored payment also holds references, which must not reach the email.
// `uncaptured` holds the clientPaymentIds of reader payments the store has not captured: the email never says those paid.
function receiptPayments(stored: unknown, uncaptured: string[]): ReceiptPayment[] {
  if (!Array.isArray(stored)) return []
  const minor = (value: unknown) => Number.isSafeInteger(value) ? value as number : null
  return stored.flatMap((entry): ReceiptPayment[] => {
    if (!isPlainObject(entry)) return []
    const { method, methodId } = entry
    if (uncaptured.includes(entry.clientPaymentId as string)) return []
    const amountMinor = minor(entry.amountMinor)
    if (typeof method !== 'string' || !method || amountMinor === null) return []
    return [{ method, methodId: typeof methodId === 'string' ? methodId : null, amountMinor,
      tenderedMinor: minor(entry.tenderedMinor), changeMinor: minor(entry.changeMinor) }]
  })
}

// One source as a whole: a name from one and a company from the other could belong to two people.
function receiptCustomer(stored: unknown, address: ReceiptOrder['billing_address']) {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
  // order.create stores the till's own address, so its keys are camelCase (tally-order-create/plan.ts).
  const [first, last, company] = isPlainObject(stored)
    ? [stored.firstName, stored.lastName, stored.company] : [address?.first_name, address?.last_name, address?.company]
  return { name: [text(first), text(last)].filter(Boolean).join(' ') || null, company: text(company) || null }
}

const present = <T>(rows: Rows<T> | undefined): T[] => (rows ?? []).filter((row): row is NonNullable<typeof row> => row !== null) as T[]

// Units that came back. A requested return is still with the customer, and Medusa's totals still count it.
const returnedQuantity = ({ detail }: ReceiptItem): number =>
  Number(detail?.return_received_quantity ?? 0) + Number(detail?.return_dismissed_quantity ?? 0)

/**
 * The sale's figures after a return: Medusa's totals cover only the units that stayed, so its own calculation runs again on
 * copies without `detail` (it changes what it is given). Null keeps the order's current figures.
 */
function soldFigures(order: ReceiptOrder, exponent: number) {
  const items = present(order.items)
  if (!items.some(item => returnedQuantity(item) > 0)) return null
  // An exchange or an order edit added an item without the till's mark, so the order's items are no longer the sale's.
  if (items.some(item => item.raw_unit_price?.value == null || !(item.metadata?.tally_line_uuid || item.metadata?.tally_fee_uuid))) return null
  const charge = ({ is_tax_inclusive, tax_lines, adjustments }: Charge) => ({ is_tax_inclusive,
    tax_lines: present(tax_lines).map(({ rate }) => ({ rate })),
    adjustments: present(adjustments).map(entry => ({ amount: entry.raw_amount.value, is_tax_inclusive: entry.is_tax_inclusive })) })
  try {
    const sold: ReturnType<typeof decorateCartTotals> & { items?: { total: unknown }[] } = decorateCartTotals({
      items: items.map(item => ({ ...charge(item), id: item.id, unit_price: item.raw_unit_price.value, quantity: item.raw_quantity.value })),
      // Shipping without the till's mark was charged later, for the return itself, so it is not part of the sale.
      shipping_methods: present(order.shipping_methods).filter(method => method.metadata?.tally_shipping_uuid)
        .map(method => ({ ...charge(method), id: method.id, amount: method.raw_amount.value })),
    })
    const minor = (amount: unknown) => majorToMinor((amount as { raw: Raw }).raw.value, exponent)
    return { itemTotals: sold.items!.map(item => minor(item.total)), figures: {
      subtotalMinor: minor(sold.subtotal), taxTotalMinor: minor(sold.tax_total), discountTotalMinor: minor(sold.discount_total),
      shippingTotalMinor: minor(sold.shipping_total), totalMinor: minor(sold.total) } }
  } catch { return null }
}

export function buildReceiptNotification(order: ReceiptOrder, to: string,
  uncapturedPaymentIds: string[] = [], idempotencyKey?: string): CreateNotificationDTO & { data: ReceiptEmailData } {
  const exponent = currencyDecimals(order.currency_code)
  const metadata = order.metadata ?? {}
  const totals = metadata.tally_pos_totals
  const sold = soldFigures(order, exponent)
  const refunds = present(order.payment_collections).flatMap(collection => present(collection.payments))
    .filter(payment => payment.canceled_at == null).flatMap(payment => present(payment.refunds))
  return {
    to, channel: 'email', template: RECEIPT_EMAIL_TEMPLATE, trigger_type: RECEIPT_EMAIL_TRIGGER,
    resource_id: order.id, resource_type: 'order', ...(idempotencyKey !== undefined && { idempotency_key: idempotencyKey }),
    data: {
      order: {
        id: order.id, displayId: String(order.display_id), clientOrderId: metadata.tally_client_id as string,
        createdAt: typeof metadata.tally_created_at === 'string' ? metadata.tally_created_at : new Date(order.created_at).toISOString(),
        currencyCode: order.currency_code, exponent,
        // Money fields are minor units, the same as tally_pos_totals, so the template formats both one way.
        items: present(order.items).map((item, index) => ({
          title: item.title, variantTitle: item.variant_title ?? null, sku: item.variant_sku ?? null,
          quantity: Number(item.raw_quantity.value), unitPriceMinor: majorToMinor(item.raw_unit_price.value, exponent),
          totalMinor: sold?.itemTotals[index] ?? majorToMinor(item.raw_total.value, exponent), returnedQuantity: returnedQuantity(item),
        })),
        subtotalMinor: majorToMinor(order.raw_subtotal.value, exponent), taxTotalMinor: majorToMinor(order.raw_tax_total.value, exponent),
        discountTotalMinor: majorToMinor(order.raw_discount_total.value, exponent),
        shippingTotalMinor: majorToMinor(order.raw_shipping_total.value, exponent), totalMinor: majorToMinor(order.raw_total.value, exponent),
        ...sold?.figures, refundedMinor: medusaSumMinor(exponent, refunds.map(refund => refund.raw_amount.value)),
        customerTaxIds: receiptTaxIds(metadata.tally_customer_tax_ids),
        payments: receiptPayments(metadata.tally_payments, uncapturedPaymentIds),
        note: typeof metadata.tally_note === 'string' && metadata.tally_note.trim() ? metadata.tally_note : null,
        customer: receiptCustomer(metadata.tally_customer_billing, order.billing_address),
      },
      posTotals: typeof totals === 'object' && totals !== null && !Array.isArray(totals)
        ? structuredClone(totals) as Record<string, unknown> : null,
    },
  }
}
