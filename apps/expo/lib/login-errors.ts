import { LoginError, NO_POS_ACCESS_MESSAGE, SIGN_IN_TIMEOUT_MESSAGE, type LoginErrorCode } from './session';

export const LOGIN_ERROR_MESSAGES: Record<LoginErrorCode, string> = {
  no_pos_access: NO_POS_ACCESS_MESSAGE,
  timeout: SIGN_IN_TIMEOUT_MESSAGE,
  invalid_credentials: 'Incorrect email or password.',
  unsupported_account: 'This account needs multi-factor authentication or verification, which the POS does not support yet.',
  unreachable: 'Could not reach the store. Check its address and your connection.',
  server_error: 'The store could not sign you in. Please try again.',
  invalid_url: "Enter your store's address, like mystore.com.",
  insecure_url: 'Use https://. Plain http:// is only allowed for localhost and private network addresses.',
};

const TROUBLESHOOTING_URL = 'https://medusapos.com/docs/troubleshooting';
const SETUP_PROBLEMS_URL = `${TROUBLESHOOTING_URL}#setup-problems`;

/** The docs section that explains an error's causes, or null where the sentence is the whole answer. */
export const LOGIN_ERROR_HELP: Record<LoginErrorCode, string | null> = {
  no_pos_access: `${TROUBLESHOOTING_URL}#this-account-cant-use-the-pos`,
  unreachable: SETUP_PROBLEMS_URL, timeout: SETUP_PROBLEMS_URL, server_error: SETUP_PROBLEMS_URL, unsupported_account: SETUP_PROBLEMS_URL,
  invalid_credentials: null, invalid_url: null, insecure_url: null,
};

export function loginErrorCode(error: unknown): LoginErrorCode {
  return error instanceof LoginError ? error.code : 'server_error';
}

export function loginErrorMessage(error: unknown): string {
  return LOGIN_ERROR_MESSAGES[loginErrorCode(error)];
}
