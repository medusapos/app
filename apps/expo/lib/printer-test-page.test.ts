// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { printerTestPageBytes } from './printer-test-page';

it.each([32, 42])('prints a %i-column diagnostic page without a drawer pulse', (columns) => {
  const bytes = printerTestPageBytes({
    id: 'counter', name: 'A & B <Front>', connectionType: 'network', columns, autoOpenDrawer: true,
  }, '2026-12-22');
  const page = String.fromCharCode(...bytes);
  const ruler = '1234567890'.repeat(5).slice(0, columns);
  expect(page).toContain('1 COLUMN RULER\n' + ruler + '\nMust end flush right.\n');
  expect(page).toContain('Width' + (columns + ' columns').padStart(columns - 5) + '\n');
  expect(page).toContain('A & B <Front>');
  expect(page).toContain('2026-12-22');
  expect(page).toContain('https://medusapos.com');
  expect(page).toContain('MEDUSAPOS-TEST');
  expect(page).toContain('5901234123457');
  expect(page).not.toContain('\x1bp');
  expect(page).not.toContain('\x10\x14\x01');
});
