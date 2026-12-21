import type { PrinterProfile } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { buildPrinterSetupReport } from './setup-report';

const app = { version: '1.2.3', platform: 'web' };
const printer: PrinterProfile = {
  id: 'front', name: 'Front till', connectionType: 'network', vendor: 'epson', address: '192.168.40.77',
  port: 9100, columns: 42, codePage: 'cp437', isDefault: true, autoOpenDrawer: false,
};

it('reports the network printer settings and failed test without the address', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  const lastTest = { status: 'failed', message: "Couldn't print." } as const;
  const text = buildPrinterSetupReport({ app, printer, lastTest, now });
  expect(JSON.parse(text)).toEqual({
    generatedAt: now.toISOString(), app,
    printer: {
      name: 'Front till', vendor: 'epson', connectionType: 'network', port: 9100, columns: 42,
      codePage: 'cp437', isDefault: true, autoOpenDrawer: false, hasAddress: true,
    },
    lastTest: { status: 'failed', message: "Couldn't print." },
  });
  expect(text).not.toContain('192.168.40.77');
});

it('excludes credentials, backend URL, addresses and customer details even if the profile grows', () => {
  const extended = {
    ...printer, token: 'tok_SECRET', baseUrl: 'https://shop.example',
    storeAddress: 'Nørregade 1', customerEmail: 'jane@example.com',
  } as PrinterProfile;
  const text = buildPrinterSetupReport({ app, printer: extended, lastTest: null });
  for (const value of ['tok_SECRET', 'shop.example', 'Nørregade', 'jane@example.com', '192.168']) {
    expect(text).not.toContain(value);
  }
});
