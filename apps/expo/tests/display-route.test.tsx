// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DEFAULT_ICE_SERVERS, DisplaySignallingError } from '@tallyui/core';
import { createMemoryDisplaySignalling } from '@tallyui/core/server';
import { buildReceiptData, createOrderBuilder, createTillDevice, createTillDisplayService, createTillPairing } from '@tallyui/pos';
import { Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DisplayRoute from '../components/display-screen';
import { storeConfig } from '../lib/config';
import { DISPLAY_STORE_KEY, displayConfigFor, displayKeyStore } from '../lib/customer-display';

let memory: ReturnType<typeof createMemoryDisplaySignalling>;
let params: { store?: string | string[] };
vi.mock('@tallyui/connector-medusa', async (original) => ({ ...await original<typeof import('@tallyui/connector-medusa')>(),
  get medusaDisplaySignalling() { return memory.signalling; } }));
vi.mock('expo-router', () => ({ useLocalSearchParams: () => params }));
const platform = Platform.OS;
const shop = 'https://shop.test';
const tokenKey = `medusapos.display.${shop}`;
// Taken before the fake timers go in: webcrypto settles on the real event loop.
const realImmediate = setImmediate;
let pairing: ReturnType<typeof createTillPairing>;
let service: ReturnType<typeof createTillDisplayService>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('crypto', webcrypto);
  sessionStorage.clear(); vi.stubGlobal('localStorage', sessionStorage);
  memory = createMemoryDisplaySignalling();
  params = {};
  for (const method of Object.keys(memory.signalling) as (keyof typeof memory.signalling)[]) vi.spyOn(memory.signalling, method);
  const prototype: Storage = Object.getPrototypeOf(localStorage);
  for (const method of ['getItem', 'setItem', 'removeItem'] as const) vi.spyOn(prototype, method);
});
afterEach(() => {
  cleanup(); pairing?.close(); service?.close();
  Platform.OS = platform; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const address = () => screen.getByTestId<HTMLInputElement>('display-store-url');
async function connect(url: string) {
  fireEvent.change(address(), { target: { value: url } });
  await act(async () => { fireEvent.click(screen.getByTestId('display-store-connect')); });
}
function noSignals() {
  for (const method of Object.values(memory.signalling)) expect(method).not.toHaveBeenCalled();
}
function storageKeys() {
  return (['getItem', 'setItem', 'removeItem'] as const).flatMap((method) => vi.mocked(localStorage[method]).mock.calls.map(([key]) => key));
}

it('DR-1: native shows the web-only message without accessing storage or signalling', () => {
  Platform.OS = 'ios';
  render(<DisplayRoute />);
  expect(screen.getByTestId('display-web-only').textContent).toBe('The customer display runs in a web browser. Open this page in a browser on the display device.');
  expect(storageKeys()).toEqual([]);
  noSignals();
});

it.each([{ store: shop }, { store: [shop, 'https://other.test'] }])('DR-2: a store link only prefills the address (%j)', async ({ store }) => {
  params = { store };
  await act(async () => { render(<DisplayRoute />); });
  expect(address().value).toBe(shop);
  expect(screen.queryByTestId('display-code')).toBeNull();
  expect(localStorage.setItem).not.toHaveBeenCalled();
  expect(localStorage.getItem).not.toHaveBeenCalledWith(tokenKey);
  noSignals();
});

it('DR-3: without a store link the configured address is prefilled', () => {
  render(<DisplayRoute />);
  expect(address().value).toBe(storeConfig.defaultBaseUrl);
});

it('DR-4: public HTTP and invalid URLs are refused; LAN and normalized HTTPS are saved', async () => {
  render(<DisplayRoute />);
  await connect('http://shop.example.com');
  expect(screen.getByTestId('display-store-error').getAttribute('role')).toBe('alert');
  expect(screen.getByTestId('display-store-error').textContent).toBe('Use https://. Plain http:// is only allowed for localhost and private network addresses.');
  expect(localStorage.setItem).not.toHaveBeenCalled();
  await connect('ftp://x');
  expect(screen.getByTestId('display-store-error').textContent).toBe("Enter your store's address, like mystore.com.");
  expect(localStorage.setItem).not.toHaveBeenCalled();
  await connect('http://192.168.1.20:9000');
  expect(localStorage.getItem(DISPLAY_STORE_KEY)).toBe('http://192.168.1.20:9000');
  await act(async () => { fireEvent.click(screen.getByTestId('display-change-store')); });
  await connect(`${shop}/`);
  expect(localStorage.getItem(DISPLAY_STORE_KEY)).toBe(shop);
  expect(screen.getByTestId('display-code')).toBeTruthy();
});

/** Waits until `check` passes: real ticks for webcrypto, 50 fake ms a turn for the polls that follow it. Rethrows its last failure. */
async function until(check: () => void) {
  for (let turn = 0; ; turn += 1) {
    try { check(); return; } catch (failure) { if (turn === 200) throw failure; }
    await act(async () => {
      await new Promise<void>((resolve) => { realImmediate(resolve); });
      await vi.advanceTimersByTimeAsync(50);
    });
  }
}

async function claim(code: string) {
  fireEvent.change(screen.getByTestId('display-code'), { target: { value: code } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('display-pair'));
    await Promise.resolve();
    await Promise.allSettled(vi.mocked(memory.signalling.claim).mock.results.map(({ value }) => value));
  });
}

async function pair() {
  const mounted = render(<DisplayRoute />);
  await connect(shop);
  expect(screen.getByTestId('display-store-host').textContent).toBe('Store: shop.test');
  const { signalling } = memory;
  const ctx = await memory.harness.till({ cashierId: 'staff', canPair: true });
  const context = () => ctx;
  const device = createTillDevice({ signalling, deviceId: 'till', keys: displayKeyStore(null, shop) });
  service = createTillDisplayService({ signalling, device, context, advertisement: { iceServers: [], snapshot: true },
    configFor: (display) => displayConfigFor(display, null, 'en') });
  pairing = createTillPairing({ signalling, device, context, service });
  await pairing.start();
  if (pairing.phase.phase !== 'code') throw Error('Till did not mint a code');
  await claim(pairing.phase.code);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all(vi.mocked(signalling.pending).mock.results.map(({ value }) => value));
    await Promise.all(vi.mocked(signalling.collect).mock.results.map(({ value }) => value));
  });
  const claims = () => pairing.phase.phase === 'code' ? pairing.phase.claims : [];
  await until(() => {
    expect(claims()).toHaveLength(1);
    expect(screen.getByTestId('display-check-code').textContent).toBe(claims()[0].checkCode);
  });
  const pending = claims()[0];
  await pairing.confirm(pending.claimId);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all(vi.mocked(signalling.collect).mock.results.map(({ value }) => value));
  });
  await until(() => expect(screen.getByTestId('display-paired')).toBeTruthy());
  return mounted;
}

