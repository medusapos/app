import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findPrinters, localNetworkPermission, type LocalNetworkState, type PrinterSearch, type PrinterSearchProgress } from './printer-discovery';

const EPSON = '/cgi-bin/epos/service.cgi';
const STAR = '/StarWebPRNT/SendMessage';
// 3 names, and 9 hosts on each of 7 networks.
const COMMON = 66;

type Answer = number | 'refuse' | 'silent';
let answers: Record<string, Answer>;
let otherwise: (url: string) => Answer;
let requests: { url: string; init: RequestInit & { targetAddressSpace?: string } }[];
let running: Set<string>;
let peakHosts: number;
let controller: AbortController;
let progress: PrinterSearchProgress[];

// As a browser: an answer or a refusal comes after 1 ms, and an abort rejects with an AbortError.
const fakeFetch = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
  const url = String(input);
  requests.push({ url, init });
  running.add(url);
  if (isProbe(url)) peakHosts = Math.max(peakHosts, new Set([...running].filter(isProbe).map(hostOf)).size);
  const end = (settle: () => void) => { running.delete(url); settle(); };
  const aborted = () => end(() => reject(new DOMException('Aborted', 'AbortError')));
  if (init.signal?.aborted) return aborted();
  init.signal?.addEventListener('abort', aborted);
  const answer = answers[url] ?? otherwise(url);
  if (answer === 'silent') return;
  setTimeout(() => end(() => answer === 'refuse' ? reject(new TypeError('Failed to fetch')) : resolve({ status: answer } as Response)), 1);
}));
const isProbe = (url: string) => url.endsWith(EPSON) || url.endsWith(STAR);
const hostOf = (url: string) => new URL(url).hostname;
// Asking for access and looking for live networks use a printer's path too, but name no port.
const isGateway = (url: string) => /^http:\/\/[\d.]+\//.test(url);
const probedHosts = () => [...new Set(requests.map(({ url }) => url).filter((url) => isProbe(url) && !isGateway(url)).map(hostOf))];
const plainRequests = () => requests.filter(({ url }) => url.startsWith('http:'));

