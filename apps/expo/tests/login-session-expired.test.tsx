// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LoginScreen from '../app/login';
import { storeConfig } from '../lib/config';
import { SESSION_EXPIRED_MESSAGE } from '../lib/session';

const { useSession } = vi.hoisted(() => ({ useSession: vi.fn() }));
vi.mock('../lib/session-context', () => ({ useSession }));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, router: { replace: vi.fn(), push: vi.fn() } }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-linking', () => ({ openURL: vi.fn() }));
afterEach(cleanup);

it('shows the expiry notice and prefills only the ended backend URL and email', () => {
  const signedOutAs = { baseUrl: 'https://ended.test', email: 'cashier@ended.test' };
  useSession.mockReturnValue({ session: null, signOutNotice: SESSION_EXPIRED_MESSAGE, signedOutAs });
  render(<LoginScreen />);
  expect(screen.getByText('Session expired — sign in to reconnect to the store.')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('Backend URL').value).toBe(signedOutAs.baseUrl);
  expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe(signedOutAs.email);
  expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
});

it('uses the default fields and shows no expiry notice without an ended identity', () => {
  useSession.mockReturnValue({ session: null, signOutNotice: null, signedOutAs: null });
  render(<LoginScreen />);
  expect(screen.queryByText(SESSION_EXPIRED_MESSAGE)).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>('Backend URL').value).toBe(storeConfig.defaultBaseUrl);
  expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe('');
  expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
});

it('ignores Enter on an empty Password', () => {
  const signIn = vi.fn();
  const signedOutAs = { baseUrl: 'https://store.test', email: 'cashier@store.test' };
  useSession.mockReturnValue({ signIn, signedOutAs });
  render(<LoginScreen />);
  fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Enter' });
  expect(signIn).not.toHaveBeenCalled();
});

it('moves from Email to Password on Enter and submits only once while signing in', async () => {
  let finishSignIn!: () => void;
  const signIn = vi.fn(() => new Promise<void>(resolve => { finishSignIn = resolve; }));
  const signedOutAs = { baseUrl: 'https://store.test', email: 'cashier@store.test' };
  useSession.mockReturnValue({ signIn, signedOutAs });
  render(<LoginScreen />);
  const email = screen.getByLabelText('Email');
  const password = screen.getByLabelText('Password');
  fireEvent.change(password, { target: { value: 'secret' } });
  email.focus();
  fireEvent.keyDown(email, { key: 'Enter' });
  expect(document.activeElement).toBe(password);
  expect(signIn).not.toHaveBeenCalled();

  fireEvent.keyDown(password, { key: 'Enter' });
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(signIn).toHaveBeenCalledWith(signedOutAs.baseUrl, signedOutAs.email, 'secret');
  const busyButton = screen.getByRole('button', { name: 'Signing in…' });
  expect(busyButton.getAttribute('aria-busy')).toBe('true');
  expect(busyButton.getAttribute('aria-disabled')).toBe('true');
  fireEvent.keyDown(password, { key: 'Enter' });
  expect(signIn).toHaveBeenCalledTimes(1);

  await act(async () => { finishSignIn(); });
  expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-busy')).toBe('false');
});
