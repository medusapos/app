import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';

// ADR 0005: what Vercel answers for a path. Later screens load as their own code files (components/later-screens.ts),
// so a code file that isn't there must be a 404 nobody keeps: never the app's HTML, and never the year-long cache
// header of the files that do exist.
type Route = {
  src?: string; handle?: string; dest?: string; status?: number; continue?: boolean; important?: boolean;
  has?: { type: string; value: string }[]; headers?: Record<string, string>;
};
const { routes } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as { routes: Route[] };

const phase = (handle: string) => {
  const start = routes.findIndex(route => route.handle === handle) + 1;
  const end = routes.findIndex((route, index) => index >= start && route.handle);
  return routes.slice(start, end < 0 ? undefined : end);
};
// Vercel anchors a `src` at both ends.
const matches = (route: Route, path: string) => new RegExp(`^${route.src}$`).test(path);
/** The rule that answers for a path no file has, on a host no rule names. */
const missing = (path: string) => phase('filesystem').find(route => !route.has && matches(route, path));

const HTML = { src: expect.any(String), dest: '/index.html', check: true };
const NOT_FOUND = { src: expect.any(String), status: 404, headers: { 'Cache-Control': 'no-store' } };

describe('web routes (apps/expo/vercel.json)', () => {
  it.each([
    '/_expo/static/js/web/no-such-file-1446.js', '/_expo/static/css/no-such-file.css', '/assets/no-such-file.ttf',
    '/sqlite/no-such-file.wasm', '/scanner/no-such-file.wasm', '/no-such-file.js', '/no-such-file.wasm',
    '/fonts/no-such-file.ttf', '/no-such-file.css',
  ])('answers a missing %s with a 404 that is not kept', path => {
    expect(missing(path)).toEqual(NOT_FOUND);
  });

  it.each(['/', '/orders', '/orders/abc.def', '/demo', '/login', '/display', '/products/x.js/y', '/fonts'])('answers %s with the app', path => {
    expect(missing(path)).toEqual(HTML);
  });

  it.each(['/robots.txt', '/sitemap.xml'])('does not answer %s with the app on another host', path => {
    expect(missing(path)).toBeUndefined();
  });

  it('keeps a build file for a year, and says so only once the file was found', () => {
    const keeps = routes.filter(({ headers }) => headers?.['Cache-Control']?.includes('max-age'));
    expect(keeps).toEqual([{
      src: '/_expo/static/(.*)', headers: { 'Cache-Control': 'public, max-age=31536000, immutable' }, continue: true, important: true,
    }]);
    expect(phase('hit')).toEqual(keeps);
  });

  it("sends the demo host's front page to the demo, before anything else", () => {
    expect(routes[0]).toEqual({
      src: '/', has: [{ type: 'host', value: 'demo.medusapos.com' }], status: 307, headers: { Location: '/demo' },
    });
  });
});
