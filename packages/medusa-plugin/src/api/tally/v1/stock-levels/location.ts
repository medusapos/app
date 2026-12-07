import type { RemoteQueryFunction } from '@medusajs/framework/types'
import type { TallyPluginOptions } from '../../../../workflows/tally-order-create/run'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'

export async function tillStockLocation(query: Pick<RemoteQueryFunction, 'graph'>, options: TallyPluginOptions):
  Promise<{ ok: true; location: { id: string; name: string } } | { ok: false; message: string }> {
  const channelId = await saleChannelId(query, options)
  const { data: [channel] } = await query.graph({ entity: 'sales_channels', fields: ['id', 'stock_locations.id', 'stock_locations.name'],
    filters: { id: channelId ?? [] } })
  if (!channel) return { ok: false, message: "Set the plugin option salesChannelId to this till's sales channel." }
  const locations = (channel.stock_locations ?? []).filter(location => location != null)
  if (options.locationId == null && locations.length > 1) return { ok: false,
    message: "This till's sales channel has more than one stock location; set the plugin option locationId to the one the till counts." }
  const location = options.locationId == null ? locations[0] : locations.find(candidate => candidate.id === options.locationId)
  if (!location) return { ok: false, message: options.locationId == null ? "Assign a stock location to this till's sales channel."
    : "The configured stock location is not on this till's sales channel." }
  return { ok: true, location: { id: location.id, name: location.name } }
}
