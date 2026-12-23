import type { DiscoveredPrinter } from '@tallyui/components';

/** The browser's `local-network-access` permission; null when it does not know that name (Firefox, Safari). */
export type LocalNetworkState = 'granted' | 'prompt' | 'denied' | null;
/** `reason` says why a search could not really look. */
export interface PrinterSearch { printers: DiscoveredPrinter[]; reason?: 'denied' | 'unsupported' }
/** `addresses` is every host of the search, listed under the count once it ends, as in v2. */
export interface PrinterSearchProgress { tested: number; total: number; addresses: readonly string[] }
export interface PrinterSearchOptions {
  /** The page is https. */
  secure: boolean; fetch: typeof fetch; permission: () => Promise<LocalNetworkState>; signal: AbortSignal;
  onProgress?: (progress: PrinterSearchProgress) => void;
}

// WCPOS v2's network-sweep.ts, less `localhost`, which is no network printer.
const NAMES = ['printer.local', 'epson.local', 'star.local'];
const NETWORKS = ['192.168.0', '192.168.1', '192.168.4', '192.168.10', '10.0.0', '10.0.1', '172.16.0'];
const COMMON_HOSTS = [1, 2, 10, 20, 50, 100, 101, 200, 254];
// The hosted app's policy (vercel.json) lets plain http reach these two paths only, so every request uses one of them.
const EPSON_PATH = '/cgi-bin/epos/service.cgi';
const STAR_PATH = '/StarWebPRNT/SendMessage';
const MAX_LIVE_NETWORKS = 2;
const HOSTS_AT_ONCE = 32;
/** What a gateway, and a host with all its ports together, gets to answer in. */
const ANSWER_MS = 1500;
/** How long the cashier has to answer the browser's question, and how often its answer is read. */
const PROMPT_MS = 60_000;
const PROMPT_POLL_MS = 250;

type Send = (url: string, signal: AbortSignal) => Promise<Response>;

/** Reads the `local-network-access` permission. */
export async function localNetworkPermission(): Promise<LocalNetworkState> {
  try {
    return (await navigator.permissions.query({ name: 'local-network-access' as PermissionName })).state;
  } catch { return null; }
}

/** Runs `work` with a signal that aborts after `ms`, with `outer`, and once `work` is done. */
async function within<T>(ms: number, outer: AbortSignal, work: (limit: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ms);
  outer.addEventListener('abort', abort, { once: true });
  if (outer.aborted) abort();
  try { return await work(controller.signal); } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', abort);
    abort();
  }
}

/** Makes the browser ask for local network access with one request, and waits for the answer. */
const askForAccess = (send: Send, permission: PrinterSearchOptions['permission'], signal: AbortSignal) =>
  within(PROMPT_MS, signal, async (limit) => {
    send(`http://${NETWORKS[0]}.1${STAR_PATH}`, limit).catch(() => undefined);
    let state: LocalNetworkState = 'prompt';
    while (state === 'prompt' && !limit.aborted) {
      await new Promise((resolve) => { setTimeout(resolve, PROMPT_POLL_MS); });
      state = await permission();
    }
    return state;
  });

/** The first networks whose gateway answers or refuses before the time limit: a browser does not tell the two apart. */
async function liveNetworks(send: Send, signal: AbortSignal): Promise<string[]> {
  const live = await Promise.all(NETWORKS.map((network) => within(ANSWER_MS, signal, (limit) =>
    Promise.any([1, 254].map(async (host) => {
      try { await send(`http://${network}.${host}${STAR_PATH}`, limit); } catch (error) { if (limit.aborted) throw error; }
    })).then(() => true, () => false))));
  return NETWORKS.filter((_, index) => live[index]).slice(0, MAX_LIVE_NETWORKS);
}

