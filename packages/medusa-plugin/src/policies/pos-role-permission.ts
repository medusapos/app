import { hasPermission, type PermissionAction } from '@medusajs/framework'
import type { IFlagRouter } from '@medusajs/framework/feature-flags'
import type { AuthenticatedMedusaRequest, MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, MedusaError } from '@medusajs/framework/utils'
import { POS_ROLE_MARK, POS_ROLE_NAMES } from './tally-pos'

const posRoleNames: string[] = Object.values(POS_ROLE_NAMES)

function isPosRole(role: { name: string, metadata?: Record<string, unknown> | null }) {
  const mark = role.metadata?.[POS_ROLE_MARK.key]
  return mark === POS_ROLE_MARK.cashier || mark === POS_ROLE_MARK.manager || posRoleNames.includes(role.name)
}

async function readRoles(req: MedusaRequest, roles: string[], fields: string[]) {
  const result = await req.scope.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'rbac_role', fields, filters: { id: roles },
  })
  if (!Array.isArray(result?.data)) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "The login's roles could not be read")
  return result.data
}

async function classifyRoles(req: MedusaRequest, roles: string[]) {
  const data = await readRoles(req, roles, ['id', 'name', 'metadata', 'policies.*'])
  const candidates = data.filter(role => !isPosRole(role)).map(role => ({
    id: role.id, parents: (role.policies ?? []).map(policy => policy.inherited_from_role_id).filter(Boolean),
  }))
  const ids = [...new Set<string>(candidates.flatMap(role => role.parents))]
  const parents = ids.length ? await readRoles(req, ids, ['id', 'name', 'metadata']) : []
  const posParents = new Set(parents.filter(isPosRole).map(role => role.id))
  const otherRoles = candidates.filter(role => !role.parents.some(id => posParents.has(id))).map(role => role.id)
  return { otherRoles, count: data.length }
}

/**
 * Lets a login with one of the plugin's two POS roles use an admin route only when its roles together grant all the
 * given permissions. A login without a POS role, and every login with RBAC off, passes on to Medusa's own checks.
 * Any error here refuses the request: Medusa's handler wrapper turns a throw into next(error).
 */
export const requirePosRolePermission = (...actions: { resource: string, operation: string }[]) =>
  async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    // The token's roles, because Medusa's own check judges the request by them (check-permissions.js).
    const roles = (req as AuthenticatedMedusaRequest).auth_context?.app_metadata?.roles as string[] | undefined
    if (!roles?.length) return next()
    // Also true with RBAC off.
    if (await hasPermission({ roles, actions, container: req.scope })) return next()
    const { otherRoles, count } = await classifyRoles(req, roles)
    if (!count || otherRoles.length !== count) {
      const what = actions.every(({ operation }) => operation === 'delete') ? 'delete' : 'do'
      const required = actions.map(({ resource, operation }) => `${resource}:${operation}`).join(', ')
      throw new MedusaError(MedusaError.Types.FORBIDDEN, `A POS role may not ${what} this. Required permission: ${required}`)
    }
    return next()
  }

/**
 * Lets a login with one of the plugin's two POS roles send only the given body fields, or nothing when none are given,
 * unless its other roles grant the action. `words` starts the refusal and the field names end it.
 */
export const limitPosRoleBody = (action: PermissionAction, words = '', fields: string[] = []) =>
  async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    const roles = (req as AuthenticatedMedusaRequest).auth_context?.app_metadata?.roles as string[] | undefined
    if (!roles?.length || !req.scope.resolve<IFlagRouter>(ContainerRegistrationKeys.FEATURE_FLAG_ROUTER).isFeatureEnabled('rbac')) return next()
    if (fields.length && Object.keys(req.body ?? {}).every(key => fields.includes(key))) return next()

    const { otherRoles } = await classifyRoles(req, roles)
    if (otherRoles.length === roles.length) return next()
    if (otherRoles.length && await hasPermission({ roles: otherRoles, actions: action, container: req.scope })) return next()
    throw new MedusaError(MedusaError.Types.FORBIDDEN, fields.length
      ? `${words} ${new Intl.ListFormat('en-GB').format(fields)}` : 'A POS role may not do this')
  }
