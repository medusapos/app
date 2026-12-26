import { useEffect, useRef, useState } from 'react';
import { Button, ParkedSales, Text } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import {
  PARKED_DISCARD_NEEDS_APPROVAL, PARKED_PAYMENT_ENTERED, PARKED_SALE_GONE, PARKED_SALE_SETTINGS_CHANGED, PARKED_SALE_SETTINGS_CHANGED_DISCARD,
  REGISTER_CLOSING, type ParkedCashAnswer, type useParkedSales, type useSale,
} from '@tallyui/pos';
import { RELEASE_APPROVAL_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import type { useRegister } from '../lib/register-context';
import type { useReleaseApproval } from './release-approval';

const OFFLINE = 'Connect to discard a sale that holds a payment.';
const OLD_PLUGIN = "This store's MedusaPOS plugin can't approve a discard yet.";
const NOT_OPEN = 'Open the register first, then discard this sale.';

/** The refusal of the last tab switch, with the sale it was for (null: a new sale). */
export type SwitchRefusal = { id: string | null; text: string };

interface ParkedDiscardOptions {
  refusal: SwitchRefusal | null; clearRefusal: () => void;
  sales: ReturnType<typeof useParkedSales>; sale: ReturnType<typeof useSale>;
  register: ReturnType<typeof useRegister>['register'];
  ask: ReturnType<typeof useReleaseApproval>['ask'];
  online: boolean; pluginContract: number;
  switchSale: (id: string | null) => Promise<string | null>;
  currency: string; hour12?: boolean;
}

/** Discards a parked sale that TallyUI no longer opens: `button` goes under the refusal, `panel` at the screen's root. */
export function useParkedDiscard(options: ParkedDiscardOptions) {
  const { refusal, sales, sale, switchSale, currency, hour12 } = options;
  // Its own id: a refused resume or park in the panel replaces the refusal. `held` keeps the panel open without the sale.
  const [panel, setPanel] = useState<{ id: string; held?: boolean } | null>(null);
  const row = sales.parked.find(({ id }) => id === panel?.id);
  useEffect(() => { if (panel && !panel.held && !row) setPanel(null); }, [panel, row]);
  // The register can close, and the network drop, while the manager types.
  const live = useRef(options);
  live.current = options;

  const discard = async (id: string, cash?: ParkedCashAnswer) => {
    if (live.current.register.closing) throw new Error(REGISTER_CLOSING);
    try { await live.current.sales.discard(id); return true; }
    catch (error) {
      if (!(error instanceof Error) || (error.message !== PARKED_DISCARD_NEEDS_APPROVAL && error.message !== PARKED_PAYMENT_ENTERED)) throw error;
    }
    const { online, pluginContract, ask, register: { session } } = live.current;
    if (!online) throw new Error(OFFLINE);
    if (pluginContract < RELEASE_APPROVAL_PLUGIN_CONTRACT) throw new Error(OLD_PLUGIN);
    if (session?.status !== 'open') throw new Error(NOT_OPEN);
    const money = (amount: number) => formatMoney({ currency, amount });
    const parked = live.current.sales.parked.find((other) => other.id === id);
    const paid = parked?.paidMinor ?? 0;
    const approval = await ask({ offlineText: OFFLINE, context: [
      `A manager's admin login approves discarding this sale of ${money(parked?.totalMinor ?? 0)}.`,
      paid > 0 && `Paid on it: ${money(paid)}.`,
      cash && `The cash of ${money(cash.amountMinor)} ${cash.answer === 'given_back' ? 'was given back' : 'stays in the drawer'}.`,
    ].filter(Boolean).join(' ') });
    if (!approval) return false;
    if (live.current.register.closing) throw new Error(REGISTER_CLOSING);
    const sessionId = await live.current.register.requireOpen().catch(() => null);
    if (!sessionId) throw new Error(NOT_OPEN);
    await live.current.sales.discardWithApproval(id, { sessionId, approvedBy: approval.approvedBy, approvedByName: approval.approvedByName, cash });
    return true;
  };
  const onDiscard = async (id: string, cash?: ParkedCashAnswer) => {
    // Held while it runs, and after it when the sale is gone: the panel is where TallyUI says what to do with its cash.
    setPanel({ id, held: true });
    let held = false;
    try {
      if (await discard(id, cash)) { live.current.clearRefusal(); setPanel(null); }
    } catch (error) {
      held = error instanceof Error && error.message === PARKED_SALE_GONE;
      throw error;
    } finally { setPanel((open) => open && { id, held }); }
  };

  const offered = refusal && (refusal.text === PARKED_SALE_SETTINGS_CHANGED || refusal.text === PARKED_SALE_SETTINGS_CHANGED_DISCARD)
    ? sales.parked.find(({ id }) => id === refusal.id) : undefined;
  const button = offered ? <Button testID="open-sale-discard" variant="outline" className="mx-3 mb-2 min-h-11" onPress={() => setPanel({ id: offered.id })}>
    <Text>Discard sale</Text>
  </Button> : null;
  const element = panel ? <ParkedSales open onOpenChange={(open) => { if (!open) setPanel(null); }} sale={sale} parked={row ? [row] : []}
    discardCash={sales.discardCash} onDiscard={onDiscard} onResume={switchSale} onPark={() => switchSale(null)} currency={currency} hour12={hour12} /> : null;
  return { button, panel: element };
}
