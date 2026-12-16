export interface RefundPayment { id: string; providerId: string; amountMinor: number; capturedMinor: number; refundedMinor: number; terminalClientPaymentId?: string }
export interface MoneyEntry { paymentId: string; totalMinor: number; startedAt: string | null; refundId: string | null; failedAt?: string }
type Share = Pick<MoneyEntry, 'paymentId' | 'totalMinor'>

export function planMoney(input: { split: Share[]; payments: RefundPayment[]; terminalTenderIds: string[]; systemPaymentId: string | null; totalMinor: number }): MoneyEntry[] {
  const amounts = new Map<string, number>()
  let rest = input.totalMinor
  for (const share of input.split) {
    if (!input.terminalTenderIds.includes(share.paymentId)) continue
    const payment = input.payments.find(candidate => candidate.terminalClientPaymentId === share.paymentId)
    if (!payment) throw new Error(`terminal tender ${share.paymentId} has no live Medusa payment`)
    amounts.set(payment.id, (amounts.get(payment.id) ?? 0) + share.totalMinor)
    rest -= share.totalMinor
  }
  if (rest > 0) {
    if (!input.systemPaymentId) throw new Error('No system payment for the rest of the refund')
    amounts.set(input.systemPaymentId, rest)
  }
  return [...amounts].filter(([, amount]) => amount > 0).map(([paymentId, totalMinor]) => ({ paymentId, totalMinor, startedAt: null, refundId: null }))
}

export function terminalEntriesUnchanged(before: Share[], after: Share[], terminalIds: string[]): boolean {
  const terminal = (entries: Share[]) => entries.filter(entry => terminalIds.includes(entry.paymentId))
  const original = terminal(before), placed = terminal(after)
  return original.length === placed.length && original.every((entry, index) => entry.paymentId === placed[index].paymentId && entry.totalMinor === placed[index].totalMinor)
}
