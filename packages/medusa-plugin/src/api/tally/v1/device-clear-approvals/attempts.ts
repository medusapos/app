import {
  APPROVAL_FAILURE_WINDOW_MS, MAX_APPROVAL_FAILURES_PER_ACTOR, MAX_APPROVAL_FAILURES_PER_EMAIL,
} from '../../../../modules/tally-register/service'

// Device-clear, closure-recount and release approvals share this process's in-memory failure counts.
// All three share a budget with register approvals, combining in-memory and stored counts under the same advisory
// locks. The in-memory counts reset on restart, per server instance. Only register approvals have a session to bind a row to.
export type DeviceClearAttempt = { succeed(): void }

type Entry = { actor: string; email: string; at: number }

export function createDeviceClearAttempts(now: () => number = Date.now) {
  const recent = new Set<Entry>() // insertion order is time order, so expired entries sit at the front
  const byActor = new Map<string, Set<Entry>>()
  const byEmail = new Map<string, Set<Entry>>()
  const add = (map: Map<string, Set<Entry>>, key: string, entry: Entry) => {
    const entries = map.get(key) ?? new Set<Entry>()
    map.set(key, entries.add(entry))
  }
  const remove = (map: Map<string, Set<Entry>>, key: string, entry: Entry) => {
    const entries = map.get(key)
    if (entries?.delete(entry) && entries.size === 0) map.delete(key)
  }
  const drop = (entry: Entry) => {
    recent.delete(entry)
    remove(byActor, entry.actor, entry)
    remove(byEmail, entry.email, entry)
  }
  const expire = (at: number) => {
    for (const entry of recent) {
      if (at - entry.at < APPROVAL_FAILURE_WINDOW_MS) break
      drop(entry)
    }
  }
  return {
    // An admitted attempt counts as a failure until succeed(), as a pending register approval row does until issued.
    // `stored` is the register approvals' failures for the same actor and email.
    admit(actor: string, rawEmail: string, stored: { actor: number; email: number } = { actor: 0, email: 0 }):
      DeviceClearAttempt | undefined {
      const at = now()
      expire(at)
      const email = rawEmail.trim().toLowerCase()
      if ((byActor.get(actor)?.size ?? 0) + stored.actor >= MAX_APPROVAL_FAILURES_PER_ACTOR
        || (byEmail.get(email)?.size ?? 0) + stored.email >= MAX_APPROVAL_FAILURES_PER_EMAIL) return undefined
      const entry = { actor, email, at }
      recent.add(entry)
      add(byActor, actor, entry)
      add(byEmail, email, entry)
      return { succeed: () => drop(entry) }
    },
    // The in-memory failures in the window, for the register-approval route's limit check.
    counts(actor: string, rawEmail: string): { actor: number; email: number } {
      expire(now())
      const email = rawEmail.trim().toLowerCase()
      return { actor: byActor.get(actor)?.size ?? 0, email: byEmail.get(email)?.size ?? 0 }
    },
  }
}

// The shared instance for the device-clear, recount and release routes.
export const deviceClearAttempts = createDeviceClearAttempts()
