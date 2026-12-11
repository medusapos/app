// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ListSkeleton } from '../components/list-skeleton';

afterEach(cleanup);

it('renders 15 lines by default with an accessible label instead of visible text', () => {
  render(<ListSkeleton label="Loading x" />);
  const skeleton = screen.getByLabelText('Loading x');
  expect(within(skeleton).getAllByTestId('list-skeleton-line')).toHaveLength(15);
  expect(screen.queryByText('Loading x')).toBeNull();
});

it('renders eight lines for two rows and four columns', () => {
  render(<ListSkeleton label="Loading x" rows={2} columns={4} />);
  expect(screen.getAllByTestId('list-skeleton-line')).toHaveLength(8);
});