it('DR-5: confirms the same check code and stores only the display’s own credentials', async () => {
  await pair();
  expect(screen.queryByTestId('display-store-host')).toBeNull();
  expect(localStorage.getItem(tokenKey)).toBeTruthy();
  expect(storageKeys().filter((key) => key !== DISPLAY_STORE_KEY && !key.startsWith('medusapos.display.'))).toEqual([]);
});

it('DR-6: a reload uses the saved token and ignores a different store link', async () => {
  (await pair()).unmount();
  params = { store: 'https://other.test' };
  vi.mocked(localStorage.setItem).mockClear();
  vi.mocked(memory.signalling.displayReceiveSignals).mockClear();
  await act(async () => { render(<DisplayRoute />); });
  await until(() => expect(screen.getByTestId('display-paired')).toBeTruthy());
  await until(() => expect(memory.signalling.displayReceiveSignals).toHaveBeenCalled());
  expect(memory.signalling.displayReceiveSignals).toHaveBeenLastCalledWith({ baseUrl: shop }, localStorage.getItem(tokenKey));
  expect(localStorage.getItem(DISPLAY_STORE_KEY)).toBe(shop);
  expect(localStorage.setItem).not.toHaveBeenCalled();
});

it('DR-7: forgetting on the till removes the token, not the store', async () => {
  await pair();
  const collected = await vi.mocked(memory.signalling.collect).mock.results.at(-1)?.value;
  if (collected?.status !== 'paired') throw Error('Display did not collect its token');
  await pairing.forget(collected.displayId);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.allSettled(vi.mocked(memory.signalling.displayReceiveSignals).mock.results.map(({ value }) => value));
  });
  await until(() => expect(screen.getByTestId('pairing-error').textContent).toContain('removed from its till'));
  expect(localStorage.getItem(tokenKey)).toBeNull();
  expect(localStorage.getItem(DISPLAY_STORE_KEY)).toBe(shop);
  expect(screen.getByTestId('display-store-host').textContent).toBe('Store: shop.test');
});

