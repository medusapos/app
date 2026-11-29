import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { beforeEach, expect, it, vi } from 'vitest';
import scanBeep from '../assets/scan-beep.wav';

const { player, createAudioPlayer, setAudioModeAsync } = vi.hoisted(() => {
  const player = { isLoaded: true, currentStatus: { isLoaded: true }, seekTo: vi.fn<(seconds: number) => Promise<void>>(), play: vi.fn() };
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

it('B2 creates one player from the bundled beep on the first call and reuses it', async () => {
  const { playScanBeep } = await import('../lib/scan-beep.native');
  playScanBeep();
  expect(createAudioPlayer).toHaveBeenCalledWith(scanBeep);
  playScanBeep();
  expect(createAudioPlayer).toHaveBeenCalledTimes(1);
});

it('B3 rewinds then plays on every call', async () => {
  const { playScanBeep } = await import('../lib/scan-beep.native');
  const rewound: (() => void)[] = [];
  player.seekTo.mockImplementation(() => new Promise(resolve => rewound.push(resolve)));
  playScanBeep();
  playScanBeep();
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
  const { playScanBeep } = await import('../lib/scan-beep.native');
  setAudioModeAsync.mockRejectedValueOnce(new Error('Mode unavailable'));
  playScanBeep();
  expect(setAudioModeAsync).toHaveBeenCalledWith({ interruptionMode: 'mixWithOthers', playsInSilentMode: false });
  playScanBeep();
  expect(setAudioModeAsync).toHaveBeenCalledTimes(1);
  await flush();
  expect(player.play).toHaveBeenCalledTimes(2);
});

it('B5 swallows a throwing createAudioPlayer and a rejected seekTo', async () => {
  const { playScanBeep } = await import('../lib/scan-beep.native');
  createAudioPlayer.mockImplementationOnce(() => { throw new Error('Player unavailable'); });
  expect(playScanBeep).not.toThrow();
  player.seekTo.mockRejectedValueOnce(new Error('Seek failed'));
  expect(playScanBeep).not.toThrow();
  await flush();
  expect(player.seekTo).toHaveBeenCalledWith(0);
  expect(player.play).not.toHaveBeenCalled();
});

it('B6 the bundled WAV is 0.1 s mono 16-bit at 22050 Hz', () => {
  const wav = readFileSync(new URL('../assets/scan-beep.wav', import.meta.url));
  expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
  expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
  expect(wav.readUInt16LE(20)).toBe(1);
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt32LE(24)).toBe(22050);
  expect(wav.readUInt16LE(34)).toBe(16);
  expect(wav.toString('ascii', 36, 40)).toBe('data');
  expect(wav.readUInt32LE(40)).toBe(2205 * 2);
  expect(wav.length - 44).toBe(2205 * 2);
  let peak = 0;
  for (let offset = 44; offset < wav.length; offset += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
  expect(peak).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(Math.ceil(0.08 * 32767));
});

it('B7 plays a player that is not loaded yet without seeking', async () => {
  const { playScanBeep } = await import('../lib/scan-beep.native');
  player.isLoaded = false;
  player.currentStatus.isLoaded = false;
  playScanBeep();
  await flush();
  expect(player.seekTo).not.toHaveBeenCalled();
  expect(player.play).toHaveBeenCalledTimes(1);
});

it('B8 waits for the audio mode before the first play', async () => {
  const { playScanBeep } = await import('../lib/scan-beep.native');
  let modeReady!: () => void;
  setAudioModeAsync.mockReturnValueOnce(new Promise<void>(resolve => { modeReady = resolve; }));
  player.isLoaded = false;
  player.currentStatus.isLoaded = false;
  playScanBeep();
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
  const { playScanBeep } = await import('../lib/scan-beep.native');
  player.isLoaded = false;
  playScanBeep();
  await flush();
  expect(player.seekTo).toHaveBeenCalledWith(0);
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.seekTo.mock.invocationCallOrder[0]).toBeLessThan(player.play.mock.invocationCallOrder[0]);
});
