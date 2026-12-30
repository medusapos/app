import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const port = Number(process.env.E2E_APP_PORT ?? 8099);
const appRoot = process.env.E2E_APP_ROOT ?? 'apps/expo';
const root = resolve(appRoot, 'dist');
const config = JSON.parse(await readFile(resolve(appRoot, 'vercel.json'), 'utf8'));
// Releases up to v0.2.0, which the carry-over test serves, list `headers` instead of `routes`.
const headers = config.routes
  ? config.routes.find(({ src, headers }) => src === '/(.*)' && headers).headers
  : Object.fromEntries(config.headers.find(({ source }) => source === '/(.*)').headers.map(({ key, value }) => [key, value]));
// A code file that isn't there: the same 404 as on Vercel, never the app's HTML. Those older releases have no such rule.
const missing = config.routes?.find(({ status }) => status === 404);
const missingPath = missing && new RegExp(`^${missing.src}$`);
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};
createServer(async (req, res) => {
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.setHeader('Cache-Control', 'no-store');
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost:8099').pathname);
    let file = resolve(root, '.' + path);
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    if (!(await stat(file).catch(() => null))?.isFile()) {
      if (missingPath?.test(path)) {
        res.writeHead(404, missing.headers).end();
        return;
      }
      file = resolve(root, 'index.html');
    }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(500).end('Could not serve web export');
  }
}).listen(port, () => console.log(`E2E app: http://localhost:${port}`));
