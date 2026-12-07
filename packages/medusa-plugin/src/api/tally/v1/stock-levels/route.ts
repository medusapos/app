import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { updateInventoryLevelsWorkflow } from '@medusajs/medusa/core-flows'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { mayEditProducts } from '../../../../policies/manager'
import { tillStockLocation } from './location'

type StockCount = { variantId: string; locationId: string; expectedStockedQuantity: number; stockedQuantity: number }

async function stockLevel(req: AuthenticatedMedusaRequest<StockCount>, res: MedusaResponse) {
  if (!await mayEditProducts(req.scope, req.auth_context?.actor_id)) {
    return res.status(403).json({ code: 'forbidden', message: 'You do not have permission to edit stock counts.' })
  }
  const write = req.method === 'POST'
  const variantId = write ? req.body?.variantId : req.query.variantId
  if (typeof variantId !== 'string' || !variantId) return res.status(400).json({ code: 'invalid', message: 'Provide a variant ID.' })
  const { locationId, stockedQuantity, expectedStockedQuantity } = req.body ?? {}
  if (write && (typeof locationId !== 'string' || !locationId || ![stockedQuantity, expectedStockedQuantity].every(
    count => Number.isSafeInteger(count) && count >= 0))) {
    return res.status(400).json({ code: 'invalid', message: 'Provide a location ID and two non-negative whole counts.' })
  }
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [variant] } = await query.graph({ entity: 'product_variant', filters: { id: variantId },
    fields: ['id', 'manage_inventory', 'inventory_items.inventory_item_id'] })
  if (!variant) return res.status(404).json({ code: 'not_found', message: 'This variant was not found.' })
  const inventoryItemId = variant.inventory_items?.[0]?.inventory_item_id
  const untracked = { code: 'untracked', message: 'This variant does not have a single tracked stock count at this till.' }
  if (!variant.manage_inventory || !inventoryItemId || variant.inventory_items?.length !== 1) return res.status(422).json(untracked)
  const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const till = await tillStockLocation(query, options)
  if (!till.ok) return res.status(422).json({ code: 'store_configuration', message: till.message })
  const { location } = till
  const keys = { inventory_item_id: inventoryItemId, location_id: location.id }
  const readLevel = async () => {
    const { data: [row] } = await query.graph({ entity: 'inventory_level', filters: keys,
      fields: ['id', 'inventory_item_id', 'location_id', 'stocked_quantity'] })
    if (!row) return res.status(422).json(untracked)
    const level = { variantId, inventoryItemId, location, stockedQuantity: Number(row.stocked_quantity) }
    if (!write) return res.json(level)
    if (locationId !== location.id || expectedStockedQuantity !== level.stockedQuantity) {
      return res.status(409).json({ code: 'stock_changed', message: 'The stock count or till location has changed.', level })
    }
    if (stockedQuantity !== level.stockedQuantity) await updateInventoryLevelsWorkflow(req.scope).run({
      input: { updates: [{ ...keys, stocked_quantity: stockedQuantity }] },
    })
    return res.json({ ...level, stockedQuantity })
  }
  // Fulfilment and return-receive take the same inventory-item key through Medusa's adjustInventoryLevelsStep.
  // Medusa Admin or other absolute writes via updateInventoryLevelsWorkflow take no lock and can still race,
  // as can a second server instance because the default locking provider is in-memory.
  return write ? req.scope.resolve(Modules.LOCKING).execute(inventoryItemId, readLevel) : readLevel()
}

export { stockLevel as GET, stockLevel as POST }
