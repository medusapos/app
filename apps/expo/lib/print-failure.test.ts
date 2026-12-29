import { PrintError } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import {
  isPrintCancelled, NETWORK_PRINT_FAILED, NetworkPrintError, PRINT_FAILED, PRINT_UNCONFIRMED, printFailureText, printFailureTitle,
  testPrintFailureText,
} from './print-failure';

const PAPER_UNCONFIRMED = 'Check the paper and close the cover. See whether the receipt came out before printing again.';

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
    ['Epson ePOS HTTP 500', PRINT_UNCONFIRMED],
    ['Unexpected Epson ePOS response from printer', PRINT_UNCONFIRMED],
    ['Epson print failed (code: EX_TIMEOUT)', PRINT_UNCONFIRMED],
    ['Epson print failed (code: EPTR_PAPER_END)', PAPER_UNCONFIRMED],
    ['Epson print failed (code: EPTR_REC_EMPTY)', PAPER_UNCONFIRMED],
    ['Epson print failed (code: EPTR_COVER_OPEN)', PAPER_UNCONFIRMED],
    ['Star WebPRNT request failed (HTTP 503)', PRINT_UNCONFIRMED],
    ['Star printer reported status: Offline', PRINT_UNCONFIRMED],
    ['Star printer reported status: CoverOpen', PAPER_UNCONFIRMED],
    ['Star printer reported status: PaperEnd', PAPER_UNCONFIRMED],
  ])('reports an unconfirmed print only for a network printer that answered: %s', (message, expected) => {
    const cause = new PrintError('failed', message);
    const text = printFailureText(new NetworkPrintError(cause));
    expect(text).toBe(expected);
    expect(text).not.toMatch(/try again/i);
    expect(printFailureTitle(text)).toBe('Print not confirmed');
    expect(printFailureText(cause)).toBe(PRINT_FAILED);
  });

  it.each([
    ['Epson printer at http://192.168.1.5 did not answer within 5000 ms', 'The printer did not answer. Check it is on and connected, then try again.'],
    ['connect ECONNREFUSED 192.168.1.5:8008', 'The printer refused the connection. Check its network settings, then try again.'],
    ['EACCES (Permission denied)', 'The app was not allowed to reach the printer. Allow it in your system settings, then try again.'],
    ['Epson ePOS printer at http://10.0.0.5/service.cgi?timeout=10000 did not answer', NETWORK_PRINT_FAILED],
  ])('says what to check only for a network printer that did not answer: %s', (message, expected) => {
    const cause = new PrintError('failed', message);
    const text = printFailureText(new NetworkPrintError(cause));
    expect(text).toBe(expected);
    expect(printFailureTitle(text)).toBe("Receipt didn't print");
    expect(printFailureText(cause)).toBe(PRINT_FAILED);
  });

  it('keeps an unsupported message only for a network printer', () => {
    const error = new PrintError('unsupported', 'Unsupported printer');
    expect(printFailureText(new NetworkPrintError(error))).toBe(error.message);
    expect(printFailureText(error)).toBe("Couldn't print. Try again.");
    expect([error.message, PRINT_FAILED].map(printFailureTitle)).toEqual(["Receipt didn't print", "Receipt didn't print"]);
  });
});

describe('testPrintFailureText', () => {
  const paper = 'Check the paper and close the cover, then try again.';
  it.each([
    [new Error('Epson print failed (code: EPTR_REC_EMPTY)'), paper],
    [new Error('Star printer reported status: CoverOpen'), paper],
    [new Error('Epson ePOS printer at http://10.0.0.5 did not answer within 15000 ms'),
      'The printer did not answer. Check it is on and connected, then try again.'],
    [new Error('Epson ePOS printer at http://10.0.0.5/service.cgi?timeout=10000 did not answer'), NETWORK_PRINT_FAILED],
    [new Error('connect ECONNREFUSED'), 'The printer refused the connection. Check its network settings, then try again.'],
    [new Error('EACCES'), 'The app was not allowed to reach the printer. Allow it in your system settings, then try again.'],
    [new Error('Star WebPRNT printer at https://paper.local did not answer'), NETWORK_PRINT_FAILED],
    [null, NETWORK_PRINT_FAILED],
  ])('describes %s', (error, expected) => {
    expect(testPrintFailureText(error)).toBe(expected);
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
