// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CustomerAddressDialog } from '../components/customer-address-dialog';
import { NewCustomerDialog } from '../components/new-customer-dialog';
import { useAddressStep, useOverlayStep } from '../lib/use-address-step';

const router = vi.fn(), onStep = vi.fn(), platform = Platform.OS;
const address = () => window.location.pathname + window.location.search;
// Runs `go`, then waits for the browser to arrive.
let arrived = () => {};
const onArrive = () => arrived();
const arrive = (go: () => void) => act(() => new Promise<void>(resolve => { arrived = resolve; go(); }));
// The router's setParams: it replaces the step's address and keeps its id.
const write = (to: string) => window.history.replaceState({ id: window.history.state.id }, '', to);
function mount(active = true) {
  const { result, ...hook } = renderHook((open: boolean) =>
    useAddressStep({ path: '/things', active, keys: ['thing'], open, onStep }), { initialProps: false });
  return { ...hook, step: result.current, show: (id: string) => { result.current.open(); write(`/things?thing=${id}`); hook.rerender(true); } };
}

beforeEach(() => {
  window.history.pushState({ id: 'sale' }, '', '/');
  window.history.pushState({ id: 'things' }, '', '/things');
  // As in the app, the router's plain listener is added after the module loaded and before the hook mounts.
  // `onArrive` is capture, which jsdom runs first, so it still sees an event the module stops.
  window.addEventListener('popstate', onArrive, true);
  window.addEventListener('popstate', router);
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.clearAllMocks();
  window.removeEventListener('popstate', router);
  window.removeEventListener('popstate', onArrive, true);
  Platform.OS = platform;
});

it('adds one step with the same state on opening, and none for another record', () => {
  const push = vi.spyOn(window.history, 'pushState');
  const { show } = mount();
  show('a');
  show('b');
  expect(push.mock.calls).toStrictEqual([[{ id: 'things' }, '', expect.stringMatching(/\/things$/)]]);
});

it('keeps Back and Forward between the two steps from the router', async () => {
  const { show, rerender } = mount();
  show('a');
  const push = vi.spyOn(window.history, 'pushState');
  await arrive(() => window.history.back());
  expect(onStep.mock.calls).toStrictEqual([[null]]);
  rerender(false);
  await arrive(() => window.history.forward());
  expect(onStep.mock.lastCall).toStrictEqual([{ thing: 'a' }]);
  show('a');
  expect(push).not.toHaveBeenCalled();
  expect(router).not.toHaveBeenCalled();
});

it('knows both steps after a reload', async () => {
  const { show, unmount } = mount();
  show('a');
  unmount();
  mount().rerender(true);
  await arrive(() => window.history.back());
  expect(onStep.mock.calls).toStrictEqual([[null]]);
  expect(router).not.toHaveBeenCalled();
});

it.each([{ step: "another screen's", active: true, to: '/' }, { step: 'its own, under another screen,', active: false, to: '/things' },
])('leaves the step $step to the router', async ({ active, to }) => {
  mount(active);
  if (!active) window.history.pushState({ id: 'other' }, '', '/other');
  await arrive(() => window.history.back());
  expect(address()).toBe(to);
  expect([router.mock.calls.length, onStep.mock.calls.length]).toStrictEqual([1, 0]);
});

it('gives a step only to the hook it belongs to, and to none once they unmount', async () => {
  const otherStep = vi.fn();
  const other = renderHook(() => useAddressStep({ path: '/others', active: false, keys: ['thing'], open: false, onStep: otherStep }));
  const { show, unmount } = mount();
  show('a');
  await arrive(() => window.history.back());
  expect(onStep.mock.calls).toStrictEqual([[null]]);
  expect(router).not.toHaveBeenCalled();
  unmount();
  other.unmount();
  await arrive(() => window.history.forward());
  expect(router).toHaveBeenCalledOnce();
  expect(onStep).toHaveBeenCalledOnce();
  expect(otherStep).not.toHaveBeenCalled();
});

it('goes one step back once on closing, after the address is cleared', async () => {
  const { step, show } = mount();
  show('a');
  const back = vi.spyOn(window.history, 'back');
  await arrive(() => { step.close(); step.close(); write('/things'); });
  expect(back).toHaveBeenCalledOnce();
  expect(router).not.toHaveBeenCalled();
  await arrive(() => window.history.back());
  expect(address()).toBe('/');
});

