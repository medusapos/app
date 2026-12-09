// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScale } from '@tallyui/components';
import { scaleVariables, type Pointer } from '@tallyui/theme';
import { AppScale } from '../components/app-scale';
import { chooseScale } from '../lib/scale-choice';
import { defaultStorage } from '../lib/session';
import { THEME_CHOICES } from '../lib/theme-choice';

const { updateCSSVariables } = vi.hoisted(() => ({ updateCSSVariables: vi.fn() }));
vi.mock('uniwind', () => ({ Uniwind: { setTheme: vi.fn(), updateCSSVariables } }));

const THEMES = THEME_CHOICES.filter((theme) => theme !== 'system');
let original: typeof Platform.OS;
let pointer: Pointer | undefined;

// Reads the pointer TU's ScaleProvider resolved, so the expected variables come from TU itself.
function Probe() {
  pointer = useScale().pointer;
  return <span data-testid="scale-child">child</span>;
}

beforeEach(() => {
  original = Platform.OS;
  pointer = undefined;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
});

afterEach(() => {
  cleanup();
  Platform.OS = original;
  vi.clearAllMocks(); vi.unstubAllGlobals();
});

function callsFor(step: 'spacious' | 'compact') {
  return THEMES.map((theme) => [theme, scaleVariables(step, pointer!)]);
}

describe('AppScale on a native till', () => {
  it('writes a stored Spacious choice to every registered Uniwind theme, never system, and renders its children', async () => {
    Platform.OS = 'ios';
    localStorage.setItem('medusapos.scale', 'spacious');
    await act(async () => { render(<AppScale><Probe /></AppScale>); });
    expect(screen.getByTestId('scale-child').textContent).toBe('child');
    expect(THEMES).toHaveLength(9);
    expect(updateCSSVariables).toHaveBeenCalledTimes(9);
    expect(updateCSSVariables.mock.calls).toEqual(callsFor('spacious'));
    expect(updateCSSVariables.mock.calls.map(([theme]) => theme)).not.toContain('system');
    expect(scaleVariables('spacious', pointer!)).not.toEqual(scaleVariables('regular', pointer!));
  });

  it('a change to Compact through the scale-choice API writes the compact variables to all nine themes', async () => {
    Platform.OS = 'android';
    localStorage.setItem('medusapos.scale', 'spacious');
    await act(async () => { render(<AppScale><Probe /></AppScale>); });
    updateCSSVariables.mockClear();
    await act(async () => { chooseScale(defaultStorage(), 'compact'); });
    expect(updateCSSVariables).toHaveBeenCalledTimes(9);
    expect(updateCSSVariables.mock.calls).toEqual(callsFor('compact'));
    expect(scaleVariables('compact', pointer!)).not.toEqual(scaleVariables('regular', pointer!));
  });
});

describe('AppScale on the web', () => {
  it('never writes Uniwind variables; the root mirror carries Scale there', async () => {
    Platform.OS = 'web';
    localStorage.setItem('medusapos.scale', 'spacious');
    await act(async () => { render(<AppScale><Probe /></AppScale>); });
    await act(async () => { chooseScale(defaultStorage(), 'compact'); });
    expect(screen.getByTestId('scale-child').textContent).toBe('child');
    expect(updateCSSVariables).not.toHaveBeenCalled();
  });
});
