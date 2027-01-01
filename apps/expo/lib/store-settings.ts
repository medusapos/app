import { useMemo, useSyncExternalStore } from 'react';
import { medusaTaxClassLabels } from '@tallyui/connector-medusa';
import { parseTaxRounding, type StoreSettings as PricingSettings, type StoreSettingsChoice } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import { LIMIT_MESSAGE, readFetch } from './limited-fetch';
import type { MedusaAdminPage } from './medusa-admin';
import { defaultStorage, NO_POS_ACCESS_MESSAGE, type Session, type SessionStorage } from './session';
import { authHeaders } from './pos-connector';

export type StoreSettings = {
  storeName: string;
  currency: string;
  location: { id: string; name: string; addressLine?: string; receiptAddress?: string; countryCode: string };
  salesChannel?: { id: string; name: string };
  regions?: { id: string; name: string; cashRoundingIncrement?: string }[];
  // Display only (Settings › Tax and Products); no price or tax is worked out from it.
  taxRates?: { name: string; rate?: number; isDefault: boolean }[];
};

// For the screen only: `locale` gives the till's decimal sign.
export function formatTaxRate({ rate, isDefault }: NonNullable<StoreSettings['taxRates']>[number], locale: string): string {
  return `${rate !== undefined ? `${rate.toLocaleString(locale, { maximumFractionDigits: 4, useGrouping: false })}%` : '—'}${isDefault ? ' · Default' : ''}`;
}

// A tax row's words: the store's name for the rate with its percent, or the name alone when it already has one.
export const taxNameWithPercent = (name: string, ratePpm: number) => name.includes('%') ? name : `${name} ${ratePpm / 10000}%`;

// One label per rate in parts per million (10 000 ppm = 1%); a rate whose rows disagree has none.
export function taxLabelsByRate(rows: readonly { ratePpm: number; label: string }[]): Record<number, string> {
  return Object.fromEntries(rows.filter((row) => rows.every((other) => other.ratePpm !== row.ratePpm || other.label === row.label))
    .map((row) => [row.ratePpm, row.label]));
}

type TaxedRow = { taxClass?: string; taxStatus?: 'taxable' | 'none'; taxFromClass?: true; custom?: true | { taxClass?: string }; taxLines: readonly { ratePpm: number }[] };
/** What names a sale's tax: the till's own `Order` (`lineItems`) or the stored `PosOrder` (`lines`). */
export type TaxedSale = { lineItems?: readonly TaxedRow[]; lines?: readonly TaxedRow[]; fees?: readonly TaxedRow[]; shipping?: readonly TaxedRow[]; taxExempt?: boolean };

const OVERRIDE_PREFIX = 'override:';
const DEFAULT_CLASS = 'default';

/** The names of these Medusa rates joined with ` + `; undefined when one has none (the connector then gives its id). */
function rateNames(pricing: PricingSettings, ids: readonly string[]): string | undefined {
  const names = ids.map((id) => {
    const name = pricing.allTaxRates?.find((rate) => rate.id === id)?.name.trim();
    return name === id ? undefined : name;
  });
  return names.length && names.every(Boolean) ? names.join(' + ') : undefined;
}

/** The name behind `taxRatesPpm.default`: the rates connector-medusa's `resolveMedusaRates` picks for a sale with no product rule. */
function defaultRateName(pricing: PricingSettings): string | undefined {
  const context = pricing.pricingContext ?? {};
  if (context.tax_province !== undefined) {
    const { tax_province_default: province, tax_country_default: country } = context;
    const combines = province && context.tax_combinable?.split(',').includes(province);
    return rateNames(pricing, [province || country, combines ? country : undefined].filter((id): id is string => !!id));
  }
  // Without a province the settings don't say which rate is the default, so every rate that could be it must agree.
  const ppm = pricing.taxRatesPpm.default;
  if (!ppm || !context.tax_country) return undefined;
  const names = new Set((pricing.allTaxRates ?? []).filter(({ location, rate }) => location.country === context.tax_country && !location.region
    && Math.round(Number(rate) * 10_000) === ppm).map(({ id }) => rateNames(pricing, [id])));
  return names.size === 1 ? [...names][0] : undefined;
}

function classRateName(pricing: PricingSettings, taxClass: string): string | undefined {
  if (taxClass === DEFAULT_CLASS) return defaultRateName(pricing);
  if (!taxClass.startsWith(OVERRIDE_PREFIX) || !rateNames(pricing, taxClass.slice(OVERRIDE_PREFIX.length).split('+'))) return undefined;
  return medusaTaxClassLabels(pricing).find(({ id }) => id === taxClass)?.label;
}

