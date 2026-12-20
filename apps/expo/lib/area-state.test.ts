// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { clearAreaState, useAreaState } from './area-state';

const owner = { baseUrl: 'https://store.test', email: 'admin@store.test' };
const mount = (session: typeof owner | null = owner) => renderHook(() => useAreaState(session, 'orders.search', ''));

it('refreshes only a saved value and only on return', () => {
  const read = () => useAreaState(owner, 'reports.day', 1, saved => saved + 1);
  const first = renderHook(read);
  expect(first.result.current[0]).toBe(1);
  first.unmount();
  const back = renderHook(read);
  expect(back.result.current[0]).toBe(2);
  back.rerender();
  expect(back.result.current[0]).toBe(2);
});

it('keeps the value on return and applies both updates with the same setter', () => {
  const first = mount();
  const set = first.result.current[1];
  act(() => { set(value => value + 'Sm'); set(value => value + 'ith'); });
  expect(first.result.current[1]).toBe(set);
  first.unmount();
  expect(mount().result.current[0]).toBe('Smith');
});

it.each([{ ...owner, baseUrl: 'https://other.test' }, { ...owner, email: 'other@store.test' }])(
  'drops the previous choices when switching to %o', other => {
    const first = mount();
    act(() => first.result.current[1]('Smith'));
    first.unmount();
    const next = mount(other);
    expect(next.result.current[0]).toBe('');
    act(() => next.result.current[1]('Jones'));
    next.unmount();
    expect(mount().result.current[0]).toBe('');
  });

it('clears every field across areas', () => {
  const read = () => [useAreaState(owner, 'orders.search', ''), useAreaState(owner, 'products.search', '')];
  const first = renderHook(read);
  act(() => { first.result.current[0][1]('Smith'); first.result.current[1][1]('Tea'); });
  first.unmount();
  const back = renderHook(read);
  expect(back.result.current.map(([value]) => value)).toEqual(['Smith', 'Tea']);
  back.unmount();
  clearAreaState();
  expect(renderHook(read).result.current.map(([value]) => value)).toEqual(['', '']);
});

it('uses only component state without a session', () => {
  const first = mount(null);
  act(() => first.result.current[1]('Smith'));
  expect(first.result.current[0]).toBe('Smith');
  first.unmount();
  expect(mount(null).result.current[0]).toBe('');
});
