// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProductPermissions } from '../lib/product-edit-permission';
import type { Session } from '../lib/session';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("never shows one login the product permissions of the login before it", async () => {
  const answers: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answers.push(resolve); })));
  const reply = (allowed: boolean) => new Response(JSON.stringify({ permissions: { editProducts: allowed, editVariants: allowed, editProductDetails: allowed } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  const login = (token: string) => ({ baseUrl: 'https://store.test', token, capabilities: { pluginContract: 36 } }) as unknown as Session;
  const all = (value: string) => ({ editProducts: value, editVariants: value, editProductDetails: value });
  const { result, rerender } = renderHook(({ session }) => useProductPermissions(session), { initialProps: { session: login('manager') } });
  answers[0]!(reply(true));
  await waitFor(() => expect(result.current).toEqual(all('allowed')));

  rerender({ session: login('cashier') });
  expect(result.current).toEqual(all('unknown'));
  answers[1]!(reply(false));
  await waitFor(() => expect(result.current).toEqual(all('denied')));
});
