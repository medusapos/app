import { PrintError } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { isPrintCancelled, NetworkPrintError, printFailureText } from './print-failure';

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
