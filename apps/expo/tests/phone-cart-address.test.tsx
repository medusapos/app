// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useOverlayStep } from '../lib/use-address-step';
import { usePhoneCart } from '../lib/use-phone-cart';

const router = vi.hoisted(() => ({ path: '/', setParams: vi.fn() }));
vi.mock('expo-router', () => ({ usePathname: () => router.path, router }));

let cart: ReturnType<typeof usePhoneCart>;
const Till = ({ phone, stage }: { phone: boolean; stage: string }) => { cart = usePhoneCart(phone, stage); return null; };
let view: ReturnType<typeof render> | undefined;
let shown = { phone: true, stage: 'cart' };
const show = (next: Partial<typeof shown> = {}) => {
  const till = <Till {...shown = { ...shown, ...next }} />;
  act(() => { if (view) view.rerender(till); else view = render(till); });
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
const setOpen = async (open: boolean) => { act(() => cart[1](open)); await settle(); };
const move = async (by: number) => { window.history.go(by); await settle(); };
const area = async (path: string) => {
  router.path = path; show();
  if (path !== '/') window.history.pushState({ id: path }, '', path);
};
const address = () => window.location.pathname + window.location.search;
let push: ReturnType<typeof vi.spyOn>;
// The cart tab, the address, and the steps the till added.
const now = () => [cart[0], address(), push.mock.calls.filter(([state]: unknown[]) => (state as { id: string }).id === 'till').length];

beforeEach(() => {
  router.setParams.mockImplementation((params: Record<string, string | undefined>) => {
    const url = new URL(window.location.href);
    if (params.tab) url.searchParams.set('tab', params.tab); else url.searchParams.delete('tab');
    window.history.replaceState(window.history.state, '', url);
  });
  router.path = '/';
  window.history.pushState({ id: 'before' }, '', '/orders');
  window.history.pushState({ id: 'till' }, '', '/');
  push = vi.spyOn(window.history, 'pushState');
});
afterEach(async () => {
  cleanup(); view = undefined; shown = { phone: true, stage: 'cart' };
  await settle();
  document.body.innerHTML = '';
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  router.setParams.mockReset();
});

it('opening adds one step, Back shows Products, Forward the cart, and a second Back leaves the till', async () => {
  show();
  await setOpen(true); await setOpen(true);
  expect(now()).toEqual([true, '/?tab=cart', 1]);
  await move(-1);
  expect(now()).toEqual([false, '/', 1]);
  await move(1);
  expect(now()).toEqual([true, '/?tab=cart', 1]);
  await move(-2); // Past Products.
  expect(address()).toBe('/orders');
});

it('closing takes the step back, and each opening after it adds one again', async () => {
  show();
  for (let turn = 1; turn <= 2; turn++) {
    await setOpen(true);
    await setOpen(false);
    expect(now()).toEqual([false, '/', turn]);
  }
  await move(-1);
  expect(address()).toBe('/orders');
});

it("Checkout opened from Products has the cart's step under it, and a paid sale takes that back for good", async () => {
  show();
  for (const stage of ['tender', 'cart', 'tender']) {
    show({ stage });
    await settle();
    expect(now()).toEqual([true, '/?tab=cart', 1]);
  }
  show({ stage: 'receipt' });
  await setOpen(false);
  expect(now()).toEqual([false, '/', 1]);
  await move(1); // Forward on the paid screen.
  await settle();
  expect(now()).toEqual([false, '/', 1]);
});

it.each([true, false])('a change to %s while another area is shown is written once the browser is back at the till', async (open) => {
  show();
  if (!open) await setOpen(true);
  await area('/orders');
  router.setParams.mockClear();
  await setOpen(open);
  // The POS button: the router's path is the till's first, and the browser goes back after it.
  await area('/');
  expect([address(), router.setParams.mock.calls.length]).toEqual(['/orders', 0]);
  await move(-1);
  await settle();
  expect(now()).toEqual([open, open ? '/?tab=cart' : '/', 1]);
  await move(open ? -2 : -1);
  expect(address()).toBe('/orders');
});

it.each([['Back', true], ['closing', true], ['closing', false]])(
  "a reload keeps the cart; %s then shows Products (the browser lists the cart's step: %s)", async (way, listed) => {
  window.history.pushState({ id: 'till' }, '', '/?tab=cart');
  push.mockClear();
  vi.stubGlobal('navigation', listed ? { currentEntry: { index: 1 }, entries: () => [{ url: new URL('/', window.location.href).href, sameDocument: true }] } : undefined);
  show();
  expect(now()).toEqual([true, '/?tab=cart', 0]);
  await (way === 'Back' ? move(-1) : setOpen(false));
  expect(now()).toEqual([false, '/', 0]);
  await move(-1);
  expect(address()).toBe(listed ? '/orders' : '/');
});

it('a wide window clears tab=cart without a step, and takes back the step of a cart opened before', async () => {
  window.history.replaceState({ id: 'till' }, '', '/?tab=cart&q=tea');
  show({ phone: false });
  expect(now()).toEqual([false, '/?q=tea', 0]);
  show({ phone: true });
  await setOpen(true);
  expect(now()).toEqual([true, '/?q=tea&tab=cart', 1]);
  show({ phone: false });
  await settle();
  expect(now()).toEqual([true, '/?q=tea', 1]);
  await move(-1);
  expect(address()).toBe('/orders');
});

it('ignores any other tab and keeps the other parameters', async () => {
  window.history.replaceState({ id: 'till' }, '', '/?tab=other&q=tea');
  show();
  expect(now()).toEqual([false, '/?tab=other&q=tea', 0]);
  expect(router.setParams).not.toHaveBeenCalled();
});

it('with a dialog open over the cart, Back leaves the till as before', async () => {
  show();
  await setOpen(true);
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog"></div>');
  await move(-1);
  await settle();
  expect(address()).toBe('/orders');
});

it("Checkout opened from Products puts its own step on top of the cart's: Back closes Checkout, the next Back the cart", async () => {
  const back = vi.fn(() => true);
  const Checkout = () => { useOverlayStep(back); return null; };
  const Both = () => <><Till {...shown} />{shown.stage === 'tender' && <Checkout />}</>;
  view = render(<Both />);
  const draw = (stage: string) => { shown = { phone: true, stage }; act(() => view!.rerender(<Both />)); };
  back.mockImplementation(() => { draw('cart'); return true; });
  draw('tender');
  await settle();
  expect([cart[0], address()]).toEqual([true, '/?tab=cart']);
  await move(-1);
  expect(back).toHaveBeenCalledTimes(1);
  expect([cart[0], address()]).toEqual([true, '/?tab=cart']);
  await move(-1);
  expect([cart[0], address()]).toEqual([false, '/']);
  await move(-1);
  expect(address()).toBe('/orders');
});

it('Forward to the cart in a window that is wide by then takes the step back', async () => {
  show();
  await setOpen(true);
  await move(-1);
  show({ phone: false });
  await move(1);
  await settle();
  expect(now()).toEqual([false, '/', 1]);
  await move(-1);
  expect(address()).toBe('/orders');
});
