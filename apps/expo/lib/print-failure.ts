import { PrintError, toPrintError } from '@tallyui/pos';

export const PRINT_FAILED = "Couldn't print. Try again.";
export const NETWORK_PRINT_FAILED = "Couldn't print. Check the printer's address and that it is on.";
export const PRINT_UNCONFIRMED = "Couldn't confirm the print. Check the printer before printing again.";

export class NetworkPrintError extends PrintError {
  constructor(cause: unknown) {
    const { code, message } = toPrintError(cause);
    super(code, message, { cause });
  }
}

export function printFailureText(error: unknown): string {
  if (!(error instanceof NetworkPrintError)) return PRINT_FAILED;
  if (error.code === 'unsupported') return error.message;
  // These TallyUI errors mean the printer answered. Reprinting could produce a second receipt.
  if (
    /^Epson ePOS HTTP \d+$/.test(error.message) ||
    error.message === 'Unexpected Epson ePOS response from printer' ||
    /^Epson print failed \(code: .+\)$/.test(error.message) ||
    /^Star WebPRNT request failed \(HTTP \d+\)$/.test(error.message) ||
    /^Star printer reported status: \w+$/.test(error.message)
  ) return PRINT_UNCONFIRMED;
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
