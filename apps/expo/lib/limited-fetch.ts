// As WCPOS v2's http client, which gives every request 30 seconds.
export const READ_LIMIT_MS = 30_000;
export const LIMIT_MESSAGE = 'The store did not answer in time.'; // All that the connector's error keeps of the limit's.
const originalRead = Symbol();

// A fetch that ends 30 seconds after the call, answer body included, as a lost connection does.
// A write that ends this way may still have been done: use it only where the screen says so and a repeat with the same values is safe.
export function limitFetch(fetchImpl?: typeof fetch): typeof fetch {
  return async (input, init) => {
    // By hand: Hermes has no AbortSignal.any or AbortSignal.timeout.
    const controller = new AbortController(), caller = init?.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (reason: unknown) => {
      clearTimeout(timer);
      caller?.removeEventListener('abort', onCallerAbort);
      controller.abort(reason);
    };
    const onCallerAbort = () => end(caller?.reason);
    const limit = new Promise<never>((_resolve, reject) => { // For a fetch that ignores its signal.
      timer = setTimeout(() => {
        const error = new Error(LIMIT_MESSAGE);
        reject(error);
        end(error);
      }, READ_LIMIT_MS);
    });
    if (caller?.aborted) onCallerAbort(); else caller?.addEventListener('abort', onCallerAbort);
    try {
      // The timer runs on after the headers: the signal then breaks off a body that never ends.
      const response = await Promise.race([(fetchImpl ?? globalThis.fetch)(input, { ...init, signal: controller.signal }), limit]);
      // A browser can give its own error when the limit cuts a body read short.
      for (const key of ['json', 'text'] as const) {
        const method: Response['json'] & { [originalRead]?: Response['json'] } = response[key];
        if (typeof method !== 'function') continue;
        const read = method[originalRead] ?? method.bind(response);
        response[key] = Object.assign(
          () => controller.signal.aborted ? read() : Promise.race([read(), limit]),
          { [originalRead]: read },
        );
      }
      return response;
    } catch (error) {
      end(error);
      throw error;
    }
  };
}

// The one limited fetch the contexts share, so they stay as stable as their other parts.
export const readFetch = limitFetch();
