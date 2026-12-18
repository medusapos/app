import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { TALLY_DISPLAY_MODULE } from '../../../../modules/tally-display'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import { GET } from '../info/route'

async function info(channels: Record<string, string[]> | null, options = {}) {
  const graph = async ({ entity, filters }: { entity: string; filters: { id: string } }) => {
    if (!channels) throw new Error('Query failed')
    if (entity === 'store') return { data: [{ default_sales_channel_id: 'sc_1' }] }
    if (entity === 'sales_channels' && channels[filters.id]) {
      return { data: [{ id: filters.id, stock_locations: channels[filters.id].map(id => ({ id, name: id })) }] }
    }
    return { data: [] }
  }
  const services: Record<string, unknown> = {
    [TALLY_LEDGER_MODULE]: { getPluginOptions: () => options },
    [TALLY_DISPLAY_MODULE]: { customerDisplay: () => undefined },
    [ContainerRegistrationKeys.QUERY]: { graph },
  }
  const req = { scope: { resolve: (key: string) => services[key] } }
  const res = { json: jest.fn() }
  await GET(req as unknown as Parameters<typeof GET>[0], res as unknown as Parameters<typeof GET>[1])
  return res.json.mock.calls[0][0] as Record<string, unknown>
}

describe('/info saleChannel', () => {
  it('advertises the default channel and its only location', async () => {
    const body = await info({ sc_1: ['loc_1'] })
    expect(body.saleChannel).toStrictEqual({ id: 'sc_1', stockLocationId: 'loc_1' })
  })

  it('advertises the configured channel and location', async () => {
    const body = await info({ sc_2: ['loc_a', 'loc_b'] }, { salesChannelId: 'sc_2', locationId: 'loc_b' })
    expect(body.saleChannel).toStrictEqual({ id: 'sc_2', stockLocationId: 'loc_b' })
  })

  it('omits the location when the channel has multiple locations and none is configured', async () => {
    const body = await info({ sc_1: ['loc_1', 'loc_2'] })
    expect(body.saleChannel).toStrictEqual({ id: 'sc_1' })
  })

  it('still advertises the plugin contract when the query fails', async () => {
    const body = await info(null)
    expect(body).not.toHaveProperty('saleChannel')
    expect(body).toHaveProperty('pluginContract')
  })
})