/**
 * The names of the taxes on this sale, as TallyUI's receipt config `taxLabels`. A percentage has one only when every
 * row at it is known to carry the same named rate; otherwise the receipt prints `Tax n%`. Words only, and never throws:
 * it runs while a paid sale is being saved.
 */
export function saleTaxLabels(sale: TaxedSale, pricing: PricingSettings): Record<number, string> {
  try {
    // An exempt sale's rows are 0% whatever their class, so no rate's name is theirs.
    if (sale.taxExempt) return {};
    const nameOf = (taxClass: string, ratePpm: number) => Object.hasOwn(pricing.taxRatesPpm, taxClass) && pricing.taxRatesPpm[taxClass] === ratePpm
      ? classRateName(pricing, taxClass) : undefined;
    const rows = (row: TaxedRow, charge: boolean) => row.taxLines.map(({ ratePpm }) => {
      if (row.taxStatus === 'none') return { ratePpm, label: '' };
      const taxClass = row.taxClass ?? (typeof row.custom === 'object' ? row.custom.taxClass : undefined) ?? (charge || row.taxFromClass ? DEFAULT_CLASS : undefined);
      // A stored catalogue line drops its class: it is named only when every class at its percentage has one name.
      const classes = taxClass !== undefined ? [taxClass] : Object.keys(pricing.taxRatesPpm).filter((key) => pricing.taxRatesPpm[key] === ratePpm);
      const names = new Set(classes.map((key) => nameOf(key, ratePpm)));
      const name = names.size === 1 ? [...names][0] : undefined;
      return { ratePpm, label: name ? taxNameWithPercent(name, ratePpm) : '' };
    });
    return namedRates([...(sale.lineItems ?? sale.lines ?? []).flatMap((row) => rows(row, false)),
      ...[...(sale.fees ?? []), ...(sale.shipping ?? [])].flatMap((row) => rows(row, true))]);
  } catch { return {}; }
}

/** `taxLabelsByRate`, where a row without a name (`''`) leaves its whole percentage without one. */
const namedRates = (rows: readonly { ratePpm: number; label: string }[]): Record<number, string> =>
  Object.fromEntries(Object.entries(taxLabelsByRate(rows)).filter(([, label]) => label));

/**
 * The order with each tax row's name on it. The receipt builder reads it from there, so the sheet and every reprint show
 * the sale's own names: never today's settings, nor the store's copy, which adds up taxes that share a code and a rate
 * and names them by the code when their names differ.
 */
export function withTaxNames(order: PosOrder, labels: Record<number, string>): PosOrder {
  return order.taxByRate ? { ...order, taxByRate: order.taxByRate.map((row) => labels[row.ratePpm] ? { ...row, label: labels[row.ratePpm] } : row) } : order;
}

/** The Medusa Admin pages where a store that isn't set up for the till is put right. */
export type StoreSetupPage = Extract<MedusaAdminPage, 'store' | 'locations' | 'regions'>;

export class StoreSettingsError extends Error {
  /** `page`: where in Medusa Admin the missing setting is set; only a 'misconfigured' store has one. */
  constructor(readonly code: 'unauthorized' | 'forbidden' | 'unreachable' | 'misconfigured', message: string, readonly page?: StoreSetupPage) { super(message); }
}
const CACHE_PREFIX = 'medusapos.settings.';
// Per store, like the settings cache; signing out clears neither.
const CHOICE_PREFIX = 'medusapos.settings-choice.';
const PRICING_PREFIX = 'medusapos.pricing.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function isStrings(value: unknown): value is Record<string, string> {
  return isRecord(value) && !Array.isArray(value) && Object.values(value).every((entry) => typeof entry === 'string');
}
const isPpm = (rate: unknown) => typeof rate === 'number' && Number.isSafeInteger(rate) && rate >= 0;

/** The tax rates of the shop's country, the default first; undefined when the read fails or its answer has no list. */
export async function fetchTaxRates(session: Session, countryCode: string, fetchImpl = readFetch): Promise<StoreSettings['taxRates']> {
  try {
    const response = await fetchImpl(`${session.baseUrl}/admin/tax-regions?country_code=${encodeURIComponent(countryCode)}&limit=1000&fields=id,country_code,province_code,*tax_rates`, { headers: authHeaders(session.token) });
    const body: unknown = response.ok && await response.json();
    const country = isRecord(body) && Array.isArray(body.tax_regions) ? body.tax_regions.find((entry) => isRecord(entry) && entry.province_code === null) : undefined;
    return !isRecord(country) || !Array.isArray(country.tax_rates) ? undefined : country.tax_rates.flatMap((entry) => isRecord(entry) && typeof entry.name === 'string' && entry.name
      ? [{ name: entry.name, ...(Number.isFinite(entry.rate) && { rate: entry.rate as number }), isDefault: entry.is_default === true }] : [])
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  } catch { return undefined; }
}

