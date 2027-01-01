import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_DISPLAY_MODULE } from '../../../../modules/tally-display'
import type TallyDisplayModuleService from '../../../../modules/tally-display/service'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { terminalConfig } from '../../../../modules/tally-terminal/config'
import type { TallyPluginOptions } from '../../../../workflows/tally-order-create/run'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { tillStockLocation } from '../stock-levels/location'
import { approvalThresholdMinor, LINE_TAX, MEDUSA_VERSION, PLUGIN_CONTRACT, PLUGIN_VERSION, SUPPORTED_ORDER_CREATE_VERSIONS,
  SUPPORTED_ORDER_REFUND_VERSIONS, SUPPORTED_REGISTER_VERSIONS, TAX_ROUNDING } from '../versions'

/** ADR 0027: a set-up server terminal and the currencies collect accepts (every region's), never its key, location or readers. */
async function terminalCapability(scope: MedusaContainer, options: TallyPluginOptions) {
  if (!options.terminal || !terminalConfig(scope, options).ok) return undefined
  const regions = await scope.resolve(Modules.REGION).listRegions({}, { select: ['currency_code'] })
  return { provider: 'stripe', currency: [...new Set(regions.map(region => region.currency_code.toLowerCase()))].sort() }
}

/** The contract versions this plugin accepts, read by TallyUI's Medusa connector at sign-in (ADR-062). */
// taxRounding sits beside contracts: it is a capability, not a versioned contract (TallyUI #309).
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const sync = options.experimentalSync
  const terminal = await terminalCapability(req.scope, options)
  let saleChannel: { id: string; stockLocationId?: string } | undefined
  try {
    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const id = await saleChannelId(query, options)
    if (id) {
      const till = await tillStockLocation(query, options)
      saleChannel = till.ok ? { id, stockLocationId: till.location.id } : { id }
    }
  } catch {}
  return res.json({ contracts: {
    'order.create': SUPPORTED_ORDER_CREATE_VERSIONS, register: SUPPORTED_REGISTER_VERSIONS,
    'order.refund': SUPPORTED_ORDER_REFUND_VERSIONS, ...(terminal ? { 'payment.outcomes': [1] } : {}), ...(sync ? { sync: [1] } : {}),
  }, taxRounding: TAX_ROUNDING, registerApproval: { thresholdMinor: approvalThresholdMinor(options) }, lineTax: LINE_TAX,
  // TallyUI reads capabilities.coupons to enable store-priced coupons at the till.
  coupons: true,
  // TallyUI reads cashRounding to round cash legs using the increment set on the region (ADR-094).
  cashRounding: true,
  // TallyUI reads chargeTaxMode to send a fee's or shipping charge's own tax mode as amountIncludesTax (vendurepos 2.10b).
  chargeTaxMode: true, pluginContract: PLUGIN_CONTRACT, pluginVersion: PLUGIN_VERSION, medusaVersion: MEDUSA_VERSION,
  // TallyUI reads customerDisplay to offer a second-device customer display (ADR-085 d2, d7).
  customerDisplay: req.scope.resolve<TallyDisplayModuleService>(TALLY_DISPLAY_MODULE).customerDisplay(),
  // TallyUI apps read saleChannel to count and tax at the plugin's sale location (#1345).
  ...(saleChannel ? { saleChannel } : {}),
  // TallyUI reads terminal to offer the store's Stripe reader for card legs (ADR 0027).
  ...(terminal ? { terminal } : {}),
  // TallyUI reads storeTime to check the device's clock when a register is opened.
  storeTime: new Date().toISOString() })
}
