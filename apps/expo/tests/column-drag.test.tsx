// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { Platform, type GestureResponderEvent } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useColumnDrag } from '../components/column-drag';

const platform = Platform.OS;
beforeEach(() => { Platform.OS = 'ios'; });
afterEach(() => { cleanup(); Platform.OS = platform; });

const touch = (pageY: number) => ({ nativeEvent: { pageY } } as GestureResponderEvent);

function setup() {
  const props = { open: true, order: ['a', 'b', 'c'], save: vi.fn() };
  const { result, rerender, unmount } = renderHook(({ open, order, save }) => useColumnDrag(open, order, save),
    { initialProps: props });
  props.order.forEach((id, i) => { result.current.boxes.current[id] = { y: i * 40, height: 40 }; });
  return { props, result, rerender, unmount, grip: result.current.gripProps('a') };
}

it('claims the grip touch and refuses to give it up to the sheet', () => {
  const { grip } = setup();
  expect(grip.hitSlop).toBe(12);
  expect(grip.onStartShouldSetResponder!(touch(100))).toBe(true);
  expect(grip.onResponderTerminationRequest!(touch(100))).toBe(false);
  let granted: unknown;
  act(() => { granted = grip.onResponderGrant!(touch(100)); });
  expect(granted).toBe(true);
});

it('follows the finger and saves the moved order on release using the order and callback from grant', () => {
  const { props, grip, result, rerender } = setup();
  act(() => grip.onResponderGrant!(touch(100)));
  expect(result.current.drag).toEqual({ id: 'a', dy: 0 });
  act(() => grip.onResponderMove!(touch(155)));
  expect(result.current.drag).toEqual({ id: 'a', dy: 55 });
  expect(props.save).not.toHaveBeenCalled();
  const nextSave = vi.fn();
  rerender({ open: true, order: ['a', 'c', 'b'], save: nextSave });
  act(() => result.current.gripProps('a').onResponderRelease!(touch(155)));
  expect(props.save).toHaveBeenCalledExactlyOnceWith(['b', 'a', 'c']);
  expect(nextSave).not.toHaveBeenCalled();
  expect(result.current.drag).toBeNull();
});

it('saves nothing when the row has not passed the next centre', () => {
  const { props, grip, result } = setup();
  act(() => grip.onResponderGrant!(touch(100)));
  act(() => grip.onResponderMove!(touch(115)));
  act(() => grip.onResponderRelease!(touch(115)));
  expect(props.save).not.toHaveBeenCalled();
  expect(result.current.drag).toBeNull();
});

it.each(['termination', 'close', 'unmount'])('cancels without saving and ignores late events after %s', (reason) => {
  const { props, grip, result, rerender, unmount } = setup();
  act(() => grip.onResponderGrant!(touch(100)));
  act(() => grip.onResponderMove!(touch(155)));
  if (reason === 'termination') act(() => grip.onResponderTerminate!(touch(155)));
  else if (reason === 'close') rerender({ ...props, open: false });
  else unmount();
  if (reason !== 'unmount') expect(result.current.drag).toBeNull();
  act(() => grip.onResponderMove!(touch(190)));
  if (reason !== 'unmount') expect(result.current.drag).toBeNull();
  act(() => grip.onResponderRelease!(touch(190)));
  expect(props.save).not.toHaveBeenCalled();
});

it('provides only the pointer down handler on web', () => {
  Platform.OS = 'web';
  expect(setup().grip).toEqual({ onPointerDown: expect.any(Function) });
});
