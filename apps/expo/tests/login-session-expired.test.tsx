// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LoginScreen from '../app/login';
import { storeConfig } from '../lib/config';
import { LOGIN_ERROR_MESSAGES } from '../lib/login-errors';
import { LoginError, SESSION_EXPIRED_MESSAGE, type LoginErrorCode } from '../lib/session';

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
  expect(screen.getByRole('alert').textContent).toBe('Session expired — sign in to reconnect to the store.');
  expect(screen.getByLabelText<HTMLInputElement>("Your store's address").value).toBe(signedOutAs.baseUrl);
  expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe(signedOutAs.email);
  expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
  expect(document.activeElement).toBe(screen.getByLabelText('Password'));
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  expect(screen.getByText(SESSION_EXPIRED_MESSAGE)).toBeTruthy();
});

it('announces an unreachable store on sign-in', async () => {
  const signIn = vi.fn().mockRejectedValue(new LoginError('unreachable', 'Network error'));
  useSession.mockReturnValue({ signIn, signedOutAs: { baseUrl: 'https://store.test', email: 'cashier@store.test' } });
  render(<LoginScreen />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not reach the store. Check its address and your connection.');
});

it('links an unreachable store to the help page until a field is edited, and a wrong password to none', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const signIn = vi.fn().mockRejectedValueOnce(new LoginError('unreachable', 'Network error'))
    .mockRejectedValue(new LoginError('invalid_credentials', 'Rejected'));
  useSession.mockReturnValue({ signIn, signOutNotice: SESSION_EXPIRED_MESSAGE, signedOutAs: { baseUrl: 'https://store.test', email: 'cashier@store.test' } });
  render(<LoginScreen />);
  const password = screen.getByLabelText<HTMLInputElement>('Password');
  expect(screen.queryByTestId('login-error-help')).toBeNull();
  fireEvent.change(password, { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  const link = await screen.findByRole('link', { name: 'Learn more' });
  expect(link).toBe(screen.getByTestId('login-error-help'));
  expect(screen.getByRole('alert').contains(link)).toBe(false);
  fireEvent.click(link);
  await waitFor(() => expect(open.mock.calls).toEqual([
    ['https://medusapos.com/docs/troubleshooting#setup-problems', '_blank', 'noopener,noreferrer']]));
  open.mockRestore();
  expect(password.value).toBe('secret');
  fireEvent.change(password, { target: { value: 'wrong' } });
  expect(screen.queryByTestId('login-error-help')).toBeNull();
  expect(screen.getByRole('alert').textContent).toBe(SESSION_EXPIRED_MESSAGE);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText('Incorrect email or password.')).toBeTruthy();
  expect(screen.queryByTestId('login-error-help')).toBeNull();
});

it('uses cashier-facing wording for every sign-in error', () => {
  for (const message of Object.values(LOGIN_ERROR_MESSAGES)) expect(message).not.toMatch(/\bbackend\b/i);
});

it('uses the default fields and shows no expiry notice without an ended identity', () => {
  useSession.mockReturnValue({ session: null, signOutNotice: null, signedOutAs: null });
  render(<LoginScreen />);
  expect(screen.queryByText(SESSION_EXPIRED_MESSAGE)).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>("Your store's address").value).toBe(storeConfig.defaultBaseUrl);
  expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe('');
  expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
  expect(document.activeElement).toBe(screen.getByLabelText('Email'));
});

it('shows the example when the store address field is empty', () => {
  useSession.mockReturnValue({ signedOutAs: null });
  render(<LoginScreen />);
  const field = screen.getByLabelText<HTMLInputElement>("Your store's address");
  fireEvent.change(field, { target: { value: '' } });
  expect(field.value).toBe('');
  expect(field.placeholder).toBe('mystore.com');
});

it('focuses an empty store address and moves to Email on Enter only after an address is entered', () => {
  const defaultBaseUrl = storeConfig.defaultBaseUrl;
  try {
    storeConfig.defaultBaseUrl = '';
    useSession.mockReturnValue({ signedOutAs: null });
    render(<LoginScreen />);
    const url = screen.getByLabelText("Your store's address");
    expect(screen.queryByRole('button', { name: 'Clear text' })).toBeNull();
    expect(document.activeElement).toBe(url);
    fireEvent.keyDown(url, { key: 'Enter' });
    expect(document.activeElement).toBe(url);
    fireEvent.change(url, { target: { value: 'https://store.test' } });
    expect(document.activeElement).toBe(url);
    fireEvent.keyDown(url, { key: 'Enter' });
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));
  } finally {
    storeConfig.defaultBaseUrl = defaultBaseUrl;
  }
});

it('clears and refocuses the prefilled URL, keeping the email and restoring the expiry notice after an error', async () => {
  const signIn = vi.fn().mockRejectedValue(new LoginError('invalid_credentials', 'Rejected'));
  const signedOutAs = { baseUrl: 'https://store.test', email: 'cashier@store.test' };
  useSession.mockReturnValue({ signIn, signedOutAs, signOutNotice: SESSION_EXPIRED_MESSAGE });
  render(<LoginScreen />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText('Incorrect email or password.')).toBeTruthy();

  const clear = screen.getByRole('button', { name: 'Clear text' });
  expect(clear).toBe(screen.getByTestId('login-url-clear'));
  fireEvent.click(clear);
  const url = screen.getByLabelText<HTMLInputElement>("Your store's address");
  expect(url.value).toBe('');
  expect(document.activeElement).toBe(url);
  expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe(signedOutAs.email);
  expect(screen.queryByRole('button', { name: 'Clear text' })).toBeNull();
  expect(screen.queryByText('Incorrect email or password.')).toBeNull();
  expect(screen.getByText(SESSION_EXPIRED_MESSAGE)).toBeTruthy();
});

