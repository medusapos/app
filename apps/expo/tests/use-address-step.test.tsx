// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAddressStep } from '../lib/use-address-step';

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
  // Before the hook mounts, as the router's own listener is; the hook stops the event for later ones.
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