beforeEach(() => {
  vi.useFakeTimers();
  answers = {}; otherwise = () => 'silent'; requests = []; running = new Set(); peakHosts = 0; controller = new AbortController(); progress = [];
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function start(secure = false, permission = vi.fn<() => Promise<LocalNetworkState>>().mockResolvedValue('granted')) {
  const state: { result?: PrinterSearch } = {};
  void findPrinters({ secure, fetch: fakeFetch, permission, signal: controller.signal, onProgress: (now) => progress.push(now) }).then((result) => { state.result = result; });
  return { state, permission };
}
async function find(...args: Parameters<typeof start>) {
  const { state } = start(...args);
  await vi.runAllTimersAsync();
  return state.result!;
}

describe('findPrinters', () => {
  it.each([
    ['an Epson on 8008', `http://192.168.1.50:8008${EPSON}`, 'epson', 8008],
    ['a Star on 443', `https://192.168.1.50${STAR}`, 'star', 443],
    ['a Star on 80', `http://192.168.1.50:80${STAR}`, 'star', 80],
    ['a Star on 8008', `http://192.168.1.50:8008${STAR}`, 'star', 8008],
  ])('finds %s, also when it refuses the GET with 405', async (_, url, vendor, port) => {
    const name = `${vendor === 'epson' ? 'Epson' : 'Star'} printer (192.168.1.50)`;
    otherwise = (other) => hostOf(other) === '192.168.1.50' ? 'refuse' : 'silent';
    for (const status of [200, 405]) {
      answers = { [url]: status };
      expect(await find()).toMatchObject({ printers: [{ name, address: '192.168.1.50', vendor, port }] });
    }
  });

  it('takes no 404 or 500 for a printer, and lists one printer a host, Epson first, in the order of the hosts', async () => {
    answers = {
      [`http://192.168.0.1:8008${EPSON}`]: 404, [`https://192.168.0.2${STAR}`]: 500,
      [`https://10.0.0.1${STAR}`]: 200,
      [`http://192.168.1.100:8008${EPSON}`]: 200, [`https://192.168.1.100${STAR}`]: 200,
      [`https://star.local${STAR}`]: 200,
    };
    const { printers, reason } = await find();
    expect(printers.map(({ address, vendor }) => [address, vendor])).toEqual([['star.local', 'star'], ['192.168.1.100', 'epson'], ['10.0.0.1', 'star']]);
    expect(reason).toBeUndefined();
  });

  it("keeps a host an Epson when its Star answer comes in the same moment, after the Epson's", async () => {
    const settle: Record<string, (response: Response) => void> = {};
    const send = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      return new URL(url).hostname === '192.168.1.50' ? new Promise<Response>((resolve) => { settle[url] = resolve; }) : Promise.reject(new TypeError('Failed to fetch'));
    });
    const search = findPrinters({ secure: false, fetch: send, permission: async () => 'granted', signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    for (const url of [`http://192.168.1.50:8008${EPSON}`, `https://192.168.1.50${STAR}`]) settle[url]!({ status: 200 } as Response);
    await vi.runAllTimersAsync();
    expect((await search).printers).toMatchObject([{ address: '192.168.1.50', vendor: 'epson' }]);
  });

  it.each([
    ['silent', 'silent', false], ['slow after a refused port', 'refuse', true],
  ] as const)('gives a %s host 1500 ms in all, with at most 32 hosts at once, and adds no silent network', async (_, https, port80) => {
    otherwise = (url) => url.startsWith('https:') ? https : 'silent';
    const began = Date.now();
    expect(await find()).toEqual({ printers: [] });
    // The gateways, then three rounds of hosts.
    expect(Date.now() - began).toBe(4 * 1500);
    expect(probedHosts()).toHaveLength(COMMON);
    expect(peakHosts).toBe(32);
    expect(requests.some(({ url }) => url.includes(`:80${STAR}`))).toBe(port80);
    expect(requests.some(({ url }) => url.includes(`:8008${STAR}`))).toBe(false);
  });

  it.each([['answers', 200], ['refuses', 'refuse']] as const)('searches all 254 hosts of a network whose gateway %s', async (_, answer) => {
    answers = { [`http://192.168.4.254${STAR}`]: answer, [`http://192.168.4.77:8008${EPSON}`]: 200 };
    expect((await find()).printers).toMatchObject([{ address: '192.168.4.77' }]);
    expect(probedHosts()).toHaveLength(COMMON + 254 - 9);
    expect(probedHosts().filter((host) => host.startsWith('192.168.4.'))).toHaveLength(254);
  });

  it('takes two live networks at most, asks each address once, never localhost, and marks only plain http as local', async () => {
    otherwise = () => 'refuse';
    await find();
    expect(probedHosts()).toHaveLength(COMMON + 2 * (254 - 9));
    expect(probedHosts()).toEqual(expect.arrayContaining(['192.168.0.77', '192.168.1.77']));
    const urls = requests.map(({ url }) => url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.some((url) => /localhost|127\./.test(url))).toBe(false);
    // No other option: a request with cookies, or one that follows a redirect, would say so here.
    for (const { url, init } of requests) {
      expect(init).toEqual({ redirect: 'error', signal: expect.any(AbortSignal), ...(url.startsWith('http:') ? { targetAddressSpace: 'local' } : {}) });
    }
    expect(requests.filter(({ url }) => isGateway(url))).toHaveLength(14);
  });

  it('reports the hosts tried, from none to all, and lists them all', async () => {
    await find();
    expect(progress.map(({ tested, total }) => [tested, total])).toEqual(Array.from({ length: COMMON + 1 }, (_, tested) => [tested, COMMON]));
    expect(progress[0]!.addresses).toEqual(probedHosts());
    expect(progress.at(-1)!.addresses).toEqual(probedHosts());
  });

  it.each([['http', 0], ['https', 1]] as const)('searches at once on an %s page, reading a granted permission %i times', async (page, reads) => {
    answers = { [`http://10.0.0.1:8008${EPSON}`]: 200 };
    const { state, permission } = start(page === 'https');
    await vi.runAllTimersAsync();
    expect(state.result?.printers).toMatchObject([{ address: '10.0.0.1', port: 8008 }]);
    expect(permission).toHaveBeenCalledTimes(reads);
  });
});

describe('findPrinters on an https page', () => {
  const asked = (state: LocalNetworkState) => vi.fn<() => Promise<LocalNetworkState>>().mockResolvedValue(state);

  it('tries only https on the common hosts in a browser without the permission', async () => {
    otherwise = () => 'refuse';
    expect(await find(true, asked(null))).toMatchObject({ printers: [], reason: 'unsupported' });
    expect(plainRequests()).toEqual([]);
    expect(probedHosts()).toHaveLength(COMMON);
    answers = { [`https://10.0.0.1:8043${EPSON}`]: 200, [`https://10.0.0.2${STAR}`]: 200 };
    const { printers, reason } = await find(true, asked(null));
    expect(printers).toMatchObject([{ address: '10.0.0.1', vendor: 'epson', port: 8043 }, { address: '10.0.0.2', vendor: 'star', port: 443 }]);
    expect(reason).toBeUndefined();
  });

  it.each([
    ['granted', 'silent'], ['granted', 'refuse'], ['denied', 'silent'],
  ] as const)('asks with one request without a time limit, and goes on once %s (gateway: %s)', async (answer, gateway) => {
    answers = { [`http://192.168.0.1${STAR}`]: gateway };
    const permission = asked('prompt');
    const { state } = start(true, permission);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests.map(({ url }) => url)).toEqual([`http://192.168.0.1${STAR}`]);
    expect(requests[0]!.init.signal!.aborted).toBe(false);
    answers = { [`http://10.0.0.1:8008${EPSON}`]: 200 };
    permission.mockResolvedValue(answer);
    await vi.runAllTimersAsync();
    if (answer === 'denied') expect(state.result).toEqual({ printers: [], reason: 'denied' });
    else expect(state.result?.printers).toMatchObject([{ address: '10.0.0.1' }]);
    // The request that asked is no proof of a live network.
    expect(probedHosts()).toHaveLength(answer === 'denied' ? 0 : COMMON);
  });

  it('makes no request when access is denied, and gives up as denied after 60 seconds without an answer', async () => {
    expect(await find(true, asked('denied'))).toMatchObject({ printers: [], reason: 'denied' });
    expect(requests).toEqual([]);
    const { state } = start(true, asked('prompt'));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(state.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_250);
    expect(state.result).toEqual({ printers: [], reason: 'denied' });
    expect(requests).toHaveLength(1);
    expect(running.size).toBe(0);
  });

  it.each([
    ['once one printer answered', 'granted', { [`https://printer.local${STAR}`]: 200 }, ['printer.local']],
    ['once two answered, the later host first', 'granted',
      { [`https://epson.local${STAR}`]: 'refuse', [`http://epson.local:80${STAR}`]: 200, [`https://star.local${STAR}`]: 200 }, ['epson.local', 'star.local']],
    ['while it looks for live networks', 'granted', {}, []], ['while the browser waits for an answer', 'prompt', {}, []],
  ] as const)('stops every request when aborted %s, and settles at once with what it found', async (_, access, given, found) => {
    answers = given;
    const permission = asked(access);
    const { state } = start(true, permission);
    await vi.advanceTimersByTimeAsync(found.length > 0 ? 2000 : 1000);
    expect(running.size).toBeGreaterThan(0);
    const sent = requests.length;
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.result).toEqual({ printers: found.map((address) => expect.objectContaining({ address, vendor: 'star' })) });
    expect(running.size).toBe(0);
    permission.mockResolvedValue('granted');
    await vi.runAllTimersAsync();
    expect(requests).toHaveLength(sent);
    expect(progress).toHaveLength(found.length > 0 ? 1 : 0);
  });
});

describe('localNetworkPermission', () => {
  it('reads the state, and is null when the browser does not know the name', async () => {
    const query = vi.fn().mockResolvedValueOnce({ state: 'prompt' }).mockRejectedValueOnce(new TypeError('unknown name'));
    vi.stubGlobal('navigator', { permissions: { query } });
    expect(await localNetworkPermission()).toBe('prompt');
    expect(query).toHaveBeenCalledWith({ name: 'local-network-access' });
    expect(await localNetworkPermission()).toBeNull();
  });
});
