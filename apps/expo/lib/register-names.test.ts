import { afterEach, describe, expect, it, vi } from 'vitest';
import { authHeaders } from './pos-connector';
import { readRegisterNames, registerLabels } from './register-names';

const OWN = 'till-aaaaaa', FRONT = 'till-bbbbbb', BACK = 'till-cccccc';
const labels = (ownName: string | null, names: Record<string, string> | null, ids = [OWN, FRONT, BACK]) =>
  ids.map(registerLabels(OWN, ownName, names && new Map(Object.entries(names))));

describe('registerLabels', () => {
  it.each<[string, string | null, Record<string, string> | null, string[]]>([
    ['names this till from Settings, not from the store', ' Mine ', { [OWN]: 'Earlier name' }, ['Mine', 'Till bbbbbb', 'Till cccccc']],
    ['calls this till "This till" without a name in Settings', '  ', { [OWN]: 'Earlier name' }, ['This till', 'Till bbbbbb', 'Till cccccc']],
    ['names another till, and one without a known name by its short id', null, { [FRONT]: ' Front ' }, ['This till', 'Front', 'Till cccccc']],
    ['keeps the short ids without an answer', null, null, ['This till', 'Till bbbbbb', 'Till cccccc']],
    ['tells two other tills with one name apart', 'Mine', { [FRONT]: 'Web till', [BACK]: 'Web till' }, ['Mine', 'Web till (bbbbbb)', 'Web till (cccccc)']],
    ["tells another till with this till's name apart", 'Front', { [FRONT]: 'Front', [BACK]: 'Back' }, ['Front (aaaaaa)', 'Front (bbbbbb)', 'Back']],
    ['ignores case and outer spaces', null, { [FRONT]: 'Front', [BACK]: ' front ' }, ['This till', 'Front (bbbbbb)', 'front (cccccc)']],
    ['tells three tills with one name apart', 'Front', { [FRONT]: 'Front', [BACK]: 'Front' }, ['Front (aaaaaa)', 'Front (bbbbbb)', 'Front (cccccc)']],
    ["doesn't clash with its own earlier name at the store", 'Front', { [OWN]: 'Front' }, ['Front', 'Till bbbbbb', 'Till cccccc']],
    ['never adds an id to "This till"', null, { [FRONT]: 'This till' }, ['This till', 'This till', 'Till cccccc']],
  ])('%s', (_, ownName, names, expected) => expect(labels(ownName, names)).toEqual(expected));

  it('judges a clash over every name the store answered', () => {
    expect(labels(null, { [FRONT]: 'Front', [BACK]: 'Front' }, [FRONT])).toEqual(['Front (bbbbbb)']);
  });
});

describe('readRegisterNames', () => {
  afterEach(() => vi.unstubAllGlobals());
  const session = { baseUrl: 'https://store.test', token: 'jwt' };
  async function read(answer: () => Response) {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => answer()), onUnauthorized = vi.fn();
    vi.stubGlobal('fetch', fetch);
    return { names: await readRegisterNames(session, onUnauthorized), fetch, onUnauthorized };
  }

  it("maps the store's tills by id, with the session's token", async () => {
    const { names, fetch } = await read(() => Response.json({ registers: [{ id: FRONT, name: 'Front' }, { id: BACK, name: 'Back' }] }));
    expect(names).toEqual(new Map([[FRONT, 'Front'], [BACK, 'Back']]));
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/register-names',
      expect.objectContaining({ headers: authHeaders('jwt') }));
  });

  it.each<[string, () => Response]>([
    ['a body without registers', () => Response.json({})],
    ['a null body', () => Response.json(null)],
    ['a till without a name', () => Response.json({ registers: [{ id: FRONT }] })],
    ['a till without an id', () => Response.json({ registers: [{ name: 'Front' }] })],
    ['a 404', () => Response.json({ registers: [] }, { status: 404 })],
    ['a lost connection', () => { throw new TypeError('Failed to fetch'); }],
  ])('gives null for %s', async (_, answer) => {
    const { names, onUnauthorized } = await read(answer);
    expect(names).toBeNull();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('reports a refused sign-in', async () => {
    const { names, onUnauthorized } = await read(() => Response.json({}, { status: 401 }));
    expect(names).toBeNull();
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });
});