it('DR-8: Change store clears the token and store, keeping only the field prefill', async () => {
  render(<DisplayRoute />);
  await connect(shop);
  localStorage.setItem(tokenKey, 'old-token');
  await act(async () => { fireEvent.click(screen.getByTestId('display-change-store')); });
  expect(localStorage.getItem(tokenKey)).toBeNull();
  expect(localStorage.getItem(DISPLAY_STORE_KEY)).toBeNull();
  expect(address().value).toBe(shop);
});

it('DR-9: a wrong code shows the refusal and stores no token', async () => {
  render(<DisplayRoute />);
  await connect(shop);
  await claim('123456');
  await until(() => expect(screen.getByTestId('pairing-error').textContent).toBe("That code didn't work. Check it on the till and try again."));
  expect(localStorage.getItem(tokenKey)).toBeNull();
});

it('DR-10: the snapshot shows the cart without a fallback notice', async () => {
  class NeverConnects {
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return new Promise<never>(() => {}); }
    createAnswer = this.createOffer;
    setRemoteDescription = this.createOffer;
    setLocalDescription = this.createOffer;
    addIceCandidate = this.createOffer;
    close() {}
  }
  vi.stubGlobal('RTCPeerConnection', NeverConnects);
  await pair();
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  await service.refresh();
  service.showCart(buildReceiptData(builder.getSnapshot(), { storeName: 'Main shop' }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
    await Promise.all(vi.mocked(memory.signalling.readSnapshot).mock.results.map(({ value }) => value));
  });
  await until(() => expect(screen.getByText('Shirt')).toBeTruthy());
  expect(screen.queryByText(/snapshot|fallback/i)).toBeNull();
});

