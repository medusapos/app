import { isRegisterRequeueable, type RegisterCommand } from '@tallyui/pos';

export type RefusedRegisterRow = { commandId: string; movementId?: string; label: { text: string; amountMinor?: number }; requeueable: boolean; refusedForTime?: true };

// The plugin's words for a time before 2020 or over a day ahead of its clock (packages/medusa-plugin/src/workflows/client-time.ts).
// It joins several errors with "; ", so the words can stand anywhere in the message.
const TIME_RANGE_WORDS = 'must be a time from 2020-01-01T00:00:00Z to ';

export function isTimeRefusal(error?: { code: string; message?: unknown }): boolean {
  return error?.code === 'invalid_payload' && typeof error.message === 'string' && error.message.includes(TIME_RANGE_WORDS);
}

export function refusedRegisterUpdates(commands: readonly RegisterCommand[], registerId: string): RefusedRegisterRow[] {
  return commands.flatMap(({ commandId, registerId: owner, syncStatus, type, payload, error }) => {
    const code = error?.code;
    if (owner !== registerId || syncStatus !== 'rejected' || code === 'register_session_already_open' ||
      code === 'register_approval_required' || code === 'register_approval_invalid') return [];
    let text = 'Register update';
    let amountMinor: number | undefined;
    switch (type) {
      case 'register.movement.record':
        if (payload.type === 'paid_in' || payload.type === 'paid_out') {
          text = payload.type === 'paid_in' ? 'Pay in' : 'Pay out';
          amountMinor = payload.amountMinor as number;
        } else if (payload.type === 'no_sale') text = 'No sale';
        break;
      case 'register.movement.void': text = 'Void of a pay in/out'; break;
      case 'register.session.open': text = 'Register open'; amountMinor = payload.countedFloatMinor as number; break;
      case 'register.session.transition': text = 'Register close'; break;
      case 'register.closure.submit':
        text = `Closure #${payload.number}`;
        amountMinor = (payload.counted as Record<string, number> | undefined)?.cash;
        break;
    }
    return [{ commandId, label: { text, amountMinor }, requeueable: isRegisterRequeueable(code),
      ...(isTimeRefusal(error) ? { refusedForTime: true as const } : {}),
      ...(type === 'register.movement.record' && typeof payload.movementId === 'string' ? { movementId: payload.movementId } : {}) }];
  });
}