/** Hands `found` the printer at `host` once it answers; an Epson replaces a quicker Star. Without `plain`, only over https. */
const probe = (host: string, plain: boolean, send: Send, signal: AbortSignal, found: (printer: DiscoveredPrinter) => void) =>
  within(ANSWER_MS, signal, async (limit) => {
    const firstPort = async (path: string, ports: number[]) => {
      for (const port of ports) {
        if (limit.aborted) return null;
        const origin = port === 443 ? `https://${host}` : `${port === 8043 ? 'https' : 'http'}://${host}:${port}`;
        try {
          const { status } = await send(`${origin}${path}`, limit);
          // A printer that takes only POST refuses a GET; a 404 or a server error is something else.
          if (status !== 404 && status < 500) return port;
        } catch { /* Refused, blocked or out of time: try the next port. */ }
      }
      return null;
    };
    let epsonPort: number | null = null;
    const star = firstPort(STAR_PATH, plain ? [443, 80, 8008] : [443]).then((port) => {
      if (port !== null && epsonPort === null) found({ name: `Star printer (${host})`, address: host, vendor: 'star', port });
    });
    epsonPort = await firstPort(EPSON_PATH, [plain ? 8008 : 8043]);
    if (epsonPort === null) await star;
    else found({ name: `Epson printer (${host})`, address: host, vendor: 'epson', port: epsonPort });
  });

/** What each host answered so far, in the order of the hosts. */
type Found = (DiscoveredPrinter | undefined)[];
const printersOf = (found: Found) => found.filter((printer) => printer !== undefined);

async function search({ secure, fetch, permission, signal, onProgress }: PrinterSearchOptions, found: Found): Promise<PrinterSearch> {
  // As TallyUI's network-sinks.ts: a plain-http request says it is for the local network. No request follows a
  // redirect: a gateway may send one to a port or an address the policy refuses.
  const send: Send = async (url, limit) =>
    fetch(url, { redirect: 'error', signal: limit, ...(url.startsWith('http:') ? { targetAddressSpace: 'local' } : {}) } as RequestInit);
  let access = secure ? await permission() : 'granted';
  if (access === 'prompt' && !signal.aborted) access = await askForAccess(send, permission, signal);
  if (signal.aborted) return { printers: [] };
  if (access === 'denied' || access === 'prompt') return { printers: [], reason: 'denied' };
  // A secure page in a browser without the permission blocks plain http at once, which would look like a live network.
  const plain = access === 'granted';
  const live = plain ? await liveNetworks(send, signal) : [];
  const hosts = [...new Set([
    ...NAMES,
    ...NETWORKS.flatMap((network) => COMMON_HOSTS.map((host) => `${network}.${host}`)),
    ...live.flatMap((network) => Array.from({ length: 254 }, (_, index) => `${network}.${index + 1}`)),
  ])];
  let tested = 0;
  let next = 0;
  const report = () => { if (!signal.aborted) onProgress?.({ tested, total: hosts.length, addresses: hosts }); };
  const tryNext = async (): Promise<void> => {
    const index = next++;
    const host = hosts[index];
    if (host === undefined || signal.aborted) return;
    await probe(host, plain, send, signal, (printer) => { found[index] = printer; });
    tested += 1;
    report();
    await tryNext();
  };
  const searching = Array.from({ length: HOSTS_AT_ONCE }, tryNext);
  report();
  await Promise.all(searching);
  const printers = printersOf(found);
  return plain || printers.length > 0 ? { printers } : { printers, reason: 'unsupported' };
}

/**
 * Looks for Epson (ePOS-Print) and Star (WebPRNT) printers on the shop's network from a browser, as WCPOS v2 does.
 * Aborting `signal` ends every request and settles at once with the printers found so far and no `reason`.
 */
export function findPrinters(options: PrinterSearchOptions): Promise<PrinterSearch> {
  const found: Found = [];
  const aborted = new Promise<PrinterSearch>((resolve) => {
    options.signal.addEventListener('abort', () => resolve({ printers: printersOf(found) }), { once: true });
  });
  return Promise.race([search(options, found), aborted]);
}
