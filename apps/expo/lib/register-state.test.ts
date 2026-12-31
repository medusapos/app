import { expect, it, vi } from 'vitest';
import { authHeaders } from './pos-connector';
import { fetchRegisterState } from './register-state';

const session = { baseUrl: 'https://shop.test', email: 'a@b.c', token: 't0k' };
const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
const state = (status: string | undefined, lastClosureNumber: unknown) =>
  ({ counters: { lastClosureNumber }, ...(status === undefined ? {} : { session: { id: 's1', status } }) });

it.each([
  ['open', answer(state('open', 12)), { status: 'open' }],
  ['counting', answer(state('counting', 12)), { status: 'counting' }],
  ['closed with number 12', answer(state('closed', 12)), { status: 'closed', lastClosure: { number: 12 } }],
  ['closed with number 0', answer(state('closed', 0)), { status: 'closed' }],
  ['closed with half a number', answer(state('closed', 1.5)), { status: 'closed' }],
  ['no session, number 3', answer(state(undefined, 3)), { status: 'closed', lastClosure: { number: 3 } }],
  ['404', answer(state('open', 12), 404), null],
  ['500', answer(state('open', 12), 500), null],
  ['no counters', answer({ session: { id: 's1', status: 'open' } }), null],
  ['an unknown status', answer(state('paused', 12)), null],
  ['a body that is no JSON', async () => new Response('<html>'), null],
  ['a null body', answer(null), null],
  ['no network', async () => { throw new TypeError('Failed to fetch'); }, null],
])('reads %s', async (_name, fetchImpl, expected) => {
  expect(await fetchRegisterState(session, 'register-1', fetchImpl)).toStrictEqual(expected);
});

it('asks for the one register, its id encoded, with the session token', async () => {
  const fetchImpl = vi.fn<typeof fetch>(answer(state('open', 0)));
  await fetchRegisterState(session, 'reg/1', fetchImpl);
  expect(fetchImpl.mock.calls).toEqual([['https://shop.test/tally/v1/registers/reg%2F1', { headers: authHeaders('t0k') }]]);
});
