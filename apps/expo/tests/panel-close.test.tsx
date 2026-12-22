// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Dialog, DialogContent } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { PanelClose } from '../components/panel-close';
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}
afterEach(cleanup);
it('positions a 44 px button in the corner and closes the dialog when pressed', () => {
  const onOpenChange = vi.fn();
  render(<><Dialog open onOpenChange={onOpenChange}><DialogContent side="right"><PanelClose label="Dismiss panel" testID="dismiss" /></DialogContent></Dialog><PortalHost /></>);
  expect(screen.getByTestId('dismiss')).toBe(screen.getByRole('button', { name: 'Dismiss panel' }));
  expect(classes(screen.getByTestId('dismiss'))).toEqual(expect.arrayContaining(['absolute', 'right-1', 'top-1', 'h-11', 'w-11']));
  fireEvent.click(screen.getByTestId('dismiss'));
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});
