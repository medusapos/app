// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LoginScreen from '../app/login';
import { storeConfig } from '../lib/config';
import { SESSION_EXPIRED_MESSAGE } from '../lib/session';

const { useSession } = vi.hoisted(() => ({ useSession: vi.fn() }));
vi.mock('../lib/session-context', () => ({ useSession }));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null } }));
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
