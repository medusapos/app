// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfflineMark } from '../components/offline-mark';
import { useNetworkOnline } from '../lib/use-network-online';

vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
beforeEach(() => { vi.mocked(useNetworkOnline).mockReturnValue(true); });
afterEach(cleanup);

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
