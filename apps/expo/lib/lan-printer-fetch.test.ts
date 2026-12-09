import { PrintError } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLanPrinterUrl, lanPrinterFetch } from './lan-printer-fetch';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, redirected: false, url: '', text: async () => 'ok' });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('lanPrinterFetch', () => {
  it.each([
    'http://192.168.1.50:8008/cgi-bin/epos/service.cgi?devid=local_printer',
    'http://10.0.0.7/StarWebPRNT/SendMessage',
    'http://172.20.1.1:80/',
    'http://169.254.3.4:8008/',
    'http://[fe80::1]:8008/',
    'https://tm-m30.local:8043/',
  ])('sends to %s, refusing redirects', async (url) => {
    expect(isLanPrinterUrl(url)).toBe(true);
    await lanPrinterFetch(url, { method: 'POST', body: 'x' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(url, { method: 'POST', body: 'x', redirect: 'error' });
  });

  it.each([
    ['a public IPv4', 'http://8.8.8.8:8008/'],
    ['a public IPv4 beside 172.16/12', 'http://172.32.0.1/'],
    ['loopback', 'http://127.0.0.1:8008/'],
    ['0.0.0.0', 'http://0.0.0.0:8008/'],
    ['a bare name', 'http://printer:8008/'],
    ['a .lan name', 'http://printer.lan:8008/'],
    ['a bare local', 'http://local/'],
    ['a name with only .local', 'http://.local/'],
    ['a .local label inside a public name', 'http://evil.com.local.example.com/'],
    ['a private IPv4 inside a public name', 'http://192.168.1.50.evil.com/'],
    ['credentials', 'http://user:pw@192.168.1.50:8008/'],
    ['port 22', 'http://192.168.1.50:22/'],
    ['port 9100', 'http://192.168.1.50:9100/'],
    ['port 8080', 'http://192.168.1.50:8080/'],
    ['ftp', 'ftp://192.168.1.50/'],
    ['hex IPv4', 'http://0xC0A80132/'],
    ['a single-number IPv4', 'http://3232235826/'],
    ['an octal octet', 'http://192.168.010.1/'],
    ['a trailing dot', 'http://192.168.1.50./'],
    ['carrier-grade NAT', 'http://100.64.0.1/'],
    ['a global IPv6', 'http://[2001:db8::1]:8008/'],
    ['an IPv4-mapped IPv6', 'http://[::ffff:192.168.1.50]:8008/'],
  ])('refuses %s before fetching', async (_name, url) => {
    expect(isLanPrinterUrl(url)).toBe(false);
    await expect(lanPrinterFetch(url)).rejects.toSatisfy((error) => error instanceof PrintError && error.code === 'failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('URL rewrites the odd IPv4 forms into LAN addresses, which are refused anyway', () => {
    expect(new URL('http://0xC0A80132/').hostname).toBe('192.168.1.50');
    expect(new URL('http://3232235826/').hostname).toBe('192.168.1.50');
    expect(new URL('http://192.168.010.1/').hostname).toBe('192.168.8.1');
  });

  it('names the address it refuses', async () => {
    await expect(lanPrinterFetch('http://8.8.8.8:8008/')).rejects.toThrow('8.8.8.8:8008');
  });

  it.each([
    ['a redirected response', { redirected: true, url: 'http://192.168.1.50:8008/' }],
    ['a response from another origin', { redirected: false, url: 'http://8.8.8.8/' }],
  ])('rejects %s', async (_name, response) => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, ...response });
    await expect(lanPrinterFetch('http://192.168.1.50:8008/')).rejects.toSatisfy((error) => error instanceof PrintError && error.code === 'failed');
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
  });
});