it('leaves only after the step is taken back', async () => {
  const { step, show } = mount();
  show('a');
  const seen: string[] = [];
  await arrive(() => { step.leave(() => seen.push(address())); expect(seen).toHaveLength(0); });
  expect(seen).toStrictEqual(['/things']);
  expect(onStep).not.toHaveBeenCalled();
  expect(router).not.toHaveBeenCalled();
});

it.each(['web', 'ios', 'android'] as const)('closes and leaves at once without an added step on %s', async os => {
  Platform.OS = os;
  const push = vi.spyOn(window.history, 'pushState'), back = vi.spyOn(window.history, 'back'), go = vi.fn();
  const { step, rerender } = mount();
  // On the web, a record a link opened: it is open before anything is pressed.
  if (os === 'web') rerender(true);
  step.open();
  step.leave(go);
  expect(go).toHaveBeenCalledOnce();
  step.close();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  expect([push.mock.calls.length, back.mock.calls.length]).toStrictEqual([0, 0]);
});

const onBack = vi.fn(() => true);
const overlay = () => renderHook(() => useOverlayStep(onBack));
const heard = () => [onBack, onStep, router].map(listener => listener.mock.calls.length);
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });

it("closes an overlay on Back before the record or the router hears it, and the record on the next Back", async () => {
  mount().show('a');
  const push = vi.spyOn(window.history, 'pushState'), back = vi.spyOn(window.history, 'back');
  const { unmount } = overlay();
  const added = [{ id: 'things' }, '', expect.stringMatching(/\/things\?thing=a$/)];
  expect(push.mock.calls).toStrictEqual([added]);
  onBack.mockReturnValueOnce(false);
  await arrive(() => window.history.back());
  expect(push.mock.calls).toStrictEqual([added, added]);
  await arrive(() => window.history.back());
  expect(heard()).toStrictEqual([2, 0, 0]);
  unmount();
  await settle();
  expect(back).toHaveBeenCalledTimes(2);
  expect(address()).toBe('/things?thing=a');
  await arrive(() => window.history.back());
  expect(heard()).toStrictEqual([2, 1, 0]);
});

it('takes the step back unheard when the overlay closes, and the next Back reaches the record', async () => {
  mount().show('a');
  const { unmount } = overlay();
  await arrive(unmount);
  expect(address()).toBe('/things?thing=a');
  expect(heard()).toStrictEqual([0, 0, 0]);
  await arrive(() => window.history.back());
  expect(onStep.mock.calls).toStrictEqual([[null]]);
  expect(heard()).toStrictEqual([0, 1, 0]);
});

it('gives an overlay that opens while the last step is taken back one step of its own', async () => {
  mount().show('a');
  const back = window.history.back.bind(window.history);
  const { unmount } = overlay();
  vi.spyOn(window.history, 'back').mockImplementationOnce(() => { back(); overlay(); });
  // Not inside act: it would hold the new overlay's effect until the browser has arrived.
  await new Promise<void>(resolve => { arrived = resolve; unmount(); });
  expect(heard()).toStrictEqual([0, 0, 0]);
  await arrive(back);
  expect(heard()).toStrictEqual([1, 0, 0]);
  expect(address()).toBe('/things?thing=a');
});

it('leaves the history alone when the address changed before or just after the overlay closed', async () => {
  mount().show('a');
  const back = vi.spyOn(window.history, 'back');
  const first = overlay();
  write('/things?thing=b');
  first.unmount();
  await settle();
  overlay().unmount();
  write('/things');
  await settle();
  expect(back).not.toHaveBeenCalled();
});

it.each([{ os: 'web', state: null }, { os: 'ios', state: { id: 'things' } }, { os: 'android', state: { id: 'things' } }] as const,
)('adds no overlay step on $os with the state $state', async ({ os, state }) => {
  Platform.OS = os;
  window.history.replaceState(state, '');
  const push = vi.spyOn(window.history, 'pushState'), back = vi.spyOn(window.history, 'back');
  overlay().unmount();
  await settle();
  expect([push.mock.calls.length, back.mock.calls.length]).toStrictEqual([0, 0]);
});

it('closes a record and the overlay on top of it with one move to the list', async () => {
  const { step, show, rerender } = mount();
  show('a');
  const { unmount } = overlay();
  await arrive(() => { step.close(); write('/things'); rerender(false); unmount(); });
  await settle();
  expect(address()).toBe('/things');
  expect(onStep.mock.calls).toStrictEqual([[null]]);
  expect([onBack.mock.calls.length, router.mock.calls.length]).toStrictEqual([0, 0]);
  await arrive(() => window.history.back());
  expect(address()).toBe('/');
});

