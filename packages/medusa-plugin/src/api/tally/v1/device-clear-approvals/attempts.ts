import {
  APPROVAL_FAILURE_WINDOW_MS, MAX_APPROVAL_FAILURES_PER_ACTOR, MAX_APPROVAL_FAILURES_PER_EMAIL,
} from '../../../../modules/tally-register/service'

// An unanswered check shouldn't hold up approvals for the full failure window.
const RUNNING_WINDOW_MS = 60_000

// Device-clear, closure-recount and release approvals share this process's in-memory failure counts.
// All three share a budget with register approvals, combining in-memory and stored counts under the same advisory
// locks. The in-memory counts reset on restart, per server instance. Only register approvals have a session to bind a row to.
export type DeviceClearAttempt = { check<T extends { ok: boolean }>(run: () => Promise<T>): Promise<T> }

type Entry = { actor: string; email: string; at: number }

export function createDeviceClearAttempts(now: () => number = Date.now) {
  const running = new Set<Entry>() // ordered by start
  const wrong = new Set<Entry>() // ordered by answer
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
    running.delete(entry)
    wrong.delete(entry)
    remove(byActor, entry.actor, entry)
    remove(byEmail, entry.email, entry)
  }
  const expire = (at: number) => {
    for (const [entries, window] of [[running, RUNNING_WINDOW_MS], [wrong, APPROVAL_FAILURE_WINDOW_MS]] as const) {
      for (const entry of entries) {
        if (at - entry.at < window) break
        drop(entry)
      }
    }
  }
  return {
    // `stored` is the register approvals' failures for the same actor and email.
    admit(actor: string, rawEmail: string, stored: { actor: number; email: number } = { actor: 0, email: 0 }):
      DeviceClearAttempt | undefined {
      const at = now()
      expire(at)
      const email = rawEmail.trim().toLowerCase()
      if ((byActor.get(actor)?.size ?? 0) + stored.actor >= MAX_APPROVAL_FAILURES_PER_ACTOR
        || (byEmail.get(email)?.size ?? 0) + stored.email >= MAX_APPROVAL_FAILURES_PER_EMAIL) return undefined
      const entry = { actor, email, at }
      running.add(entry)
      add(byActor, actor, entry)
      add(byEmail, email, entry)
      return {
        async check(run) {
          let result
          try {
            result = await run()
          } finally {
            drop(entry)
          }
          if (!result.ok) {
            entry.at = now()
            wrong.add(entry)
            add(byActor, actor, entry)
            add(byEmail, email, entry)
          }
          return result
        },
      }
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
