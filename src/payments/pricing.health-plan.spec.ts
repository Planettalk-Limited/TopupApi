import { PricingError, PricingService, VOUCHER_MARKUP } from './pricing.service'
import { convertCurrency } from './static-fx'

const FX = 1500 // NGN per USD for the plan's buhibab product

function makePricing(findPlanProduct: jest.Mock) {
  const healthPlans = { findPlanProduct } as any
  return new PricingService({} as any, {} as any, {} as any, {} as any, healthPlans)
}

const plan = (price: number) =>
  jest.fn().mockResolvedValue({ plan: { id: 1801, name: 'Easy Plus', price, currency: 'NGN' }, fxRate: FX })

describe('PricingService — health plans', () => {
  it('charges NGN value / product fx x the buhibab markup, in the charge currency', async () => {
    const amount = await makePricing(plan(2500)).chargeForHealthPlan(1801, 2500, 'gbp')
    const expected = Math.round(convertCurrency((2500 / FX) * VOUCHER_MARKUP, 'USD', 'gbp') * 100) / 100
    expect(amount).toBeCloseTo(expected, 2)
  })

  it('refuses a plan that has left the catalog', async () => {
    const p = makePricing(jest.fn().mockResolvedValue(null))
    await expect(p.chargeForHealthPlan(1801, 2500, 'gbp')).rejects.toMatchObject({ statusCode: 422 })
  })

  it('refuses when the plan price moved either way since the order was built', async () => {
    await expect(makePricing(plan(3000)).chargeForHealthPlan(1801, 2500, 'gbp')).rejects.toThrow(/price has changed/)
    await expect(makePricing(plan(2000)).chargeForHealthPlan(1801, 2500, 'gbp')).rejects.toThrow(/price has changed/)
  })

  it('caps the order value', async () => {
    const big = 1_000_000
    await expect(makePricing(plan(big)).chargeForHealthPlan(1801, big, 'gbp')).rejects.toBeInstanceOf(PricingError)
  })

  it('routes healthplan orders through priceOrder without the global band', async () => {
    const amount = await makePricing(plan(2500)).priceOrder(
      { productType: 'healthplan', countryCode: 'NG', providerAmount: 2500, providerCurrency: 'NGN', productId: 1801 },
      'gbp',
    )
    expect(amount).toBeGreaterThan(0)
  })
})
