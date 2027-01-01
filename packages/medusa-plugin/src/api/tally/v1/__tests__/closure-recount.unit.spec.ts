import { parseRecountBody, recountVariance, sameRecount, toClosureDetail } from '../closures/recount'

const TENDERS = ['cash', 'external']
const PASSWORD = 'Pw-unit-SECRET'
const valid = { correctionId: 'rc-1', counted: { cash: 1200, external: 500 }, reason: '  Found a note  ' }

it('passes late_refund deltas through and keeps recount figures byte-identical', () => {
  const deltas = { expected_delta: { external: 400 }, sales_delta: 0, refunds_delta: -400, cash_delta: 0 }
  const recount = { counted: { cash: 10 }, variance: { cash: 2 } }
  const stored = { corrections: [{ type: 'late_refund', figures: deltas }, { type: 'recount', figures: recount }]
    .map(correction => ({ ...correction, created_at: '2026-12-01' })) }
  const [late, original] = toClosureDetail(stored as unknown as Parameters<typeof toClosureDetail>[0]).corrections
  expect(JSON.parse(JSON.stringify(late.figures))).toStrictEqual(deltas)
  expect(JSON.stringify(original.figures)).toBe(JSON.stringify(recount))
})

describe('parseRecountBody', () => {
  it.each([0, 3])('keeps afterRecount %i when supplied and omits the key otherwise', afterRecount => {
    expect(parseRecountBody({ ...valid, afterRecount }, TENDERS)).toMatchObject({ ok: true, body: { afterRecount } })
    expect(parseRecountBody(valid, TENDERS)).not.toHaveProperty('body.afterRecount')
  })

  it.each([-1, 1.5, '1', null, 2 ** 53])('rejects afterRecount %p without echoing it', afterRecount => {
    expect(parseRecountBody({ ...valid, afterRecount }, TENDERS)).toEqual({
      ok: false, message: 'afterRecount: expected a safe integer >= 0',
    })
  })

  it('accepts a valid body, trimming the reason, with or without an approval', () => {
    expect(parseRecountBody(valid, TENDERS)).toStrictEqual({ ok: true,
      body: { correctionId: 'rc-1', counted: { cash: 1200, external: 500 }, reason: 'Found a note' } })
    const approval = { username: 'manager@example.com', password: PASSWORD }
    expect(parseRecountBody({ ...valid, approval }, TENDERS)).toStrictEqual({ ok: true,
      body: { correctionId: 'rc-1', counted: { cash: 1200, external: 500 }, reason: 'Found a note', approval } })
    expect(parseRecountBody({ ...valid, counted: { cash: 0, external: 0 } }, TENDERS).ok).toBe(true)
    expect(parseRecountBody({ ...valid, correctionId: 'x'.repeat(64), reason: 'r'.repeat(500) }, TENDERS).ok).toBe(true)
  })

  it.each([
    ['a non-object body', null, 'correctionId: expected'],
    ['a missing correctionId', { ...valid, correctionId: undefined }, 'correctionId: expected a non-empty string of at most 64 characters'],
    ['an empty correctionId', { ...valid, correctionId: '' }, 'correctionId: expected'],
    ['a 65-character correctionId', { ...valid, correctionId: 'x'.repeat(65) }, 'correctionId: expected'],
    ['a numeric correctionId', { ...valid, correctionId: 7 }, 'correctionId: expected'],
    ['a missing counted', { ...valid, counted: undefined }, 'counted: expected an object'],
    ['an array counted', { ...valid, counted: [1200, 500] }, 'counted: expected an object'],
    ['a missing tender', { ...valid, counted: { cash: 1200 } }, "counted: expected exactly the closure's tenders (cash, external)"],
    ['an extra tender', { ...valid, counted: { cash: 1200, external: 500, card: 1 } }, "counted: expected exactly the closure's tenders"],
    ['a negative amount', { ...valid, counted: { cash: -1, external: 500 } }, 'counted.cash: expected a safe integer >= 0'],
    ['a non-integer amount', { ...valid, counted: { cash: 12.5, external: 500 } }, 'counted.cash: expected a safe integer >= 0'],
    ['a string amount', { ...valid, counted: { cash: '1200', external: 500 } }, 'counted.cash: expected a safe integer >= 0'],
    ['an unsafe amount', { ...valid, counted: { cash: 2 ** 53, external: 500 } }, 'counted.cash: expected a safe integer >= 0'],
    ['a missing reason', { ...valid, reason: undefined }, 'reason: expected a non-empty string of at most 500 characters'],
    ['a whitespace reason', { ...valid, reason: ' \n\t ' }, 'reason: expected'],
    ['a 501-character reason', { ...valid, reason: 'r'.repeat(501) }, 'reason: expected'],
    ['an approval that is not an object', { ...valid, approval: PASSWORD }, 'approval.username: expected a non-empty string'],
    ['an approval missing its password', { ...valid, approval: { username: 'manager@example.com' } },
      'approval.password: expected a non-empty string'],
    ['an approval with an empty username', { ...valid, approval: { username: '', password: PASSWORD } },
      'approval.username: expected a non-empty string'],
  ])('refuses %s, naming the field and never a value', (_, body, message) => {
    const parsed = parseRecountBody(body, TENDERS)
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.message).toContain(message)
    expect(parsed.message).not.toContain(PASSWORD)
  })

  it('never echoes the password, even when every other field is invalid', () => {
    const parsed = parseRecountBody({ correctionId: '', counted: { cash: -1 }, reason: ' ',
      approval: { username: PASSWORD, password: PASSWORD } }, TENDERS)
    expect(parsed).toStrictEqual({ ok: false, message: expect.any(String) })
    expect(JSON.stringify(parsed)).not.toContain(PASSWORD)
  })
})

describe('recountVariance', () => {
  const counted = { cash: 1250, external: 500 }

  it('is counted minus expected when the closure stored the server expected', () => {
    expect(recountVariance(counted, { expected: { cash: 1200, external: 520 }, till_expected: { cash: 1000, external: 400 },
      counted: { cash: 1, external: 1 } } as never)).toStrictEqual({ cash: 50, external: -20 })
  })

  it('is counted minus till_expected when expected is null or absent', () => {
    expect(recountVariance(counted, { expected: null, till_expected: { cash: 1000, external: 400 } }))
      .toStrictEqual({ cash: 250, external: 100 })
    expect(recountVariance(counted, { till_expected: { cash: 1000, external: 400 } }))
      .toStrictEqual({ cash: 250, external: 100 })
  })

  it("never subtracts the closure's old count", () => {
    const closure = { expected: null, till_expected: { cash: 1000, external: 400 }, counted: { cash: 1250, external: 500 } }
    expect(recountVariance(counted, closure)).toStrictEqual({ cash: 250, external: 100 })
  })
})

describe('sameRecount', () => {
  const stored = { reason: 'Found a note', figures: { counted: { cash: 1200, external: 500 }, variance: { cash: 0, external: 0 } } }

  it('matches equal counted and reason, whatever the key order', () => {
    expect(sameRecount(stored, { counted: { external: 500, cash: 1200 }, reason: 'Found a note' })).toBe(true)
  })

  it('differs on a figure, a tender or the reason', () => {
    expect(sameRecount(stored, { counted: { cash: 1201, external: 500 }, reason: 'Found a note' })).toBe(false)
    expect(sameRecount(stored, { counted: { cash: 1200 }, reason: 'Found a note' })).toBe(false)
    expect(sameRecount(stored, { counted: { cash: 1200, external: 500 }, reason: 'Another' })).toBe(false)
  })
})
