import { tillStockLocation } from '../location'

const berlin = { id: 'sl_berlin', name: 'Berlin' }
const spare = { id: 'sl_spare', name: 'Spare' }

function queryFor(locations: typeof berlin[]) {
  return { graph: jest.fn().mockResolvedValue({ data: [{ id: 'sc_till', stock_locations: locations }] }) }
}

it('uses the configured location when it belongs to the configured channel', async () => {
  const query = queryFor([spare, berlin])
  expect(await tillStockLocation(query, { salesChannelId: 'sc_till', locationId: berlin.id })).toEqual({ ok: true, location: berlin })
  expect(query.graph).toHaveBeenCalledWith(expect.objectContaining({ entity: 'sales_channels', filters: { id: 'sc_till' } }))
})

it('refuses a configured location outside the channel', async () => {
  expect(await tillStockLocation(queryFor([berlin]), { salesChannelId: 'sc_till', locationId: spare.id })).toEqual({
    ok: false, message: expect.stringContaining('not on'),
  })
})

it('uses the only location of the store default channel', async () => {
  const query = queryFor([berlin])
  query.graph.mockResolvedValueOnce({ data: [{ default_sales_channel_id: 'sc_default' }] })
  expect(await tillStockLocation(query, {})).toEqual({ ok: true, location: berlin })
  expect(query.graph).toHaveBeenCalledWith(expect.objectContaining({ entity: 'sales_channels', filters: { id: 'sc_default' } }))
})

it('refuses two locations without the option', async () => {
  expect(await tillStockLocation(queryFor([berlin, spare]), { salesChannelId: 'sc_till' })).toEqual({
    ok: false, message: expect.stringContaining('more than one stock location'),
  })
})

it('refuses a channel with no locations', async () => {
  expect(await tillStockLocation(queryFor([]), { salesChannelId: 'sc_till' })).toEqual({ ok: false, message: expect.any(String) })
})
