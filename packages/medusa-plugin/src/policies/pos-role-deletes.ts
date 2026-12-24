import { hasPermission } from '@medusajs/framework'
import type { AuthenticatedMedusaRequest, MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, MedusaError } from '@medusajs/framework/utils'
import { POS_ROLE_NAMES } from './tally-pos'

const posRoleNames: string[] = Object.values(POS_ROLE_NAMES)

/**
 * Medusa 2.21.0 asks only for `<resource>:read` on these deletes, and the POS roles hold such reads for the till. This
 * refuses a login with a POS role unless one of its roles grants `<resource>:delete`; other logins stay Medusa's call.
 * Any error here refuses the request: Medusa's handler wrapper turns a throw into next(error).
 */
export const refusePosRoleDelete = (resource: 'inventory_item' | 'price_list' | 'tax_rate') =>
  async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    // The token's roles, because Medusa's own check judges the request by them (check-permissions.js).
    const roles = (req as AuthenticatedMedusaRequest).auth_context?.app_metadata?.roles as string[] | undefined
    if (!roles?.length) return next()
    // Also true with RBAC off.
    if (await hasPermission({ roles, actions: { resource, operation: 'delete' }, container: req.scope })) return next()
    const { data } = await req.scope.resolve(ContainerRegistrationKeys.QUERY).graph({
      entity: 'rbac_role', fields: ['name'], filters: { id: roles },
    })
    if (!Array.isArray(data)) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "The login's roles could not be read")
    if (data.some(role => posRoleNames.includes(role.name))) {
      throw new MedusaError(MedusaError.Types.FORBIDDEN, `A POS role may not delete this. Required permission: ${resource}:delete`)
    }
    return next()
  }
