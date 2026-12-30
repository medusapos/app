import { RegisterSessionClosedError, RegisterSessionRequiredError } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { closeErrorText, countErrorText, undoErrorText } from './register-error-text';

const UNDO = 'The movement could not be undone';
const COUNT = 'The count could not start';
const CLOSE = "The close didn't finish. Press Finish closing.";

describe('the register error texts', () => {
  it.each([
    ['a code', new Error('register_session_not_closed'), `${UNDO}.`, CLOSE, `${COUNT}.`],
    ['a code with a colon', new Error('invalid_session_transition:closed->closed'), `${UNDO}.`, CLOSE, `${COUNT}.`],
    ['no open session', new RegisterSessionRequiredError(), `${UNDO}: the register isn't open for sales now.`, CLOSE, `${COUNT}: the register isn't open for sales now.`],
    ['a closed session', new RegisterSessionClosedError(), `${UNDO}: its register session is closed.`, CLOSE, `${COUNT}: its register session is closed.`],
    ['a sentence', new Error('Storage is full'), `${UNDO}: Storage is full`, 'Storage is full', `${COUNT}: Storage is full`],
    ['a sentence with an underscore', new Error('The field paid_out is missing'), `${UNDO}: The field paid_out is missing`, 'The field paid_out is missing', `${COUNT}: The field paid_out is missing`],
    ['one word without an underscore', new Error('Aborted'), `${UNDO}: Aborted`, 'Aborted', `${COUNT}: Aborted`],
    ['an empty message', new Error(''), `${UNDO}: `, CLOSE, `${COUNT}.`],
    ['a thrown code', 'invalid_void_target', `${UNDO}.`, CLOSE, `${COUNT}.`],
    ['a thrown sentence', 'Storage is full', `${UNDO}: Storage is full`, 'Storage is full', `${COUNT}: Storage is full`],
    ['nothing', undefined, `${UNDO}: undefined`, 'undefined', `${COUNT}: undefined`],
  ])('%s', (_name, error, undo, close, count) => {
    expect(undoErrorText(error)).toBe(undo);
    expect(closeErrorText(error)).toBe(close);
    expect(countErrorText(error)).toBe(count);
  });
});
