// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { DrawerFailedToast, useFailedDrawer } from '../components/drawer-failed-toast';

afterEach(cleanup);

let drawer: ReturnType<typeof useFailedDrawer>;
function Host() {
  drawer = useFailedDrawer();
  return drawer.reason === null ? null : <DrawerFailedToast reason={drawer.reason} close={drawer.close} />;
}
const text = () => screen.queryByRole('alert')?.textContent;

it.each([
  ['The printer did not answer. Check it is on and connected, then try again.', 'The printer did not answer. Check it is on and connected.'],
  ["Check the printer's address and that it is on.", "Check the printer's address and that it is on."],
])('says what to check for "%s", without asking for another try', (reason, says) => {
  render(<DrawerFailedToast reason={reason} close={() => {}} />);
  expect(screen.getByTestId('drawer-failed-toast')).toBe(screen.getByRole('alert'));
  expect(screen.getByText('Check the cash drawer')).toBeTruthy();
  expect(screen.getByText(`It may not have opened. ${says}`)).toBeTruthy();
  expect(screen.queryByText('Reprint')).toBeNull();
});

it('stays closed after Close, and a new kick clears the old message at its start', () => {
  const view = render(<Host />);
  const { onKick } = drawer;
  act(() => onKick()('First.'));
  expect(text()).toContain('First.');
  expect(screen.getByTestId('drawer-failed-close').getAttribute('aria-label')).toBe('Close');
  fireEvent.click(screen.getByTestId('drawer-failed-close'));
  view.rerender(<Host />);
  expect(text()).toBeUndefined();
  expect(drawer.onKick).toBe(onKick);
  act(() => onKick()('Second.'));
  let failed!: (reason: string) => void;
  act(() => { failed = onKick(); });
  expect(text()).toBeUndefined();
  // The late failure of an earlier kick is dropped once a newer one started.
  act(() => { onKick(); failed('Late.'); });
  expect(text()).toBeUndefined();
});
