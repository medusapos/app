// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Button, Card } from '@tallyui/components';
import { router } from 'expo-router';
import NotFoundScreen from '../app/+not-found';
import { AppText } from '../components/app-text';
import { GateScreen } from '../components/gate-screen';
import { UpdateRequired } from '../components/update-required';
import { setWindowWidth } from './window-width';

const stackScreen = vi.hoisted(() => vi.fn(() => null));
vi.mock('expo-router', () => ({ router: { replace: vi.fn(), push: vi.fn() }, Stack: { Screen: stackScreen } }));
vi.mock('../lib/plugin-contract', () => ({ readPluginContract: vi.fn() }));
vi.mock('@tallyui/components', async (importOriginal) => {
  const components = await importOriginal<typeof import('@tallyui/components')>();
  return { ...components,
    Card: vi.fn((props: ComponentProps<typeof Card>) => <components.Card {...props} />),
    Button: vi.fn((props: ComponentProps<typeof Button>) => <components.Button {...props} />),
  };
});

const gate = { testID: 'gate', title: 'Gate title', tone: 'info' } as const;
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('renders the gate content and both actions', () => {
  const primary = { label: 'Continue', onPress: vi.fn() };
  const secondary = { label: 'Leave', onPress: vi.fn() };
  render(<GateScreen {...gate} description="Details" primary={primary} secondary={secondary}><AppText>Extra line</AppText></GateScreen>);
  expect(screen.getByTestId('gate').getAttribute('data-print')).toBe('hide');
  expect(screen.getByRole('heading', { name: gate.title })).toBe(screen.getByTestId('gate-title'));
  expect(screen.getByTestId('gate-description').textContent).toBe('Details');
  expect(screen.getByText('Extra line')).toBeTruthy();
  expect(screen.getByRole('button', { name: primary.label })).toBe(screen.getByTestId('gate-primary'));
  expect(screen.getByRole('button', { name: secondary.label })).toBe(screen.getByTestId('gate-secondary'));
  expect(vi.mocked(Button).mock.calls.find(([props]) => props.testID === 'gate-secondary')?.[0].variant).toBe('outline');
  fireEvent.click(screen.getByTestId('gate-primary'));
  fireEvent.click(screen.getByTestId('gate-secondary'));
  expect(primary.onPress).toHaveBeenCalledOnce();
  expect(secondary.onPress).toHaveBeenCalledOnce();
});

it('ignores a disabled primary action', () => {
  const onPress = vi.fn();
  render(<GateScreen {...gate} primary={{ label: 'Wait', disabled: true, onPress }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Wait' }));
  expect(onPress).not.toHaveBeenCalled();
});

it('renders no buttons without actions', () => {
  render(<GateScreen {...gate} />);
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([599, 1024])('uses the card padding for width %i', (width) => {
  setWindowWidth(width);
  render(<GateScreen {...gate} />);
  const classes = vi.mocked(Card).mock.lastCall?.[0].className?.split(' ');
  expect(classes).toContain(width === 599 ? 'p-4' : 'p-8');
  expect(classes).not.toContain(width === 599 ? 'p-8' : 'p-4');
});

it('shows update instructions, failure feedback and checking state', () => {
  const props = { baseUrl: 'https://store.test', onCheckAgain: vi.fn(), onSignOut: vi.fn() };
  const failure = 'Could not reach the store. Try again in a moment.';
  const view = render(<UpdateRequired {...props} failed={false} checking={false} />);
  expect(screen.getByRole('heading', { name: 'Update required' })).toBeTruthy();
  expect(screen.getByText(`This app needs a newer MedusaPOS plugin than the store at ${props.baseUrl} is running.`)).toBeTruthy();
  expect(screen.getByText('Update @medusapos/medusa-plugin on the Medusa server and restart it, then check again.')).toBeTruthy();
  expect(screen.queryByText(failure)).toBeNull();
  view.rerender(<UpdateRequired {...props} failed checking={false} />);
  expect(screen.getByText(failure)).toBeTruthy();
  view.rerender(<UpdateRequired {...props} failed={false} checking />);
  expect(screen.getByRole('button', { name: 'Checking…' }).getAttribute('aria-disabled')).toBe('true');
});

it('replaces a missing route with the start route', () => {
  render(<NotFoundScreen />);
  expect(stackScreen.mock.lastCall?.at(0)).toMatchObject({ options: { title: 'Oops!' } });
  expect(screen.getByRole('heading', { name: "This screen doesn't exist." })).toBe(screen.getByTestId('not-found-screen-title'));
  expect(screen.getByText('The address may be out of date.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Back to the start' }));
  expect(router.replace).toHaveBeenCalledExactlyOnceWith('/');
});
