import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { expect, test } from '@playwright/test';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';

// The hosted app is an HTTPS page on a public address, and an Epson printer answers plain HTTP on the shop's network.
// Two browser rules stand between them: the page's own policy (connect-src in vercel.json) and mixed content, which
// Chromium lifts only once local network access is allowed. The other browser specs can see neither, since their app
// and printer are both on this computer. So here the page is HTTPS with the shipped policy, marked public, and the
// "printer" is a real socket on this machine's network address. Nothing is stubbed with page.route.
const HOST = 'till.test';
const EPSON_PORT = 8008;
const lan = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address;
const policy = (JSON.parse(readFileSync('apps/expo/vercel.json', 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] })
  .headers.flatMap(({ headers }) => headers).find(({ key }) => key === 'Content-Security-Policy')!.value;

let printer: Server;
let hosted: ReturnType<typeof createHttpsServer>;
let prints: string[] = [];
let origin = '';

test.beforeAll(async ({}, info) => {
  expect(lan, 'this machine has a network address').toBeTruthy();
  printer = createServer((request, response) => {
    if (request.method === 'POST') prints = [...prints, request.url ?? ''];
    response.writeHead(200, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': 'text/xml' });
    response.end('<response success="true" code="" status="0" battery="0"/>');
  });
  await new Promise<void>((resolve, reject) => { printer.once('error', reject).listen(EPSON_PORT, lan, resolve); });
  const [key, cert] = [info.outputPath('key.pem'), info.outputPath('cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${HOST}`], { stdio: 'ignore' });
  // The printer search as the app ships it; it imports only types.
  const search = transpileModule(readFileSync('apps/expo/lib/printer-discovery.ts', 'utf8'),
    { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText;
  hosted = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    const script = request.url === '/printer-discovery.js';
    response.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html', 'content-security-policy': policy });
    response.end(script ? search : '<!doctype html><title>Till</title>');
  });
  await new Promise<void>(resolve => { hosted.listen(0, '127.0.0.1', resolve); });
  origin = `https://${HOST}:${(hosted.address() as AddressInfo).port}`;
});

test.afterAll(() => { printer?.close(); hosted?.close(); });

for (const allowed of [true, false]) {
  test(`the hosted app ${allowed ? 'prints to a network printer over HTTP once local network access is allowed' : 'cannot reach the printer before the cashier allows it'}`, async ({ playwright }) => {
    prints = [];
    const port = new URL(origin).port;
    const browser = await playwright.chromium.launch({
      args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`, `--ip-address-space-overrides=127.0.0.1:${port}=public`],
    });
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      if (allowed) await context.grantPermissions(['local-network-access'], { origin });
      const page = await context.newPage();
      await page.goto(origin);
      // The request TallyUI's Epson sink sends (@tallyui/pos network-sinks.ts).
      const ask = async (url: string) => {
        let refusedByPolicy = false;
        addEventListener('securitypolicyviolation', () => { refusedByPolicy = true; });
        const asked = (await navigator.permissions.query({ name: 'local-network-access' as PermissionName })).state;
        const status = await fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' }, body: '<epos-print/>',
          signal: AbortSignal.timeout(10_000), targetAddressSpace: 'local',
        } as RequestInit).then(response => response.status, () => 'failed');
        // The violation event comes after the fetch has failed.
        await new Promise(resolve => setTimeout(resolve, 200));
        return { secure: isSecureContext, asked, status, refusedByPolicy };
      };
      const answer = await page.evaluate(ask, `http://${lan}:${EPSON_PORT}/cgi-bin/epos/service.cgi?devid=local_printer`);
      expect(answer).toEqual({ secure: true, asked: allowed ? 'granted' : 'prompt', status: allowed ? 200 : 'failed', refusedByPolicy: false });
      expect(prints).toHaveLength(allowed ? 1 : 0);
      // Nothing else at that address: not a store's sign-in, not the device's own pages.
      expect(await page.evaluate(ask, `http://${lan}:${EPSON_PORT}/auth/user/emailpass`)).toMatchObject({ status: 'failed', refusedByPolicy: true });
      expect(prints).toHaveLength(allowed ? 1 : 0);
    } finally {
      await browser.close();
    }
  });
}

for (const allowed of [true, false]) {
  test(`Find printers on the hosted app ${allowed ? 'finds an Epson and a Star over HTTP' : 'says it is denied when local network access is not allowed'}`, async ({ playwright }) => {
    const port = new URL(origin).port;
    let asked: string[] = [];
    // One printer server a vendor, each on its own port of this computer; the browser is told they are at network addresses.
    const servers = ['/cgi-bin/epos/service.cgi', '/StarWebPRNT/SendMessage'].map(path => createServer((request, response) => {
      asked = [...asked, `${request.method} ${request.headers.host}${request.url}`];
      response.writeHead(request.url === path ? 200 : 404, { 'access-control-allow-origin': '*' });
      response.end();
    }));
    // A gateway that sends every request on to its own pages, on a port the policy refuses.
    servers.push(createServer((request, response) => {
      asked = [...asked, `${request.method} ${request.headers.host}${request.url}`];
      response.writeHead(302, { 'access-control-allow-origin': '*', location: 'http://192.168.0.1:5000/login' });
      response.end();
    }));
    await Promise.all(servers.map(server => new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); })));
    const [epson, star, gateway] = servers.map(server => (server.address() as AddressInfo).port);
    const browser = await playwright.chromium.launch({
      // Every other address answers "not found" at once, so the search never leaves this computer.
      args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP 192.168.1.77:8008 127.0.0.1:${epson}, MAP 10.0.0.20:80 127.0.0.1:${star}, MAP 192.168.0.1:80 127.0.0.1:${gateway}, MAP * ~NOTFOUND`,
        `--ip-address-space-overrides=127.0.0.1:${port}=public,127.0.0.1:${epson}=local,127.0.0.1:${star}=local,127.0.0.1:${gateway}=local`],
    });
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      if (allowed) await context.grantPermissions(['local-network-access'], { origin });
      const page = await context.newPage();
      // Refused outright, as granting nothing refuses the rest: a question nobody answers is waited on for a minute.
      if (!allowed) await context.grantPermissions([], { origin });
      await page.goto(origin);
      const answer = await page.evaluate(async () => {
        const refused: string[] = [];
        addEventListener('securitypolicyviolation', event => { refused.push(event.blockedURI); });
        const { findPrinters, localNetworkPermission } = await import(`${location.origin}/printer-discovery.js`);
        const state = await localNetworkPermission();
        // The first answer is "prompt" where access is allowed, so the request that asks for it meets the policy too.
        let asks = state === 'granted';
        const permission = async () => { if (!asks) return localNetworkPermission(); asks = false; return 'prompt'; };
        const search = await findPrinters({ secure: location.protocol === 'https:', fetch, permission, signal: new AbortController().signal });
        // The violation event comes after the fetch has failed.
        await new Promise(resolve => setTimeout(resolve, 200));
        return { state, search, refused };
      });
      // 77 is not a common address, so finding it also proves the sweep of a network that answers.
      expect(answer).toEqual({ state: allowed ? 'granted' : 'denied', refused: [], search: allowed ? { printers: [
        { name: 'Star printer (10.0.0.20)', address: '10.0.0.20', vendor: 'star', port: 80 },
        { name: 'Epson printer (192.168.1.77)', address: '192.168.1.77', vendor: 'epson', port: 8008 },
      ] } : { printers: [], reason: 'denied' } });
      expect(asked).toEqual(allowed ? expect.arrayContaining(['GET 192.168.1.77:8008/cgi-bin/epos/service.cgi', 'GET 10.0.0.20/StarWebPRNT/SendMessage', 'GET 192.168.0.1/StarWebPRNT/SendMessage']) : []);
    } finally {
      await browser.close();
      for (const server of servers) server.close();
    }
  });
}
