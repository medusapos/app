import { PrintError } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { isPrintCancelled, NETWORK_PRINT_FAILED, NetworkPrintError, PRINT_FAILED, PRINT_UNCONFIRMED, printFailureText } from './print-failure';

describe('printFailureText', () => {
  it('distinguishes a network failure from the same error on the system printer', () => {
    const cause = new PrintError('failed', 'offline');
    const error = new NetworkPrintError(cause);
    expect(error).toBeInstanceOf(PrintError);
    expect(error.cause).toBe(cause);
    expect(error.code).toBe(cause.code);
    expect(error.message).toBe(cause.message);
    expect(printFailureText(error)).toBe("Couldn't print. Check the printer's address and that it is on.");
    expect(printFailureText(cause)).toBe("Couldn't print. Try again.");
  });

  it.each([
    'Epson ePOS HTTP 500',
    'Unexpected Epson ePOS response from printer',
    'Epson print failed (code: EPTR_PAPER_END)',
    'Star WebPRNT request failed (HTTP 503)',
    'Star printer reported status: Offline',
  ])('reports an unconfirmed print only for a network printer that answered: %s', (message) => {
    const cause = new PrintError('failed', message);
    expect(printFailureText(new NetworkPrintError(cause))).toBe(PRINT_UNCONFIRMED);
    expect(printFailureText(cause)).toBe(PRINT_FAILED);
  });

  it('keeps the network failure message when the printer did not answer', () => {
    const cause = new PrintError('failed', 'Epson printer at http://192.168.1.5 did not answer within 5000 ms');
    expect(printFailureText(new NetworkPrintError(cause))).toBe(NETWORK_PRINT_FAILED);
  });

  it('keeps an unsupported message only for a network printer', () => {
    const error = new PrintError('unsupported', 'Unsupported printer');
    expect(printFailureText(new NetworkPrintError(error))).toBe(error.message);
    expect(printFailureText(error)).toBe("Couldn't print. Try again.");
  });
});

describe('isPrintCancelled', () => {
  it('recognises the iOS code directly and through the system transport', () => {
    const cause = { code: 'ERR_PRINT_INCOMPLETE' };
    expect(isPrintCancelled(cause)).toBe(true);
    expect(isPrintCancelled(new PrintError('failed', 'closed', { cause }))).toBe(true);
  });

  it('matches the iOS message within a longer error only', () => {
    expect(isPrintCancelled(new Error('expo-print: Printing did not complete.'))).toBe(true);
    expect(isPrintCancelled(new Error('cancelled'))).toBe(false);
    expect(isPrintCancelled(null)).toBe(false);
  });
});
