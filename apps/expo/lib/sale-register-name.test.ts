import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bindRegister, openSession, type RegisterSessionCollection } from '@tallyui/pos';
import { openOrderStore, registerCollections } from './order-store';
import { saleRegisterName } from './sale-register-name';

describe('saleRegisterName', () => {
  const front = { id: 'register-1', name: 'Front till' }, back = { id: 'register-2', name: 'Back till' };
  const opening = { expectedFloatMinor: null, countedFloatMinor: 0, openedBy: 'cashier', businessDay: { year: 2026, month: 12, day: 16 } };
  let baseUrl: string, sessionId: string, sessions: RegisterSessionCollection;
  let store: Awaited<ReturnType<typeof openOrderStore>>;
  beforeEach(async () => {
    baseUrl = `https://sale-register-${crypto.randomUUID()}.test`;
    store = await openOrderStore(baseUrl);
    sessions = registerCollections(store.orders).sessions;
    await bindRegister(sessions, baseUrl, front);
    sessionId = (await openSession(sessions, { ...opening, registerId: front.id, storeKey: baseUrl })).id;
  });
  afterEach(async () => { await store.close(); });

  it('names the register for the sale session', async () => {
    expect(await saleRegisterName(sessionId, sessions, [front])).toBe('Front till');
  });

  it('keeps the sale register after the till is rebound', async () => {
    await bindRegister(sessions, baseUrl, back);
    await openSession(sessions, { ...opening, registerId: back.id, storeKey: baseUrl });
    expect(await saleRegisterName(sessionId, sessions, [back, front])).toBe('Front till');
  });

  it('omits the name for a missing session document', async () => {
    expect(await saleRegisterName('missing', sessions, [front])).toBeUndefined();
  });

  it('omits the name without a session id', async () => {
    expect(await saleRegisterName(undefined, sessions, [front])).toBeUndefined();
  });

  it('omits the name for an unlisted register', async () => {
    expect(await saleRegisterName(sessionId, sessions, [back])).toBeUndefined();
  });

  it('omits the name without a collection or register list', async () => {
    expect(await saleRegisterName(sessionId, null, [front])).toBeUndefined();
    expect(await saleRegisterName(sessionId, sessions, null)).toBeUndefined();
  });
});
