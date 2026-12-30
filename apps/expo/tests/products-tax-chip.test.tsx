// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AlertTriangleIcon } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { PercentageIcon } from '../components/filter-chip-icons';
import { ProductsTaxChip } from '../components/products-tax-chip';
import type { StoreSettings } from '../lib/store-settings';
import { setWindowWidth } from './window-width';

const till = vi.hoisted(() => ({ languageTag: 'en-GB' }));
vi.mock('expo-localization', () => ({ getLocales: () => [till] }));

const settings: StoreSettings = {
  storeName: 'Test shop', currency: 'EUR',
  location: { id: 'loc', name: 'Main shop', addressLine: 'Calle Mayor 1, Madrid', countryCode: 'es' },
  taxRates: [
    { name: 'Standard', rate: 21, isDefault: true },
    { name: 'Reduced', rate: 10, isDefault: false },
    { name: 'Other', isDefault: false },
  ],
};
const pricing = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 210000 } };

beforeEach(() => setWindowWidth(390, 844));
afterEach(() => { cleanup(); till.languageTag = 'en-GB'; });

it('opens the shop address, each rate with its Settings wording, and the pricing basis', () => {
  render(<><ProductsTaxChip settings={settings} pricing={pricing} /><PortalHost /></>);
  const chip = screen.getByTestId('products-tax-based-on');
  expect(chip.getAttribute('aria-label')).toBe('Tax based on: Shop address');
  expect(chip.textContent).toBe('Shop address');
  expect(chip.querySelector('svg')?.innerHTML).toBe(render(<PercentageIcon />).container.querySelector('svg')!.innerHTML);
  expect(screen.queryByText('Main shop')).toBeNull();
  fireEvent.click(chip);
  expect(screen.getByText('Tax based on: Shop address')).toBeTruthy();
  expect(screen.getByText('Main shop')).toBeTruthy();
  expect(screen.getByText('Calle Mayor 1, Madrid')).toBeTruthy();
  for (const [name, value] of [['Standard', '21% · Default'], ['Reduced', '10%'], ['Other', '—']]) {
    expect(within(screen.getByText(name).parentElement!).getByText(value)).toBeTruthy();
  }
  expect(screen.getByText('Prices include tax')).toBeTruthy();
});

it('on a French till writes each rate with a comma', () => {
  till.languageTag = 'fr-FR';
  const taxRates = [
    { name: 'Standard', rate: 5.5, isDefault: true }, { name: 'Reduced', rate: 5.5, isDefault: false },
    { name: 'Zero', rate: 0, isDefault: false }, { name: 'Other', isDefault: false },
  ];
  render(<><ProductsTaxChip settings={{ ...settings, taxRates }} pricing={pricing} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('products-tax-based-on'));
  for (const [name, value] of [['Standard', '5,5% · Default'], ['Reduced', '5,5%'], ['Zero', '0%'], ['Other', '—']]) {
    expect(within(screen.getByText(name).parentElement!).getByText(value)).toBeTruthy();
  }
});

it('warns for an empty list, falls back to the country code and omits unknown pricing', () => {
  const empty = { ...settings, location: { ...settings.location, addressLine: undefined }, taxRates: [] };
  render(<><ProductsTaxChip settings={empty} pricing={null} /><PortalHost /></>);
  const chip = screen.getByTestId('products-tax-based-on');
  expect(chip.querySelector('svg')?.innerHTML).toBe(render(<AlertTriangleIcon />).container.querySelector('svg')!.innerHTML);
  fireEvent.click(chip);
  expect(screen.getByText('es')).toBeTruthy();
  expect(screen.getByText('No tax rates for this address.')).toBeTruthy();
  expect(screen.queryByText(/Prices (include|exclude) tax/)).toBeNull();
});

it('renders nothing for unknown settings or unknown rates', () => {
  const view = render(<ProductsTaxChip settings={null} pricing={pricing} />);
  expect(view.container.firstChild).toBeNull();
  view.rerender(<ProductsTaxChip settings={{ ...settings, taxRates: undefined }} pricing={pricing} />);
  expect(view.container.firstChild).toBeNull();
});
