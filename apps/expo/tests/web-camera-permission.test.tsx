// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const query = vi.fn();
const getUserMedia = vi.fn();
let status: EventTarget & { state: PermissionState };
let usePermission: typeof import('../components/native-camera').useNativeCameraPermission;

beforeEach(async () => {
  vi.resetModules(); // Start each test with a fresh page's request history.
  ({ useNativeCameraPermission: usePermission } = await import('../components/native-camera'));
  status = Object.assign(new EventTarget(), { state: 'prompt' as PermissionState });
  query.mockReset().mockResolvedValue(status);
  getUserMedia.mockReset();
  vi.stubGlobal('navigator', { permissions: { query }, mediaDevices: { getUserMedia } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function mount() {
  const hook = renderHook(usePermission);
  expect(hook.result.current).toBeUndefined();
  await act(async () => {});
  return hook;
}

it.each(['prompt', 'granted', 'denied'] as const)('reads %s without opening the camera', async (state) => {
  status.state = state;
  const { result } = await mount();
  expect(query).toHaveBeenCalledWith({ name: 'camera' });
  expect(result.current?.granted).toBe(state !== 'prompt');
  expect(getUserMedia).not.toHaveBeenCalled();
});

it.each(['missing', 'throwing', 'rejecting'])('leaves the gate unset for a %s permissions API', async (mode) => {
  if (mode === 'missing') Reflect.deleteProperty(navigator, 'permissions');
  if (mode === 'throwing') query.mockImplementation(() => { throw new TypeError('camera'); });
  if (mode === 'rejecting') query.mockRejectedValue(new TypeError('camera'));
  const { result } = await mount();
  expect(result.current).toBeUndefined();
  expect(getUserMedia).not.toHaveBeenCalled();
});

it.each([false, true])('asks once and stops every track (unmount while asking: %s)', async (unmountEarly) => {
  const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
  let allow!: () => void;
  getUserMedia.mockReturnValue(new Promise(resolve => {
    allow = () => resolve({ getTracks: () => tracks });
  }));
  const { result, unmount } = await mount();
  const request = result.current!.request;
  const pending = request();
  request();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(getUserMedia).toHaveBeenCalledWith({ video: true });
  if (unmountEarly) unmount();
  await act(async () => { allow(); await pending; });
  for (const track of tracks) expect(track.stop).toHaveBeenCalledTimes(1);
  if (unmountEarly) expect((await mount()).result.current?.granted).toBe(false);
  else expect(result.current?.granted).toBe(true);
});

it('opens the viewfinder after refusal and across mounts, even when the browser reports prompt again', async () => {
  getUserMedia.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
  const first = await mount();
  await act(async () => { await first.result.current!.request(); });
  expect(first.result.current?.granted).toBe(true);
  first.unmount();
  const { result } = await mount();
  expect(result.current?.granted).toBe(true);
  act(() => status.dispatchEvent(new Event('change')));
  expect(result.current?.granted).toBe(true);
});

it('follows camera permission changes until unmount', async () => {
  const add = vi.spyOn(status, 'addEventListener');
  const remove = vi.spyOn(status, 'removeEventListener');
  const { result, unmount } = await mount();
  for (const state of ['granted', 'prompt'] as const) {
    status.state = state;
    act(() => status.dispatchEvent(new Event('change')));
    expect(result.current?.granted).toBe(state === 'granted');
  }
  unmount();
  expect(remove).toHaveBeenCalledWith('change', add.mock.calls[0][1]);
});
