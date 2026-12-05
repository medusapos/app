import { Vibration } from 'react-native';
import { beforeEach, expect, it, vi } from 'vitest';
import classicSuccess from '../assets/scan-tones/classic-success.wav';
import softFailure from '../assets/scan-tones/soft-failure.wav';

const { player, createAudioPlayer, setAudioModeAsync } = vi.hoisted(() => {
  const player = { volume: 0, isLoaded: true, currentStatus: { isLoaded: true }, seekTo: vi.fn<(seconds: number) => Promise<void>>(), play: vi.fn() };
  return { player, createAudioPlayer: vi.fn(() => player), setAudioModeAsync: vi.fn() };
});
vi.mock('expo-audio', () => ({ createAudioPlayer, setAudioModeAsync }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  player.isLoaded = true;
  player.currentStatus.isLoaded = true;
  createAudioPlayer.mockReturnValue(player);
  player.seekTo.mockResolvedValue(undefined);
  setAudioModeAsync.mockResolvedValue(undefined);
});

async function flush() {
  for (let tick = 0; tick < 6; tick++) await Promise.resolve();
}

it('B1 creates no player on import', async () => {
  await import('../lib/scan-beep.native');
  expect(createAudioPlayer).not.toHaveBeenCalled();
  expect(setAudioModeAsync).not.toHaveBeenCalled();
});

it('B2 creates and reuses one player per requested asset, setting volume before play', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  const other = { ...player, play: vi.fn() };
  const volumes: number[] = [];
  player.play.mockImplementation(() => volumes.push(player.volume));
  other.play.mockImplementation(() => volumes.push(other.volume));
  createAudioPlayer.mockReturnValueOnce(player).mockReturnValueOnce(other);
  playScanTone('classic', 'success', 0.2);
  playScanTone('soft', 'failure', 0.3);
  playScanTone('classic', 'success', 0.1);
  expect(createAudioPlayer.mock.calls).toEqual([[classicSuccess], [softFailure]]);
  await flush();
  expect(volumes).toEqual([0.2, 0.3, 0.1]);
  expect(setAudioModeAsync).toHaveBeenCalledTimes(1);
});

it('B3 rewinds then plays on every call', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  const rewound: (() => void)[] = [];
  player.seekTo.mockImplementation(() => new Promise(resolve => rewound.push(resolve)));
  playScanTone('classic', 'success', 0.2);
  playScanTone('classic', 'success', 0.2);
  await flush();
  expect(player.seekTo.mock.calls).toEqual([[0], [0]]);
  expect(player.play).not.toHaveBeenCalled();
  rewound[0]();
  await flush();
  expect(player.play).toHaveBeenCalledTimes(1);
  rewound[1]();
  await flush();
  expect(player.play).toHaveBeenCalledTimes(2);
});

it('B4 sets mixWithOthers and silent-mode-off once', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  setAudioModeAsync.mockRejectedValueOnce(new Error('Mode unavailable'));
  playScanTone('classic', 'success', 0.2);
  expect(setAudioModeAsync).toHaveBeenCalledWith({ interruptionMode: 'mixWithOthers', playsInSilentMode: false });
  playScanTone('classic', 'success', 0.2);
  expect(setAudioModeAsync).toHaveBeenCalledTimes(1);
  await flush();
  expect(player.play).toHaveBeenCalledTimes(2);
});

it('B5 swallows a throwing createAudioPlayer and a rejected seekTo', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  createAudioPlayer.mockImplementationOnce(() => { throw new Error('Player unavailable'); });
  expect(() => playScanTone('classic', 'success', 0.2)).not.toThrow();
  player.seekTo.mockRejectedValueOnce(new Error('Seek failed'));
  expect(() => playScanTone('classic', 'success', 0.2)).not.toThrow();
  await flush();
  expect(player.seekTo).toHaveBeenCalledWith(0);
  expect(player.play).not.toHaveBeenCalled();
});

it('requests a 200 ms failure vibration and swallows a device error', async () => {
  const vibrate = vi.spyOn(Vibration, 'vibrate').mockImplementation(() => { throw new Error('Unavailable'); });
  const { vibrateScanFailure } = await import('../lib/scan-beep.native');
  expect(vibrateScanFailure).not.toThrow();
  expect(vibrate).toHaveBeenCalledWith(200);
  vibrate.mockRestore();
});

it('B7 plays a player that is not loaded yet without seeking', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  player.isLoaded = false;
  player.currentStatus.isLoaded = false;
  playScanTone('classic', 'success', 0.2);
  await flush();
  expect(player.seekTo).not.toHaveBeenCalled();
  expect(player.play).toHaveBeenCalledTimes(1);
});

it('B8 waits for the audio mode before the first play', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  let modeReady!: () => void;
  setAudioModeAsync.mockReturnValueOnce(new Promise<void>(resolve => { modeReady = resolve; }));
  player.isLoaded = false;
  player.currentStatus.isLoaded = false;
  playScanTone('classic', 'success', 0.2);
  await flush();
  expect(player.seekTo).not.toHaveBeenCalled();
  expect(player.play).not.toHaveBeenCalled();
  player.isLoaded = true;
  player.currentStatus.isLoaded = true;
  modeReady();
  await flush();
  expect(player.seekTo).toHaveBeenCalledWith(0);
  expect(player.play).toHaveBeenCalledTimes(1);
});

it('B9 rewinds an ended Android player that reports isLoaded false', async () => {
  const { playScanTone } = await import('../lib/scan-beep.native');
  player.isLoaded = false;
  playScanTone('classic', 'success', 0.2);
  await flush();
  expect(player.seekTo).toHaveBeenCalledWith(0);
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.seekTo.mock.invocationCallOrder[0]).toBeLessThan(player.play.mock.invocationCallOrder[0]);
});
