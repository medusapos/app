// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { EmptyState } from './empty-state';

afterEach(cleanup);

it('gives the title and description separate test IDs', () => {
  render(<EmptyState testID="x" title="Empty title" description="Empty description" />);
  expect(screen.getByTestId('x').textContent).toBe('Empty title');
  expect(screen.getByTestId('x-description').textContent).toBe('Empty description');
});
