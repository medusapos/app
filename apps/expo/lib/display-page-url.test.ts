import { expect, it } from 'vitest';
import { displayPageUrl } from './display-page-url';

it.each(['https://till.test', 'https://till.test/'])('builds the display URL with an encoded store for %s', (origin) => {
  expect(displayPageUrl(origin, 'https://store.test')).toBe('https://till.test/display?store=https%3A%2F%2Fstore.test');
});
