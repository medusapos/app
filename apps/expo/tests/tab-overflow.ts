import { afterEach, vi } from 'vitest';

const tablist = '[data-testid="open-sale-tabs"] [role="tablist"]';
const content = `${tablist} > :first-child`;
const observed = new Map<Element, () => void>();
let contentWidth = 200;
let restoreWidth: (() => void) | undefined;

class TabResizeObserver {
  constructor(private notify: (entries: { target: Element }[]) => void) {}
  observe(target: Element) {
    if (!restoreWidth || !target.matches(`${tablist}, ${content}`)) return;
    const report = () => this.notify([{ target }]);
    observed.set(target, report);
    report();
  }
  unobserve(target: Element) { observed.delete(target); }
}

export function installTabLayout() {
  vi.stubGlobal('ResizeObserver', TabResizeObserver);
  const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches(tablist) ? 300 : this.matches(content) ? contentWidth : 0;
  });
  restoreWidth = () => width.mockRestore();
}

function setContentWidth(width: number) {
  contentWidth = width;
  observed.forEach(report => report());
}
export const overflowTabs = () => setContentWidth(1000);
export const fitTabs = () => setContentWidth(200);

afterEach(() => {
  restoreWidth?.();
  restoreWidth = undefined;
  observed.clear();
  contentWidth = 200;
});