it('DR-11: a reloaded display reads the store advertisement with its saved token and uses its TURN servers', async () => {
  const iceServers = [{ urls: 'turn:turn.shop.test:3478', username: 'u', credential: 'c' }];
  memory = createMemoryDisplaySignalling({ advertisement: { iceServers, snapshot: true } });
  for (const method of Object.keys(memory.signalling) as (keyof typeof memory.signalling)[]) vi.spyOn(memory.signalling, method);
  (await pair()).unmount();
  vi.mocked(memory.signalling.readAdvertisement!).mockClear();
  const configs: RTCConfiguration[] = [];
  class RecordingPeer {
    constructor(config: RTCConfiguration) { configs.push(config); }
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    async createOffer() { return { type: 'offer', sdp: 'offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'answer' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    async addIceCandidate() {}
    close() {}
  }
  vi.stubGlobal('RTCPeerConnection', RecordingPeer);
  const token = localStorage.getItem(tokenKey);
  await act(async () => { render(<DisplayRoute />); });
  await until(() => expect(memory.signalling.readAdvertisement).toHaveBeenCalled());
  expect(memory.signalling.readAdvertisement).toHaveBeenLastCalledWith({ baseUrl: shop }, token);

  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  await service.refresh();
  service.showCart(buildReceiptData(builder.getSnapshot(), { storeName: 'Main shop' }));
  await act(async () => {
    await Promise.all(vi.mocked(memory.signalling.sendSignal).mock.results.map(({ value }) => value));
    await vi.advanceTimersByTimeAsync(4000);
    await Promise.all(vi.mocked(memory.signalling.displayReceiveSignals).mock.results.map(({ value }) => value));
  });
  await until(() => expect(configs.map((config) => config.iceServers)).toContainEqual(iceServers));
  const recordedServers = configs.map((config) => config.iceServers);
  expect(recordedServers).not.toContainEqual(DEFAULT_ICE_SERVERS);
});

const TILL_SENTENCE = 'Waiting for the till. Open the till on its device.';
const STORE_SENTENCE = "This display can't reach your store. Check its connection.";
const sentence = () => screen.queryByTestId('display-not-connected')?.textContent ?? null;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** Peers that signal and never open a channel; with `opens`, the display's side gets an open one from the offer. */
function stubPeers({ opens = false } = {}) {
  const channel = { readyState: 'open', send() {}, close() {}, onclose: null as (() => void) | null };
  vi.stubGlobal('RTCPeerConnection', class {
    ondatachannel: ((event: { channel: typeof channel }) => void) | null = null;
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    async createOffer() { return { type: 'offer', sdp: 'offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'answer' }; }
    async setLocalDescription() {}
    async setRemoteDescription({ type }: { type: string }) { if (opens && type === 'offer') this.ondatachannel?.({ channel }); }
    async addIceCandidate() {}
    close() {}
  });
  return channel;
}

/** Every request of a paired display fails until the returned function runs. */
function storeDown() {
  const spies = (['displayReceiveSignals', 'displaySendSignal', 'readSnapshot', 'readAdvertisement', 'renew'] as const)
    .map((method) => vi.spyOn(memory.signalling, method).mockRejectedValue(new DisplaySignallingError('network')));
  return () => { for (const spy of spies) spy.mockReset(); };
}

/** Pairs, then opens the display again on its saved token, so that it is paired from this very moment of the fake clock. */
async function reopenPaired(beforeOpen?: () => void) {
  (await pair()).unmount();
  beforeOpen?.();
  let mounted!: ReturnType<typeof render>;
  await act(async () => { mounted = render(<DisplayRoute />); });
  expect(screen.getByTestId('display-paired')).toBeTruthy();
  return { mounted, since: Date.now() };
}

async function sendCart() {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  await service.refresh();
  service.showCart(buildReceiptData(builder.getSnapshot(), { storeName: 'Main shop' }));
  await until(() => expect(screen.getByText('Shirt')).toBeTruthy());
}

it('DR-12: a till that never answers is named after 30 s, a link that only connects changes nothing, and its content ends it', async () => {
  const { since } = await reopenPaired();
  stubPeers();
  await advance(10_000);
  await service.refresh();
  // The display answered the till's offer: its link went from none to connecting.
  await until(() => expect(memory.signalling.displaySendSignal).toHaveBeenCalled());
  await advance(since + 29_000 - Date.now());
  expect(sentence()).toBeNull();
  await advance(1000);
  expect(sentence()).toBe(TILL_SENTENCE);
  const shown = screen.getByTestId('display-not-connected');
  expect(shown.getAttribute('aria-live')).toBe('polite');
  expect(shown.style.pointerEvents).toBe('none');
  await sendCart();
  expect(sentence()).toBeNull();
});

it('DR-13: a store that can’t be reached is named after 30 s, and the sentence goes once it answers', async () => {
  let storeUp!: () => void;
  await reopenPaired(() => { storeUp = storeDown(); });
  expect(screen.getByTestId('display-offline')).toBeTruthy();
  await advance(29_000);
  expect(sentence()).toBeNull();
  await advance(1000);
  expect(sentence()).toBe(STORE_SENTENCE);
  storeUp();
  await until(() => expect(screen.queryByTestId('display-offline')).toBeNull());
  expect(sentence()).toBeNull();
});

it('DR-14: a store that fails while the display waits for the till starts a new 30 s', async () => {
  await reopenPaired();
  await advance(20_000);
  storeDown();
  await until(() => expect(screen.getByTestId('display-offline')).toBeTruthy());
  await advance(29_000);
  expect(sentence()).toBeNull();
  await advance(1000);
  expect(sentence()).toBe(STORE_SENTENCE);
});

it('DR-15: with content on the screen the store is still named, and the content stays', async () => {
  stubPeers();
  await pair();
  await sendCart();
  await advance(31_000);
  expect(sentence()).toBeNull();
  storeDown();
  await until(() => expect(screen.getByTestId('display-offline')).toBeTruthy());
  await advance(30_000);
  expect(sentence()).toBe(STORE_SENTENCE);
  expect(screen.getByText('Shirt')).toBeTruthy();
});

it('DR-16: an open link to the till keeps the sentence away while the store fails, until the link closes', async () => {
  const channel = stubPeers({ opens: true });
  await pair();
  await service.refresh();
  await until(() => expect(channel.onclose).toBeTruthy());
  storeDown();
  await until(() => expect(screen.getByTestId('display-offline')).toBeTruthy());
  await advance(60_000);
  expect(sentence()).toBeNull();
  await act(async () => { channel.onclose?.(); });
  await advance(29_000);
  expect(sentence()).toBeNull();
  await advance(1000);
  expect(sentence()).toBe(STORE_SENTENCE);
});

it('DR-17: no sentence before pairing, on the code form or while the check code waits', async () => {
  render(<DisplayRoute />);
  await connect(shop);
  await advance(60_000);
  expect(screen.getByTestId('display-code')).toBeTruthy();
  expect(sentence()).toBeNull();
  vi.mocked(memory.signalling.claim).mockResolvedValue({ claimSecret: 'secret', checkCode: '1234' });
  vi.mocked(memory.signalling.collect).mockResolvedValue({ status: 'pending', checkCode: '1234' });
  await claim('123456');
  await advance(60_000);
  expect(screen.getByTestId('display-check-code').textContent).toBe('1234');
  expect(sentence()).toBeNull();
});

it('DR-18: a display closed before its 30 s are up leaves no timer', async () => {
  const { mounted } = await reopenPaired(() => { pairing.close(); service.close(); });
  await advance(10_000);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  mounted.unmount();
  expect(vi.getTimerCount()).toBe(0);
});
