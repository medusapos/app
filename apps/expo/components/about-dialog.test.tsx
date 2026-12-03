// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AboutDialog, RELEASE_NOTES_URL } from './about-dialog';
import { readPluginInfoSummary } from '../lib/plugin-contract';
import { resetPluginSummary } from '../lib/plugin-summary';
import { version as appVersion } from '../package.json';

vi.mock('../lib/plugin-contract', () => ({ readPluginInfoSummary: vi.fn() }));

const store = { baseUrl: 'https://store.test', token: 't' };
const read = vi.mocked(readPluginInfoSummary);
const text = (testID: string) => screen.getByTestId(testID).textContent;

async function mount({ open = true, onOpenChange = vi.fn() } = {}) {
  render(<><AboutDialog open={open} onOpenChange={onOpenChange} store={store} /><PortalHost /></>);
  await act(async () => {});
  return onOpenChange;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  resetPluginSummary();
  vi.restoreAllMocks();
  read.mockReset();
});

describe('AboutDialog (DEMO 01.1)', () => {
  it('shows the app version, the platform and, once read on open, the plugin version and contract', async () => {
    read.mockResolvedValue({ contract: 14, version: '1.4.0', medusaVersion: '2.21.0' });
    await mount();
    expect(screen.getByText('About MedusaPOS')).toBeTruthy();
    expect(text('about-app-version')).toBe(appVersion);
    expect(text('about-platform')).toBe('Web');
    expect(text('about-plugin-version')).toBe('1.4.0');
    expect(text('about-medusa-version')).toBe('2.21.0');
    expect(text('about-plugin-contract')).toBe('14');
    expect(read).toHaveBeenCalledExactlyOnceWith(store);
    const [plugin, medusa, contract] = ['about-plugin-version', 'about-medusa-version', 'about-plugin-contract'].map((id) => screen.getByTestId(id));
    expect(plugin.compareDocumentPosition(medusa) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(medusa.compareDocumentPosition(contract) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    [{ contract: null, version: null, medusaVersion: null }, 'Not reachable', 'Not reachable', '—'],
    [{ contract: 3, version: null, medusaVersion: null }, 'Unknown', 'Unknown', '3'],
    [{ contract: 0, version: '0.9.0', medusaVersion: '2.20.1' }, '0.9.0', '2.20.1', '0'],
  ])('a read answering %o shows %s, %s and %s', async (summary, version, medusa, contract) => {
    read.mockResolvedValue(summary);
    await mount();
    expect(text('about-plugin-version')).toBe(version);
    expect(text('about-medusa-version')).toBe(medusa);
    expect(text('about-plugin-contract')).toBe(contract);
  });

  it('shows Checking… while the first read is pending', async () => {
    read.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(text('about-plugin-version')).toBe('Checking…');
    expect(text('about-medusa-version')).toBe('Checking…');
    expect(text('about-plugin-contract')).toBe('—');
  });

  it('Close calls onOpenChange(false); Release Notes opens the releases list in a new tab', async () => {
    read.mockResolvedValue({ contract: 14, version: '1.4.0', medusaVersion: '2.21.0' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const onOpenChange = await mount();
    fireEvent.click(screen.getByTestId('about-close'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByTestId('about-release-notes'));
    expect(open).toHaveBeenCalledExactlyOnceWith(RELEASE_NOTES_URL, '_blank', 'noopener,noreferrer');
  });

  it('closed, it draws nothing and reads nothing', async () => {
    await mount({ open: false });
    expect(screen.queryByTestId('about-dialog')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});
