// TallyUI 6.51.0's RefundForm ignores a Confirm press in the first 500 ms after it appears (CONFIRM_PRESS_GUARD_MS,
// read from performance.now()). Moves that clock past the guard, so a test need not wait for real.
const realNow = performance.now.bind(performance);
let skippedMs = 0;
performance.now = () => realNow() + skippedMs;
export const passConfirmGuard = () => { skippedMs += 600; };
