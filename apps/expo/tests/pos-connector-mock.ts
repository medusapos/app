import type { TallyConnector } from '@tallyui/core';
import { vi } from 'vitest';

export const capabilities = vi.fn<NonNullable<TallyConnector['capabilities']>>();
export const storeSettings = vi.fn<NonNullable<TallyConnector['storeSettings']>>();
export const storeClock = vi.fn<NonNullable<TallyConnector['storeClock']>>();

export async function mockPosConnector(importOriginal: () => Promise<typeof import('../lib/pos-connector')>) {
  const actual = await importOriginal();
  return { ...actual, createPosConnector: (...args: Parameters<typeof actual.createPosConnector>) => ({ ...actual.createPosConnector(...args), capabilities, storeSettings, storeClock }) };
}
