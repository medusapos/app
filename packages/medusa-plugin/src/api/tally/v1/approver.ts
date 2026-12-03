import type { MedusaContainer } from '@medusajs/framework/types'
import { Modules } from '@medusajs/framework/utils'

export type ApproverCheck = { ok: true; userId: string; name: string } | { ok: false; reason: 'mfa' | 'invalid' | 'forbidden' }

/** A user's display name: first and last name, else the email. */
export function userDisplayName(user: { first_name?: string | null; last_name?: string | null; email: string }): string {
  return user.first_name || user.last_name ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : user.email
}

// One manager sign-in for an approval (register approvals, device clear, recount): emailpass, no MFA, then the route's
// own permission check on the signed-in user. It never logs and never echoes its inputs.
export async function checkApprover(scope: MedusaContainer, email: string, password: string,
  permitted: (userId: unknown) => Promise<boolean>): Promise<ApproverCheck> {
  const { success, authIdentity, mfaChallenge } = await scope.resolve(Modules.AUTH)
    .authenticate('emailpass', { body: { email, password } })
  if (mfaChallenge) return { ok: false, reason: 'mfa' }
  if (!success || !authIdentity) return { ok: false, reason: 'invalid' }
  const userId = authIdentity.app_metadata?.user_id
  if (!await permitted(userId)) return { ok: false, reason: 'forbidden' }
  const user = await scope.resolve(Modules.USER).retrieveUser(userId as string)
  return { ok: true, userId: userId as string, name: userDisplayName(user) }
}
