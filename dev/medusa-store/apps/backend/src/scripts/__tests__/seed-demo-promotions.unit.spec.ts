import { DEMO_CAMPAIGNS, DEMO_PROMOTIONS, missingDemoPromotions } from "../seed-demo-promotions"

describe("demo promotions", () => {
  it("the three demo codes are active, manual, standard percentage item coupons with no channel rule", () => {
    expect(DEMO_PROMOTIONS).toStrictEqual([
      { code: "WELCOME10", percentage: 10 },
      { code: "SPRING15", percentage: 15, campaign_identifier: "demo-spring-sale" },
      { code: "TREAT20", percentage: 20, campaign_identifier: "demo-treat-budget", currency_code: "eur" },
    ])
  })

  it("only TREAT20 has a budget: spend, 5 EUR, on its own campaign", () => {
    expect(DEMO_CAMPAIGNS).toStrictEqual([
      { campaign_identifier: "demo-spring-sale", name: "Spring sale" },
      { campaign_identifier: "demo-treat-budget", name: "Treat yourself", budget: { type: "spend", limit: 5, currency_code: "eur" } },
    ])
    const identifiers = DEMO_PROMOTIONS.flatMap(promotion => promotion.campaign_identifier ?? [])
    expect(new Set(identifiers).size).toBe(identifiers.length)
    expect(identifiers).toEqual(DEMO_CAMPAIGNS.map(campaign => campaign.campaign_identifier))
    const treat = DEMO_PROMOTIONS.find(promotion => promotion.code === "TREAT20")!
    const campaign = DEMO_CAMPAIGNS.find(item => item.campaign_identifier === treat.campaign_identifier)!
    expect(treat.currency_code).toBe("eur")
    expect(treat.currency_code).toBe(campaign.budget?.currency_code)
  })

  it("missingDemoPromotions returns only the codes not yet in the store, in order", () => {
    const codes = ["WELCOME10", "SPRING15", "TREAT20"]
    expect(missingDemoPromotions([]).map(item => item.code)).toEqual(codes)
    expect(missingDemoPromotions(["SPRING15"]).map(item => item.code)).toEqual(["WELCOME10", "TREAT20"])
    expect(missingDemoPromotions(["spring15"]).map(item => item.code)).toEqual(codes)
    expect(missingDemoPromotions(codes)).toEqual([])
  })
})
