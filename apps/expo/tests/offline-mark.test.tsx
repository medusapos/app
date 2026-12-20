// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfflineMark } from '../components/offline-mark';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { createPosConnector } from '../lib/pos-connector';
import { useNetworkOnline } from '../lib/use-network-online';

const snapshot: CatalogueSnapshot = {
  owner: 'sale', baseUrl: 'https://store.test', products: [], traits: createPosConnector().traits.product,
  currency: 'EUR', status: 'ready',
};
let session: { baseUrl: string } | null;
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session }) }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
beforeEach(() => {
  session = { baseUrl: snapshot.baseUrl };
  vi.mocked(useNetworkOnline).mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
});

it('renders nothing while online', () => {
  const { container } = render(<OfflineMark testID="connection-mark" />);
  expect(container.firstChild).toBeNull();
});

it('shows and labels the mark as Offline while offline', () => {
  vi.mocked(useNetworkOnline).mockReturnValue(false);
  render(<OfflineMark testID="connection-mark" />);
  const mark = screen.getByTestId('connection-mark');
  expect(mark.textContent).toBe('Offline');
  expect(mark.getAttribute('aria-label')).toBe('Offline');
});

it('shows Offline while online when the current store is offline', () => {
  publishCatalogue({ ...snapshot, pullState: 'offline' });
  render(<OfflineMark testID="connection-mark" />);
  expect(screen.getByTestId('connection-mark').textContent).toBe('Offline');
});

it.each(['connecting', 'syncing', 'synced', 'error', undefined] as const)('renders nothing while online with pull state %s', (pullState) => {
  publishCatalogue({ ...snapshot, pullState });
  render(<OfflineMark testID="connection-mark" />);
  expect(screen.queryByTestId('connection-mark')).toBeNull();
});

it('ignores another store being offline while online', () => {
  publishCatalogue({ ...snapshot, baseUrl: 'https://other.test', pullState: 'offline' });
  render(<OfflineMark testID="connection-mark" />);
  expect(screen.queryByTestId('connection-mark')).toBeNull();
});

it('ignores an offline store without a session while online', () => {
  session = null;
  publishCatalogue({ ...snapshot, pullState: 'offline' });
  render(<OfflineMark testID="connection-mark" />);
  expect(screen.queryByTestId('connection-mark')).toBeNull();
});

it('shows Offline without a network even when the store is synced', () => {
  vi.mocked(useNetworkOnline).mockReturnValue(false);
  publishCatalogue({ ...snapshot, pullState: 'synced' });
  render(<OfflineMark testID="connection-mark" />);
  expect(screen.getByTestId('connection-mark').textContent).toBe('Offline');
});

it('shows the mark when the pull goes offline and clears it when synced', () => {
  render(<OfflineMark testID="connection-mark" />);
  expect(screen.queryByTestId('connection-mark')).toBeNull();
  act(() => publishCatalogue({ ...snapshot, pullState: 'offline' }));
  expect(screen.getByTestId('connection-mark').textContent).toBe('Offline');
  act(() => publishCatalogue({ ...snapshot, pullState: 'synced' }));
  expect(screen.queryByTestId('connection-mark')).toBeNull();
});
