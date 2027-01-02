import { act, fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';

type Laid = HTMLElement & { __reactLayoutHandler?: (event: unknown) => void };

/** Gives a scroller its heights, which jsdom never measures. Returns the spy on its `scrollTo`. */
export function layOut(testId: string, viewport: number, content: number) {
  const node: Laid = screen.getByTestId(testId);
  const spy = vi.isMockFunction(node.scrollTo) ? vi.mocked(node.scrollTo) : vi.spyOn(node, 'scrollTo');
  Object.defineProperties(node, { offsetHeight: { value: viewport, configurable: true }, scrollHeight: { value: content, configurable: true } });
  const report = (target: Laid, height: number) => target.__reactLayoutHandler!({ nativeEvent: { layout: { width: 800, height } } });
  act(() => { report(node, viewport); report(node.firstElementChild as Laid, content); });
  return spy;
}

export const scrollDown = (testId: string, y: number) => fireEvent.scroll(screen.getByTestId(testId), { target: { scrollTop: y } });
