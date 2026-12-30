import { RegisterSessionClosedError, RegisterSessionRequiredError } from '@tallyui/pos';

// Some of TallyUI's register errors carry only a code, like `invalid_session_transition:closed->closed`; the others a sentence.
const isCode = (message: string) => /^\S*_\S*$/.test(message);

/** Why "Undo" on a cash movement's toast failed. */
export function undoErrorText(error: unknown): string {
  const failed = 'The movement could not be undone';
  // Thrown while the register is being counted, too.
  if (error instanceof RegisterSessionRequiredError) return `${failed}: the register isn't open for sales now.`;
  if (error instanceof RegisterSessionClosedError) return `${failed}: its register session is closed.`;
  const message = String(error && typeof error === 'object' && 'message' in error ? error.message : error);
  return isCode(message) ? `${failed}.` : `${failed}: ${message}`;
}

/** Why a count could not start, shown at the foot of the user sheet. */
export function countErrorText(error: unknown): string {
  const failed = 'The count could not start';
  if (error instanceof RegisterSessionRequiredError) return `${failed}: the register isn't open for sales now.`;
  if (error instanceof RegisterSessionClosedError) return `${failed}: its register session is closed.`;
  const message = error instanceof Error ? error.message : String(error);
  return !message || isCode(message) ? `${failed}.` : `${failed}: ${message}`;
}

/** Why a count's own close failed, shown above TallyUI's Finish closing card. */
export function closeErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return !message || isCode(message) ? "The close didn't finish. Press Finish closing." : message;
}
