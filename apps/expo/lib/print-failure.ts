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

export function isPrintCancelled(error: unknown): boolean {
  // The system transport keeps expo-print's error code on the cause.
  return [error, error instanceof PrintError ? error.cause : undefined].some((reason) =>
    typeof reason === 'object' && reason !== null && (
      ('code' in reason && reason.code === 'ERR_PRINT_INCOMPLETE') ||
      ('message' in reason && typeof reason.message === 'string' && reason.message.includes('Printing did not complete'))
    ));
}