export async function fetchStoreSettings(session: Session, fetchImpl = readFetch): Promise<StoreSettings> {
  let timedOut = false;
  async function request(path: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(`${session.baseUrl}${path}`, { headers: authHeaders(session.token) });
    } catch (error) { timedOut = error instanceof Error && error.message === LIMIT_MESSAGE; throw new StoreSettingsError('unreachable', 'Could not reach the store.'); }
    if (response.status === 401) throw new StoreSettingsError('unauthorized', 'Please sign in again.');
    if (response.status === 403) throw new StoreSettingsError('forbidden', NO_POS_ACCESS_MESSAGE);
    if (!response.ok) throw new StoreSettingsError('unreachable', 'Could not read store settings.');
    const body: unknown = await response.json().catch((error) => { timedOut = error instanceof Error && error.message === LIMIT_MESSAGE; return null; });
    if (!isRecord(body)) throw new StoreSettingsError('unreachable', 'Invalid store settings response.');
    return body;
  }

  const stores = await request('/admin/stores?fields=id,name,default_sales_channel_id,supported_currencies.currency_code,supported_currencies.is_default');
  const store: unknown = Array.isArray(stores.stores) ? stores.stores[0] : undefined;
  const currencies = isRecord(store) && Array.isArray(store.supported_currencies) ? store.supported_currencies : [];
  const defaultCurrency = currencies.filter(isRecord).find((entry) => entry.is_default === true);
  if (!defaultCurrency || typeof defaultCurrency.currency_code !== 'string' || !defaultCurrency.currency_code) {
    throw new StoreSettingsError('misconfigured', 'The store has no default currency. Set one in Medusa Admin under Settings, Store.', 'store');
  }
  if (!isRecord(store) || typeof store.default_sales_channel_id !== 'string' || !store.default_sales_channel_id) {
    throw new StoreSettingsError('misconfigured', 'The store has no default sales channel. Set one in Medusa Admin under Settings, Store.', 'store');
  }
  if (typeof store.name !== 'string') {
    throw new StoreSettingsError('misconfigured', 'The store has no name. Set one in Medusa Admin under Settings, Store.', 'store');
  }
  const currency = defaultCurrency.currency_code.toUpperCase();
  let channelId = store.default_sales_channel_id;
  let channelFromPlugin = false;
  let stockLocationId: string | undefined;
  try {
    const { saleChannel } = await request('/tally/v1/info');
    if (isRecord(saleChannel) && typeof saleChannel.id === 'string' && saleChannel.id) {
      channelId = saleChannel.id;
      channelFromPlugin = true;
      if (typeof saleChannel.stockLocationId === 'string' && saleChannel.stockLocationId) stockLocationId = saleChannel.stockLocationId;
    }
  } catch { if (timedOut) throw new StoreSettingsError('unreachable', 'Could not reach the store.'); }
  const channel = await request(`/admin/sales-channels/${channelId}?fields=id,name,stock_locations.id,stock_locations.name,stock_locations.address.*`);
  const locations = isRecord(channel.sales_channel) ? channel.sales_channel.stock_locations : undefined;
  const location: unknown = !Array.isArray(locations) ? undefined : stockLocationId
    ? locations.find((entry) => isRecord(entry) && entry.id === stockLocationId)
    : locations[0];
  if (stockLocationId && !location) {
    throw new StoreSettingsError('misconfigured',
      "The plugin's stock location is not connected to its sales channel. Connect it in Medusa Admin under Settings, Locations & Shipping.", 'locations');
  }
  if (!isRecord(location) || typeof location.id !== 'string' || typeof location.name !== 'string') {
    throw new StoreSettingsError('misconfigured', channelFromPlugin
      ? "The plugin's sales channel has no stock location. Connect one in Medusa Admin under Settings, Locations & Shipping."
      : 'The default sales channel has no stock location. Connect one in Medusa Admin under Settings, Locations & Shipping.', 'locations');
  }
  const address = location.address;
  if (!isRecord(address) || typeof address.country_code !== 'string' || !address.country_code) {
    throw new StoreSettingsError('misconfigured',
      'The stock location has no country. Set its address in Medusa Admin under Settings, Locations & Shipping.', 'locations');
  }
  const countryCode = address.country_code.toLowerCase();
  const addressLine = [address.address_1, address.city].filter((part) => typeof part === 'string' && part).join(', ') || undefined;
  const postalCity = [address.postal_code, address.city].filter((part) => typeof part === 'string' && part).join(' ');
  const receiptLines = [address.address_1, address.address_2, postalCity, address.province]
    .filter((part) => typeof part === 'string' && part);
  if (receiptLines.length) receiptLines.push(countryCode.toUpperCase());
  if (typeof address.phone === 'string' && address.phone) receiptLines.push(address.phone);
  const receiptAddress = receiptLines.join('\n') || undefined;
  const salesChannel = channel.sales_channel;
  let regions: StoreSettings['regions'];
  // A failed regions read never blocks the till; an unknown region has no cash rounding.
  try {
    const body = await request('/admin/regions?limit=1000&fields=id,name,metadata');
    if (Array.isArray(body.regions)) regions = body.regions.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') return [];
      const increment = isRecord(entry.metadata) ? entry.metadata.tally_cash_rounding_increment : undefined;
      return [{ id: entry.id, name: entry.name, ...(typeof increment === 'string' && { cashRoundingIncrement: increment }) }];
    });
  } catch { if (timedOut) throw new StoreSettingsError('unreachable', 'Could not reach the store.'); }
  // Tax rate names for the country, likewise display only and never blocking.
  const taxRates = await fetchTaxRates(session, countryCode, fetchImpl);
  // The tax rate names here are for display only; the cart's tax, tax inclusivity and the sale currency still come
  // from TallyUI's store settings (TV4).
  return {
    storeName: store.name, currency,
    location: { id: location.id, name: location.name, addressLine, ...(receiptAddress && { receiptAddress }), countryCode },
    ...(isRecord(salesChannel) && typeof salesChannel.id === 'string' && typeof salesChannel.name === 'string' && salesChannel.name
      ? { salesChannel: { id: salesChannel.id, name: salesChannel.name } } : {}),
    ...(regions !== undefined && { regions }),
    ...(taxRates !== undefined && { taxRates }),
  };
}

