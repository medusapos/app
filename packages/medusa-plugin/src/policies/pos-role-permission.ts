import { hasPermission } from '@medusajs/framework'
import type { AuthenticatedMedusaRequest, MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, MedusaError } from '@medusajs/framework/utils'
import { POS_ROLE_NAMES } from './tally-pos'

const posRoleNames: string[] = Object.values(POS_ROLE_NAMES)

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
    const { data } = await req.scope.resolve(ContainerRegistrationKeys.QUERY).graph({
      entity: 'rbac_role', fields: ['name'], filters: { id: roles },
    })
    if (!Array.isArray(data)) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "The login's roles could not be read")
    if (data.some(role => posRoleNames.includes(role.name))) {
      const what = actions.every(({ operation }) => operation === 'delete') ? 'delete' : 'do'
      const required = actions.map(({ resource, operation }) => `${resource}:${operation}`).join(', ')
      throw new MedusaError(MedusaError.Types.FORBIDDEN, `A POS role may not ${what} this. Required permission: ${required}`)
    }
    return next()
  }
