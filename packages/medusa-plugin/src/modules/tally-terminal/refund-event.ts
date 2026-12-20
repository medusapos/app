// Medusa sends its refund id as the idempotency key. Stripe records it on refund.created, linking the refund to that request.
// Incomplete or ambiguous evidence returns null so the refund stays parked.
import type { StripeTerminal } from './stripe-terminal'

// Allow a minute before the refund timestamp for clock skew.
const BEFORE_SECONDS = 60
// Allow ten minutes for Stripe to create the event.
const AFTER_SECONDS = 600
// Bound the search without accepting a match from a partial window.
const MAX_PAGES = 20

export async function refundIdempotencyKey(stripe: Pick<StripeTerminal, 'listRefundEvents'>,
  refund: { id: string; created: number }): Promise<string | null> {
  try {
    const filters = { 'created[gte]': refund.created - BEFORE_SECONDS, 'created[lte]': refund.created + AFTER_SECONDS }
    let starting_after: string | undefined, key: string | null = null
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, has_more } = await stripe.listRefundEvents({ ...filters, starting_after })
      if (!Array.isArray(data) || typeof has_more !== 'boolean') return null
      for (const event of data) {
        if (event?.type !== 'refund.created' || typeof event.id !== 'string' || typeof event.data?.object?.id !== 'string') return null
        if (event.data.object.id !== refund.id) continue
        if (key !== null || !event.request || typeof event.request !== 'object') return null
        const value = event.request.idempotency_key
        if (typeof value !== 'string' || !value) return null
        key = value
      }
      if (!has_more) return key
      if (!data.length) return null
      starting_after = data[data.length - 1].id
    }
    return null
  } catch {
    return null
  }
}
