import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('AudioContext', undefined);
  vi.stubGlobal('webkitAudioContext', undefined);
});
afterEach(() => vi.unstubAllGlobals());

function stubAudio(state = 'running') {
  const param = () => ({ setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() });
  const oscillator = { type: '', frequency: param(), connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  const gain = { gain: param(), connect: vi.fn() };
  const constructed = vi.fn(), resume = vi.fn().mockResolvedValue(undefined);
  class StubAudioContext {
    state = state;
    currentTime = 2;
    destination = {};
    resume = resume;
    createOscillator = vi.fn(() => oscillator);
    createGain = vi.fn(() => gain);
    constructor() { constructed(this); }
  }
  vi.stubGlobal('AudioContext', StubAudioContext);
  return { oscillator, gain, constructed, resume };
}

describe('playScanTone', () => {
  it('is a no-op without AudioContext', async () => {
    const { playScanTone } = await import('./scan-beep');
    expect(() => playScanTone('classic', 'success', 0.2)).not.toThrow();
  });

  it('connects, starts and stops one oscillator through one gain', async () => {
    const { oscillator, gain, constructed } = stubAudio();
    const { playScanTone } = await import('./scan-beep');
    expect(constructed).not.toHaveBeenCalled();
    playScanTone('classic', 'success', 0.2);
    const context = constructed.mock.calls[0][0];
    expect(context.createOscillator).toHaveBeenCalledTimes(1);
    expect(context.createGain).toHaveBeenCalledTimes(1);
    expect(oscillator.connect).toHaveBeenCalledWith(gain);
    expect(gain.connect).toHaveBeenCalledWith(context.destination);
    expect(oscillator.start).toHaveBeenCalledWith(2);
    expect(oscillator.stop).toHaveBeenCalledWith(2.08);
    expect(oscillator.type).toBe('sine');
    expect(oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(1200, 2);
    expect(oscillator.frequency.linearRampToValueAtTime).toHaveBeenCalledWith(1800, 2.08);
    expect(gain.gain.setValueAtTime.mock.calls).toEqual([[0, 2], [0.9 * 0.2, 2.08 - 0.01]]);
    expect(gain.gain.linearRampToValueAtTime.mock.calls).toEqual([[0.9 * 0.2, 2.005], [0, 2.08]]);
  });

  it('schedules checkout failure as two flat 330 Hz tones', async () => {
    const { constructed, oscillator } = stubAudio();
    const { playScanTone } = await import('./scan-beep');
    playScanTone('checkout', 'failure', 0.2);
    expect(constructed.mock.calls[0][0].createOscillator).toHaveBeenCalledTimes(2);
    expect(oscillator.frequency.setValueAtTime.mock.calls).toEqual([[330, 2], [330, 2.18]]);
    expect(oscillator.frequency.linearRampToValueAtTime.mock.calls).toEqual([[330, 2.12], [330, 2.18 + 0.12]]);
  });

  it('reuses the context but changes frequency with the theme', async () => {
    const { constructed, oscillator } = stubAudio();
    const { playScanTone } = await import('./scan-beep');
    playScanTone('classic', 'success', 0.2); playScanTone('checkout', 'success', 0.2);
    expect(oscillator.frequency.setValueAtTime.mock.calls).toEqual([[1200, 2], [1850, 2]]);
    expect(constructed).toHaveBeenCalledTimes(1);
    expect(oscillator.start).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('resumes a suspended context and swallows rejection: %s', async (rejects) => {
    const { resume, oscillator } = stubAudio('suspended');
    if (rejects) resume.mockRejectedValue(new Error('Audio blocked'));
    const { playScanTone } = await import('./scan-beep');
    expect(() => playScanTone('classic', 'success', 0.2)).not.toThrow();
    await Promise.resolve();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(oscillator.start).toHaveBeenCalledTimes(1);
  });

  it('swallows a constructor failure', async () => {
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('Audio unavailable'); } });
    const { playScanTone } = await import('./scan-beep');
    expect(() => playScanTone('classic', 'success', 0.2)).not.toThrow();
  });

  it('does not vibrate on the web', async () => {
    const vibrate = vi.fn();
    vi.stubGlobal('navigator', { vibrate });
    const { vibrateScanFailure } = await import('./scan-beep');
    vibrateScanFailure();
    expect(vibrate).not.toHaveBeenCalled();
  });
});
