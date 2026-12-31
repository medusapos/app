// As WCPOS v2's http client, which gives every request 30 seconds.
export const READ_LIMIT_MS = 30_000;

// A fetch that ends 30 seconds after the call, answer body included, as a lost connection does.
// Only for reads: a write whose answer never came may still have been done.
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
        const error = new Error('The store did not answer in time.');
        reject(error);
        end(error);
      }, READ_LIMIT_MS);
    });
    if (caller?.aborted) onCallerAbort(); else caller?.addEventListener('abort', onCallerAbort);
    try {
      // The timer runs on after the headers: the signal then breaks off a body that never ends.
      return await Promise.race([(fetchImpl ?? globalThis.fetch)(input, { ...init, signal: controller.signal }), limit]);
    } catch (error) {
      end(error);
      throw error;
    }
  };
}

// The one limited fetch the read contexts share, so they stay as stable as their other parts.
export const readFetch = limitFetch();
