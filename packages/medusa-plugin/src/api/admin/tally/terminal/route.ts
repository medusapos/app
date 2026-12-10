import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { Modules } from '@medusajs/framework/utils'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { terminalConfig } from '../../../../modules/tally-terminal/config'
import { parseReaderSettings, readerSettings, READER_SETTINGS_KEY, type ReaderSettings } from '../../../../modules/tally-terminal/reader-settings'
import { stripeTerminal, StripeTerminalError, StripeUnavailableError } from '../../../../modules/tally-terminal/stripe-terminal'

const fields = ({ readerIds, defaultReaderId, lockToDefault }: ReaderSettings) =>
  ({ readerIds: readerIds ?? null, defaultReaderId: defaultReaderId ?? null, lockToDefault: lockToDefault ?? false })

async function terminalSettings(req: MedusaRequest, res: MedusaResponse) {
  const pluginOptions = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const config = terminalConfig(req.scope, pluginOptions)
  if (!config.ok) {
    if (req.method === 'GET') return res.status(200).json({ configured: false, problem: config.problem })
    return res.status(409).json({ code: 'store_configuration', message: config.problem })
  }
  const parsed = req.method === 'PUT' ? parseReaderSettings(req.body) : null
  if (parsed && !parsed.ok) return res.status(400).json({ code: 'invalid_settings', message: parsed.problem })

  let readers: { id: string; label: string; status: 'online' | 'offline' }[] | null = null
  try {
    const listed = await stripeTerminal(config.apiKey).listReaders(config.options.locationId)
    readers = listed.map(reader => ({ id: reader.id, label: reader.label || reader.id, status: reader.status === 'online' ? 'online' : 'offline' }))
  } catch (error) {
    if (!(error instanceof StripeTerminalError) && !(error instanceof StripeUnavailableError)) throw error
    if (parsed) return res.status(503).json({ code: 'store_unavailable', message: 'Stripe did not list the readers; nothing was saved.' })
  }
  if (parsed || req.method === 'DELETE') {
    if (parsed) {
      const { readerIds, defaultReaderId } = parsed.settings
      const ids = [...(readerIds ?? []), ...(defaultReaderId ? [defaultReaderId] : [])]
      const unknown = ids.find(id => !readers?.some(reader => reader.id === id))
      if (unknown) return res.status(400).json({ code: 'unknown_reader', message: `Reader ${unknown} is not at the configured location.` })
    }
    const stores = req.scope.resolve(Modules.STORE)
    const [store] = await stores.listStores({}, { select: ['id', 'metadata'], order: { created_at: 'ASC' }, take: 1 })
    const metadata = { ...store.metadata }
    if (parsed) metadata[READER_SETTINGS_KEY] = parsed.settings
    else delete metadata[READER_SETTINGS_KEY]
    await stores.updateStores(store.id, { metadata })
  }
  const effective = await readerSettings(req.scope, config.options)
  const options = fields(config.options)
  return res.status(200).json({ configured: true, options, readers,
    ...(readers === null && { readersProblem: 'Stripe did not list the readers.' }),
    ...(effective.ok ? { source: effective.source, settings: fields(effective.settings) }
      : { source: 'store', settings: options, problem: effective.problem }),
  })
}

export { terminalSettings as GET, terminalSettings as PUT, terminalSettings as DELETE }