export function loadCachedSettings(storage: SessionStorage | null, baseUrl: string): StoreSettings | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(CACHE_PREFIX + baseUrl) ?? 'null');
    // An older entry may still carry taxRatePpm and pricesIncludeTax; they are ignored.
    if (!isRecord(value) || typeof value.storeName !== 'string' || typeof value.currency !== 'string') return null;
    const location = value.location;
    if (!isRecord(location) || typeof location.id !== 'string' || typeof location.name !== 'string'
      || typeof location.countryCode !== 'string'
      || (location.receiptAddress !== undefined && typeof location.receiptAddress !== 'string')
      || (location.addressLine !== undefined && typeof location.addressLine !== 'string')) return null;
    const salesChannel = value.salesChannel;
    const regions = Array.isArray(value.regions) && value.regions.every((entry) =>
      isRecord(entry) && typeof entry.id === 'string' && typeof entry.name === 'string')
      ? value.regions.map(({ id, name, cashRoundingIncrement }) => ({ id, name,
        ...(typeof cashRoundingIncrement === 'string' && { cashRoundingIncrement }) })) : undefined;
    const taxRates = Array.isArray(value.taxRates) && value.taxRates.every((entry) =>
      isRecord(entry) && typeof entry.name === 'string' && typeof entry.isDefault === 'boolean'
      && (entry.rate === undefined || Number.isFinite(entry.rate)))
      ? value.taxRates.map(({ name, rate, isDefault }) => ({ name, ...(rate !== undefined && { rate }), isDefault })) : undefined;
    return {
      storeName: value.storeName, currency: value.currency,
      location: { id: location.id, name: location.name, countryCode: location.countryCode, addressLine: location.addressLine,
        ...(typeof location.receiptAddress === 'string' && { receiptAddress: location.receiptAddress }) },
      ...(isRecord(salesChannel) && typeof salesChannel.id === 'string' && typeof salesChannel.name === 'string'
        ? { salesChannel: { id: salesChannel.id, name: salesChannel.name } } : {}),
      ...(regions !== undefined && { regions }),
      ...(taxRates !== undefined && { taxRates }),
    };
  } catch { return null; }
}

