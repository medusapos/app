import { expect, it } from 'vitest';
import { LOGIN_ERROR_HELP, LOGIN_ERROR_MESSAGES, loginErrorCode } from './login-errors';
import { LoginError } from './session';

const SETUP = 'https://medusapos.com/docs/troubleshooting#setup-problems';

it('decides for every code whether it links to the docs, and where', () => {
  expect(LOGIN_ERROR_HELP).toEqual({
    unreachable: SETUP, timeout: SETUP, server_error: SETUP, unsupported_account: SETUP,
    no_pos_access: 'https://medusapos.com/docs/troubleshooting#this-account-cant-use-the-pos',
    invalid_credentials: null, invalid_url: null, insecure_url: null,
  });
  expect(Object.keys(LOGIN_ERROR_HELP).sort()).toEqual(Object.keys(LOGIN_ERROR_MESSAGES).sort());
});

it('counts an unknown error as a server error', () => {
  expect(loginErrorCode(new Error('boom'))).toBe('server_error');
  expect(loginErrorCode(new LoginError('timeout', 'x'))).toBe('timeout');
});
