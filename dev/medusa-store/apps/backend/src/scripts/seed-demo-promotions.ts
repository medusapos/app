import type { CreatePromotionDTO, ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createPromotionsWorkflow } from "@medusajs/medusa/core-flows"

// Demo-only campaigns give the Coupons rail labels and TREAT20 a budget visitors can exceed.
export const DEMO_CAMPAIGNS: {
  campaign_identifier: string
  name: string
  budget?: { type: "spend"; limit: number; currency_code: "eur" }
}[] = [
  { campaign_identifier: "demo-spring-sale", name: "Spring sale" },
  { campaign_identifier: "demo-treat-budget", name: "Treat yourself", budget: { type: "spend", limit: 5, currency_code: "eur" } },
]

// Demo-only coupons let visitors try the Coupons rail, including its spend-budget refusal.
export const DEMO_PROMOTIONS: {
  code: string
  percentage: number
  campaign_identifier?: string
  currency_code?: "eur"
}[] = [
  { code: "WELCOME10", percentage: 10 },
  { code: "SPRING15", percentage: 15, campaign_identifier: "demo-spring-sale" },
  { code: "TREAT20", percentage: 20, campaign_identifier: "demo-treat-budget", currency_code: "eur" },
]

export function missingDemoPromotions(existingCodes: string[]): typeof DEMO_PROMOTIONS {
  return DEMO_PROMOTIONS.filter(({ code }) => !existingCodes.includes(code))
}

export default async function seedDemoPromotions({ container }: ExecArgs): Promise<void> {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const promotions = container.resolve(Modules.PROMOTION)
  const existing = await promotions.listPromotions({ code: DEMO_PROMOTIONS.map(({ code }) => code) })
  const missing = missingDemoPromotions(existing.map(promotion => promotion.code!))
  if (!missing.length) {
    logger.info("All demo promotions already exist.")
    return
  }

  const campaigns = await promotions.listCampaigns({
    campaign_identifier: missing.flatMap(promotion => promotion.campaign_identifier ?? []),
  })
  const promotionsData = missing.map<CreatePromotionDTO>(({ code, percentage, campaign_identifier, currency_code }) => {
    const campaign = DEMO_CAMPAIGNS.find(item => item.campaign_identifier === campaign_identifier)
    const existingCampaign = campaign && campaigns.find(item => item.campaign_identifier === campaign_identifier)
    return {
      code, type: "standard", status: "active", is_automatic: false,
      application_method: {
        type: "percentage", target_type: "items", allocation: "across", value: percentage,
        ...(currency_code && { currency_code }),
      },
      ...(existingCampaign ? { campaign_id: existingCampaign.id } : campaign && { campaign }),
    }
  })
  await createPromotionsWorkflow(container).run({ input: { promotionsData } })
  logger.info(`Created demo promotions: ${missing.map(({ code }) => code).join(", ")}.`)
}
