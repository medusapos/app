import { PrintError, toPrintError } from '@tallyui/pos';

export const PRINT_FAILED = "Couldn't print. Try again.";
export const NETWORK_PRINT_FAILED = "Couldn't print. Check the printer's address and that it is on.";
export const PRINT_UNCONFIRMED = "Couldn't confirm the print. Check the printer before printing again.";
const PRINT_UNCONFIRMED_PAPER = 'Check the paper and close the cover. See whether the receipt came out before printing again.';

// Every text for a printer that answered. The receipt may have come out, so none of them says "try again".
const UNCONFIRMED_TEXTS = [PRINT_UNCONFIRMED, PRINT_UNCONFIRMED_PAPER] as const;
const PAPER_OR_COVER = /CoverOpen|COVER_OPEN|REC_EMPTY|PaperEnd|paper/i;

export class NetworkPrintError extends PrintError {
  constructor(cause: unknown) {
    const { code, message } = toPrintError(cause);
    super(code, message, { cause });
  }
}

// The return type keeps a new text out until it is in UNCONFIRMED_TEXTS, which also decides the title.
function unconfirmedText(message: string): (typeof UNCONFIRMED_TEXTS)[number] {
  return PAPER_OR_COVER.test(message) ? PRINT_UNCONFIRMED_PAPER : PRINT_UNCONFIRMED;
}

/** The notice's title for a text from `printFailureText`. */
export function printFailureTitle(text: string): string {
  return UNCONFIRMED_TEXTS.some((unconfirmed) => unconfirmed === text) ? 'Print not confirmed' : "Receipt didn't print";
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
  ) return unconfirmedText(error.message);
  return testPrintFailureText(error);
}

// Follows WCPOS v2's settings/printer/describe-printer-error.ts.
export function testPrintFailureText(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message.replace(/https?:\/\/\S+/gi, '') : '';
  if (/EACCES|permission/i.test(message))
    return 'The app was not allowed to reach the printer. Allow it in your system settings, then try again.';
  if (PAPER_OR_COVER.test(message))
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
