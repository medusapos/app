import { useEffect, useRef, useState } from 'react';
import { Button, ParkedSales, Text } from '@tallyui/components';
import { formatMoney, type StoreSettings } from '@tallyui/core';
import {
  PARKED_DISCARD_NEEDS_APPROVAL, PARKED_PAYMENT_ENTERED, PARKED_SALE_GONE, PARKED_SALE_SETTINGS_CHANGED, PARKED_SALE_SETTINGS_CHANGED_DISCARD,
  REGISTER_CLOSING, capturedMinor, type ParkedCashAnswer, type Payment, type useParkedSales, type useSale,
} from '@tallyui/pos';
import { RELEASE_APPROVAL_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import type { useRegister } from '../lib/register-context';
import type { useReleaseApproval } from './release-approval';

const OFFLINE = 'Connect to discard a sale that holds a payment.';
const OLD_PLUGIN = "This store's MedusaPOS plugin can't approve a discard yet. Update the plugin on the store.";
const NOT_OPEN = 'Open the register first, then discard this sale.';
const COUNTING = 'The drawer is being counted. Cancel the count, or finish it and open the register again, then discard this sale.';
const SETTINGS_CHANGED = "The store's settings changed. Press the sale's tab again to see whether it opens now.";

/** The refusal of the last tab switch, with the sale it was for (null: a new sale). */
export type SwitchRefusal = { id: string | null; text: string; pricing?: StoreSettings };

interface ParkedDiscardOptions {
  refusal: SwitchRefusal | null; setRefusal: (refusal: SwitchRefusal | null) => void;
  drafts: Parameters<typeof useParkedSales>[0]; sales: ReturnType<typeof useParkedSales>; sale: ReturnType<typeof useSale>;
  register: ReturnType<typeof useRegister>['register'];
  ask: ReturnType<typeof useReleaseApproval>['ask'];
  online: boolean; pluginContract: number;
  switchSale: (id: string | null) => Promise<string | null>;
  /** The same object for as long as the store's settings are the same. */
  pricing: StoreSettings; hour12?: boolean;
}

/** Discards a parked sale that TallyUI no longer opens: `button` goes under the refusal, `panel` at the screen's root. */
export function useParkedDiscard(options: ParkedDiscardOptions) {
  const { refusal, sales, sale, switchSale, pricing, pricing: { currency }, hour12 } = options;
  // Its own id: a refused resume or park in the panel replaces the refusal. `held` keeps the panel open without the sale.
  const [panel, setPanel] = useState<{ id: string; pricing: StoreSettings; held?: boolean; running?: boolean } | null>(null);
  const row = sales.parked.find(({ id }) => id === panel?.id);
  useEffect(() => { if (panel && (panel.pricing !== pricing || (!panel.held && !row))) setPanel(null); }, [panel, pricing, row]);
  // The register can close, and the network drop, while the manager types.
  const live = useRef(options);
  live.current = options;

  const discard = async (id: string, cash?: ParkedCashAnswer) => {
    // The figures and the cash question hold only for the settings the sale was refused under: `pricing` of the panel's render.
    const checkSettings = () => { if (live.current.pricing !== pricing) throw new Error(SETTINGS_CHANGED); };
    checkSettings();
    if (live.current.register.closing) throw new Error(REGISTER_CLOSING);
    try { await live.current.sales.discard(id); return true; }
    catch (error) {
      if (!(error instanceof Error) || (error.message !== PARKED_DISCARD_NEEDS_APPROVAL && error.message !== PARKED_PAYMENT_ENTERED)) throw error;
    }
    // Captured money that isn't cash; undefined when the draft can't be read.
    const card = await (async () => capturedMinor((JSON.parse((await live.current.drafts!.findOne(id).exec())!.toJSON().data).payments as Payment[])
      .filter(({ method }) => method !== 'cash')))().catch(() => undefined);
    const { online, pluginContract, ask, register: { session } } = live.current;
    if (!online) throw new Error(OFFLINE);
    if (pluginContract < RELEASE_APPROVAL_PLUGIN_CONTRACT) throw new Error(OLD_PLUGIN);
    if (session?.status !== 'open') throw new Error(session?.status === 'counting' ? COUNTING : NOT_OPEN);
    const money = (amount: number) => formatMoney({ currency, amount });
    const parked = live.current.sales.parked.find((other) => other.id === id);
    const paid = parked?.paidMinor ?? 0;
    const approval = await ask({ offlineText: OFFLINE, context: [
      `A manager's admin login approves discarding this sale of ${money(parked?.totalMinor ?? 0)}.`,
      paid > 0 && `Paid on it: ${money(paid)}.`,
      card ? `The ${money(card)} paid by card isn't refunded by this.`
        : card === undefined && parked?.paidMinor !== 0 && parked?.paidMinor !== cash?.amountMinor && "Money paid by card isn't refunded by this.",
      cash && `The cash of ${money(cash.amountMinor)} ${cash.answer === 'given_back' ? 'was given back' : 'stays in the drawer'}.`,
    ].filter(Boolean).join(' ') });
    if (!approval) return false;
    checkSettings();
    if (live.current.register.closing) throw new Error(REGISTER_CLOSING);
    const sessionId = await live.current.register.requireOpen().catch(() => null);
    if (!sessionId) throw new Error(live.current.register.session?.status === 'counting' ? COUNTING : NOT_OPEN);
    checkSettings();
    await live.current.sales.discardWithApproval(id, { sessionId, approvedBy: approval.approvedBy, approvedByName: approval.approvedByName, cash });
    return true;
  };
  const onDiscard = async (id: string, cash?: ParkedCashAnswer) => {
    // Held while it runs, and after it when the sale is gone: the panel is where TallyUI says what to do with its cash.
    setPanel({ id, pricing, held: true, running: true });
    let held = false;
    try {
      if (await discard(id, cash)) { live.current.setRefusal(null); setPanel(null); }
    } catch (error) {
      held = error instanceof Error && error.message === PARKED_SALE_GONE;
      // A settings change has closed the panel, so the error goes where the refusal is shown.
      if (live.current.pricing !== pricing) live.current.setRefusal({ id, text: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally { setPanel((open) => open?.pricing === pricing ? { id, pricing, held } : open); }
  };

  const offered = refusal && refusal.pricing === pricing && (refusal.text === PARKED_SALE_SETTINGS_CHANGED || refusal.text === PARKED_SALE_SETTINGS_CHANGED_DISCARD)
    ? sales.parked.find(({ id }) => id === refusal.id) : undefined;
  const button = offered ? <Button testID="open-sale-discard" variant="outline" className="mx-3 mb-2 min-h-11" onPress={() => setPanel({ id: offered.id, pricing })}>
    <Text>Discard sale</Text>
  </Button> : null;
  const element = panel?.pricing === pricing ? <ParkedSales open onOpenChange={(open) => { if (!open) setPanel((shown) => shown?.running ? shown : null); }} sale={sale} parked={row ? [row] : []}
    discardCash={sales.discardCash} onDiscard={onDiscard} onResume={switchSale} onPark={() => switchSale(null)} currency={currency} hour12={hour12} /> : null;
  return { button, panel: element };
}
