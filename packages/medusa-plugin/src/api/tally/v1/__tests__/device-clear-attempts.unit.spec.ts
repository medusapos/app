import { APPROVAL_FAILURE_WINDOW_MS } from '../../../../modules/tally-register/service'
import { POS_CASHIER_POLICIES, POS_MANAGER_POLICIES } from '../../../../scripts/tally-pos-roles'
import { createDeviceClearAttempts } from '../device-clear-approvals/attempts'

function setup() {
  let time = 1_000_000
  const attempts = createDeviceClearAttempts(() => time)
  return { attempts, advance: (ms: number) => { time += ms } }
}

it('refuses an actor after five failed attempts and still admits another actor', () => {
  const { attempts } = setup()
  for (let i = 0; i < 5; i++) expect(attempts.admit('user_a', `m${i}@example.com`)).toBeDefined()
  expect(attempts.admit('user_a', 'other@example.com')).toBeUndefined()
  expect(attempts.admit('user_b', 'm0@example.com')).toBeDefined()
})

it('refuses an email after ten failures across two actors, normalising its case and padding', () => {
  const { attempts } = setup()
  for (let i = 0; i < 5; i++) expect(attempts.admit('user_a', 'manager@example.com')).toBeDefined()
  for (let i = 0; i < 5; i++) expect(attempts.admit('user_b', '  Manager@Example.COM ')).toBeDefined()
  expect(attempts.admit('user_c', 'MANAGER@example.com')).toBeUndefined()
  expect(attempts.admit('user_c', 'someone@example.com')).toBeDefined()
})

const wrong = async () => ({ ok: false, reason: 'invalid' } as const)

it('a success frees its slot: 4 failures, 1 success and 1 failure leave the actor admitted once more', async () => {
  const { attempts } = setup()
  for (let i = 0; i < 4; i++) {
    const attempt = attempts.admit('user_a', 'manager@example.com')
    expect(attempt).toBeDefined()
    await attempt!.check(wrong)
  }
  const success = attempts.admit('user_a', 'manager@example.com')
  expect(success).toBeDefined()
  await success!.check(async () => ({ ok: true, userId: 'm', name: 'Manager' }))
  const failure = attempts.admit('user_a', 'manager@example.com')
  expect(failure).toBeDefined()
  await failure!.check(wrong)
  expect(attempts.admit('user_a', 'manager@example.com')).toBeUndefined()
})

it('stops counting attempts older than the failure window', async () => {
  const { attempts, advance } = setup()
  for (let i = 0; i < 5; i++) {
    const attempt = attempts.admit('user_a', 'manager@example.com')
    expect(attempt).toBeDefined()
    await attempt!.check(wrong)
  }
  advance(APPROVAL_FAILURE_WINDOW_MS - 1)
  expect(attempts.admit('user_a', 'manager@example.com')).toBeUndefined()
  advance(1)
  expect(attempts.admit('user_a', 'manager@example.com')).toBeDefined()
})

it('counts() drops attempts older than the failure window without an admit', async () => {
  const { attempts, advance } = setup()
  for (let i = 0; i < 3; i++) {
    const attempt = attempts.admit('user_a', 'manager@example.com')
    expect(attempt).toBeDefined()
    await attempt!.check(wrong)
  }
  advance(APPROVAL_FAILURE_WINDOW_MS + 1)
  expect(attempts.counts('user_a', 'manager@example.com')).toEqual({ actor: 0, email: 0 })
})

it('counts five running checks per cashier for the first minute', () => {
  const { attempts, advance } = setup()
  const admit = () => attempts.admit('a', 'm@example.com')
  for (let i = 0; i < 5; i++) expect(admit()).toBeDefined()
  advance(59_999)
  expect(admit()).toBeUndefined()
  advance(1)
  for (let i = 0; i < 5; i++) expect(admit()).toBeDefined()
  expect(admit()).toBeUndefined()
})

it('counts each running check from its own start', () => {
  const { attempts, advance } = setup()
  const admit = () => attempts.admit('a', 'm@example.com')
  for (let i = 0; i < 5; i++) {
    expect(admit()).toBeDefined()
    advance(10_000)
  }
  advance(9_999)
  expect(admit()).toBeUndefined()
  advance(1)
  expect(admit()).toBeDefined()
  expect(admit()).toBeUndefined()
  advance(10_000)
  expect(admit()).toBeDefined()
  expect(admit()).toBeUndefined()
})

