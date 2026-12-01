import { expect } from '@playwright/test';
import { adminToken, stockBySku, test } from './helpers';

test('a spec file starts with the seeded stock', async () => {
  expect(await stockBySku(await adminToken())).toEqual({ 'E2E-1': 50, 'E2E-2': 50, 'E2E-3': 50, 'E2E-4': 50, 'E2E-5': 2 });
});