it.each(['before', 'after'])('closes a record with one move when its overlay closed just %s', async when => {
  const { step, show } = mount();
  show('a');
  const { unmount } = overlay();
  await arrive(() => {
    if (when === 'before') unmount();
    step.close();
    write('/things');
    if (when === 'after') unmount();
  });
  await settle();
  expect([address(), ...heard()]).toStrictEqual(['/things', 0, 1, 0]);
  await arrive(() => window.history.back());
  expect(address()).toBe('/');
});

it('does not open a record again that a link opened and that closes under an overlay', async () => {
  write('/things?thing=a');
  const { step, rerender } = mount();
  rerender(true);
  const { unmount } = overlay();
  await arrive(() => { step.close(); write('/things'); unmount(); });
  await settle();
  expect([address(), ...heard()]).toStrictEqual(['/things', 0, 0, 0]);
  await arrive(() => window.history.back());
  expect(address()).toBe('/');
});

it.each(['list', 'link'])('leaves a record opened from the %s once, after every step is gone, with its overlay still open', async from => {
  if (from === 'link') write('/things?thing=a');
  const { step, show, rerender } = mount();
  if (from === 'list') show('a'); else rerender(true);
  overlay();
  const seen: string[] = [];
  await arrive(() => { step.leave(() => seen.push(address())); expect(seen).toHaveLength(0); });
  await settle();
  expect(seen).toStrictEqual([from === 'list' ? '/things' : '/things?thing=a']);
  expect(heard()).toStrictEqual([0, 0, 0]);
  await arrive(() => window.history.back());
  expect(address()).toBe('/');
});

it.each(['before', 'after'])('answers Back and closes when `view` was written %s its step was added', async when => {
  mount().show('a');
  if (when === 'before') write('/things?thing=a&view=receipt');
  const first = overlay();
  if (when === 'after') write('/things?thing=a&view=receipt');
  await arrive(() => window.history.back());
  expect(heard()).toStrictEqual([1, 0, 0]);
  first.unmount();
  write('/things?thing=a');
  // Opened again and closed by the app.
  if (when === 'before') write('/things?thing=a&view=receipt');
  const second = overlay();
  write('/things?thing=a');
  await arrive(second.unmount);
  expect([address(), ...heard()]).toStrictEqual(['/things?thing=a', 1, 0, 0]);
  await arrive(() => window.history.back());
  expect([address(), ...heard()]).toStrictEqual(['/things', 1, 1, 0]);
});

it('does not answer Back for an address that names another record', async () => {
  mount().show('b');
  const { unmount } = overlay();
  write('/things?thing=a');
  await arrive(() => window.history.back());
  expect(onBack).toHaveBeenCalledOnce();
  unmount();
  write('/things?thing=c');
  window.history.pushState({ id: 'things' }, '', '/things?thing=a');
  overlay();
  // Past the overlay's own step and the one of the record it is open over.
  await arrive(() => window.history.go(-2));
  expect(onBack).toHaveBeenCalledOnce();
  expect(onStep.mock.calls).toStrictEqual([[{ thing: 'c' }]]);
});

it("adds no step for text typed in the cart's customer dialogs", async () => {
  const ada = { id: 'ada', name: 'Ada', firstName: 'Ada', email: 'ada@example.com' };
  const push = vi.spyOn(window.history, 'pushState'), close = vi.fn();
  const save = { onSaved: vi.fn(), onUnauthorized: vi.fn(), update: vi.fn(async () => ada) };
  const typeName = async () => { fireEvent.change(await screen.findByPlaceholderText('First name'), { target: { value: 'Nia' } }); };
  render(<><NewCustomerDialog open onOpenChange={close} create={async () => ada} {...save} /><PortalHost /></>);
  await typeName();
  fireEvent.click(screen.getByTestId('customer-cancel'));
  expect(screen.getByTestId('customer-discard')).toBeTruthy();
  cleanup();
  render(<><CustomerAddressDialog customerId="ada" onClose={close} getCustomer={async () => ada} loadAddresses={async () => ({})} {...save}
    cartSide="right" phone={false} /><PortalHost /></>);
  await typeName();
  fireEvent.click(screen.getByTestId('customer-address-close'));
  expect(screen.getByTestId('customer-discard')).toBeTruthy();
  expect(push).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
