import { Text } from '@tallyui/components';
import type { OrderUnsettled } from '../lib/order-billing';

/** What an order sheet says is still open, in place of "Paid in full"; null for nothing. */
export function unsettledSentences(unsettled: OrderUnsettled | null | undefined, { money, capturedAt, refundWaiting }: {
  money: (amountMinor: number) => string; capturedAt: string | null | undefined; refundWaiting: boolean;
}) {
  if (!unsettled || refundWaiting) return null;
  const { owedMinor, inReturn } = unsettled;
  const giveBack = owedMinor < 0;
  const owed = giveBack ? `${money(-owedMinor)} to give back. Refund it in Medusa Admin.`
    : owedMinor > 0 && capturedAt ? `${money(owedMinor)} still to pay. Take it in Medusa Admin.` : null;
  if (!owed && inReturn.length === 0) return null;
  return { giveBack, owed, returns: inReturn.map(({ name, quantity }) =>
    `${quantity} × ${name} ${quantity === 1 ? 'is' : 'are'} in a return in Medusa Admin, not received yet. Receive and refund it there.`) };
}

export function OrderUnsettledNotice({ sentences: { owed, returns }, testID }: { sentences: NonNullable<ReturnType<typeof unsettledSentences>>; testID: string }) {
  return <>
    {owed ? <Text testID={`${testID}-open-owed`} className="text-sm text-warning-text">{owed}</Text> : null}
    {returns.map((text, index) => <Text key={index} testID={`${testID}-open-return-${index}`} className="text-sm text-warning-text">{text}</Text>)}
  </>;
}
