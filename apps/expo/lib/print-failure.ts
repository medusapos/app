import { PrintError, toPrintError } from '@tallyui/pos';

export const PRINT_FAILED = "Couldn't print. Try again.";
export const NETWORK_PRINT_FAILED = "Couldn't print. Check the printer's address and that it is on.";

export class NetworkPrintError extends PrintError {
  constructor(cause: unknown) {
    const { code, message } = toPrintError(cause);
    super(code, message, { cause });
  }
}

export function printFailureText(error: unknown): string {
  if (!(error instanceof NetworkPrintError)) return PRINT_FAILED;
  return error.code === 'unsupported' ? error.message : NETWORK_PRINT_FAILED;
}

// Follows WCPOS v2's settings/printer/describe-printer-error.ts.
export function testPrintFailureText(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message.replace(/https?:\/\/\S+/gi, '') : '';
  if (/EACCES|permission/i.test(message))
    return 'The app was not allowed to reach the printer. Allow it in your system settings, then try again.';
  if (/CoverOpen|COVER_OPEN|REC_EMPTY|PaperEnd|paper/i.test(message))
    return 'Check the paper and close the cover, then try again.';
  if (/within \d+ ms|timed out|timeout/i.test(message))
    return 'The printer did not answer. Check it is on and connected, then try again.';
  if (/ECONNREFUSED|connection refused/i.test(message))
    return 'The printer refused the connection. Check its network settings, then try again.';
  return NETWORK_PRINT_FAILED;
}

export function isPrintCancelled(error: unknown): boolean {
  // The system transport keeps expo-print's error code on the cause.
  return [error, error instanceof PrintError ? error.cause : undefined].some((reason) =>
    typeof reason === 'object' && reason !== null && (
      ('code' in reason && reason.code === 'ERR_PRINT_INCOMPLETE') ||
      ('message' in reason && typeof reason.message === 'string' && reason.message.includes('Printing did not complete'))
    ));
}
