import { PrintError } from '@tallyui/pos';

// The ports TallyUI's sinks send to: ePOS-Print (8008, 8043) and WebPRNT (80, 443).
const PRINTER_PORTS = new Set([80, 443, 8008, 8043]);
// Four decimal octets 0-255 with no leading zeros: no octal, hex or short forms, which `URL` would quietly rewrite.
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const MDNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+local$/;

const privateIpv4 = (host: string) => {
  const [a, b] = host.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
};
// fe80::/10 (link-local) or fc00::/7 (unique local), read from the first group of `URL`'s normalised address.
const privateIpv6 = (bracketed: string) => {
  const first = parseInt(bracketed.slice(1, -1).split(':')[0] || '0', 16);
  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
};

/**
 * Whether `url` is a printer on this network: http(s) to a private IPv4, a link-local or unique-local IPv6, or a
 * `.local` name, on a printer port, with no credentials. The host is read from the text as given, which must agree with
 * what `URL` parses, so no odd form reaches the native stack. It never resolves DNS.
 */
export function isLanPrinterUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return false;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443;
  if (!PRINTER_PORTS.has(port)) return false;
  const authority = /^https?:\/\/([^/?#\\]*)(?:[/?#]|$)/i.exec(url)?.[1];
  const host = authority?.match(/^(\[[0-9a-f:.]+\]|[^:[\]@]+)(?::\d+)?$/i)?.[1]?.toLowerCase();
  if (!host) return false;
  if (host.startsWith('[')) return parsed.hostname.startsWith('[') && privateIpv6(parsed.hostname);
  if (parsed.hostname !== host) return false;
  return IPV4.test(host) ? privateIpv4(host) : MDNS_NAME.test(host);
}

const addressOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/**
 * `fetch` for the printer sink on a native till: it sends only to a printer on this network, and refuses redirects.
 * React Native's native HTTP stack follows redirects before JS sees the response, so `redirect: 'error'` is not honoured
 * there and the check below only detects a redirect after the fact. On iOS, ATS with `NSAllowsLocalNetworking` alone
 * blocks a hop to public http. Android stays parked until an OkHttp network interceptor refuses cleartext hops to non-LAN
 * hosts (desk ruling 2026-12-09, A1 design).
 */
export const lanPrinterFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : 'url' in input ? input.url : String(input);
  if (!isLanPrinterUrl(url)) throw new PrintError('failed', `${addressOf(url)} is not a printer on this network`);
  const response = await globalThis.fetch(url, { ...init, redirect: 'error' });
  let sameOrigin = true;
  if (response.url) { try { sameOrigin = new URL(response.url).origin === new URL(url).origin; } catch { sameOrigin = false; } }
  if (response.redirected || !sameOrigin) throw new PrintError('failed', `${addressOf(url)} redirected the print elsewhere`);
  return response;
};
