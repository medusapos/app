// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { CustomerColumnsButton } from '../components/customer-columns-settings';
import { DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER, type CustomerColumn } from '../lib/customer-columns';

afterEach(cleanup);

it('draws eight labelled grips in the selected order', async () => {
  const props = { settings: DEFAULT_CUSTOMER_COLUMNS, save: vi.fn(), saveOrder: vi.fn(), reset: vi.fn() };
  const sheet = (order: CustomerColumn[]) => <><CustomerColumnsButton {...props} order={order} /><PortalHost /></>;
  const { rerender } = render(sheet(DEFAULT_CUSTOMER_COLUMN_ORDER));
  fireEvent.click(screen.getByTestId('customers-settings-button'));
  const content = within(await screen.findByTestId('customers-settings-sheet'));
  const labels = ['Image', 'ID', 'First Name', 'Last Name', 'Email', 'Billing Address', 'Shipping Address', 'Date Created'];
  expect(content.getAllByTestId(/^customers-settings-drag-/).map((grip) => grip.getAttribute('aria-label')))
    .toEqual(labels.map((label) => `Drag to move ${label}`));
  expect(content.getAllByRole('switch').map((node) => document.getElementById(node.getAttribute('aria-labelledby')!)?.textContent)).toEqual(labels);
  const emailFirst: CustomerColumn[] = ['email', 'avatar', 'id', 'firstName', 'lastName', 'billing', 'shipping', 'createdAt'];
  rerender(sheet(emailFirst));
  expect(content.getAllByTestId(/^customers-settings-drag-/).map((grip) => grip.dataset.testid))
    .toEqual(emailFirst.map((id) => `customers-settings-drag-${id}`));
});