/** The till's stored region and channel for this store; the country always follows the stock location (D1). */
export function loadSettingsChoice(storage: SessionStorage | null, baseUrl: string): StoreSettingsChoice | undefined {
  try {
    const value: unknown = JSON.parse(storage?.getItem(CHOICE_PREFIX + baseUrl) ?? 'null');
    if (!isStrings(value)) return undefined;
    return { ...(value.region !== undefined && { region: value.region }), ...(value.channel !== undefined && { channel: value.channel }) };
  } catch { return undefined; }
}

/** Throws when storage does, so useStoreSettings reports it through onSaveError. */
export function saveSettingsChoice(storage: SessionStorage | null, baseUrl: string, choice: StoreSettingsChoice): void {
  storage?.setItem(CHOICE_PREFIX + baseUrl, JSON.stringify({ region: choice.region, channel: choice.channel }));
}

export function clearSettingsRegion(storage: SessionStorage | null, baseUrl: string): void {
  try { saveSettingsChoice(storage, baseUrl, { ...loadSettingsChoice(storage, baseUrl), region: undefined }); } catch { /* Web storage may be unavailable. */ }
}

/** The last resolved TallyUI store settings, so the till opens offline (D3). The publishable key in it is public. */
export function loadCachedPricing(storage: SessionStorage | null, baseUrl: string): PricingSettings | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PRICING_PREFIX + baseUrl) ?? 'null');
    if (!isRecord(value) || typeof value.currency !== 'string' || typeof value.pricesIncludeTax !== 'boolean'
      || !isRecord(value.taxRatesPpm) || Array.isArray(value.taxRatesPpm) || !isPpm(value.taxRatesPpm.default)
      || !Object.values(value.taxRatesPpm).every(isPpm)
      || (value.pricingContext !== undefined && !isStrings(value.pricingContext))) return null;
    const allTaxRates = value.allTaxRates;
    const validRates = Array.isArray(allTaxRates) && allTaxRates.every((entry) =>
      isRecord(entry) && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.rate === 'string'
      && isRecord(entry.location) && !Array.isArray(entry.location)
      && (entry.rules === undefined || (Array.isArray(entry.rules) && entry.rules.every((rule) =>
        isRecord(rule) && typeof rule.reference === 'string' && typeof rule.referenceId === 'string'))));
    if (!validRates && (Object.keys(value.taxRatesPpm).some((key) => key.startsWith('override:'))
      || value.pricingContext?.tax_province !== undefined)) return null;
    const taxRounding = parseTaxRounding(value.taxRounding);
    if (value.taxRounding !== undefined && taxRounding === undefined) return null;
    return {
      currency: value.currency, pricesIncludeTax: value.pricesIncludeTax,
      taxRatesPpm: value.taxRatesPpm as PricingSettings['taxRatesPpm'],
      ...(taxRounding !== undefined && { taxRounding }),
      ...(validRates && { allTaxRates }),
      ...(value.pricingContext !== undefined && { pricingContext: value.pricingContext }),
    };
  } catch { return null; }
}

export function saveCachedPricing(storage: SessionStorage | null, baseUrl: string, settings: PricingSettings): void {
  try { storage?.setItem(PRICING_PREFIX + baseUrl, JSON.stringify(settings)); } catch { /* Web storage may be unavailable. */ }
  notifyStored();
}

export function saveCachedSettings(storage: SessionStorage | null, baseUrl: string, settings: StoreSettings): void {
  try { storage?.setItem(CACHE_PREFIX + baseUrl, JSON.stringify(settings)); } catch { /* Web storage may be unavailable. */ }
  notifyStored();
}

const storedListeners = new Set<() => void>();
// After the current work: the gate also stores from inside a state update, where no other screen may be told.
const notifyStored = () => void Promise.resolve().then(() => { for (const listener of [...storedListeners]) listener(); });
const subscribeStored = (listener: () => void) => { storedListeners.add(listener); return () => { storedListeners.delete(listener); }; };

/** This store's stored settings and pricing, followed while the screen is open: only a changed text of its own renders again. */
export function useStoredSettings(baseUrl: string) {
  const read = () => { try { return JSON.stringify([CACHE_PREFIX, PRICING_PREFIX].map((prefix) => defaultStorage()?.getItem(prefix + baseUrl))); } catch { return ''; } };
  const texts = useSyncExternalStore(subscribeStored, read, read);
  return useMemo(() => ({ settings: loadCachedSettings(defaultStorage(), baseUrl), pricing: loadCachedPricing(defaultStorage(), baseUrl) }), [texts, baseUrl]);
}