it('counts ten running checks per email across cashiers for the first minute', () => {
  const { attempts, advance } = setup()
  const admit = (actor: string) => attempts.admit(actor, 'm@example.com')
  for (const actor of ['a', 'b']) for (let i = 0; i < 5; i++) expect(admit(actor)).toBeDefined()
  advance(59_999)
  expect(admit('c')).toBeUndefined()
  advance(1)
  for (const actor of ['c', 'd']) for (let i = 0; i < 5; i++) expect(admit(actor)).toBeDefined()
  expect(admit('e')).toBeUndefined()
})

it.each(['invalid', 'mfa', 'forbidden'])('counts %s from the answer and expires running checks separately', async reason => {
  const { attempts, advance } = setup()
  const counts = () => attempts.counts('a', 'm@example.com')
  const result = { ok: false, reason }
  expect(await attempts.admit('a', 'm@example.com')!.check(async () => {
    advance(10_000)
    return result
  })).toBe(result)
  expect(attempts.admit('a', 'm@example.com')).toBeDefined()
  expect(counts()).toEqual({ actor: 2, email: 2 })
  advance(60_000)
  expect(counts()).toEqual({ actor: 1, email: 1 })
  advance(APPROVAL_FAILURE_WINDOW_MS - 60_001)
  expect(counts()).toEqual({ actor: 1, email: 1 })
  advance(1)
  expect(counts()).toEqual({ actor: 0, email: 0 })
})

it('counts late wrong answers for the full failure window', async () => {
  const { attempts, advance } = setup()
  const admit = () => attempts.admit('a', 'm@example.com')
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const checks = Array.from({ length: 5 }, () => admit()!.check(() => pending.then(wrong)))
  advance(60_000)
  for (let i = 0; i < 5; i++) expect(admit()).toBeDefined()
  advance(1_000)
  finish()
  await Promise.all(checks)
  expect(attempts.counts('a', 'm@example.com')).toEqual({ actor: 10, email: 10 })
  expect(admit()).toBeUndefined()
  advance(APPROVAL_FAILURE_WINDOW_MS - 1)
  expect(admit()).toBeUndefined()
  advance(1)
  expect(admit()).toBeDefined()
})

it('returns a late approval without counting it', async () => {
  const { attempts, advance } = setup()
  const result = { ok: true, userId: 'm', name: 'Manager' }
  expect(await attempts.admit('a', 'm@example.com')!.check(async () => {
    advance(61_000)
    expect(attempts.counts('a', 'm@example.com')).toEqual({ actor: 0, email: 0 })
    return result
  })).toBe(result)
  expect(attempts.counts('a', 'm@example.com')).toEqual({ actor: 0, email: 0 })
})

it.each([1_000, 61_000])('stops counting a check that throws after %i ms', async ms => {
  const { attempts, advance } = setup()
  const error = new Error('name unavailable')
  await expect(attempts.admit('a', 'm@example.com')!.check(async () => {
    advance(ms)
    const count = ms < 60_000 ? 1 : 0
    expect(attempts.counts('a', 'm@example.com')).toEqual({ actor: count, email: count })
    throw error
  })).rejects.toBe(error)
  expect(attempts.counts('a', 'm@example.com')).toEqual({ actor: 0, email: 0 })
  expect(attempts.admit('a', 'm@example.com')).toBeDefined()
})

it('combines stored failures with running checks for their first minute', () => {
  const { attempts, advance } = setup()
  const admit = () => attempts.admit('a', 'm@example.com', { actor: 4, email: 0 })
  expect(admit()).toBeDefined()
  expect(admit()).toBeUndefined()
  advance(60_000)
  expect(admit()).toBeDefined()
})

it('counts stored register failures against the device-clear limit', () => {
  const { attempts } = setup()
  expect(attempts.admit('user_a', 'manager@example.com', { actor: 4, email: 0 })).toBeDefined()
  expect(attempts.admit('user_a', 'manager@example.com', { actor: 4, email: 0 })).toBeUndefined()
  expect(setup().attempts.admit('user_b', 'other@example.com', { actor: 0, email: 10 })).toBeUndefined()
})

it('reports its in-memory counts per actor and normalised email', () => {
  const { attempts } = setup()
  for (let i = 0; i < 2; i++) expect(attempts.admit('user_a', 'Manager@Example.com ')).toBeDefined()
  expect(attempts.counts('user_a', 'manager@example.com')).toEqual({ actor: 2, email: 2 })
  expect(attempts.counts('user_b', 'other@example.com')).toEqual({ actor: 0, email: 0 })
})

it('grants device-clear and variance approval to the POS manager only', () => {
  expect(POS_MANAGER_POLICIES).toEqual(expect.arrayContaining(['tally_pos:clear_device', 'tally_pos:approve_variance']))
  expect(POS_CASHIER_POLICIES).not.toContain('tally_pos:clear_device')
  expect(POS_CASHIER_POLICIES).not.toContain('tally_pos:approve_variance')
})
