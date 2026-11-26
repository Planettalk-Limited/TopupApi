import {
  hashHealthPlanDetails,
  healthPlanProductName,
  hydrateHealthPlanOrder,
  isValidDateOfBirth,
  validateHealthPlanOrder,
} from './health-plan-order'
import { HealthcareIntegrityError } from './healthcare-order'
import { buildFulfillmentMetadata, parseFulfillmentOrder } from './order-metadata'
import type { HealthPlanFulfillmentOrder } from './payments.types'

function subscription(over: Partial<HealthPlanFulfillmentOrder> = {}): HealthPlanFulfillmentOrder {
  return {
    productType: 'healthplan',
    countryCode: 'NG',
    providerAmount: 2500,
    providerCurrency: 'NGN',
    email: 'buyer@example.com',
    productId: 1801,
    details: {
      type: 'subscription',
      buyerPhone: '+447700900000',
      memberPhone: '08123456789',
      planName: 'Easy Plus Plan – Monthly',
      member: { firstName: 'John', lastName: 'Doe', gender: 'Female', dateOfBirth: '2000-02-02', location: 'Lagos' },
    },
    ...over,
  }
}

function renewal(): HealthPlanFulfillmentOrder {
  return subscription({
    details: {
      type: 'renewal',
      buyerPhone: '+447700900000',
      memberPhone: '08123456789',
      planName: 'Easy Plus Plan – Monthly',
      policyNumber: 'WHS-1000',
    },
  })
}

describe('validateHealthPlanOrder', () => {
  it('accepts a complete subscription and a complete renewal', () => {
    expect(validateHealthPlanOrder(subscription())).toBeNull()
    expect(validateHealthPlanOrder(renewal())).toBeNull()
  })

  it('refuses outside Nigeria or NGN', () => {
    expect(validateHealthPlanOrder(subscription({ countryCode: 'GH' }))).toMatch(/Nigeria/)
    expect(validateHealthPlanOrder(subscription({ providerCurrency: 'USD' }))).toMatch(/NGN/)
  })

  it('needs a Nigerian member phone', () => {
    const o = subscription()
    o.details!.memberPhone = '+447700900000'
    expect(validateHealthPlanOrder(o)).toMatch(/Nigerian/)
  })

  it('needs member details on a subscription, and a policy number on a renewal', () => {
    const s = subscription()
    delete s.details!.member
    expect(validateHealthPlanOrder(s)).toMatch(/Member details/)

    const r = renewal()
    delete r.details!.policyNumber
    expect(validateHealthPlanOrder(r)).toMatch(/policy number/)
  })

  it('refuses a renewal carrying member details, or a subscription carrying a policy', () => {
    const r = renewal()
    r.details!.member = subscription().details!.member
    expect(validateHealthPlanOrder(r)).toMatch(/no member details/)

    const s = subscription()
    s.details!.policyNumber = 'WHS-1'
    expect(validateHealthPlanOrder(s)).toMatch(/no policy number/)
  })

  it('checks gender and date of birth', () => {
    const s = subscription()
    ;(s.details!.member as any).gender = 'female'
    expect(validateHealthPlanOrder(s)).toMatch(/gender/)
    const t = subscription()
    t.details!.member!.dateOfBirth = '2099-01-01'
    expect(validateHealthPlanOrder(t)).toMatch(/date of birth/)
  })
})

describe('isValidDateOfBirth', () => {
  const now = new Date('2026-11-26T12:00:00Z')
  it('takes real past dates only', () => {
    expect(isValidDateOfBirth('2000-02-02', now)).toBe(true)
    expect(isValidDateOfBirth('2026-11-26', now)).toBe(false)
    expect(isValidDateOfBirth('2001-02-30', now)).toBe(false)
    expect(isValidDateOfBirth('02/02/2000', now)).toBe(false)
    expect(isValidDateOfBirth('1850-01-01', now)).toBe(false)
  })
})

describe('health plan metadata and hydration', () => {
  it('keeps member details out of Stripe and round-trips the order', () => {
    const o = subscription()
    const meta = buildFulfillmentMetadata(o)
    expect(meta.productName).toBe('Health plan')
    expect(meta.provider).toBe('planettalk')
    expect(JSON.stringify(meta)).not.toMatch(/John|2000-02-02|08123456789/)

    const parsed = parseFulfillmentOrder(meta) as HealthPlanFulfillmentOrder
    expect(parsed).toMatchObject({
      productType: 'healthplan',
      productId: 1801,
      detailsHash: hashHealthPlanDetails(o.details!),
    })

    const hydrated = hydrateHealthPlanOrder(parsed, o.details)
    expect(hydrated.details).toEqual(o.details)
    expect(hydrated.productName).toBe(healthPlanProductName(o.details!))
  })

  it('refuses details edited after checkout', () => {
    const o = subscription()
    const parsed = parseFulfillmentOrder(buildFulfillmentMetadata(o)) as HealthPlanFulfillmentOrder
    const tampered = { ...o.details!, memberPhone: '08099999999' }
    expect(() => hydrateHealthPlanOrder(parsed, tampered)).toThrow(HealthcareIntegrityError)
  })
})
