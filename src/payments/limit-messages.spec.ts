import { HEALTHCARE_MAX_GBP, PricingService, assertWithinGlobalLimits } from './pricing.service'
import { convertCurrency, formatGbpLimit } from './static-fx'

describe('formatGbpLimit', () => {
  it('keeps GBP limits in pounds', () => {
    expect(formatGbpLimit(50, 'gbp', 'max')).toBe('£50')
  })

  it('shows a USD buyer the limit in dollars, rounded so the figure shown is allowed', () => {
    const usd = convertCurrency(50, 'GBP', 'USD')
    expect(formatGbpLimit(50, 'usd', 'max')).toBe(`$${Math.floor(usd).toLocaleString('en-US')}`)
    expect(formatGbpLimit(3, 'usd', 'min')).toBe(`$${Math.ceil(convertCurrency(3, 'GBP', 'USD'))}`)
  })

  it('uses the right symbol for other charge currencies', () => {
    expect(formatGbpLimit(50, 'eur', 'max')).toMatch(/^€\d+$/)
    expect(formatGbpLimit(50, 'cad', 'max')).toMatch(/^C\$\d+$/)
  })
})

describe('limit errors are in the charge currency', () => {
  it('pharmacy cap: a USD buyer is not shown pounds', async () => {
    const healthcare = { getProductFxRate: jest.fn().mockResolvedValue(1500) } as any
    const pricing = new PricingService({} as any, {} as any, healthcare, {} as any)
    const overCapNgn = convertCurrency(HEALTHCARE_MAX_GBP * 2, 'GBP', 'NGN')
    await expect(pricing.chargeForHealthcareTotal(overCapNgn, undefined, 'usd')).rejects.toThrow(
      /^Pharmacy orders are limited to \$\d+ per order$/,
    )
  })

  it('global band: shown in the charge currency', () => {
    const order = { productType: 'giftcard', countryCode: 'US', providerAmount: 1000, providerCurrency: 'USD', productId: 1 } as any
    expect(() => assertWithinGlobalLimits(order, 'eur')).toThrow(/^Amount must be between €\d+ and €\d+$/)
    expect(() => assertWithinGlobalLimits(order)).toThrow('Amount must be between £3 and £20')
  })
})