it.each(['Password', 'Email', "Your store's address"])('clears a sign-in error when %s is edited', async (field) => {
  const signIn = vi.fn().mockRejectedValue(new LoginError('invalid_credentials', 'Rejected'));
  const signedOutAs = { baseUrl: 'https://store.test', email: 'cashier@store.test' };
  useSession.mockReturnValue({ signIn, signedOutAs });
  render(<LoginScreen />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText('Incorrect email or password.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText(field), { target: { value: 'edited' } });
  expect(screen.queryByText('Incorrect email or password.')).toBeNull();
});

it('ignores Enter on an empty Password', () => {
  const signIn = vi.fn();
  const signedOutAs = { baseUrl: 'https://store.test', email: 'cashier@store.test' };
  useSession.mockReturnValue({ signIn, signedOutAs });
  render(<LoginScreen />);
  fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Enter' });
  expect(signIn).not.toHaveBeenCalled();
});

it('clears the access message when sign-in rejects without clearing the stage', async () => {
  let rejectSignIn!: (error: LoginError) => void;
  const signIn = vi.fn().mockImplementation((_url, _email, _password, onStage) => {
    onStage('checking-access');
    return new Promise<void>((_, reject) => { rejectSignIn = reject; });
  });
  useSession.mockReturnValue({ signIn, signedOutAs: { baseUrl: 'https://store.test', email: 'cashier@store.test' } });
  render(<LoginScreen />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(screen.getByTestId('login-progress').textContent).toBe('Checking till access…');
  await act(async () => { rejectSignIn(new LoginError('invalid_credentials', 'Rejected')); });
  expect(screen.queryByTestId('login-progress')).toBeNull();
  expect(screen.getByText('Incorrect email or password.')).toBeTruthy();
});

it('a second attempt starts without the last one\'s access message', async () => {
  const signIn = vi.fn()
    .mockImplementationOnce(async (_url, _email, _password, onStage) => {
      onStage('checking-access');
      throw new LoginError('invalid_credentials', 'Rejected');
    })
    .mockImplementationOnce(() => new Promise<void>(() => {}));
  useSession.mockReturnValue({ signIn, signedOutAs: { baseUrl: 'https://store.test', email: 'cashier@store.test' } });
  render(<LoginScreen />);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText('Incorrect email or password.')).toBeTruthy();
  // The message can show a moment before the button works again.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(signIn).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Signing in…' })).toBeTruthy();
  expect(screen.queryByTestId('login-progress')).toBeNull();
});

it('moves from Email to Password on Enter and submits only once while signing in', async () => {
  let finishSignIn!: () => void;
  const signIn = vi.fn().mockImplementation(() => new Promise<void>(resolve => { finishSignIn = resolve; }));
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
  expect(signIn).toHaveBeenCalledWith(signedOutAs.baseUrl, signedOutAs.email, 'secret', expect.any(Function));
  const onStage = signIn.mock.calls[0][3];
  expect(screen.queryByTestId('login-progress')).toBeNull();
  act(() => { onStage('checking-access'); });
  expect(screen.getByTestId('login-progress').textContent).toBe('Checking till access…');
  const busyButton = screen.getByRole('button', { name: 'Signing in…' });
  expect(screen.queryByRole('button', { name: 'Clear text' })).toBeNull();
  expect(busyButton.getAttribute('aria-busy')).toBe('true');
  expect(busyButton.getAttribute('aria-disabled')).toBe('true');
  fireEvent.keyDown(password, { key: 'Enter' });
  expect(signIn).toHaveBeenCalledTimes(1);

  act(() => { onStage(null); });
  expect(screen.queryByTestId('login-progress')).toBeNull();
  expect(busyButton.getAttribute('aria-busy')).toBe('true');
  await act(async () => { finishSignIn(); });
  expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-busy')).toBe('false');
});

it.each<[string, LoginErrorCode, string, string]>([
  ['moves the cursor from the address to Password after a wrong password', 'invalid_credentials', "Your store's address", 'Password'],
  ['keeps the cursor in Email after a wrong password', 'invalid_credentials', 'Email', 'Email'],
  ['leaves the cursor alone after an unreachable store', 'unreachable', "Your store's address", "Your store's address"],
  ['leaves the cursor alone after a server error', 'server_error', "Your store's address", "Your store's address"],
  ['leaves the cursor alone without POS access', 'no_pos_access', "Your store's address", "Your store's address"],
])('%s', async (_name, code, from, to) => {
  const signIn = vi.fn().mockRejectedValue(new LoginError(code, 'Rejected'));
  useSession.mockReturnValue({ signIn, signedOutAs: { baseUrl: 'https://store.test', email: 'cashier@store.test' } });
  render(<LoginScreen />);
  const password = screen.getByLabelText<HTMLInputElement>('Password');
  fireEvent.change(password, { target: { value: 'wrong' } });
  act(() => screen.getByLabelText(from).focus());
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect((await screen.findByRole('alert')).textContent).toBe(LOGIN_ERROR_MESSAGES[code]);
  expect(document.activeElement).toBe(screen.getByLabelText(to));
  expect(password.value).toBe('wrong');
  // The field with the cursor takes typing at once.
  fireEvent.change(document.activeElement!, { target: { value: 'again' } });
  expect(screen.getByLabelText<HTMLInputElement>(to).value).toBe('again');
});
