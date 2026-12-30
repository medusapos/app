// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { injectPaidPrintStyle, PAID_PANE_PRINT_MARK, removePaidPrintStyle, usePaidPrintStyle } from '../lib/paid-print-style';

const styleId = 'paid-scroll-print-style';
afterEach(() => {
  document.getElementById(styleId)?.remove();
  document.body.replaceChildren();
});

it('prints the unclipped paid pane without the header or rail, unless an Orders reprint is open', () => {
  injectPaidPrintStyle();
  injectPaidPrintStyle();
  const styles = document.querySelectorAll<HTMLStyleElement>(`#${styleId}`);
  expect(styles).toHaveLength(1);
  const media = styles[0].sheet!.cssRules[0] as CSSMediaRule;
  expect(media.conditionText).toBe('print');
  const rules = Array.from(media.cssRules) as CSSStyleRule[];
  const hide = rules.find((rule) => rule.style.display === 'none')!;
  const unclip = rules.find((rule) => rule.style.overflow === 'visible')!;

  const root = document.body.appendChild(document.createElement('div'));
  const header = root.appendChild(document.createElement('header'));
  const avatar = header.appendChild(document.createElement('button'));
  const rail = root.appendChild(document.createElement('nav'));
  const screen = root.appendChild(document.createElement('main'));
  const pane = screen.appendChild(document.createElement('div'));
  pane.dataset.print = PAID_PANE_PRINT_MARK;
  const scroll = pane.appendChild(document.createElement('div'));
  scroll.dataset.print = 'scroll';
  const receipt = scroll.appendChild(document.createElement('article'));

  expect(scroll.matches(unclip.selectorText)).toBe(true);
  for (const element of [header, avatar, rail]) expect(element.matches(hide.selectorText)).toBe(true);
  for (const element of [root, screen, pane, scroll, receipt]) expect(element.matches(hide.selectorText)).toBe(false);

  document.body.appendChild(document.createElement('section')).dataset.print = 'receipt';
  expect(document.querySelectorAll(hide.selectorText)).toHaveLength(0);
});

it('gives only the paid split start pane the full print width', () => {
  injectPaidPrintStyle();
  const sheet = (document.getElementById(styleId) as HTMLStyleElement).sheet!;
  const media = sheet.cssRules[0] as CSSMediaRule;
  expect(media.conditionText).toBe('print');
  const rules = Array.from(media.cssRules) as CSSStyleRule[];
  const start = document.createElement('div');
  start.dataset.testid = 'paid-layout-start';
  const end = document.createElement('div');
  end.dataset.testid = 'paid-layout-end';
  expect(rules.some((rule) => rule.style.getPropertyValue('flex-grow') === '1'
    && rule.style.getPropertyPriority('flex-grow') === 'important'
    && start.matches(rule.selectorText) && !end.matches(rule.selectorText))).toBe(true);
});

it('drops the preview padding around the printed receipt, in the paid pane only', () => {
  injectPaidPrintStyle();
  const sheet = (document.getElementById(styleId) as HTMLStyleElement).sheet!;
  expect(sheet.cssRules).toHaveLength(1);
  const media = sheet.cssRules[0] as CSSMediaRule;
  expect(media.conditionText).toBe('print');
  const unpadded = (Array.from(media.cssRules) as CSSStyleRule[]).filter((rule) =>
    /^0(px)?$/.test(rule.style.getPropertyValue('padding')) && rule.style.getPropertyPriority('padding') === 'important');
  const matches = (element: Element) => unpadded.some((rule) => element.matches(rule.selectorText));
  // The paid pane's tree: the wrapper, the preview's frame and scroller, the scroller's content, the receipt.
  const tree = (mark: string) => {
    const pane = document.body.appendChild(document.createElement('div'));
    pane.dataset.print = mark;
    const wrapper = pane.appendChild(document.createElement('div'));
    const frame = wrapper.appendChild(document.createElement('div'));
    const scroll = frame.appendChild(document.createElement('div'));
    frame.dataset.print = scroll.dataset.print = 'scroll';
    const content = scroll.appendChild(document.createElement('div'));
    const receipt = content.appendChild(document.createElement('article'));
    return { pane, wrapper, content, receipt };
  };
  const paid = tree(PAID_PANE_PRINT_MARK);
  expect(matches(paid.wrapper)).toBe(true);
  expect(matches(paid.content)).toBe(true);
  const other = tree('other');
  for (const element of [paid.pane, paid.receipt, ...Object.values(other)]) expect(matches(element)).toBe(false);
});

it('keeps the paid print style only while active and mounted', () => {
  const { rerender, unmount } = renderHook(({ active }) => usePaidPrintStyle(active), { initialProps: { active: true } });
  expect(document.querySelectorAll(`#${styleId}`)).toHaveLength(1);
  rerender({ active: false });
  expect(document.getElementById(styleId)).toBeNull();
  rerender({ active: true });
  expect(document.querySelectorAll(`#${styleId}`)).toHaveLength(1);
  unmount();
  expect(document.getElementById(styleId)).toBeNull();
});

it('can remove the paid print style when it is already absent', () => {
  expect(removePaidPrintStyle).not.toThrow();
});

it('hides the zoom controls and restores the natural receipt geometry in print', () => {
  injectPaidPrintStyle();
  const sheet = (document.getElementById(styleId) as HTMLStyleElement).sheet!;
  const media = sheet.cssRules[0] as CSSMediaRule;
  expect(media.conditionText).toBe('print');
  const rules = Array.from(media.cssRules) as CSSStyleRule[];
  for (const [mark, properties] of [
    ['zoom-control', { display: 'none' }], ['zoom-scale', { transform: 'none' }],
    ['zoom-box', { width: 'auto', height: 'auto', overflow: 'visible' }],
  ] as const) {
    const element = document.createElement('div');
    element.dataset.print = mark;
    for (const [property, value] of Object.entries(properties)) {
      expect(rules.some((rule) => element.matches(rule.selectorText) && rule.style.getPropertyValue(property) === value
        && rule.style.getPropertyPriority(property) === 'important')).toBe(true);
    }
  }
});
